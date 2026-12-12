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
import { diagReport } from '../core/diag-report.ts';
import { createInstaller } from '../core/installer.ts';
import { getActiveWatchVideoId } from '../core/lifecycle.ts';
import { injectCss } from '../core/styles.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import {
  extractCustomAction,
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
const DIRECT_PREV_NEXT_KEYS = ['skipPreviousButton', 'skipNextButton'] as const;

const SKIP_BUTTON_SELECTOR = '[idomkey="skipPrevious"], [idomkey="skipNext"]';

/**
 * Removes every rendered native prev/next transport button under `root`.
 * Payload deletion is not enough on TV: Kabuki also synthesizes the button
 * client-side, and its inline styles beat the stylesheet hide below.
 */
function removeSkipButtons(rootNode: ParentNode): number {
  let removed = 0;
  rootNode.querySelectorAll(SKIP_BUTTON_SELECTOR).forEach((el) => {
    el.remove();
    removed++;
  });
  return removed;
}

// TEMPORARY diagnostic counters (remove with the probe in transformTransportControls).
const skipRemovalStats = { removals: 0, batches: 0 };

/**
 * Injects the static transport-controls CSS and removes rendered native
 * prev/next buttons as Kabuki inserts them. Install-once and idempotent:
 * the stylesheet is never removed, so the returned uninstall only allows a
 * re-install (and stops the observer).
 */
export const installTransportControlsStyles = createInstaller(
  () => {
    injectCss(`
      /* Unscoped: these idomkeys are only ever the native prev/next transport
         buttons, and Kabuki's nesting around them varies by surface. */
      [idomkey="skipPrevious"], [idomkey="skipNext"] {
        display: none !important;
      }
      ytlr-reel-player-header-renderer [idomkey="MV7Ztb"] yt-formatted-string {
        white-space: pre-line !important;
      }
    `);

    if (typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    if (!root) return;
    skipRemovalStats.removals += removeSkipButtons(document);
    const observer = new MutationObserver((records) => {
      skipRemovalStats.batches++;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          const el = node as Element;
          const key = el.getAttribute?.('idomkey');
          if (key === 'skipNext' || key === 'skipPrevious') {
            el.remove();
            skipRemovalStats.removals++;
          } else {
            skipRemovalStats.removals += removeSkipButtons(el);
          }
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  },
  () => typeof document !== 'undefined'
);

function isUnwantedTransportButton(btn: unknown): boolean {
  if (!isRecord(btn)) return false;
  const btnType = String(btn['type'] || '');
  if (/SUBSCRIBE/i.test(btnType)) return true;
  if (
    btnType !== 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT' &&
    /(?:^|_)(?:PREVIOUS|NEXT)(?:_BUTTON)?$/i.test(btnType)
  ) {
    return true;
  }
  const nestedBtn = readRecordPath(btn, 'button');
  if (
    btn['subscribeButton'] ||
    btn['subscribeButtonRenderer'] ||
    nestedBtn?.['subscribeButtonRenderer'] ||
    btn['previousButtonRenderer'] ||
    btn['nextButtonRenderer'] ||
    nestedBtn?.['previousButtonRenderer'] ||
    nestedBtn?.['nextButtonRenderer']
  ) {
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
  const signal = isRecord(nav?.['signalAction']) ? nav['signalAction']['signal'] : undefined;
  if (signal === 'PLAYER_PLAY_PREVIOUS' || signal === 'PLAYER_PLAY_NEXT') {
    return true;
  }
  // A SKIP_NEXT icon is native YouTube Next unless its custom action is our
  // SponsorBlock highlight jump ('SKIP'); native Next buttons now ship with
  // their own customAction, so mere presence of one no longer proves ours.
  // Consult both navigationEndpoint and command: a button carrying both keys
  // must not hide our action behind an empty navigationEndpoint.
  const customAction = extractCustomAction(nav) ?? extractCustomAction(readRecordPath(br, 'command'));
  if (iconType === 'SKIP_PREVIOUS' || (iconType === 'SKIP_NEXT' && customAction?.action !== 'SKIP')) {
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

  // TEMPORARY diagnostic (remove once the surviving Next button's DOM shape
  // is identified): 2.5s after a watch payload, dump the rendered transport
  // container's children, Next/Previous-labelled elements, and shadow hosts
  // containing skip buttons, plus observer counters — the button survives
  // payload deletion + CSS hide + the MutationObserver on TV.
  setTimeout(() => {
    try {
      if (typeof document === 'undefined') return;
      const container = document.querySelector('[idomkey="transport-controls"]');
      const kids = container
        ? Array.from(container.children).map((el) => ({
            tag: el.tagName,
            key: el.getAttribute('idomkey'),
            aria: el.getAttribute('aria-label'),
            cls: (el.getAttribute('class') ?? '').slice(0, 40),
            html: (el.innerHTML ?? '').slice(0, 160),
          }))
        : null;
      const labelled = Array.from(document.querySelectorAll('[aria-label="Next"],[aria-label="Previous"]')).map(
        (el) => ({
          tag: el.tagName,
          aria: el.getAttribute('aria-label'),
          parent: el.parentElement?.tagName ?? null,
          parentKey: el.parentElement?.getAttribute('idomkey') ?? null,
        })
      );
      const shadowHosts: string[] = [];
      const scanRoot: ParentNode = container ?? document;
      for (const el of Array.from(scanRoot.querySelectorAll('*'))) {
        const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
        if (sr?.querySelector(SKIP_BUTTON_SELECTOR)) {
          shadowHosts.push(el.tagName);
          if (shadowHosts.length >= 4) break;
        }
      }
      diagReport('skipdom2', {
        kids,
        labelled,
        shadowHosts,
        removals: skipRemovalStats.removals,
        batches: skipRemovalStats.batches,
      });
    } catch {
      // Diagnostic must never break the observed transport.
    }
  }, 2500);

  if (renderers.length === 0) return;

  // Every copy gets cleaned: Kabuki may render from any of them.
  for (const tcRenderer of renderers) {
    for (const directKey of DIRECT_PREV_NEXT_KEYS) {
      if (directKey in tcRenderer) {
        delete tcRenderer[directKey];
      }
    }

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
