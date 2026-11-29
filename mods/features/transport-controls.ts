/**
 * Transport-controls strip/rebuild: hides native Previous/Next controls, strips
 * Subscribe/Report/Feedback buttons, and appends the SponsorBlock highlight jump
 * action to the player-bar transport controls.
 *
 * Split out of `features/player-bar-info.ts` (which keeps the remaining-time /
 * quality / duration label work) so both files stay under the 500-line cap
 * enforced by `tests/integration/repo-invariants.test.ts`. Self-contained:
 * it shares no helpers with the player-bar info half.
 */
import { getActiveWatchVideoId } from '../core/lifecycle.ts';
import { injectCss } from '../core/styles.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import { appendSponsorBlockHighlightButton, onSponsorBlockSegmentsReady } from '../features/sponsorblock.ts';
import {
  hasReportOrFeedbackEndpointNode,
  isReportOrFeedbackIcon,
  isReportOrFeedbackText,
  readFormattedText,
} from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

export const TRANSPORT_BUTTON_LIST_KEYS = ['promotedActions', 'actions', 'buttons', 'engagementActions'] as const;
const DIRECT_PREV_NEXT_KEYS = ['skipPreviousButton', 'skipNextButton'] as const;

let transportStylesInstalled = false;

/**
 * Installs zero-loop static CSS rules hiding native Previous/Next player-bar controls
 * (`skipPrevious` / `skipNext`) and enabling multiline Shorts header metadata.
 */
export function installTransportControlsStyles(): void {
  if (transportStylesInstalled || typeof document === 'undefined') return;
  transportStylesInstalled = true;
  injectCss(`
      ytlr-watch-default [idomkey="transport-controls"] :is([idomkey="skipPrevious"], [idomkey="skipNext"]) {
        display: none !important;
      }
      ytlr-reel-player-header-renderer [idomkey="MV7Ztb"] yt-formatted-string {
        white-space: pre-line !important;
      }
    `);
}

function isUnwantedTransportButton(btn: unknown): boolean {
  if (!isRecord(btn)) return false;
  const btnType = String(btn.type || '');
  if (/SUBSCRIBE/i.test(btnType)) return true;
  if (
    btnType !== 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT' &&
    /(?:^|_)(?:PREVIOUS|NEXT)(?:_BUTTON)?$/i.test(btnType)
  ) {
    return true;
  }
  const nestedBtn = readRecordPath(btn, 'button');
  if (
    btn.subscribeButton ||
    btn.subscribeButtonRenderer ||
    nestedBtn?.subscribeButtonRenderer ||
    btn.previousButtonRenderer ||
    btn.nextButtonRenderer ||
    nestedBtn?.previousButtonRenderer ||
    nestedBtn?.nextButtonRenderer
  ) {
    return true;
  }
  const br = readRecordPath(nestedBtn, 'buttonRenderer') ?? readRecordPath(btn, 'buttonRenderer');
  const nav = readRecordPath(br, 'navigationEndpoint') ?? readRecordPath(br, 'command');
  const icon = readRecordPath(br, 'icon');
  const iconType = String(icon?.iconType || '');
  if (nav?.subscribeEndpoint || nav?.unsubscribeEndpoint || nav?.subscribeCommand || /SUBSCRIBE/i.test(iconType)) {
    return true;
  }
  const signal = isRecord(nav?.signalAction) ? nav.signalAction.signal : undefined;
  if (signal === 'PLAYER_PLAY_PREVIOUS' || signal === 'PLAYER_PLAY_NEXT') {
    return true;
  }
  if (iconType === 'SKIP_PREVIOUS' || (iconType === 'SKIP_NEXT' && !nav?.customAction)) {
    return true;
  }
  if (/(?:REPORT|FEEDBACK)/i.test(btnType) || isReportOrFeedbackIcon(icon?.iconType)) {
    return true;
  }
  if (isReportOrFeedbackText(readFormattedText(br?.text))) {
    return true;
  }
  return Boolean(nav && hasReportOrFeedbackEndpointNode(nav));
}

export function getTransportControlsRenderer(r: Record<string, unknown>): Record<string, unknown> | undefined {
  return (
    readRecordPath(r, 'transportControls', 'transportControlsRenderer') ??
    readRecordPath(r, 'playerOverlays', 'playerOverlayRenderer', 'transportControls', 'transportControlsRenderer') ??
    undefined
  );
}

export function extractPayloadVideoId(r: Record<string, unknown>): string | null {
  const watchEp = readRecordPath(r, 'currentVideoEndpoint', 'watchEndpoint');
  const details = readRecordPath(r, 'videoDetails');
  const playerDetails = readRecordPath(r, 'playerResponse', 'videoDetails');
  return (
    (typeof watchEp?.videoId === 'string' && watchEp.videoId) ||
    (typeof details?.videoId === 'string' && details.videoId) ||
    (typeof playerDetails?.videoId === 'string' && playerDetails.videoId) ||
    getActiveWatchVideoId()
  );
}

/**
 * Strips Subscribe/Report/Feedback transport buttons and appends SponsorBlock highlight jump actions.
 */
export function transformTransportControls(r: Record<string, unknown>): void {
  const tcRenderer = getTransportControlsRenderer(r);
  if (!tcRenderer) return;

  for (const directKey of DIRECT_PREV_NEXT_KEYS) {
    if (directKey in tcRenderer) {
      delete tcRenderer[directKey];
    }
  }

  for (const key of TRANSPORT_BUTTON_LIST_KEYS) {
    const list = tcRenderer[key];
    if (Array.isArray(list)) {
      tcRenderer[key] = list.filter((b) => !isUnwantedTransportButton(b));
    }
  }
  if (!Array.isArray(tcRenderer.promotedActions)) return;

  const promotedActions = tcRenderer.promotedActions as unknown[];
  onSponsorBlockSegmentsReady(extractPayloadVideoId(r), (segments, isLateAsync) => {
    const beforeCount = promotedActions.length;
    appendSponsorBlockHighlightButton(promotedActions, segments);
    if (isLateAsync && promotedActions.length > beforeCount) {
      dispatchYttvCommand({ updateTransportControlsCommand: { promotedActions } });
    }
  });
}
