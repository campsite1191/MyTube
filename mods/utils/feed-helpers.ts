/**
 * Small pure helpers for feed items and the numbers shown with them: unwrapping
 * the `richItemRenderer` nesting YouTube TV puts around feed entries, removing
 * items from a live menu array without allocating, and shaping the minimal
 * payload the long-press menu needs. Kept free of DOM and network access so
 * they stay trivially testable.
 */
import type { FeedItem, LockupViewModel, TileRenderer, WatchEndpoint } from '../types/innertube.ts';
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
 * Which renderer a feed item carries, as a discriminated union so consumers can
 * switch once instead of re-testing three optional fields. The precedence is
 * the one the call sites already used: `tileRenderer`, then `lockupViewModel`,
 * then `shortsLockupViewModel`; anything else is `other`.
 *
 * This answers "which renderer is here", not "is this a container" — a shelf
 * that also carries a tile is still reported as `tile`. Use
 * {@link isDirectMediaCard} when the container distinction is what matters.
 */
export type FeedItemShape =
  | { kind: 'tile'; renderer: TileRenderer }
  | { kind: 'lockup'; renderer: LockupViewModel }
  | { kind: 'shortsLockup'; renderer: Record<string, unknown> }
  | { kind: 'other' };

/**
 * Classifies a feed item by the renderer it carries, unwrapping
 * `richItemRenderer` first.
 *
 * @param item - The feed entry, wrapped or bare.
 * @returns The shape union; `other` when no media renderer is present.
 */
export function classifyFeedItem(item: FeedItem | null | undefined): FeedItemShape {
  const target = unwrapFeedItem(item);
  if (!isRecord(target)) return { kind: 'other' };
  if (target.tileRenderer) return { kind: 'tile', renderer: target.tileRenderer };
  if (target.lockupViewModel) return { kind: 'lockup', renderer: target.lockupViewModel };
  const shortsLockup = target.shortsLockupViewModel;
  if (isRecord(shortsLockup)) return { kind: 'shortsLockup', renderer: shortsLockup };
  return { kind: 'other' };
}

/**
 * True when a feed node is a single media card rather than a shelf, section,
 * or header that happens to contain one. Filters and enrichments use this to
 * avoid treating a container as the video/channel it wraps.
 */
export function isDirectMediaCard(node: Record<string, unknown>): boolean {
  const hasMediaRenderer = Boolean(node['tileRenderer'] || node['lockupViewModel'] || node['shortsLockupViewModel']);
  if (!hasMediaRenderer) return false;
  return (
    !node['shelfRenderer'] &&
    !node['richSectionRenderer'] &&
    !node['itemSectionRenderer'] &&
    !node['shelfHeaderRenderer'] &&
    !node['sectionHeaderViewModel'] &&
    !node['gridRenderer'] &&
    !node['horizontalListRenderer']
  );
}

/**
 * Removes every item matching `shouldRemove` from `items` in place (two-pointer
 * compaction) and returns the same array. In place because the array is a live
 * reference inside a popup/menu payload YouTube is about to render — replacing
 * it would leave the rendered copy untouched.
 */
export function compactInPlace<T>(items: T[], shouldRemove: (item: T) => boolean): T[] {
  if (!Array.isArray(items)) return items;

  const original = items.slice();
  let writeIndex = 0;
  try {
    for (let readIndex = 0; readIndex < items.length; readIndex++) {
      const item = items[readIndex] as T;
      if (shouldRemove(item)) continue;
      items[writeIndex] = item;
      writeIndex++;
    }
  } catch (error) {
    // A throwing predicate must not leave a half-compacted list behind.
    console.error('[FeedHelpers] compactInPlace predicate failed:', error);
    items.splice(0, items.length, ...original);
    return items;
  }

  items.length = writeIndex;
  return items;
}

/**
 * Builds the minimal feed-item payload handed to GO_TO_CHANNEL: just the
 * video id and the watch endpoint params, in whichever renderer shape
 * (`tileRenderer` or `lockupViewModel`) the original item used. The full item
 * is not passed along — the consumer only reads those two fields, and the
 * response object graph is large (and can be cyclic). The payload is a fresh,
 * acyclic object.
 */
export function buildLongPressPayload(
  item: FeedItem | null | undefined,
  videoId: string,
  watchEndpointData?: WatchEndpoint | null
): FeedItem {
  const watchEndpoint: WatchEndpoint =
    watchEndpointData?.params === undefined ? {} : { params: watchEndpointData.params };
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
  if (typeof value !== 'number' && typeof value !== 'string') return '';
  if (typeof value === 'string' && value.trim() === '') return '';
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) return '';
  return COMPACT_COUNT_FORMATTER.format(Math.round(numericValue));
}
