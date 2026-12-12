/**
 * Mounted-tile DOM writes for Shorts shelf metadata.
 *
 * The payload transform (`shorts-metadata.ts`) resolves the `"views • uploaded"`
 * label per Short, but already-mounted tiles only show it when the label is
 * written into their DOM metadata line. This module owns that write: one
 * document scan per batch (a single combined selector matching any pending
 * videoId), dispatching each matched tile to its label by the videoId in its
 * thumbnail style URL. A label whose tile isn't mounted yet (or whose
 * thumbnail style isn't set) is retried briefly instead of being dropped —
 * dropping it left shelf tiles blank until they were focused. All pending
 * labels are dropped on navigation (see `abortPendingTileDomLabels`).
 */

import { VIDEO_ID_RE } from '../utils/innertube-ast.ts';

/** Card elements a Shorts shelf tile can be: tile, lockup, or mobile lockup. */
export const SHORT_CARD_SELECTOR = 'ytlr-tile-renderer, yt-lockup-view-model, ytm-shorts-lockup-view-model';

/** The metadata-line text element inside a mounted Shorts card. */
export const SHORT_META_TEXT_SELECTOR =
  'ytlr-tile-metadata-renderer ytlr-line yt-formatted-string, yt-content-metadata-view-model yt-core-attributed-string, .shortsLockupViewModelHostOutsideMetadataSubhead yt-core-attributed-string';

/**
 * Applies one pending label to a single mounted tile element: writes the
 * label into the card's metadata line. The card lookup is scoped to the
 * tile, so this is cheap — the expensive part is finding the tile, which the
 * flush does once per batch (see below). Returns true when the label is now
 * showing (or already was); false when the tile or its metadata line
 * couldn't be found, so the flush can retry once the tile mounts.
 */
function applyLabelToContainingTile(thumb: HTMLElement, label: string): boolean {
  const tile = thumb.closest?.(SHORT_CARD_SELECTOR) ?? null;
  const lineTextEl = tile?.querySelector(SHORT_META_TEXT_SELECTOR);
  if (!lineTextEl) return false;
  if (lineTextEl.textContent !== label) {
    lineTextEl.textContent = label;
  }
  return true;
}

/** The style text a mounted tile element carries its videoId in: the parsed background-image first, the raw style attribute otherwise. */
export function getTileStyleText(thumb: HTMLElement): string {
  return (
    thumb.style?.backgroundImage ||
    (typeof thumb.getAttribute === 'function' ? (thumb.getAttribute('style') ?? '') : '') ||
    ''
  );
}

const pendingTileDomLabels = new Map<string, string>();
/**
 * Two independent "a flush is coming" flags. A prompt flush (requestAnimationFrame,
 * or synchronous when rAF is absent) and a retry timer are scheduled separately
 * on purpose: a pending retry timer must NOT block a prompt flush for labels
 * that just arrived — otherwise a focusin label would wait up to the retry
 * interval behind an unrelated tile's retry. Either trigger runs the same
 * flush, which picks up everything pending at the time.
 */
let tileDomFlushScheduled = false;
let tileDomRetryScheduled = false;
/**
 * Bounded retries for DOM labels whose tile wasn't mounted yet when the
 * first flush ran: 4 attempts ~250 ms apart cover late mounts without
 * spinning forever. Without this, a label that misses its tile is silently
 * dropped and only reappears on focus.
 */
const TILE_DOM_FLUSH_MAX_ATTEMPTS = 4;
const TILE_DOM_FLUSH_RETRY_MS = 250;
/**
 * Cap on retained pending labels: beyond this, the oldest entries are
 * evicted automatically on insert. A tile whose label was evicted simply
 * reloads it on focus (the focusin fetch in shorts-metadata re-queues).
 */
const MAX_PENDING_TILE_DOM_LABELS = 64;
let tileDomFlushAttempts = 0;
let tileStyleObserver: MutationObserver | null = null;

/**
 * Watches thumbnail style changes once, so a label whose tile mounts (or whose
 * thumbnail loads) after the first flush still lands. The home Shorts shelf loads
 * its thumbnails when it scrolls into view, past the 1 s retry budget, which is
 * why its cards stayed blank until a tile was focused.
 */
function disconnectTileStyleObserver(): void {
  tileStyleObserver?.disconnect();
  tileStyleObserver = null;
}

function observeTileStyles(): void {
  if (tileStyleObserver || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
  const root = document.documentElement ?? document.body;
  if (!root) return;
  tileStyleObserver = new MutationObserver((records) => {
    if (pendingTileDomLabels.size === 0) return;
    // Only style changes belonging to a pending tile may schedule a flush:
    // unrelated style churn elsewhere on the page must not trigger a
    // full-document scan per frame while misses are retained.
    const pendingIds = [...pendingTileDomLabels.keys()];
    const relevant = records.some((record) => {
      const styleText = getTileStyleText(record.target as HTMLElement);
      return styleText !== '' && pendingIds.some((videoId) => styleText.includes(`/${videoId}/`));
    });
    if (relevant) scheduleTileDomFlush();
  });
  tileStyleObserver.observe(root, { attributes: true, attributeFilter: ['style'], subtree: true });
}

function flushPendingTileDom(fromRetryTimer = false): void {
  tileDomFlushScheduled = false;
  // Only a retry-timer firing clears the retry flag: a prompt flush running
  // while a retry timer is still pending must not make the timer look
  // unscheduled, or the next miss would schedule a second timer.
  if (fromRetryTimer) tileDomRetryScheduled = false;
  if (pendingTileDomLabels.size === 0) {
    tileDomFlushAttempts = 0;
    disconnectTileStyleObserver();
    return;
  }
  // Validate at the flush site (as dearrow does): an id that survived to
  // here unvalidated would also break out of the combined selector below.
  const updates = [...pendingTileDomLabels.entries()].filter(([videoId]) => VIDEO_ID_RE.test(videoId));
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
  const applied = new Set<string>();
  for (const thumb of document.querySelectorAll<HTMLElement>(selector)) {
    const styleText = getTileStyleText(thumb);
    const videoId = styleText ? videoIdInStyle.exec(styleText)?.[1] : undefined;
    if (!videoId) continue;
    // The selector only matches pending videoIds (the regex is built from
    // them), so the label is always present here.
    const label = updatesById.get(videoId) as string;
    if (applyLabelToContainingTile(thumb, label)) {
      applied.add(videoId);
    }
  }
  // Labels whose tile still isn't there (not mounted yet, or its thumbnail
  // style not set) are kept for a bounded retry instead of being dropped:
  // dropping them is what left shelf tiles blank until they were focused.
  // Retries stop at navigation — abort clears the pending map, so a stale
  // timer finds nothing to do.
  const missed = updates.filter(([videoId]) => !applied.has(videoId));
  if (missed.length === 0) {
    tileDomFlushAttempts = 0;
    disconnectTileStyleObserver();
    return;
  }
  // Every missed label stays queued: a tile whose thumbnail loads later — the
  // home Shorts shelf loads them when it scrolls into view — still lands its
  // label through the style observer, after the retry budget runs out.
  for (const [videoId, label] of missed) pendingTileDomLabels.set(videoId, label);
  if (tileDomFlushAttempts < TILE_DOM_FLUSH_MAX_ATTEMPTS) {
    tileDomFlushAttempts += 1;
    scheduleTileDomFlushDelayed();
    return;
  }
  // Out of retries: a style change (or focus) flushes the label instead.
  tileDomFlushAttempts = 0;
}

function scheduleTileDomFlush(): void {
  if (tileDomFlushScheduled) return;
  tileDomFlushScheduled = true;
  if (typeof requestAnimationFrame === 'function') {
    // Wrapped: rAF would otherwise pass its timestamp as the fromRetryTimer flag.
    requestAnimationFrame(() => flushPendingTileDom(false));
  } else {
    flushPendingTileDom(false);
  }
}

/**
 * Schedules the next retry pass. Guarded so at most one retry timer is ever
 * pending: a prompt flush that misses while a timer is already pending rides
 * that timer instead of scheduling a second one.
 */
function scheduleTileDomFlushDelayed(): void {
  if (tileDomRetryScheduled) return;
  tileDomRetryScheduled = true;
  setTimeout(() => flushPendingTileDom(true), TILE_DOM_FLUSH_RETRY_MS);
}

/**
 * Queues a mounted-tile DOM update for `videoId`; all updates queued in the
 * same tick flush together in one requestAnimationFrame, so a batch of
 * resolved metadata does one DOM pass instead of one per item. The latest
 * label for a videoId wins.
 */
export function updateMountedTileDom(videoId: string, label: string): void {
  // Refresh recency for an already-pending id, then evict oldest
  // automatically while over the cap.
  pendingTileDomLabels.delete(videoId);
  pendingTileDomLabels.set(videoId, label);
  while (pendingTileDomLabels.size > MAX_PENDING_TILE_DOM_LABELS) {
    pendingTileDomLabels.delete(pendingTileDomLabels.keys().next().value as string);
  }
  observeTileStyles();
  scheduleTileDomFlush();
}

/**
 * Drops all pending DOM label writes and resets flush state (e.g. on
 * navigation). A retry timer left over from before the abort finds an empty
 * map and does nothing. Must run on every abort: without it a stale
 * scheduled flag would swallow all later flushes (and a stale retry flag
 * would swallow all later retries).
 */
export function abortPendingTileDomLabels(): void {
  pendingTileDomLabels.clear();
  tileDomFlushScheduled = false;
  tileDomRetryScheduled = false;
  tileDomFlushAttempts = 0;
  disconnectTileStyleObserver();
}
