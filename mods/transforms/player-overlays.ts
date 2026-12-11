/**
 * Watch-page overlay transforms: strips shopping/watermark timely actions,
 * appends SponsorBlock manual-skip actions, injects description chapters,
 * and records the live like count for Return YouTube Dislike.
 */
import { diagReport } from '../core/diag-report.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import { normalizeVoteCount, setWatchLikeCount } from '../features/return-youtube-dislike.ts';
import { onSponsorBlockSegmentsReady } from '../features/sponsorblock.ts';
import { appendSponsorBlockTimelyActions } from '../features/sponsorblock-actions.ts';
import {
  extractPayloadVideoId,
  getTransportControlsRenderers,
  TRANSPORT_BUTTON_LIST_KEYS,
} from '../features/transport-controls.ts';
import { readFormattedText } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

export { installTransportControlsStyles, transformTransportControls } from '../features/transport-controls.ts';
export { injectChapters } from './chapters.ts';

/**
 * Removes shopping/watermark overlays and injects SponsorBlock manual-skip timely actions.
 */
export function transformPlayerOverlays(r: Record<string, unknown>): void {
  const overlayRenderer = readRecordPath(r, 'playerOverlays', 'playerOverlayRenderer');
  if (!overlayRenderer) return;

  if (Array.isArray(overlayRenderer['timelyActionRenderers'])) {
    overlayRenderer['timelyActionRenderers'] = overlayRenderer['timelyActionRenderers'].filter((a) => {
      const inner = readRecordPath(a, 'timelyActionRenderer');
      return (
        inner?.['type'] !== 'TIMELY_ACTION_TYPE_SHOPPING' && inner?.['type'] !== 'TIMELY_ACTION_TYPE_NFL_WATERMARK'
      );
    });
  } else {
    // Ensure the array exists: SponsorBlock appends to it below.
    overlayRenderer['timelyActionRenderers'] = [];
  }

  const target = overlayRenderer['timelyActionRenderers'] as unknown[];
  onSponsorBlockSegmentsReady(extractPayloadVideoId(r), (segments, isLateAsync) => {
    const beforeCount = target.length;
    appendSponsorBlockTimelyActions(target, segments);
    const appended = target.length - beforeCount;
    if (appended > 0) {
      // Segments usually arrive after this transform already ran; when they do, push the
      // updated actions to the app so the prompt appears without a re-render.
      const dispatched = isLateAsync
        ? dispatchYttvCommand({ updatePlayerOverlayCommand: { timelyActionRenderers: target } })
        : null;
      // TEMPORARY diagnostic (remove once prompt delivery is confirmed on TV):
      // whether Kabuki renders timely prompts is otherwise invisible —
      // auto-skip works through a separate DOM path, and page console
      // output never reaches gold logcat.
      diagReport('sponsorblock-timely', { appended, late: isLateAsync, dispatched });
    }
  });
}

/**
 * Extracts and records the live Watch like count from `/next` transport controls.
 */
export function recordTransportLikeCount(r: Record<string, unknown>): void {
  const renderers = getTransportControlsRenderers(r);
  if (renderers.length === 0) return;

  const videoId = extractPayloadVideoId(r);
  if (!videoId) return;

  for (const tc of renderers) {
    for (const key of TRANSPORT_BUTTON_LIST_KEYS) {
      const list = tc[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isRecord(item)) continue;
        const lr = readRecordPath(item, 'button', 'likeButtonRenderer') ?? readRecordPath(item, 'likeButtonRenderer');
        if (!lr) continue;
        // The count field name changes with the like state; try each in turn.
        const text = readFormattedText(
          lr['likeCountText'] ?? lr['likeCountWithLikeText'] ?? lr['likeCountWithUnlikeText']
        );
        const normalized = normalizeVoteCount(text);
        if (normalized) {
          setWatchLikeCount(videoId, normalized);
          return;
        }
      }
    }
  }
}
