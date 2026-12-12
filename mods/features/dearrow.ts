/**
 * DeArrow (crowdsourced clickbait-free titles/thumbnails) for the TV feed and Shorts.
 *
 * Fetches replacement branding from sponsor.ajay.app by SHA-256 hash prefix (privacy:
 * the server never learns the exact videoId), applies the highest-voted non-original
 * title/thumbnail to the InnerTube payload, and patches already-mounted tiles in the DOM.
 * Feed fetches are concurrency-limited and navigation-aware; off-screen tiles defer to idle time.
 */
import pLimit from 'p-limit';
import { scheduleIdleWork } from '../core/idle-scheduler.ts';
import { createInstaller } from '../core/installer.ts';
import { observeShortsPage, onNavigation } from '../core/lifecycle.ts';
import { withRequestTimeout } from '../core/request-timeout.ts';
import {
  applyDeArrowThumbnailToItem,
  applyDeArrowThumbnailToMountedElement,
  extractVideoIdForThumbnail,
} from '../transforms/thumbnails.ts';
import type { FeedItem, FormattedText } from '../types/innertube.ts';
import { unwrapFeedItem } from '../utils/feed-helpers.ts';
import { VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord } from '../utils/type-guards.ts';
import { extractShortsVideoId } from './shorts-metadata.ts';
import { getTileStyleText } from './shorts-tile-dom.ts';
import { computeSha256HexPrefix } from './sponsorblock.ts';

/** Max concurrent branding fetches, so a feed of tiles can't flood the API. */
const MAX_DEARROW_CONCURRENCY = 6;

/**
 * How many tiles of a batch fetch branding immediately. Roughly a TV
 * viewport of tiles; the rest are deferred to idle time (see
 * applyDeArrowBrandingToItems) so the visible tiles are not queued behind
 * off-screen ones.
 */
const DEARROW_VISIBLE_BATCH = 12;

/** One DeArrow entry as returned by the branding API (titles and thumbnails share the voting shape). */
interface DeArrowVotedEntry {
  votes: number;
  locked?: boolean;
  original?: boolean;
}

interface DeArrowTitleEntry extends DeArrowVotedEntry {
  title: string;
}

interface DeArrowThumbnailEntry extends DeArrowVotedEntry {
  timestamp?: number;
}

/** Raw DeArrow branding response for one video, keyed by videoId in the API's hash-prefix map. */
export interface DeArrowBrandingResponse {
  titles?: DeArrowTitleEntry[];
  thumbnails?: DeArrowThumbnailEntry[];
}

/** The winning DeArrow title/thumbnail for a video; either field may be null when unvoted. */
interface ResolvedDeArrowBranding {
  title: string | null;
  timestamp: number | null;
}

const deArrowLimit = pLimit(MAX_DEARROW_CONCURRENCY);
const inFlightDeArrow = new Map<string, Promise<ResolvedDeArrowBranding | null>>();
let activeNavigationController = new AbortController();

/**
 * Picks the winning entry: locked entries always beat unlocked ones, then highest votes.
 * Unlocked entries with negative votes are skipped (community-rejected), but a locked
 * entry wins even with negative votes — a lock means a moderator overruled the vote.
 */
export function selectWinningBrandingEntry<T extends { votes: number; locked?: boolean }>(
  entries: readonly T[]
): T | null {
  let highestVotedEntry: T | null = null;
  for (const entry of entries) {
    // Runtime validation: addon JSON is cast, not trusted — a null entry or
    // non-finite votes must not throw or win by accident.
    if (!isRecord(entry) || typeof entry.votes !== 'number' || !Number.isFinite(entry.votes)) continue;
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

/**
 * Writes a replacement title into a FormattedText node. YouTube uses three shapes for the
 * same field across renderers (`simpleText`, `runs`, and `content` on lockup titles), so
 * the write targets whichever shape is present; `preferContentProperty` is for lockup
 * titles, whose `content` field is what the renderer actually displays.
 */
function setFormattedTitle(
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

/**
 * Applies one pending update to a single mounted thumbnail element: swaps
 * the tile's title text and its thumbnail background. The card lookup is
 * scoped to the tile, so this is cheap — the expensive part is finding the
 * tile, which the flush does once per batch (see below).
 */
function applyMountedDeArrowDomToElement(thumb: HTMLElement, title: string | null, thumbnailUrl: string | null): void {
  const card = thumb.closest?.('ytlr-tile-renderer, yt-lockup-view-model') ?? null;
  if (title && card) {
    const titleEl = card.querySelector<HTMLElement>(
      'ytlr-tile-metadata-renderer [idomkey="title"], ytlr-tile-metadata-renderer .ytLrTileMetadataRendererTitle, yt-lockup-metadata-view-model yt-core-attributed-string[idomkey="prqC5c"], yt-lockup-metadata-view-model [id^="yt-lockup-metadata-view-model"]'
    );
    if (titleEl && titleEl.textContent !== title) {
      titleEl.textContent = title;
    }
  }
  applyDeArrowThumbnailToMountedElement(thumb, thumbnailUrl);
}

interface PendingDomUpdate {
  title: string | null;
  thumbnailUrl: string | null;
}

const pendingDomUpdates = new Map<string, PendingDomUpdate>();
let domFlushScheduled = false;

function flushPendingDomUpdates(): void {
  domFlushScheduled = false;
  if (pendingDomUpdates.size === 0) return;
  const updates = [...pendingDomUpdates.entries()];
  pendingDomUpdates.clear();
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;

  // One document scan for the whole batch: a single selector matching any
  // pending videoId, instead of one full-document querySelectorAll per video
  // (up to 12 scans in one frame when a feed batch lands). Each matched tile
  // is then dispatched to its update by the videoId in its style URL — the
  // same join key the per-video selector used.
  const validUpdates = updates.filter(([videoId]) => VIDEO_ID_RE.test(videoId));
  if (validUpdates.length === 0) return;
  const selector = validUpdates
    .map(
      ([videoId]) =>
        `ytlr-tile-renderer ytlr-thumbnail-details[style*="/${videoId}/"], yt-lockup-view-model image[style*="/${videoId}/"]`
    )
    .join(', ');
  const updatesById = new Map(validUpdates);
  // VideoIds are already validated by VIDEO_ID_RE ([A-Za-z0-9_-]{11}), so they are safe to interpolate.
  const videoIdInStyle = new RegExp(`/(${validUpdates.map(([videoId]) => videoId).join('|')})/`);
  for (const thumb of document.querySelectorAll<HTMLElement>(selector)) {
    const styleText = getTileStyleText(thumb);
    const match = styleText ? videoIdInStyle.exec(styleText) : null;
    const update = match?.[1] ? updatesById.get(match[1]) : undefined;
    if (update) applyMountedDeArrowDomToElement(thumb, update.title, update.thumbnailUrl);
  }
}

function scheduleDomFlush(): void {
  if (domFlushScheduled) return;
  domFlushScheduled = true;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(flushPendingDomUpdates);
  } else {
    flushPendingDomUpdates();
  }
}

/**
 * Queues a mounted-DOM update for `videoId`; all updates queued in the same
 * tick flush together in one requestAnimationFrame, so a batch of resolved
 * branding does one DOM pass instead of one per item. The latest update for
 * a videoId wins.
 */
function updateMountedDeArrowDom(videoId: string, title: string | null, thumbnailUrl: string | null): void {
  pendingDomUpdates.set(videoId, { title, thumbnailUrl });
  scheduleDomFlush();
}

/** Distills raw DeArrow branding arrays into the winning `{ title, timestamp }` pair. */
export function resolveDeArrowBranding(branding: DeArrowBrandingResponse): ResolvedDeArrowBranding {
  let title: string | null = null;
  if (!isRecord(branding)) return { title, timestamp: null };
  const typedBranding = branding as DeArrowBrandingResponse;
  if (Array.isArray(typedBranding.titles) && typedBranding.titles.length > 0) {
    const highestVotedTitle = selectWinningBrandingEntry(typedBranding.titles);
    if (
      highestVotedTitle &&
      !highestVotedTitle.original &&
      typeof highestVotedTitle.title === 'string' &&
      highestVotedTitle.title !== ''
    ) {
      title = highestVotedTitle.title;
    }
  }

  let timestamp: number | null = null;
  if (Array.isArray(typedBranding.thumbnails) && typedBranding.thumbnails.length > 0) {
    const highestVotedThumbnail = selectWinningBrandingEntry(typedBranding.thumbnails);
    const ts = highestVotedThumbnail && !highestVotedThumbnail.original ? highestVotedThumbnail.timestamp : undefined;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
      timestamp = ts;
    }
  }

  return { title, timestamp };
}

/** True when the branding carries a replacement title or thumbnail. */
function hasResolvedBranding(resolved: ResolvedDeArrowBranding): boolean {
  return resolved.title !== null || resolved.timestamp !== null;
}

function fetchAndApplyBranding(
  entry: FeedItem,
  videoId: string,
  isShorts: boolean,
  controller: AbortController
): Promise<void> {
  return fetchBrandingForVideo(videoId, controller).then((resolved) => {
    if (!controller.signal.aborted && resolved && hasResolvedBranding(resolved)) {
      applyResolvedDeArrowToItem(entry, videoId, resolved, true, isShorts);
    }
  });
}

/**
 * Fetches and applies DeArrow replacement titles and thumbnails across a batch of feed items.
 * The first viewport of tiles fetches immediately; the rest are deferred to
 * idle time (cancelled on navigation) so they never queue behind visible tiles.
 */
export async function applyDeArrowBrandingToItems(items: FeedItem[]): Promise<void> {
  if (!Array.isArray(items)) return;

  const requestController = activeNavigationController;
  const immediate: Promise<void>[] = [];
  const deferred: Array<{ entry: FeedItem; videoId: string; isShorts: boolean }> = [];
  let index = 0;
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

    if (index < DEARROW_VISIBLE_BATCH) {
      immediate.push(fetchAndApplyBranding(entry, videoId, isShorts, requestController));
    } else {
      deferred.push({ entry, videoId, isShorts });
    }
    index++;
  }

  if (deferred.length > 0) {
    scheduleIdleWork(() => {
      for (const task of deferred) {
        void fetchAndApplyBranding(task.entry, task.videoId, task.isShorts, requestController);
      }
    }, requestController.signal);
  }

  if (immediate.length === 0) return;
  await Promise.all(immediate);
}

/** Applies resolved branding to one feed item's payload and, when asked, to its mounted tile. */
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

/**
 * Resolves `branding` and applies it to one feed item (payload + mounted DOM by default).
 * No-op when the branding resolves to nothing, so callers can pass unvoted responses blindly.
 */
export function applyDeArrowBrandingToItem(
  entry: FeedItem,
  videoId: string,
  branding: DeArrowBrandingResponse,
  updateDom = true
): void {
  const resolved = resolveDeArrowBranding(branding);
  if (hasResolvedBranding(resolved)) {
    applyResolvedDeArrowToItem(entry, videoId, resolved, updateDom);
  }
}

/** Aborts in-flight and queued DeArrow requests (e.g. on navigation). */
export function abortPendingDeArrowRequests(): void {
  activeNavigationController.abort();
  activeNavigationController = new AbortController();
  inFlightDeArrow.clear();
  pendingDomUpdates.clear();
}

/**
 * Fetches branding for one video, deduped: concurrent callers for the same videoId share
 * one in-flight request, and the entry is removed once it settles so a failed fetch can retry.
 *
 * The removal is chained onto the returned promise rather than written in a
 * `finally` inside the body: p-limit runs the body synchronously when a slot is
 * free, so an already-aborted signal finishes it before `inFlightDeArrow.set`
 * below has run. Comparing against `request` there would read a `const` still in
 * its temporal dead zone (a ReferenceError that replaces the result) and leave a
 * settled promise cached for that video for the rest of the navigation.
 */
function fetchBrandingForVideo(videoId: string, controller: AbortController): Promise<ResolvedDeArrowBranding | null> {
  const pending = inFlightDeArrow.get(videoId);
  if (pending) return pending;

  const { signal } = controller;
  const request = deArrowLimit(async (): Promise<ResolvedDeArrowBranding | null> => {
    // The success path assigns `resolved` and falls through to the shared return
    // below, so the try block always completes normally when nothing throws.
    let resolved: ResolvedDeArrowBranding | null = null;
    try {
      if (signal.aborted) return null;
      // Privacy: fetch by the first 4 chars of the SHA-256 of the video ID
      // (GET /api/branding/:sha256HashPrefix) so the server cannot tell
      // exactly which video we want; match our videoId in the returned map.
      const hashPrefix = await computeSha256HexPrefix(videoId, 4);
      if (signal.aborted) return null;
      const response = await fetch(`https://sponsor.ajay.app/api/branding/${hashPrefix}`, {
        signal: withRequestTimeout(signal),
      });
      if (signal.aborted || response.status === 404) return null;
      if (!response.ok) return null;
      const parsed = (await response.json()) as Record<string, DeArrowBrandingResponse> | null;
      const branding = parsed?.[videoId];
      resolved = branding ? resolveDeArrowBranding(branding) : null;
    } catch {
      // Ignore aborted navigations, transient network errors, or JSON parse errors.
      // `resolved` stays null, so the shared return below yields null.
    }
    return resolved;
  });

  inFlightDeArrow.set(videoId, request);
  // Deleted by identity so a navigation's `clear()` plus a fresh request for the
  // same video is never dropped by an older request settling later.
  void request.finally(() => {
    if (inFlightDeArrow.get(videoId) === request) {
      inFlightDeArrow.delete(videoId);
    }
  });
  return request;
}

/**
 * Fetches the DeArrow branding for a single video (deduped via the in-flight
 * map; no caching). Used by the Shorts reel title, which fetches on demand
 * when a reel opens instead of reading a cache.
 */
export function fetchDeArrowBranding(videoId: string): Promise<ResolvedDeArrowBranding | null> {
  return fetchBrandingForVideo(videoId, activeNavigationController);
}

/**
 * Installs DeArrow lifecycle hooks: aborting pending requests on navigation
 * (any route change, including `history.pushState`, which fires no
 * `hashchange`) or Shorts entry. The Shorts-entry abort only cancels
 * in-flight feed fetches; a reel title fetch started after the reel opens
 * uses the fresh navigation controller.
 */
export const installDeArrow = createInstaller(
  () => {
    const stopShortsObserver = observeShortsPage((active) => {
      if (active) abortPendingDeArrowRequests();
    });
    const stopNavigation = onNavigation(abortPendingDeArrowRequests);

    // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
    // so uninstall still unsubscribes from navigation before stopping the
    // Shorts observer, and keeps running every teardown even if one throws.
    const stack = new DisposableStack();
    stack.defer(stopShortsObserver);
    stack.defer(stopNavigation);

    return () => stack.dispose();
  },
  () => typeof document !== 'undefined'
);
