/**
 * Transport-controls strip/rebuild: strips Subscribe/Report/Feedback and
 * monetization buttons, and appends the SponsorBlock highlight jump action
 * to the player-bar transport controls. Native Previous/Next buttons are
 * KEPT (user call, 2026-12-12): Kabuki synthesizes them client-side from
 * queue context, so payload deletion, CSS hides, and DOM removal all
 * failed to suppress them on TV — fighting that cost several diagnostic
 * cycles for a button that is harmless and sometimes useful.
 *
 * Split out of `features/player-bar-info.ts` (which keeps the remaining-time /
 * quality / duration label work) so both files stay under the 500-line cap
 * enforced by `tests/integration/repo-invariants.test.ts`. Self-contained:
 * it shares no helpers with the player-bar info half.
 */
import { createInstaller } from '../core/installer.ts';
import { getActiveWatchVideoId } from '../core/lifecycle.ts';
import { injectCss } from '../core/styles.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import {
  hasReportOrFeedbackEndpointNode,
  isReportOrFeedbackIcon,
  isReportOrFeedbackText,
  readFormattedText,
} from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { onSponsorBlockSegmentsReady } from './sponsorblock.ts';
import { appendSponsorBlockHighlightButton } from './sponsorblock-actions.ts';

/** Renderer keys that can hold a list of transport buttons (like-count extraction scans these; the filter sweeps every array-valued key). */
export const TRANSPORT_BUTTON_LIST_KEYS = ['promotedActions', 'actions', 'buttons', 'engagementActions'] as const;

/**
 * Injects the static transport-controls CSS. Install-once and idempotent:
 * the stylesheet is never removed, so the returned uninstall only allows a
 * re-install.
 */
export const installTransportControlsStyles = createInstaller(
  () => {
    injectCss(`
      ytlr-reel-player-header-renderer [idomkey="MV7Ztb"] yt-formatted-string {
        white-space: pre-line !important;
      }
    `);
  },
  () => typeof document !== 'undefined'
);

function isUnwantedTransportButton(btn: unknown): boolean {
  if (!isRecord(btn)) return false;
  const btnType = String(btn['type'] || '');
  if (/SUBSCRIBE/i.test(btnType)) return true;
  const nestedBtn = readRecordPath(btn, 'button');
  if (btn['subscribeButton'] || btn['subscribeButtonRenderer'] || nestedBtn?.['subscribeButtonRenderer']) {
    return true;
  }
  const br = readRecordPath(nestedBtn, 'buttonRenderer') ?? readRecordPath(btn, 'buttonRenderer');
  const nav = readRecordPath(br, 'navigationEndpoint') ?? readRecordPath(br, 'command');
  const icon = readRecordPath(br, 'icon');
  const iconType = String(icon?.['iconType'] || '');
  if (
    nav?.['subscribeEndpoint'] ||
    nav?.['unsubscribeEndpoint'] ||
    nav?.['subscribeCommand'] ||
    /SUBSCRIBE/i.test(iconType)
  ) {
    return true;
  }
  // Monetization buttons (Thanks heart-dollar, Shop bag): matched by type, icon, or label.
  if (
    /(?:THANKS|DONATION|SHOPPING)/i.test(btnType) ||
    /^(?:MONEY|BAG$)/i.test(iconType) ||
    /^(?:(?:super )?thanks|shop)$/i.test(readFormattedText(br?.['text']).trim())
  ) {
    return true;
  }
  if (/(?:REPORT|FEEDBACK)/i.test(btnType) || isReportOrFeedbackIcon(icon?.['iconType'])) {
    return true;
  }
  if (isReportOrFeedbackText(readFormattedText(br?.['text']))) {
    return true;
  }
  return Boolean(nav && hasReportOrFeedbackEndpointNode(nav));
}

/**
 * Finds every transport-controls renderer in a payload — nested top-level,
 * direct, and player-overlays nesting. YouTube ships duplicate copies of
 * the renderer in one payload (top-level AND nested), and Kabuki may render
 * from either, so cleaning only the first leaves its buttons alive.
 */
export function getTransportControlsRenderers(r: Record<string, unknown>): Array<Record<string, unknown>> {
  const candidates = [
    readRecordPath(r, 'transportControls', 'transportControlsRenderer'),
    readRecordPath(r, 'transportControlsRenderer'),
    readRecordPath(r, 'playerOverlays', 'playerOverlayRenderer', 'transportControls', 'transportControlsRenderer'),
  ];
  const found: Array<Record<string, unknown>> = [];
  for (const candidate of candidates) {
    if (isRecord(candidate) && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}

export function getTransportControlsRenderer(r: Record<string, unknown>): Record<string, unknown> | undefined {
  return getTransportControlsRenderers(r)[0];
}

/**
 * Resolves the video id a payload belongs to, trying the watch endpoint, then
 * `videoDetails`, then the player response, and finally the active Watch session.
 * Used to look up that video's SponsorBlock segments for the highlight button.
 */
export function extractPayloadVideoId(r: Record<string, unknown>): string | null {
  const watchEp = readRecordPath(r, 'currentVideoEndpoint', 'watchEndpoint');
  const details = readRecordPath(r, 'videoDetails');
  const playerDetails = readRecordPath(r, 'playerResponse', 'videoDetails');
  return (
    (typeof watchEp?.['videoId'] === 'string' && watchEp['videoId']) ||
    (typeof details?.['videoId'] === 'string' && details['videoId']) ||
    (typeof playerDetails?.['videoId'] === 'string' && playerDetails['videoId']) ||
    getActiveWatchVideoId()
  );
}

/**
 * Strips Subscribe/Report/Feedback transport buttons and appends SponsorBlock highlight jump actions.
 */
export function transformTransportControls(r: Record<string, unknown>): void {
  const renderers = getTransportControlsRenderers(r);

  if (renderers.length === 0) return;

  // Every copy gets cleaned: Kabuki may render from any of them.
  for (const tcRenderer of renderers) {
    // Filter every array-valued key, not just the known button lists: YouTube
    // keeps moving buttons between lists. Entries are dropped only when they
    // match an unwanted-button shape; other records pass through untouched.
    for (const key of Object.keys(tcRenderer)) {
      const list = tcRenderer[key];
      if (Array.isArray(list)) {
        tcRenderer[key] = list.filter((b) => !isUnwantedTransportButton(b));
      }
    }
  }

  const videoId = extractPayloadVideoId(r);
  for (const tcRenderer of renderers) {
    if (!Array.isArray(tcRenderer['promotedActions'])) continue;
    const promotedActions = tcRenderer['promotedActions'] as unknown[];
    onSponsorBlockSegmentsReady(videoId, (segments, isLateAsync) => {
      const beforeCount = promotedActions.length;
      appendSponsorBlockHighlightButton(promotedActions, segments);
      // Segments usually arrive after this transform already ran; when they do, push the
      // updated actions to the app so the highlight button appears without a re-render.
      if (isLateAsync && promotedActions.length > beforeCount) {
        dispatchYttvCommand({ updateTransportControlsCommand: { promotedActions } });
      }
    });
  }
}
