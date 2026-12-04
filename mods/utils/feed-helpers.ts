/**
 * Small pure helpers for feed items and the numbers shown with them: unwrapping
 * the `richItemRenderer` nesting YouTube TV puts around feed entries, removing
 * items from a live menu array without allocating, and shaping the minimal
 * payload the long-press menu needs. Kept free of DOM and network access so
 * they stay trivially testable.
 */
import type { FeedItem, WatchEndpoint } from '../types/innertube.ts';
import { isRecord } from './type-guards.ts';

/**
 * Unwraps `richItemRenderer.content` when present, or returns the plain item record itself.
 */
export function unwrapFeedItem(item: FeedItem): FeedItem;
export function unwrapFeedItem(item: FeedItem | null | undefined): FeedItem | null;
export function unwrapFeedItem(item: FeedItem | null | undefined): FeedItem | null {
  if (!isRecord(item)) return null;
  const content = item.richItemRenderer?.content;
  return isRecord(content) ? content : item;
}

/**
 * Removes every item matching `shouldRemove` from `items` in place (two-pointer
 * compaction) and returns the same array. In place because the array is a live
 * reference inside a popup/menu payload YouTube is about to render — replacing
 * it would leave the rendered copy untouched.
 */
export function compactInPlace<T>(items: T[], shouldRemove: (item: T) => boolean): T[] {
  if (!Array.isArray(items)) return items;

  let writeIndex = 0;
  for (let readIndex = 0; readIndex < items.length; readIndex++) {
    const item = items[readIndex] as T;
    if (shouldRemove(item)) continue;
    items[writeIndex] = item;
    writeIndex++;
  }

  items.length = writeIndex;
  return items;
}

// GO_TO_CHANNEL (requestNextAndNavigateChannel) only reads contentId and the
// watchEndpoint params, so the payload is a fresh, acyclic object.
/**
 * Builds the minimal feed-item payload handed to GO_TO_CHANNEL: just the
 * video id and the watch endpoint params, in whichever renderer shape
 * (`tileRenderer` or `lockupViewModel`) the original item used. The full item
 * is not passed along — the consumer only reads those two fields, and the
 * response object graph is large (and can be cyclic).
 */
export function buildLongPressPayload(
  item: FeedItem | null | undefined,
  videoId: string,
  watchEndpointData?: WatchEndpoint | null
): FeedItem {
  const watchEndpoint: WatchEndpoint = { params: watchEndpointData?.params };
  if (item?.tileRenderer) {
    return { tileRenderer: { contentId: videoId, onSelectCommand: { watchEndpoint } } };
  }
  return {
    lockupViewModel: {
      contentId: videoId,
      rendererContext: { commandContext: { onTap: { innertubeCommand: { watchEndpoint } } } },
    },
  };
}

const COMPACT_COUNT_FORMATTER = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

/**
 * Formats a count compactly (`1234` → `1.2K`). Non-numbers, negatives, and
 * non-finite values render as `''` so a missing count shows nothing rather
 * than `NaN` or a negative. String input is accepted because InnerTube
 * sometimes serves counts as strings.
 */
export function formatCompactCount(value: unknown): string {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return '';
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) return '';
  return COMPACT_COUNT_FORMATTER.format(Math.round(numericValue));
}
