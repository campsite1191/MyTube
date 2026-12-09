/**
 * Shorts shelf metadata: views & upload time on Shorts feed cards.
 *
 * Shorts shelves ship without view counts or upload dates, so this module prefetches them
 * via `reel_item_watch` (see `shorts-data.ts`) and writes the `"views • uploaded"` label
 * into each card's metadata line — first the visible row, then near-visible tiles at idle
 * time, then anything else on focus. A non-breaking-space placeholder reserves the line
 * while the fetch is in flight so the card layout doesn't jump when the label lands.
 * Cards whose payload carries no metadata line at all (homepage Shorts tiles ship
 * without one) are still prefetched: the mounted-tile DOM flush writes the label
 * into the tile directly. A DOM label whose tile isn't mounted yet is retried
 * briefly instead of being dropped, so a slow mount doesn't leave the tile blank
 * until it is focused. All fetches abort on navigation.
 */
import { scheduleIdleWork } from '../core/idle-scheduler.ts';
import { createInstaller } from '../core/installer.ts';
import { observeShortsPage, onNavigation } from '../core/lifecycle.ts';
import type { FeedItem } from '../types/innertube.ts';
import { unwrapFeedItem } from '../utils/feed-helpers.ts';
import { readFormattedText, VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { fetchShortsMetadata, inFlightShortsMeta, readYtcfgContext } from './shorts-data.ts';
import {
  abortPendingTileDomLabels,
  getTileStyleText,
  SHORT_CARD_SELECTOR,
  SHORT_META_TEXT_SELECTOR,
  updateMountedTileDom,
} from './shorts-tile-dom.ts';

const PLACEHOLDER_TEXT = '\u00A0';
const INITIAL_SHELF_PREFETCH_LIMIT = 6;
/** Additional tiles (past the first 6) prefetched at idle time, so near-visible tiles are ready before focus. */
const IDLE_SHELF_PREFETCH_LIMIT = 6;
const THUMB_VIDEO_ID_RE = /\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;

const pendingTileTextTargets = new Map<string, Set<Record<string, unknown>>>();

let activeNavigationController = new AbortController();
/**
 * Bumped by every navigation. The feed response is parsed *during* the
 * navigation that produced it, so the controller captured before the yield is
 * the one that navigation replaced; the generation tells that apart from an
 * explicit abort (uninstall or leaving Shorts), which must stop the batch.
 */
let navigationGeneration = 0;
function isShortsTileRenderer(tr: Record<string, unknown>): boolean {
  return (
    tr['style'] === 'TILE_STYLE_YTLR_SHORTS' ||
    tr['contentType'] === 'TILE_CONTENT_TYPE_SHORTS' ||
    Boolean(readRecordPath(tr, 'onSelectCommand', 'reelWatchEndpoint'))
  );
}

function isShortsLockupViewModel(lv: Record<string, unknown>): boolean {
  return (
    lv['contentType'] === 'LOCKUP_CONTENT_TYPE_SHORT' ||
    lv['contentType'] === 'LOCKUP_CONTENT_TYPE_SHORTS' ||
    Boolean(readRecordPath(lv, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand', 'reelWatchEndpoint'))
  );
}

function extractVideoIdFromUrlList(thumbnails: unknown): string | null {
  if (!Array.isArray(thumbnails)) return null;
  for (const thumb of thumbnails) {
    if (!isRecord(thumb) || typeof thumb['url'] !== 'string') continue;
    const match = thumb['url'].match(THUMB_VIDEO_ID_RE);
    if (match?.[1] && VIDEO_ID_RE.test(match[1])) return match[1];
  }
  return null;
}

/** Shared "contentId → endpoint videoId → thumbnail URL" fallback chain for Shorts card shapes. */
function pickShortsVideoId(contentId: unknown, endpointVideoId: unknown, thumbnails: unknown): string | null {
  if (typeof contentId === 'string' && VIDEO_ID_RE.test(contentId)) return contentId;
  if (typeof endpointVideoId === 'string' && VIDEO_ID_RE.test(endpointVideoId)) return endpointVideoId;
  return extractVideoIdFromUrlList(thumbnails);
}

function extractShortTileVideoId(tr: Record<string, unknown>): string | null {
  return pickShortsVideoId(
    tr['contentId'],
    readRecordPath(tr, 'onSelectCommand', 'reelWatchEndpoint')?.['videoId'],
    readRecordPath(tr, 'header', 'tileHeaderRenderer', 'thumbnail')?.['thumbnails']
  );
}

function extractShortLockupVideoId(lv: Record<string, unknown>): string | null {
  return pickShortsVideoId(
    lv['contentId'],
    readRecordPath(lv, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand', 'reelWatchEndpoint')?.[
      'videoId'
    ],
    readRecordPath(lv, 'contentImage', 'thumbnailViewModel', 'image')?.['sources']
  );
}

function extractShortsLockupViewModelVideoId(slv: Record<string, unknown>): string | null {
  // This form has no contentId to check, so the first fallback is skipped.
  const tapVideoId =
    readRecordPath(slv, 'onTap', 'innertubeCommand', 'reelWatchEndpoint')?.['videoId'] ??
    readRecordPath(slv, 'onTap', 'reelWatchEndpoint')?.['videoId'];
  return pickShortsVideoId(undefined, tapVideoId, readRecordPath(slv, 'thumbnail')?.['sources']);
}

function getFirstLineItem(line: unknown): Record<string, unknown> | null {
  const items = readRecordPath(line, 'lineRenderer')?.['items'];
  return Array.isArray(items) && isRecord(items[0]) ? items[0] : null;
}

function ensureTileMetaLine(
  tileMeta: Record<string, unknown>,
  initialText: string
): Record<string, unknown> | undefined {
  const existingLines = Array.isArray(tileMeta['lines']) ? tileMeta['lines'] : [];
  if (existingLines.length > 0) {
    const firstText = existingLines
      .map((l) => readFormattedText(readRecordPath(getFirstLineItem(l), 'lineItemRenderer', 'text')))
      .join('');
    if (firstText && firstText !== PLACEHOLDER_TEXT) return undefined;
    const textObj = readRecordPath(getFirstLineItem(existingLines[0]), 'lineItemRenderer', 'text');
    if (textObj) return textObj;
  }
  const textObj: Record<string, unknown> = { simpleText: initialText };
  tileMeta['lines'] = [{ lineRenderer: { items: [{ lineItemRenderer: { text: textObj } }] } }];
  return textObj;
}

function getFirstMetadataPartText(row: unknown): Record<string, unknown> | null {
  const parts = isRecord(row) ? row['metadataParts'] : undefined;
  return Array.isArray(parts) ? readRecordPath(parts[0], 'text') : null;
}

function ensureRecordChild(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  if (isRecord(parent[key])) return parent[key];
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

function ensureLockupMetaLine(
  lockupMeta: Record<string, unknown>,
  initialText: string
): Record<string, unknown> | undefined {
  const outerMeta = ensureRecordChild(lockupMeta, 'metadata');
  const contentMeta = ensureRecordChild(outerMeta, 'contentMetadataViewModel');
  const rows = Array.isArray(contentMeta['metadataRows']) ? contentMeta['metadataRows'] : [];
  if (rows.length > 0) {
    const firstText = rows.map((row) => readFormattedText(getFirstMetadataPartText(row) ?? undefined)).join('');
    if (firstText && firstText !== PLACEHOLDER_TEXT) return undefined;
    const textObj = getFirstMetadataPartText(rows[0]);
    if (textObj) return textObj;
  }
  const textObj: Record<string, unknown> = { content: initialText };
  contentMeta['metadataRows'] = [{ metadataParts: [{ text: textObj }] }];
  return textObj;
}

function ensureShortsLockupOverlayText(
  overlayMeta: Record<string, unknown>,
  initialText: string
): Record<string, unknown> | undefined {
  const existingText = readFormattedText(overlayMeta['secondaryText'] as string | undefined);
  if (existingText && existingText !== PLACEHOLDER_TEXT) return undefined;
  if (isRecord(overlayMeta['secondaryText'])) return overlayMeta['secondaryText'];
  const textObj: Record<string, unknown> = { content: initialText };
  overlayMeta['secondaryText'] = textObj;
  return textObj;
}

type ShortCardTarget = {
  videoId: string;
  /**
   * True when the payload carries a metadata line the label can be written
   * into. Cards without one still get fetched: the DOM flush writes the
   * label into the mounted tile (see `applyShortsFeedMetadata`).
   */
  hasPayloadMetaLine: boolean;
  ensureTextTarget: (initialText: string) => Record<string, unknown> | undefined;
};

type ShortsCardForm =
  | { kind: 'tile'; record: Record<string, unknown> }
  | { kind: 'lockup'; record: Record<string, unknown> }
  | { kind: 'shortsLockup'; record: Record<string, unknown> };

function resolveShortsCardForm(content: Record<string, unknown>): ShortsCardForm | null {
  if (isRecord(content['tileRenderer'])) return { kind: 'tile', record: content['tileRenderer'] };
  if (isRecord(content['lockupViewModel'])) return { kind: 'lockup', record: content['lockupViewModel'] };
  if (isRecord(content['shortsLockupViewModel']))
    return { kind: 'shortsLockup', record: content['shortsLockupViewModel'] };
  return null;
}

function resolveShortCardTarget(content: Record<string, unknown>): ShortCardTarget | null {
  const form = resolveShortsCardForm(content);
  if (!form) return null;
  switch (form.kind) {
    case 'tile': {
      const tr = form.record;
      if (!isShortsTileRenderer(tr)) return null;
      const videoId = extractShortTileVideoId(tr);
      if (!videoId) return null;
      const meta = readRecordPath(tr, 'metadata', 'tileMetadataRenderer');
      return {
        videoId,
        hasPayloadMetaLine: meta !== null,
        ensureTextTarget: (text) => (meta ? ensureTileMetaLine(meta, text) : undefined),
      };
    }
    case 'lockup': {
      const lv = form.record;
      if (!isShortsLockupViewModel(lv)) return null;
      const videoId = extractShortLockupVideoId(lv);
      if (!videoId) return null;
      const meta = readRecordPath(lv, 'metadata', 'lockupMetadataViewModel');
      return {
        videoId,
        hasPayloadMetaLine: meta !== null,
        ensureTextTarget: (text) => (meta ? ensureLockupMetaLine(meta, text) : undefined),
      };
    }
    case 'shortsLockup': {
      const slv = form.record;
      const videoId = extractShortsLockupViewModelVideoId(slv);
      if (!videoId) return null;
      const overlayMeta = readRecordPath(slv, 'overlayMetadata');
      return {
        videoId,
        hasPayloadMetaLine: overlayMeta !== null,
        ensureTextTarget: (text) => (overlayMeta ? ensureShortsLockupOverlayText(overlayMeta, text) : undefined),
      };
    }
  }
}

/**
 * Returns the videoId for a Shorts feed item DeArrow can apply to
 * (`tileRenderer` or `lockupViewModel` form), or null. The
 * `shortsLockupViewModel` (mobile) form is excluded: DeArrow has no
 * title/thumbnail hook for it.
 */
export function extractShortsVideoId(entry: FeedItem | null | undefined): string | null {
  const content = unwrapFeedItem(entry);
  if (!content) return null;
  const form = resolveShortsCardForm(content);
  if (!form) return null;
  switch (form.kind) {
    case 'tile': {
      const tr = form.record;
      if (!isShortsTileRenderer(tr)) return null;
      return extractShortTileVideoId(tr);
    }
    case 'lockup': {
      const lv = form.record;
      if (!isShortsLockupViewModel(lv)) return null;
      return extractShortLockupVideoId(lv);
    }
    case 'shortsLockup':
      return null;
  }
}

function setTargetText(target: Record<string, unknown>, value: string): void {
  if ('content' in target) {
    target['content'] = value;
  } else {
    target['simpleText'] = value;
  }
}

/**
 * Yields one frame + a macrotask before the first network fetch, so background lookups
 * never delay the feed cards' own paint.
 */
function yieldBeforeNetworkFetch(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function applyResolvedMetadata(videoId: string, label: string): void {
  const textTargets = pendingTileTextTargets.get(videoId);
  if (textTargets) {
    for (const target of textTargets) {
      setTargetText(target, label);
    }
    pendingTileTextTargets.delete(videoId);
  }
  updateMountedTileDom(videoId, label);
}

function fetchAndApplyMetadata(videoId: string, controller: AbortController): Promise<void> {
  return fetchShortsMetadata(videoId, controller).then((label) => {
    if (controller.signal.aborted) return;
    if (label !== null) {
      applyResolvedMetadata(videoId, label);
    } else {
      pendingTileTextTargets.delete(videoId);
    }
  });
}

/** Aborts pending Shorts metadata fetches and drops queued DOM updates (e.g. on navigation). */
export function abortPendingShortsMetadataRequests(): void {
  activeNavigationController.abort();
  activeNavigationController = new AbortController();
  inFlightShortsMeta.clear();
  pendingTileTextTargets.clear();
  abortPendingTileDomLabels();
}

/**
 * Populates views & upload time on Short shelf cards (`tileRenderer`, `lockupViewModel`, and `shortsLockupViewModel`)
 * by prefetching the first visible row in the background without flooding the TV.
 */
export async function applyShortsFeedMetadata(items: FeedItem[]): Promise<void> {
  if (!Array.isArray(items)) return;

  const controller = activeNavigationController;
  const generation = navigationGeneration;
  const toFetch = new Set<string>();
  const idleFetch = new Set<string>();
  const canFetch = Boolean(readYtcfgContext() && typeof fetch === 'function');

  for (const entry of items) {
    const content = unwrapFeedItem(entry);
    if (!content) continue;
    const cardTarget = resolveShortCardTarget(content as Record<string, unknown>);
    if (!cardTarget) continue;
    const { videoId, hasPayloadMetaLine, ensureTextTarget } = cardTarget;

    if (!canFetch) continue;
    const placeholderTarget = ensureTextTarget(PLACEHOLDER_TEXT);
    // A card whose payload line already carries real text keeps it (never
    // clobbered). But a card with NO payload metadata line at all — homepage
    // Shorts tiles ship without one — still gets fetched: the DOM flush
    // writes the label into the mounted tile, which is the only delivery
    // path for those cards. Skipping them is why the shelf showed nothing
    // until a tile was focused (the focusin path fetches from the DOM alone).
    if (!placeholderTarget && hasPayloadMetaLine) continue;

    // Queue the first 6 for the immediate batch and the next 6 for idle
    // prefetch. Tiles past 12 keep focusin-only behavior.
    if (!toFetch.has(videoId) && !idleFetch.has(videoId)) {
      if (toFetch.size < INITIAL_SHELF_PREFETCH_LIMIT) {
        toFetch.add(videoId);
      } else if (idleFetch.size < IDLE_SHELF_PREFETCH_LIMIT) {
        idleFetch.add(videoId);
      } else {
        continue;
      }
    }
    // Register the placeholder target (when the card has one) so either
    // batch can update the payload text. Already-queued ids fall through
    // and just register the target.
    if (placeholderTarget) {
      let targetSet = pendingTileTextTargets.get(videoId);
      if (!targetSet) {
        targetSet = new Set();
        pendingTileTextTargets.set(videoId, targetSet);
      }
      targetSet.add(placeholderTarget);
    }
  }

  if (toFetch.size === 0) return;

  // Yield until after the current frame paints so background lookups never delay feed card rendering.
  await yieldBeforeNetworkFetch();

  // This feed response is parsed *during* the navigation that produced it, so
  // `controller` above is the one that navigation replaced and aborted.
  // Fetching with it dropped every label this feed asked for, which is why
  // labels only appeared once a card was focused (that path always reads the
  // current controller). An abort that no navigation caused (uninstall, or
  // leaving Shorts) must still stop the batch, so the generation tells the
  // two apart before the current controller is used.
  if (controller.signal.aborted && navigationGeneration === generation) return;
  // `activeNavigationController` is always freshly created after an abort, so
  // it is never the aborted one here.
  const current = activeNavigationController;

  await Promise.all([...toFetch].map((videoId) => fetchAndApplyMetadata(videoId, current)));

  // Prefetch the near-visible tiles (7-12) at idle time, cancelled on navigation.
  if (idleFetch.size > 0) {
    scheduleIdleWork(() => {
      for (const videoId of idleFetch) {
        void fetchAndApplyMetadata(videoId, activeNavigationController);
      }
    }, current.signal);
  }
}

/**
 * Fetches metadata when scrolling/focusing off-screen Short tiles past the initial viewport batch,
 * and aborts pending Short metadata lookups on route changes.
 */
export const installShortsMetadata = createInstaller(
  () => {
    const targetDoc = document;
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target instanceof Element ? event.target.closest(SHORT_CARD_SELECTOR) : null;
      if (!target) return;
      const thumbEl = target.querySelector('ytlr-thumbnail-details') ?? target.querySelector('image');
      const bg = thumbEl ? getTileStyleText(thumbEl as HTMLElement) : '';
      const match = bg.match(THUMB_VIDEO_ID_RE);
      const videoId = match?.[1];
      if (!videoId || !VIDEO_ID_RE.test(videoId)) return;

      const lineEl = target.querySelector(SHORT_META_TEXT_SELECTOR);
      const rawLine = lineEl?.textContent ?? '';
      const isPlaceholder = rawLine === PLACEHOLDER_TEXT;
      const isEmptyShortsTile = rawLine.trim() === '' && Boolean(target.classList?.contains('ytLrTileRendererShorts'));
      // Only fetch for tiles still showing the placeholder (or nothing): a tile with a real
      // label was already enriched, and refetching on every focus would spam the API.
      if (!lineEl || (!isPlaceholder && !isEmptyShortsTile)) return;

      const controller = activeNavigationController;
      void fetchShortsMetadata(videoId, controller).then((label) => {
        if (!controller.signal.aborted && label !== null) {
          applyResolvedMetadata(videoId, label);
        }
      });
    };

    const installAbort = new AbortController();
    // A navigation still aborts in-flight lookups for the page it left (the
    // focusin fetch), but the feed response is parsed during this same
    // navigation: `navigationGeneration` lets the feed batch switch to the
    // fresh controller instead of being dropped by its own navigation. An
    // explicit abort (uninstall, leaving Shorts) does not bump it, so it
    // still stops the batch.
    const stopNavigation = onNavigation(() => {
      navigationGeneration += 1;
      abortPendingShortsMetadataRequests();
    });
    targetDoc.addEventListener('focusin', onFocusIn, { capture: true, signal: installAbort.signal });
    const unobserveShorts = observeShortsPage((active) => {
      if (active) abortPendingShortsMetadataRequests();
    });

    // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
    // so uninstall still unsubscribes from navigation, aborts the install
    // signal, and stops the Shorts observer before aborting pending requests,
    // and keeps running every teardown even if one throws.
    const stack = new DisposableStack();
    stack.defer(abortPendingShortsMetadataRequests);
    stack.defer(unobserveShorts);
    stack.defer(() => installAbort.abort());
    stack.defer(stopNavigation);

    return () => stack.dispose();
  },
  () => typeof document !== 'undefined' && typeof window !== 'undefined'
);
