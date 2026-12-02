import type { FeedItem, Thumbnail } from '../types/innertube.ts';
import { unwrapFeedItem } from '../utils/feed-helpers.ts';

const HQ_THUMBNAIL_WIDTH = 1280;
const HQ_THUMBNAIL_HEIGHT = 720;

const CUSTOM_THUMBNAIL_URL_PATTERN = /_custom_/;
const YOUTUBE_HQ720_URL_PATTERN = /\/vi\/([^/?&]+)\/hq720\.jpg/;
const DEARROW_THUMBNAIL_URL_PATTERN = /dearrow-thumb\.ajay\.app\/.*?[?&]videoID=([^&]+)/;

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

/**
 * Formats a single-URL CSS `background-image` value while preserving any leading
 * gradient overlay (avoiding multi-URL CSS layers, which Blink fetches and decodes
 * simultaneously against the 64 MB GPU ceiling).
 */
export function buildTvBackground(primaryUrl: string, existingBackgroundImage = ''): string {
  const layer = `url("${primaryUrl}")`;
  const firstUrlIndex = existingBackgroundImage.indexOf('url(');
  const gradientPrefix =
    firstUrlIndex > 0 ? existingBackgroundImage.slice(0, firstUrlIndex).replace(/[\s,]+$/, '') : '';
  return gradientPrefix ? `${gradientPrefix}, ${layer}` : layer;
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
 * Prepends the DeArrow crowd-sourced thumbnail for a feed item (with server-side
 * `redirectUrl` fallback to `hq720.jpg` or the Short's vertical thumbnail).
 * Returns the DeArrow thumbnail URL, or null when there is no replacement thumbnail.
 */
export function applyDeArrowThumbnailToItem(
  feedItem: FeedItem,
  videoId: string,
  timestamp: number | null,
  isShorts = false
): string | null {
  let resolvedThumbnailUrl: string | null = null;
  if (timestamp !== null) {
    const thumbnailHandle = getThumbnailListHandle(feedItem);
    const existingThumbnails = thumbnailHandle ? thumbnailHandle.getThumbnails() : undefined;
    const fallbackThumbnails = Array.isArray(existingThumbnails) ? existingThumbnails : [];
    const firstExisting = fallbackThumbnails[0];

    let redirectUrl: string | null = null;
    let width = DEARROW_THUMBNAIL_WIDTH;
    let height = DEARROW_THUMBNAIL_HEIGHT;
    if (isShorts) {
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
 * Applies a DeArrow thumbnail URL to an already-mounted TV thumbnail element,
 * preserving any leading CSS gradient overlay without multi-image layer decoding.
 */
export function applyDeArrowThumbnailToMountedElement(thumb: HTMLElement, thumbnailUrl: string | null): void {
  if (thumbnailUrl && thumb.style?.backgroundImage) {
    thumb.style.backgroundImage = buildTvBackground(thumbnailUrl, thumb.style.backgroundImage);
  }
}

/**
 * Resolves the next step-down thumbnail URL when an `<img>` element fails to load:
 * `DeArrow -> hq720.jpg -> hqdefault.jpg -> null`.
 */
export function resolveFallbackThumbnailUrl(failedUrl: string): string | null {
  if (!failedUrl) return null;
  const deArrowMatch = failedUrl.match(DEARROW_THUMBNAIL_URL_PATTERN);
  if (deArrowMatch?.[1]) {
    return buildHq720Url(deArrowMatch[1]);
  }
  const hq720Match = failedUrl.match(YOUTUBE_HQ720_URL_PATTERN);
  return hq720Match?.[1] ? `https://i.ytimg.com/vi/${hq720Match[1]}/hqdefault.jpg` : null;
}

const installedFallbackDocs = new WeakSet<Document>();

/**
 * Installs zero-observer capture-phase `<img>` thumbnail error recovery
 * (`DeArrow -> hq720.jpg -> hqdefault.jpg`).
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
}
