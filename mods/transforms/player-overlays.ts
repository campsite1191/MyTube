/**
 * Watch-page overlay transforms: strips shopping/watermark timely actions,
 * appends SponsorBlock manual-skip actions, injects description chapters,
 * and records the live like count for Return YouTube Dislike.
 */
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import { normalizeVoteCount, setWatchLikeCount } from '../features/return-youtube-dislike.ts';
import { onSponsorBlockSegmentsReady } from '../features/sponsorblock.ts';
import { appendSponsorBlockTimelyActions } from '../features/sponsorblock-actions.ts';
import {
  extractPayloadVideoId,
  getTransportControlsRenderer,
  TRANSPORT_BUTTON_LIST_KEYS,
} from '../features/transport-controls.ts';
import { readFormattedText } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { injectChapters as injectChaptersFromChapters } from './chapters.ts';

export { installTransportControlsStyles, transformTransportControls } from '../features/transport-controls.ts';

/**
 * Injects synthetic description chapters (implementation in `./chapters.ts`).
 */
export function injectChapters(r: Record<string, unknown>): void {
  injectChaptersFromChapters(r);
}

/**
 * Removes shopping/watermark overlays and injects SponsorBlock manual-skip timely actions.
 */
export function transformPlayerOverlays(r: Record<string, unknown>): void {
  const overlayRenderer = readRecordPath(r, 'playerOverlays', 'playerOverlayRenderer');
  if (!overlayRenderer) return;

  if (Array.isArray(overlayRenderer.timelyActionRenderers)) {
    overlayRenderer.timelyActionRenderers = overlayRenderer.timelyActionRenderers.filter((a) => {
      const inner = readRecordPath(a, 'timelyActionRenderer');
      return inner?.type !== 'TIMELY_ACTION_TYPE_SHOPPING' && inner?.type !== 'TIMELY_ACTION_TYPE_NFL_WATERMARK';
    });
  } else {
    // Ensure the array exists: SponsorBlock appends to it below.
    overlayRenderer.timelyActionRenderers = [];
  }

  const target = overlayRenderer.timelyActionRenderers as unknown[];
  onSponsorBlockSegmentsReady(extractPayloadVideoId(r), (segments, isLateAsync) => {
    const beforeCount = target.length;
    appendSponsorBlockTimelyActions(target, segments);
    // Segments that arrive after the overlay rendered need an explicit
    // update command, or the skip buttons never appear.
    if (isLateAsync && target.length > beforeCount) {
      dispatchYttvCommand({ updatePlayerOverlayCommand: { timelyActionRenderers: target } });
    }
  });
}

/**
 * Extracts and records the live Watch like count from `/next` transport controls.
 */
export function recordTransportLikeCount(r: Record<string, unknown>): void {
  const tc = getTransportControlsRenderer(r);
  if (!tc) return;

  const videoId = extractPayloadVideoId(r);
  if (!videoId) return;

  for (const key of TRANSPORT_BUTTON_LIST_KEYS) {
    const list = tc[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const lr = readRecordPath(item, 'button', 'likeButtonRenderer') ?? readRecordPath(item, 'likeButtonRenderer');
      if (!lr) continue;
      // The count field name changes with the like state; try each in turn.
      const text = readFormattedText(
        (lr.likeCountText ?? lr.likeCountWithLikeText ?? lr.likeCountWithUnlikeText) as Parameters<
          typeof readFormattedText
        >[0]
      );
      const normalized = normalizeVoteCount(text);
      if (normalized) {
        setWatchLikeCount(videoId, normalized);
        return;
      }
    }
  }
}
