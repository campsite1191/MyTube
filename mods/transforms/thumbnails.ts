import { observeDom } from '../core/lifecycle.ts';
import type { FeedItem, Thumbnail } from '../types/innertube.ts';
import { unwrapFeedItem } from '../utils/feed-helpers.ts';
import { VIDEO_ID_RE } from '../utils/innertube-ast.ts';

const HQ_THUMBNAIL_WIDTH = 1280;
const HQ_THUMBNAIL_HEIGHT = 720;

const CUSTOM_THUMBNAIL_URL_PATTERN = /_custom_/;
const YOUTUBE_HQ720_URL_PATTERN = /\/vi\/([^/?&]+)\/hq720\.jpg/;
const DEARROW_THUMBNAIL_URL_PATTERN = /dearrow-thumb\.ajay\.app\/.*?[?&]videoID=([^&]+)/;
const CSS_BACKGROUND_URL_RE = /url\(["']?([^"')]+)["']?\)/;

const NON_VIDEO_TILE_CONTENT_TYPES = new Set([
  'TILE_CONTENT_TYPE_SHORTS',
  'TILE_CONTENT_TYPE_CHANNEL',
  'TILE_CONTENT_TYPE_PLAYLIST',
  'TILE_CONTENT_TYPE_VIDEO_AD',
]);

interface ThumbnailListHandle {
  getThumbnails: () => Thumbnail[] | undefined;
  setThumbnails: (thumbnails: Thumbnail[]) => void;
}

function getThumbnailListHandle(feedItem: FeedItem): ThumbnailListHandle | null {
  const thumbnailContainer = feedItem.tileRenderer?.header?.tileHeaderRenderer?.thumbnail;
  if (thumbnailContainer) {
    return {
      getThumbnails: () => thumbnailContainer.thumbnails,
      setThumbnails: (thumbnails) => {
        thumbnailContainer.thumbnails = thumbnails;
      },
    };
  }

  const imageContainer = feedItem.lockupViewModel?.contentImage?.thumbnailViewModel?.image;
  if (imageContainer) {
    return {
      getThumbnails: () => imageContainer.sources,
      setThumbnails: (thumbnails) => {
        imageContainer.sources = thumbnails;
      },
    };
  }

  return null;
}

export function buildHq720Url(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hq720.jpg?v=1`;
}

export function buildStackedTvBackground(videoId: string, primaryUrl: string, existingBackgroundImage = ''): string {
  const hq720Url = buildHq720Url(videoId);
  const hqDefaultUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const layers = YOUTUBE_HQ720_URL_PATTERN.test(primaryUrl)
    ? `url("${primaryUrl}"), url("${hqDefaultUrl}")`
    : `url("${primaryUrl}"), url("${hq720Url}"), url("${hqDefaultUrl}")`;
  const firstUrlIndex = existingBackgroundImage.indexOf('url(');
  const gradientPrefix =
    firstUrlIndex > 0 ? existingBackgroundImage.slice(0, firstUrlIndex).replace(/[\s,]+$/, '') : '';
  return gradientPrefix ? `${gradientPrefix}, ${layers}` : layers;
}

/**
 * Prepends an `hq720.jpg?v=1` thumbnail entry unless the item already has an HD or custom thumbnail.
 */
export function applyThumbnailUpgrade(thumbnails: Thumbnail[], videoId: string): Thumbnail[] {
  if (!Array.isArray(thumbnails) || !videoId) return thumbnails;

  const alreadyHighQuality = thumbnails.some(
    (thumbnail) =>
      thumbnail &&
      (thumbnail.width >= HQ_THUMBNAIL_WIDTH || CUSTOM_THUMBNAIL_URL_PATTERN.test(String(thumbnail.url || '')))
  );
  if (alreadyHighQuality) return thumbnails;

  const highQualityThumbnail: Thumbnail = {
    url: buildHq720Url(videoId),
    width: HQ_THUMBNAIL_WIDTH,
    height: HQ_THUMBNAIL_HEIGHT,
  };

  return [highQualityThumbnail, ...thumbnails];
}

export function extractVideoIdForThumbnail(entry: FeedItem | null | undefined): string | null {
  const feedItem = unwrapFeedItem(entry);
  if (!feedItem) return null;

  const lockup = feedItem.lockupViewModel;
  if (lockup) {
    if (lockup.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;
    return (
      lockup.contentId ||
      lockup.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
      null
    );
  }

  const tile = feedItem.tileRenderer;
  if (tile) {
    if (tile.style === 'TILE_STYLE_YTLR_SHORTS') return null;
    if (tile.contentType && NON_VIDEO_TILE_CONTENT_TYPES.has(tile.contentType)) return null;
    if (tile.onSelectCommand?.reelWatchEndpoint) return null;
    if (tile.style !== 'TILE_STYLE_YTLR_DEFAULT' && tile.contentType !== 'TILE_CONTENT_TYPE_VIDEO') {
      return null;
    }
    return tile.onSelectCommand?.watchEndpoint?.videoId || tile.contentId || null;
  }

  return null;
}

export function upgradeFeedItemThumbnails(entry: FeedItem | null | undefined): boolean {
  const videoId = extractVideoIdForThumbnail(entry);
  if (!videoId) return false;

  const feedItem = unwrapFeedItem(entry as FeedItem);

  const thumbnailHandle = getThumbnailListHandle(feedItem);
  if (!thumbnailHandle) return false;

  const existingThumbnails = thumbnailHandle.getThumbnails();
  if (!Array.isArray(existingThumbnails) || existingThumbnails.length === 0 || !existingThumbnails[0]?.url) {
    return false;
  }

  const upgradedThumbnails = applyThumbnailUpgrade(existingThumbnails, videoId);
  if (upgradedThumbnails === existingThumbnails) return false;

  thumbnailHandle.setThumbnails(upgradedThumbnails);
  return true;
}

/**
 * Upgrades video thumbnails in place across a batch of feed items.
 */
export function upgradeFeedThumbnails(items: FeedItem[]): void {
  if (!Array.isArray(items)) return;
  for (const entry of items) {
    upgradeFeedItemThumbnails(entry);
  }
}

const DEARROW_THUMBNAIL_WIDTH = 1280;
const DEARROW_THUMBNAIL_HEIGHT = 640;

/**
 * Prepends the DeArrow crowd-sourced thumbnail for a feed item (first step of
 * the thumbnail pipeline: DeArrow -> hq720 -> hqdefault). Returns the DeArrow
 * thumbnail URL, or null when there is no replacement thumbnail.
 * (Moved verbatim from `applyResolvedDeArrowToItem` in `features/dearrow.ts`;
 * only `resolved.timestamp` became the `timestamp` parameter.)
 */
export function applyDeArrowThumbnailToItem(
  feedItem: FeedItem,
  videoId: string,
  timestamp: number | null,
  isShorts = false
): string | null {
  let resolvedThumbnailUrl: string | null = null;
  if (timestamp !== null) {
    // time: the community-voted frame timestamp (seconds into the video) —
    // the thumbnail service renders the frame at this moment as the
    // replacement thumbnail. Only set when a thumbnail entry won the vote.
    // redirectUrl: if the thumbnail cannot be generated, the server
    // 307-redirects to this URL instead of answering 204. For regular videos
    // that is hq720; for Shorts it is the tile's own (vertical) thumbnail, so
    // a failed render still lands on a vertical image. The client-side
    // fallback (DeArrow -> hq720 -> hqdefault) still owns the last step: the
    // server only redirects once, so a missing hq720 is caught by
    // installThumbnailErrorFallback / the stacked backgrounds.
    // The DeArrow frame keeps the video's native aspect ratio (the service
    // screenshots the frame with no scaling), so for a Short it is vertical:
    // keep the tile's own vertical dimensions instead of 1280x640.
    const thumbnailHandle = getThumbnailListHandle(feedItem);
    const existingThumbnails = thumbnailHandle ? thumbnailHandle.getThumbnails() : undefined;
    const fallbackThumbnails = Array.isArray(existingThumbnails) ? existingThumbnails : [];
    const firstExisting = fallbackThumbnails[0];

    let redirectUrl: string | null = null;
    let width = DEARROW_THUMBNAIL_WIDTH;
    let height = DEARROW_THUMBNAIL_HEIGHT;
    if (isShorts) {
      // On a cache-hit re-application the first thumbnail is already the
      // DeArrow URL this function prepended; look past it to the tile's own
      // thumbnail, so the rebuilt URL matches and the idempotency guard
      // below sees the thumbnail as already applied instead of stacking a
      // duplicate entry on every pass.
      const originalThumbnail = fallbackThumbnails.find(
        (thumbnail) => typeof thumbnail?.url === 'string' && thumbnail.url.startsWith('https://i.ytimg.com/')
      );
      const existingUrl = typeof originalThumbnail?.url === 'string' ? originalThumbnail.url : '';
      if (existingUrl.startsWith('https://i.ytimg.com/')) {
        redirectUrl = existingUrl;
      }
      if (typeof firstExisting?.width === 'number' && typeof firstExisting?.height === 'number') {
        width = firstExisting.width;
        height = firstExisting.height;
      } else {
        width = 720;
        height = 1280;
      }
    } else {
      redirectUrl = buildHq720Url(videoId);
    }

    const url = redirectUrl
      ? `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${encodeURIComponent(videoId)}&time=${timestamp}&redirectUrl=${encodeURIComponent(redirectUrl)}`
      : `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${encodeURIComponent(videoId)}&time=${timestamp}`;
    resolvedThumbnailUrl = url;
    if (thumbnailHandle) {
      if (fallbackThumbnails[0]?.url !== url) {
        // getThumbnails returns the live list, so prepend into it instead of
        // allocating a new spread copy per item; only attach the list when the
        // container had no array yet (fallbackThumbnails is a fresh [] then).
        fallbackThumbnails.unshift({ url, width, height });
        if (!Array.isArray(existingThumbnails)) {
          thumbnailHandle.setThumbnails(fallbackThumbnails);
        }
      }
    }
  }
  return resolvedThumbnailUrl;
}

/**
 * Applies a DeArrow thumbnail URL to an already-mounted TV thumbnail element
 * via the stacked-background treatment (DeArrow -> hq720 -> hqdefault).
 * (Moved verbatim from `updateMountedDeArrowDom` in `features/dearrow.ts`.)
 */
export function applyDeArrowThumbnailToMountedElement(
  thumb: HTMLElement,
  videoId: string,
  thumbnailUrl: string | null
): void {
  if (thumbnailUrl && thumb.style?.backgroundImage) {
    thumb.style.backgroundImage = buildStackedTvBackground(videoId, thumbnailUrl, thumb.style.backgroundImage);
  }
}

/**
 * Resolves the next step-down thumbnail URL when an image fails to load:
 * `DeArrow -> hq720.jpg -> hqdefault.jpg -> null`.
 */
export function resolveFallbackThumbnailUrl(failedUrl: string): string | null {
  if (!failedUrl) return null;
  const deArrowMatch = failedUrl.match(DEARROW_THUMBNAIL_URL_PATTERN);
  if (deArrowMatch?.[1]) {
    // TODO: when the failed URL carries a redirectUrl, the browser may
    // already have followed it (307 -> hq720 -> 404) before the error fired,
    // but img.src still shows the original DeArrow URL, so we retry hq720
    // once before stepping down to hqdefault. Revisit whether to skip
    // straight to hqdefault here — but that would also skip hq720 when
    // DeArrow is simply down (no redirect happened), where hq720 would still
    // load fine, and the error event cannot tell the two cases apart.
    return buildHq720Url(deArrowMatch[1]);
  }
  const hq720Match = failedUrl.match(YOUTUBE_HQ720_URL_PATTERN);
  return hq720Match?.[1] ? `https://i.ytimg.com/vi/${hq720Match[1]}/hqdefault.jpg` : null;
}

const installedFallbackDocs = new WeakSet<Document>();

function upgradeSingleTvThumbnailElement(thumb: HTMLElement): void {
  const bg = thumb.style?.backgroundImage || '';
  if (!bg || bg.includes('/hqdefault.jpg')) return;
  if (!bg.includes('hq720.jpg') && !bg.includes('dearrow-thumb.ajay.app')) return;
  const primaryUrl = bg.match(CSS_BACKGROUND_URL_RE)?.[1];
  if (!primaryUrl) return;
  const videoId =
    primaryUrl.match(DEARROW_THUMBNAIL_URL_PATTERN)?.[1] ?? primaryUrl.match(YOUTUBE_HQ720_URL_PATTERN)?.[1];
  if (!videoId || !VIDEO_ID_RE.test(videoId)) return;
  thumb.style.backgroundImage = buildStackedTvBackground(videoId, primaryUrl, bg);
}

function upgradeMountedTvThumbnailFallbacks(): void {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  for (const thumb of document.querySelectorAll<HTMLElement>(
    'ytlr-thumbnail-details[style*="hq720.jpg"], ytlr-thumbnail-details[style*="dearrow-thumb.ajay.app"], image[style*="hq720.jpg"], image[style*="dearrow-thumb.ajay.app"]'
  )) {
    upgradeSingleTvThumbnailElement(thumb);
  }
}

/**
 * Installs capture-phase thumbnail error recovery (`DeArrow -> hq720.jpg -> hqdefault.jpg`)
 * and stacks CSS multi-background fallbacks on mounted TV `<ytlr-thumbnail-details>` and `<image>` elements.
 */
export function installThumbnailErrorFallback(): void {
  if (typeof document === 'undefined' || installedFallbackDocs.has(document)) return;
  installedFallbackDocs.add(document);

  document.addEventListener(
    'error',
    (event: Event) => {
      const imageElement = event.target;
      if (typeof HTMLImageElement === 'undefined' || !(imageElement instanceof HTMLImageElement)) return;

      const failedSourceUrl = imageElement.src || '';
      const fallbackUrl = resolveFallbackThumbnailUrl(failedSourceUrl);
      if (fallbackUrl && fallbackUrl !== failedSourceUrl) {
        imageElement.src = fallbackUrl;
      }
    },
    true
  );

  const startTvFallbackObserver = (): void => {
    const root = document.body ?? document.documentElement;
    if (!root) return;
    upgradeMountedTvThumbnailFallbacks();
    let scanScheduled = false;
    const scheduleFullScan = (): void => {
      if (scanScheduled) return;
      if (typeof requestAnimationFrame === 'function') {
        scanScheduled = true;
        requestAnimationFrame(() => {
          scanScheduled = false;
          upgradeMountedTvThumbnailFallbacks();
        });
      } else {
        upgradeMountedTvThumbnailFallbacks();
      }
    };
    observeDom(
      root,
      (mutations) => {
        let needsTreeScan = false;
        for (const mutation of mutations) {
          if (mutation.type === 'childList' && (mutation.addedNodes?.length ?? 0) > 0) {
            needsTreeScan = true;
          } else if (mutation.type === 'attributes') {
            const target = mutation.target as Element | null;
            const tagName = target?.tagName;
            if (tagName === 'YTLR-THUMBNAIL-DETAILS' || tagName === 'IMAGE') {
              upgradeSingleTvThumbnailElement(target as HTMLElement);
            }
          }
        }
        if (needsTreeScan) {
          scheduleFullScan();
        }
      },
      { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] }
    );
  };

  if (document.body ?? document.documentElement) {
    startTvFallbackObserver();
  } else {
    document.addEventListener('DOMContentLoaded', startTvFallbackObserver, { once: true });
  }
}
