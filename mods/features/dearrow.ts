import pLimit from 'p-limit';
import { NOOP, observeShortsPage } from '../core/lifecycle.ts';
import {
  applyDeArrowThumbnailToItem,
  applyDeArrowThumbnailToMountedElement,
  extractVideoIdForThumbnail,
} from '../transforms/thumbnails.ts';
import type { FeedItem, FormattedText } from '../types/innertube.ts';
import { createLruCache, unwrapFeedItem } from '../utils/feed-helpers.ts';
import { VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { clearShortsMetadataCache, extractShortsVideoId } from './shorts-metadata.ts';
import { computeSha256HexPrefix } from './sponsorblock.ts';

const MAX_DEARROW_CONCURRENCY = 6;

interface DeArrowTitleEntry {
  title: string;
  votes: number;
  locked?: boolean;
  original?: boolean;
}

interface DeArrowThumbnailEntry {
  timestamp?: number;
  votes: number;
  locked?: boolean;
  original?: boolean;
}

export interface DeArrowBrandingResponse {
  titles?: DeArrowTitleEntry[];
  thumbnails?: DeArrowThumbnailEntry[];
}

export interface ResolvedDeArrowBranding {
  title: string | null;
  timestamp: number | null;
}

const EMPTY_RESOLVED_BRANDING: ResolvedDeArrowBranding = { title: null, timestamp: null };

const deArrowLimit = pLimit(MAX_DEARROW_CONCURRENCY);
const deArrowCache = createLruCache<string, ResolvedDeArrowBranding>();
const inFlightDeArrow = new Map<string, Promise<ResolvedDeArrowBranding | null>>();
let activeNavigationController = new AbortController();

export function selectHighestVotedEntry<T extends { votes: number; locked?: boolean }>(
  entries: readonly T[]
): T | null {
  let highestVotedEntry: T | null = null;
  for (const entry of entries) {
    if (!entry.locked && entry.votes < 0) continue;
    if (
      !highestVotedEntry ||
      (Boolean(entry.locked) && !highestVotedEntry.locked) ||
      (Boolean(entry.locked) === Boolean(highestVotedEntry.locked) && entry.votes > highestVotedEntry.votes)
    ) {
      highestVotedEntry = entry;
    }
  }
  return highestVotedEntry;
}

export function setFormattedTitle(
  titleContainer: FormattedText | undefined,
  replacementTitle: string,
  preferContentProperty = false
): void {
  if (!titleContainer) return;

  if (
    preferContentProperty &&
    ('content' in titleContainer || (!('simpleText' in titleContainer) && !Array.isArray(titleContainer.runs)))
  ) {
    titleContainer.content = replacementTitle;
  } else if ('simpleText' in titleContainer || !Array.isArray(titleContainer.runs)) {
    titleContainer.simpleText = replacementTitle;
  } else {
    titleContainer.runs = [{ text: replacementTitle }];
  }
}

function updateMountedDeArrowDom(videoId: string, title: string | null, thumbnailUrl: string | null): void {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  if (!VIDEO_ID_RE.test(videoId)) return;

  for (const thumb of document.querySelectorAll<HTMLElement>(
    `ytlr-tile-renderer ytlr-thumbnail-details[style*="/${videoId}/"], yt-lockup-view-model image[style*="/${videoId}/"]`
  )) {
    const card = thumb.closest?.('ytlr-tile-renderer, yt-lockup-view-model') ?? null;
    if (title && card) {
      const titleEl = card.querySelector<HTMLElement>(
        'ytlr-tile-metadata-renderer [idomkey="title"], ytlr-tile-metadata-renderer .ytLrTileMetadataRendererTitle, yt-lockup-metadata-view-model yt-core-attributed-string[idomkey="prqC5c"], yt-lockup-metadata-view-model [id^="yt-lockup-metadata-view-model"]'
      );
      if (titleEl && titleEl.textContent !== title) {
        titleEl.textContent = title;
      }
    }
    applyDeArrowThumbnailToMountedElement(thumb, videoId, thumbnailUrl);
  }
}

/** Distills raw DeArrow branding arrays into the winning `{ title, timestamp }` pair. */
export function resolveDeArrowBranding(branding: DeArrowBrandingResponse): ResolvedDeArrowBranding {
  let title: string | null = null;
  if (Array.isArray(branding.titles) && branding.titles.length > 0) {
    const highestVotedTitle = selectHighestVotedEntry(branding.titles);
    if (highestVotedTitle && !highestVotedTitle.original && highestVotedTitle.title) {
      title = highestVotedTitle.title;
    }
  }

  let timestamp: number | null = null;
  if (Array.isArray(branding.thumbnails) && branding.thumbnails.length > 0) {
    const highestVotedThumbnail = selectHighestVotedEntry(branding.thumbnails);
    const ts = highestVotedThumbnail && !highestVotedThumbnail.original ? highestVotedThumbnail.timestamp : undefined;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
      timestamp = ts;
    }
  }

  return title === null && timestamp === null ? EMPTY_RESOLVED_BRANDING : { title, timestamp };
}

function applyResolvedDeArrowToItem(
  entry: FeedItem,
  videoId: string,
  resolved: ResolvedDeArrowBranding,
  updateDom: boolean,
  isShorts = false
): void {
  const feedItem = unwrapFeedItem(entry);
  if (!feedItem) return;

  if (resolved.title) {
    if (feedItem.tileRenderer) {
      setFormattedTitle(feedItem.tileRenderer.metadata?.tileMetadataRenderer?.title, resolved.title);
    } else if (feedItem.lockupViewModel) {
      setFormattedTitle(feedItem.lockupViewModel.metadata?.lockupMetadataViewModel?.title, resolved.title, true);
    }
  }

  const resolvedThumbnailUrl = applyDeArrowThumbnailToItem(feedItem, videoId, resolved.timestamp, isShorts);

  if (updateDom) {
    updateMountedDeArrowDom(videoId, resolved.title, resolvedThumbnailUrl);
  }
}

export function applyDeArrowBrandingToItem(
  entry: FeedItem,
  videoId: string,
  branding: DeArrowBrandingResponse,
  updateDom = true
): void {
  const resolved = resolveDeArrowBranding(branding);
  if (resolved !== EMPTY_RESOLVED_BRANDING) {
    applyResolvedDeArrowToItem(entry, videoId, resolved, updateDom);
  }
}

/** Aborts in-flight and queued DeArrow requests (e.g. on navigation or memory pressure). */
export function abortPendingDeArrowRequests(): void {
  activeNavigationController.abort();
  activeNavigationController = new AbortController();
  inFlightDeArrow.clear();
}

/** Clears cached DeArrow branding entries under memory pressure. */
export function clearDeArrowCache(): void {
  deArrowCache.clear();
  abortPendingDeArrowRequests();
}

/**
 * Returns the cached DeArrow branding for a video, if the shelf fetch already
 * resolved it. The Shorts reel overlay reads this synchronously: if the cache
 * is cold (the shelf fetch is still in flight or was aborted on navigation),
 * the reel keeps the original title.
 */
export function getCachedDeArrowBranding(videoId: string): ResolvedDeArrowBranding | null {
  const cached = deArrowCache.get(videoId);
  return cached && cached !== EMPTY_RESOLVED_BRANDING ? cached : null;
}

/** Registers Cobalt's `h5vcc.system.onMemoryPressure` listener to evict DeArrow and Shorts caches cleanly. */
export function setupMemoryPressureListener(): void {
  const onMemoryPressure = typeof window !== 'undefined' ? window.h5vcc?.system?.onMemoryPressure : undefined;
  if (typeof onMemoryPressure?.addListener === 'function') {
    onMemoryPressure.addListener(() => {
      console.warn('Memory pressure detected, clearing caches...');
      clearDeArrowCache();
      clearShortsMetadataCache();
    });
  }
}

function fetchBrandingForVideo(videoId: string, controller: AbortController): Promise<ResolvedDeArrowBranding | null> {
  const pending = inFlightDeArrow.get(videoId);
  if (pending) return pending;

  const { signal } = controller;
  const request = deArrowLimit(async (): Promise<ResolvedDeArrowBranding | null> => {
    if (signal.aborted) return null;

    let resolved: ResolvedDeArrowBranding | null = null;
    try {
      // Privacy: fetch by the first 4 chars of the SHA-256 of the video ID
      // (GET /api/branding/:sha256HashPrefix) so the server cannot tell
      // exactly which video we want; match our videoId in the returned map.
      const hashPrefix = await computeSha256HexPrefix(videoId, 4);
      if (!signal.aborted) {
        const response = await fetch(`https://sponsor.ajay.app/api/branding/${hashPrefix}`, {
          signal,
        });
        if (!signal.aborted) {
          if (response.status === 404) {
            deArrowCache.set(videoId, EMPTY_RESOLVED_BRANDING);
            resolved = EMPTY_RESOLVED_BRANDING;
          } else if (response.ok) {
            const parsed = (await response.json()) as Record<string, DeArrowBrandingResponse> | null;
            const branding = parsed?.[videoId];
            if (!signal.aborted && branding) {
              resolved = resolveDeArrowBranding(branding);
              deArrowCache.set(videoId, resolved);
            }
          }
        }
      }
    } catch {
      // Ignore aborted navigations, transient network errors, or JSON parse errors.
    }
    if (inFlightDeArrow.get(videoId) === request) {
      inFlightDeArrow.delete(videoId);
    }
    return resolved;
  });

  inFlightDeArrow.set(videoId, request);
  return request;
}

/**
 * Fetches and applies DeArrow replacement titles and thumbnails across a batch of feed items.
 */
export async function applyDeArrowBranding(items: FeedItem[]): Promise<void> {
  if (!Array.isArray(items)) return;

  const requestController = activeNavigationController;
  const tasks: Array<{ entry: FeedItem; videoId: string; isShorts: boolean }> = [];
  for (const entry of items) {
    // Shorts are DeArrow-eligible too (titles + vertical thumbnails); they
    // just need a different videoId extraction than regular tiles.
    let videoId = extractVideoIdForThumbnail(entry);
    let isShorts = false;
    if (!videoId) {
      videoId = extractShortsVideoId(entry);
      isShorts = videoId !== null;
    }
    if (!videoId) continue;

    const cached = deArrowCache.get(videoId);
    if (cached) {
      if (cached !== EMPTY_RESOLVED_BRANDING) {
        applyResolvedDeArrowToItem(entry, videoId, cached, false, isShorts);
      }
    } else {
      tasks.push({ entry, videoId, isShorts });
    }
  }
  if (tasks.length === 0) return;

  await Promise.all(
    tasks.map((task) =>
      fetchBrandingForVideo(task.videoId, requestController).then((resolved) => {
        if (!requestController.signal.aborted && resolved && resolved !== EMPTY_RESOLVED_BRANDING) {
          applyResolvedDeArrowToItem(task.entry, task.videoId, resolved, true, task.isShorts);
        }
      })
    )
  );
}

let deArrowInstalled = false;

/**
 * Installs DeArrow lifecycle hooks: memory pressure cache eviction and aborting
 * pending requests on hash navigation or Shorts entry. The Shorts-entry abort
 * only cancels in-flight feed fetches; the reel title reads the cache the
 * shelf fetch already populated, so a warm cache still applies.
 */
export function installDeArrow(): () => void {
  if (deArrowInstalled || typeof document === 'undefined') return NOOP;
  deArrowInstalled = true;

  setupMemoryPressureListener();

  const stopShortsObserver = observeShortsPage((active) => {
    if (active) abortPendingDeArrowRequests();
  });
  const win = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
  if (win) {
    win.addEventListener('hashchange', abortPendingDeArrowRequests, false);
  }

  return () => {
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('hashchange', abortPendingDeArrowRequests, false);
    }
    stopShortsObserver();
    deArrowInstalled = false;
  };
}
