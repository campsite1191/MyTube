/**
 * Shorts shelf metadata: views & upload time on Shorts feed cards.
 *
 * Shorts shelves ship without view counts or upload dates, so this module prefetches them
 * via `reel_item_watch` (see `shorts-data.ts`) and writes the `"views • uploaded"` label
 * into each card's metadata line — first the visible row, then near-visible tiles at idle
 * time, then anything else on focus. A non-breaking-space placeholder reserves the line
 * while the fetch is in flight so the card layout doesn't jump when the label lands.
 * All fetches abort on navigation.
 */
import { scheduleIdleWork } from '../core/idle-scheduler.ts';
import { NOOP, observeShortsPage, onNavigation } from '../core/lifecycle.ts';
import type { FeedItem } from '../types/innertube.ts';
import { unwrapFeedItem } from '../utils/feed-helpers.ts';
import { readFormattedText, VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { fetchShortsMetadata, inFlightShortsMeta, readYtcfgContext } from './shorts-data.ts';

const PLACEHOLDER_TEXT = '\u00A0';
const INITIAL_SHELF_PREFETCH_LIMIT = 6;
/** Additional tiles (past the first 6) prefetched at idle time, so near-visible tiles are ready before focus. */
const IDLE_SHELF_PREFETCH_LIMIT = 6;
const THUMB_VIDEO_ID_RE = /\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;
const SHORT_CARD_SELECTOR = 'ytlr-tile-renderer, yt-lockup-view-model, ytm-shorts-lockup-view-model';
const SHORT_META_TEXT_SELECTOR =
  'ytlr-tile-metadata-renderer ytlr-line yt-formatted-string, yt-content-metadata-view-model yt-core-attributed-string, .shortsLockupViewModelHostOutsideMetadataSubhead yt-core-attributed-string';

const pendingTileTextTargets = new Map<string, Set<Record<string, unknown>>>();

let activeNavigationController = new AbortController();
let shortsMetadataInstalled = false;

function isShortsTileRenderer(tr: Record<string, unknown>): boolean {
  return (
    tr.style === 'TILE_STYLE_YTLR_SHORTS' ||
    tr.contentType === 'TILE_CONTENT_TYPE_SHORTS' ||
    Boolean(readRecordPath(tr, 'onSelectCommand', 'reelWatchEndpoint'))
  );
}

function isShortsLockupViewModel(lv: Record<string, unknown>): boolean {
  return (
    lv.contentType === 'LOCKUP_CONTENT_TYPE_SHORT' ||
    lv.contentType === 'LOCKUP_CONTENT_TYPE_SHORTS' ||
    Boolean(readRecordPath(lv, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand', 'reelWatchEndpoint'))
  );
}

function extractVideoIdFromUrlList(thumbnails: unknown): string | null {
  if (!Array.isArray(thumbnails)) return null;
  for (const thumb of thumbnails) {
    if (!isRecord(thumb) || typeof thumb.url !== 'string') continue;
    const match = thumb.url.match(THUMB_VIDEO_ID_RE);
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
    tr.contentId,
    readRecordPath(tr, 'onSelectCommand', 'reelWatchEndpoint')?.videoId,
    readRecordPath(tr, 'header', 'tileHeaderRenderer', 'thumbnail')?.thumbnails
  );
}

function extractShortLockupVideoId(lv: Record<string, unknown>): string | null {
  return pickShortsVideoId(
    lv.contentId,
    readRecordPath(lv, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand', 'reelWatchEndpoint')?.videoId,
    readRecordPath(lv, 'contentImage', 'thumbnailViewModel', 'image')?.sources
  );
}

function extractShortsLockupViewModelVideoId(slv: Record<string, unknown>): string | null {
  // This form has no contentId to check, so the first fallback is skipped.
  const tapVideoId =
    readRecordPath(slv, 'onTap', 'innertubeCommand', 'reelWatchEndpoint')?.videoId ??
    readRecordPath(slv, 'onTap', 'reelWatchEndpoint')?.videoId;
  return pickShortsVideoId(undefined, tapVideoId, readRecordPath(slv, 'thumbnail')?.sources);
}

function getFirstLineItem(line: unknown): Record<string, unknown> | null {
  const items = readRecordPath(line, 'lineRenderer')?.items;
  return Array.isArray(items) && isRecord(items[0]) ? items[0] : null;
}

function ensureTileMetaLine(
  tileMeta: Record<string, unknown>,
  initialText: string
): Record<string, unknown> | undefined {
  const existingLines = Array.isArray(tileMeta.lines) ? tileMeta.lines : [];
  if (existingLines.length > 0) {
    const firstText = existingLines
      .map((l) => readFormattedText(readRecordPath(getFirstLineItem(l), 'lineItemRenderer', 'text')))
      .join('');
    if (firstText && firstText !== PLACEHOLDER_TEXT) return undefined;
    const textObj = readRecordPath(getFirstLineItem(existingLines[0]), 'lineItemRenderer', 'text');
    if (textObj) return textObj;
  }
  const textObj: Record<string, unknown> = { simpleText: initialText };
  tileMeta.lines = [{ lineRenderer: { items: [{ lineItemRenderer: { text: textObj } }] } }];
  return textObj;
}

function getFirstMetadataPartText(row: unknown): Record<string, unknown> | null {
  const parts = isRecord(row) ? row.metadataParts : undefined;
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
  const rows = Array.isArray(contentMeta.metadataRows) ? contentMeta.metadataRows : [];
  if (rows.length > 0) {
    const firstText = rows.map((row) => readFormattedText(getFirstMetadataPartText(row) ?? undefined)).join('');
    if (firstText && firstText !== PLACEHOLDER_TEXT) return undefined;
    const textObj = getFirstMetadataPartText(rows[0]);
    if (textObj) return textObj;
  }
  const textObj: Record<string, unknown> = { content: initialText };
  contentMeta.metadataRows = [{ metadataParts: [{ text: textObj }] }];
  return textObj;
}

function ensureShortsLockupOverlayText(
  overlayMeta: Record<string, unknown>,
  initialText: string
): Record<string, unknown> | undefined {
  const existingText = readFormattedText(overlayMeta.secondaryText as string | undefined);
  if (existingText && existingText !== PLACEHOLDER_TEXT) return undefined;
  if (isRecord(overlayMeta.secondaryText)) return overlayMeta.secondaryText;
  const textObj: Record<string, unknown> = { content: initialText };
  overlayMeta.secondaryText = textObj;
  return textObj;
}

type ShortCardTarget = {
  videoId: string;
  ensureTextTarget: (initialText: string) => Record<string, unknown> | undefined;
};

type ShortsCardForm =
  | { kind: 'tile'; record: Record<string, unknown> }
  | { kind: 'lockup'; record: Record<string, unknown> }
  | { kind: 'shortsLockup'; record: Record<string, unknown> };

function resolveShortsCardForm(content: Record<string, unknown>): ShortsCardForm | null {
  if (isRecord(content.tileRenderer)) return { kind: 'tile', record: content.tileRenderer };
  if (isRecord(content.lockupViewModel)) return { kind: 'lockup', record: content.lockupViewModel };
  if (isRecord(content.shortsLockupViewModel)) return { kind: 'shortsLockup', record: content.shortsLockupViewModel };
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
      const meta = videoId ? readRecordPath(tr, 'metadata', 'tileMetadataRenderer') : null;
      return videoId && meta ? { videoId, ensureTextTarget: (text) => ensureTileMetaLine(meta, text) } : null;
    }
    case 'lockup': {
      const lv = form.record;
      if (!isShortsLockupViewModel(lv)) return null;
      const videoId = extractShortLockupVideoId(lv);
      const meta = videoId ? readRecordPath(lv, 'metadata', 'lockupMetadataViewModel') : null;
      return videoId && meta ? { videoId, ensureTextTarget: (text) => ensureLockupMetaLine(meta, text) } : null;
    }
    case 'shortsLockup': {
      const slv = form.record;
      const videoId = extractShortsLockupViewModelVideoId(slv);
      const overlayMeta = videoId ? readRecordPath(slv, 'overlayMetadata') : null;
      return videoId && overlayMeta
        ? { videoId, ensureTextTarget: (text) => ensureShortsLockupOverlayText(overlayMeta, text) }
        : null;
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
  const record = content as unknown as Record<string, unknown>;
  const form = resolveShortsCardForm(record);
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
    target.content = value;
  } else {
    target.simpleText = value;
  }
}

/**
 * Applies one pending label to a single mounted tile element: writes the
 * label into the card's metadata line. The card lookup is scoped to the
 * tile, so this is cheap — the expensive part is finding the tile, which the
 * flush does once per batch (see below).
 */
function applyLabelToContainingTile(thumb: HTMLElement, label: string): void {
  const tile = thumb.closest?.(SHORT_CARD_SELECTOR) ?? null;
  const lineTextEl = tile?.querySelector(SHORT_META_TEXT_SELECTOR);
  if (lineTextEl && lineTextEl.textContent !== label) {
    lineTextEl.textContent = label;
  }
}

/** The style text a mounted tile element carries its videoId in: the parsed background-image first, the raw style attribute otherwise. */
function getTileStyleText(thumb: HTMLElement): string {
  return (
    thumb.style?.backgroundImage ||
    (typeof thumb.getAttribute === 'function' ? (thumb.getAttribute('style') ?? '') : '') ||
    ''
  );
}

const pendingTileDomLabels = new Map<string, string>();
let tileDomFlushScheduled = false;

function flushPendingTileDom(): void {
  tileDomFlushScheduled = false;
  if (pendingTileDomLabels.size === 0) return;
  const updates = [...pendingTileDomLabels.entries()];
  pendingTileDomLabels.clear();
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;

  // One document scan for the whole batch: a single selector matching any
  // pending videoId, instead of one full-document querySelectorAll per video
  // (up to 6 scans in one frame when a feed batch lands). Each matched tile
  // is then dispatched to its label by the videoId in its style URL — the
  // same join key the per-video selector used. VideoIds reaching this point
  // are already VIDEO_ID_RE-validated upstream, so the selector cannot break.
  const selector = updates
    .map(
      ([videoId]) =>
        `ytlr-tile-renderer ytlr-thumbnail-details[style*="/${videoId}/"], yt-lockup-view-model image[style*="/${videoId}/"], ytm-shorts-lockup-view-model image[style*="/${videoId}/"]`
    )
    .join(', ');
  const updatesById = new Map(updates);
  // VideoIds are already validated by VIDEO_ID_RE ([A-Za-z0-9_-]{11}), so they are safe to interpolate.
  const videoIdInStyle = new RegExp(`/(${updates.map(([videoId]) => videoId).join('|')})/`);
  for (const thumb of document.querySelectorAll<HTMLElement>(selector)) {
    const styleText = getTileStyleText(thumb);
    const match = styleText ? videoIdInStyle.exec(styleText) : null;
    const label = match?.[1] ? updatesById.get(match[1]) : undefined;
    if (label !== undefined) applyLabelToContainingTile(thumb, label);
  }
}

function scheduleTileDomFlush(): void {
  if (tileDomFlushScheduled) return;
  tileDomFlushScheduled = true;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(flushPendingTileDom);
  } else {
    flushPendingTileDom();
  }
}

/**
 * Queues a mounted-tile DOM update for `videoId`; all updates queued in the
 * same tick flush together in one requestAnimationFrame, so a batch of
 * resolved metadata does one DOM pass instead of one per item. The latest
 * label for a videoId wins.
 */
function updateMountedTileDom(videoId: string, label: string): void {
  pendingTileDomLabels.set(videoId, label);
  scheduleTileDomFlush();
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
  pendingTileDomLabels.clear();
}

/**
 * Populates views & upload time on Short shelf cards (`tileRenderer`, `lockupViewModel`, and `shortsLockupViewModel`)
 * by prefetching the first visible row in the background without flooding the TV.
 */
export async function applyShortsFeedMetadata(items: FeedItem[]): Promise<void> {
  if (!Array.isArray(items)) return;

  const controller = activeNavigationController;
  const toFetch = new Set<string>();
  const idleFetch = new Set<string>();
  const canFetch = Boolean(readYtcfgContext() && typeof fetch === 'function');

  for (const entry of items) {
    const content = unwrapFeedItem(entry);
    if (!content) continue;
    const cardTarget = resolveShortCardTarget(content as Record<string, unknown>);
    if (!cardTarget) continue;
    const { videoId, ensureTextTarget } = cardTarget;

    if (!canFetch) continue;
    const placeholderTarget = ensureTextTarget(PLACEHOLDER_TEXT);
    if (!placeholderTarget) continue;

    // Queue the first 6 for the immediate batch and the next 6 for idle
    // prefetch; register the placeholder target for both so either batch can
    // update the payload text. Tiles past 12 keep focusin-only behavior.
    if (!toFetch.has(videoId) && !idleFetch.has(videoId)) {
      if (toFetch.size < INITIAL_SHELF_PREFETCH_LIMIT) {
        toFetch.add(videoId);
      } else if (idleFetch.size < IDLE_SHELF_PREFETCH_LIMIT) {
        idleFetch.add(videoId);
      } else {
        continue;
      }
    }
    // Already-queued ids fall through and just register the target below.
    let targetSet = pendingTileTextTargets.get(videoId);
    if (!targetSet) {
      targetSet = new Set();
      pendingTileTextTargets.set(videoId, targetSet);
    }
    targetSet.add(placeholderTarget);
  }

  if (toFetch.size === 0) return;

  // Yield until after the current frame paints so background lookups never delay feed card rendering.
  await yieldBeforeNetworkFetch();
  if (controller.signal.aborted) return;

  await Promise.all([...toFetch].map((videoId) => fetchAndApplyMetadata(videoId, controller)));

  // Prefetch the near-visible tiles (7-12) at idle time, cancelled on navigation.
  if (idleFetch.size > 0) {
    scheduleIdleWork(() => {
      for (const videoId of idleFetch) {
        void fetchAndApplyMetadata(videoId, controller);
      }
    }, controller.signal);
  }
}

/**
 * Fetches metadata when scrolling/focusing off-screen Short tiles past the initial viewport batch,
 * and aborts pending Short metadata lookups on route changes.
 */
export function installShortsMetadata(): () => void {
  if (shortsMetadataInstalled || typeof document === 'undefined' || typeof window === 'undefined') return NOOP;
  shortsMetadataInstalled = true;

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
  const stopNavigation = onNavigation(abortPendingShortsMetadataRequests);
  targetDoc.addEventListener('focusin', onFocusIn, { capture: true, signal: installAbort.signal });
  const unobserveShorts = observeShortsPage((active) => {
    if (active) abortPendingShortsMetadataRequests();
  });

  // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
  // so uninstall still unsubscribes from navigation, aborts the install
  // signal, and stops the Shorts observer before aborting pending requests,
  // and keeps running every teardown even if one throws.
  const stack = new DisposableStack();
  stack.defer(() => {
    shortsMetadataInstalled = false;
  });
  stack.defer(abortPendingShortsMetadataRequests);
  stack.defer(unobserveShorts);
  stack.defer(() => installAbort.abort());
  stack.defer(stopNavigation);

  return () => stack.dispose();
}
