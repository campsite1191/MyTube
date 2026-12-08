/**
 * AiSList (aisloplist.com) feed markers: the community blocklist/warnlist of
 * AI-generated YouTube channels is cached in localStorage and refreshed at
 * most once a week.
 *
 * The cache is read synchronously at document-start so the first InnerTube
 * payload can already be marked; the refresh runs after first paint and never
 * blocks feed load - the old list stays active until the new one is fully
 * parsed and swapped in. Listed items get a native "AI" (block) or "AI?"
 * (warn) badge; nothing is hidden.
 *
 * The published lists are handle-only today, so matching accepts whichever
 * identity a payload exposes: channel handle and/or `UC...` channel id.
 */
import { LIST_REQUEST_TIMEOUT_MS, withRequestTimeout } from '../core/request-timeout.ts';
import type { FeedItem } from '../types/innertube.ts';
import { isDirectMediaCard, unwrapFeedItem } from '../utils/feed-helpers.ts';
import { getLocalStorage } from '../utils/storage.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

export const AI_SLOP_BLOCKLIST_URL =
  'https://raw.githubusercontent.com/Override92/AiSList/main/AiSList/aislist_blocklist.txt';
export const AI_SLOP_WARNLIST_URL =
  'https://raw.githubusercontent.com/Override92/AiSList/main/AiSList/aislist_warnlist.txt';
export const AI_SLOP_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** localStorage keys: the two list texts as served, plus refresh metadata. */
export const AI_SLOP_STORAGE_KEYS = {
  block: 'mytube.aislist.blocklist',
  warn: 'mytube.aislist.warnlist',
  meta: 'mytube.aislist.meta',
} as const;

export type AiSlopSeverity = 'block' | 'warn';

const BADGE_LABELS: Record<AiSlopSeverity, string> = { block: 'AI', warn: 'AI?' };
const BADGE_STYLE = 'BADGE_STYLE_TYPE_SIMPLE';
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE_PATH_RE = /\/@([^/?#]+)/;
const CHANNEL_PATH_RE = /\/channel\/(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/;
const MAX_IDENTITY_DEPTH = 10;
// Only these fields carry channel identity; matching every string would
// false-positive on titles or thumbnail URLs that merely contain "/@".
const IDENTITY_STRING_KEYS = new Set(['canonicalBaseUrl', 'browseId', 'channelId', 'url']);
// Subtrees that never carry identity, skipped before their value is read:
// `badges` can be getter-backed (see the [M5] guard), thumbnails and telemetry
// are pure noise for this walk.
const IDENTITY_SKIP_KEYS = new Set(['badges', 'thumbnails', 'thumbnail', 'trackingParams', 'loggingDirectives']);

let blocklist: ReadonlySet<string> = new Set();
let warnlist: ReadonlySet<string> = new Set();

/**
 * Lowercased channel handle without the leading `@` (handles are
 * case-insensitive), or null when blank.
 */
export function normalizeChannelHandle(handle: unknown): string | null {
  if (typeof handle !== 'string') return null;
  const normalized = handle.trim().replace(/^@/, '').toLowerCase();
  return normalized || null;
}

/** A trimmed `UC...` channel id (case-sensitive), or null when it isn't one. */
export function normalizeChannelId(channelId: unknown): string | null {
  if (typeof channelId !== 'string') return null;
  const trimmed = channelId.trim();
  return CHANNEL_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Parses one AiSList text file into namespaced lookup keys (`h:` for handles,
 * `c:` for channel ids). `!` comment lines and blanks are skipped; anything
 * that is neither an `@handle` nor a `UC...` id is dropped.
 */
export function parseAiSlopList(text: string | null | undefined): ReadonlySet<string> {
  const keys = new Set<string>();
  if (typeof text !== 'string') return keys;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!')) continue;
    if (line.startsWith('@')) {
      const handle = normalizeChannelHandle(line);
      if (handle) keys.add(`h:${handle}`);
    } else {
      const channelId = normalizeChannelId(line);
      if (channelId) keys.add(`c:${channelId}`);
    }
  }
  return keys;
}

/** Channel identities found in one feed item, normalized (handles lowercase, no `@`). */
export interface ChannelIdentity {
  handles: readonly string[];
  channelIds: readonly string[];
}

const EMPTY_IDENTITY: ChannelIdentity = { handles: [], channelIds: [] };

/**
 * Collects the channel handles and ids a feed item references (channel links,
 * menu commands, browse endpoints), walking at most 10 levels deep. Non-media
 * entries (shelves, headers) return an empty identity: their children are
 * processed individually and a shelf aggregates many channels.
 */
export function extractChannelIdentity(item: FeedItem | null | undefined): ChannelIdentity {
  const target = unwrapFeedItem(item);
  if (!target || !isDirectMediaCard(target)) return EMPTY_IDENTITY;

  const handles = new Set<string>();
  const channelIds = new Set<string>();

  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > MAX_IDENTITY_DEPTH) return;
    if (Array.isArray(node)) {
      for (const element of node) visit(element, depth + 1);
      return;
    }
    for (const key of Object.keys(node)) {
      if (IDENTITY_SKIP_KEYS.has(key)) continue;
      const value: unknown = (node as Record<string, unknown>)[key];
      if (typeof value === 'string') {
        if (!IDENTITY_STRING_KEYS.has(key)) continue;
        const handle = normalizeChannelHandle(HANDLE_PATH_RE.exec(value)?.[1]);
        if (handle) handles.add(handle);
        const pathChannelId = normalizeChannelId(CHANNEL_PATH_RE.exec(value)?.[1]);
        const directChannelId = key === 'browseId' || key === 'channelId' ? normalizeChannelId(value) : null;
        const channelId = pathChannelId ?? directChannelId;
        if (channelId) channelIds.add(channelId);
      } else if (value !== null && typeof value === 'object') {
        // Only descend into containers: recursing on every primitive value
        // paid a call per number/boolean for a walk that runs on every tile.
        visit(value, depth + 1);
      }
    }
  };

  visit(target, 0);
  return { handles: [...handles], channelIds: [...channelIds] };
}

function identityMatchesList(list: ReadonlySet<string>, identity: ChannelIdentity): boolean {
  for (const handle of identity.handles) {
    if (list.has(`h:${handle}`)) return true;
  }
  for (const channelId of identity.channelIds) {
    if (list.has(`c:${channelId}`)) return true;
  }
  return false;
}

/**
 * Whether either list has entries to match against. When both are empty the
 * identity walk cannot produce a match, so callers skip it.
 */
function isAnyAiSlopListLoaded(): boolean {
  return blocklist.size > 0 || warnlist.size > 0;
}

/**
 * Severity for one channel identity: `block` when on the blocklist, `warn`
 * when only on the warnlist, null otherwise. The blocklist wins.
 */
export function getAiSlopSeverity(identity: ChannelIdentity): AiSlopSeverity | null {
  if (identityMatchesList(blocklist, identity)) return 'block';
  if (identityMatchesList(warnlist, identity)) return 'warn';
  return null;
}

function readStorageItem(key: string): string | null {
  try {
    return getLocalStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string): void {
  try {
    getLocalStorage()?.setItem(key, value);
  } catch {
    // Quota exceeded or storage unavailable: the in-memory list still works.
  }
}

/**
 * Rebuilds the in-memory lists from the localStorage cache. Runs at
 * document-start, before the first InnerTube response is transformed.
 */
export function loadAiSlopListFromCache(): void {
  blocklist = parseAiSlopList(readStorageItem(AI_SLOP_STORAGE_KEYS.block));
  warnlist = parseAiSlopList(readStorageItem(AI_SLOP_STORAGE_KEYS.warn));
}

interface AiSlopCacheMeta {
  fetchedAt: number;
  blockEtag?: string;
  warnEtag?: string;
}

function readCacheMeta(): AiSlopCacheMeta | null {
  const raw = readStorageItem(AI_SLOP_STORAGE_KEYS.meta);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed['fetchedAt'] !== 'number' || !Number.isFinite(parsed['fetchedAt'])) {
      return null;
    }
    const meta: AiSlopCacheMeta = { fetchedAt: parsed['fetchedAt'] };
    if (typeof parsed['blockEtag'] === 'string') meta.blockEtag = parsed['blockEtag'];
    if (typeof parsed['warnEtag'] === 'string') meta.warnEtag = parsed['warnEtag'];
    return meta;
  } catch {
    return null;
  }
}

interface ListFetchResult {
  /** New list text, or null when the server answered 304 (cached copy is current). */
  text: string | null;
  etag?: string;
}

async function fetchAiSlopList(url: string, etag?: string): Promise<ListFetchResult | null> {
  const headers: Record<string, string> = {};
  if (etag) headers['If-None-Match'] = etag;
  const response = await fetch(url, { headers, signal: withRequestTimeout(undefined, LIST_REQUEST_TIMEOUT_MS) });
  if (response.status === 304) return etag === undefined ? { text: null } : { text: null, etag };
  if (!response.ok) return null;
  const responseEtag = response.headers ? (response.headers.get('ETag') ?? undefined) : undefined;
  const text = await response.text();
  if (responseEtag === undefined) return { text };
  return { text, etag: responseEtag };
}

/**
 * Downloads both lists when the cache is missing or at least a week old and
 * swaps them in atomically. Failures keep the old lists and the old cache.
 * Called once at startup after first paint; never awaited by the feed path.
 */
export async function refreshAiSlopList(now = Date.now()): Promise<void> {
  if (typeof fetch !== 'function') return;

  const meta = readCacheMeta();
  const cacheIsFresh = meta !== null && now >= meta.fetchedAt && now - meta.fetchedAt < AI_SLOP_REFRESH_INTERVAL_MS;
  if (cacheIsFresh) return;

  const [blockResult, warnResult] = await Promise.allSettled([
    fetchAiSlopList(AI_SLOP_BLOCKLIST_URL, meta?.blockEtag),
    fetchAiSlopList(AI_SLOP_WARNLIST_URL, meta?.warnEtag),
  ]);

  const block = blockResult.status === 'fulfilled' ? blockResult.value : null;
  const warn = warnResult.status === 'fulfilled' ? warnResult.value : null;

  if (block && block.text !== null) {
    blocklist = parseAiSlopList(block.text);
    writeStorageItem(AI_SLOP_STORAGE_KEYS.block, block.text);
  }
  if (warn && warn.text !== null) {
    warnlist = parseAiSlopList(warn.text);
    writeStorageItem(AI_SLOP_STORAGE_KEYS.warn, warn.text);
  }

  // A list that answered (200 or 304) keeps its ETag for the next check;
  // a failed one falls back to the previously cached ETag.
  const nextMeta: AiSlopCacheMeta = { fetchedAt: now };
  const blockEtag = block?.etag ?? meta?.blockEtag;
  if (blockEtag) nextMeta.blockEtag = blockEtag;
  const warnEtag = warn?.etag ?? meta?.warnEtag;
  if (warnEtag) nextMeta.warnEtag = warnEtag;

  // The timestamp only moves when both lists answered: a partial failure
  // then retries on the next startup instead of waiting another week.
  if (!block || !warn) return;
  writeStorageItem(AI_SLOP_STORAGE_KEYS.meta, JSON.stringify(nextMeta));
}

/** Items already badged, so a re-processed object never gets duplicate badges. */
const markedItems = new WeakMap<object, AiSlopSeverity>();

function appendTileOverlayBadge(tile: Record<string, unknown>, label: string): boolean {
  const header = readRecordPath(tile, 'header', 'tileHeaderRenderer');
  const overlays = isRecord(header) ? header['thumbnailOverlays'] : undefined;
  if (!Array.isArray(overlays)) return false;
  overlays.push({
    thumbnailOverlayBadgeRenderer: { badge: { metadataBadgeRenderer: { style: BADGE_STYLE, label } } },
  });
  return true;
}

function appendTileMetadataBadge(tile: Record<string, unknown>, label: string): boolean {
  const meta = readRecordPath(tile, 'metadata', 'tileMetadataRenderer');
  const lines = isRecord(meta) ? meta['lines'] : undefined;
  if (!Array.isArray(lines)) return false;
  for (const line of lines) {
    const lineItems = readRecordPath(line, 'lineRenderer')?.['items'];
    if (!Array.isArray(lineItems)) continue;
    lineItems.push({ badgeRenderer: { badgeStyle: BADGE_STYLE, label } });
    return true;
  }
  return false;
}

function appendLockupOverlayBadge(lockup: Record<string, unknown>, label: string): boolean {
  const thumbnail = readRecordPath(lockup, 'contentImage', 'thumbnailViewModel');
  const overlays = isRecord(thumbnail) ? thumbnail['overlays'] : undefined;
  if (!Array.isArray(overlays)) return false;
  overlays.push({
    thumbnailOverlayBadgeView: { thumbnailBadges: [{ text: label, badgeStyle: BADGE_STYLE }] },
  });
  return true;
}

/**
 * Badges one feed item when its channel is listed. Returns the severity the
 * item is marked with, or null when it is unlisted or has no badge slot.
 */
export function applyAiSlopBadge(item: FeedItem | null | undefined): AiSlopSeverity | null {
  const target = unwrapFeedItem(item);
  if (!target) return null;

  const previous = markedItems.get(target);
  if (previous) return previous;
  // With no list loaded (first run before the cache is filled, or both
  // downloads failed) no identity can match, so skip the walk entirely.
  if (!isAnyAiSlopListLoaded()) return null;

  const severity = getAiSlopSeverity(extractChannelIdentity(target));
  if (!severity) return null;

  const label = BADGE_LABELS[severity];
  const tile = isRecord(target['tileRenderer']) ? target['tileRenderer'] : null;
  const lockup = isRecord(target['lockupViewModel']) ? target['lockupViewModel'] : null;
  let injected = false;
  if (tile) {
    injected = appendTileOverlayBadge(tile, label) || appendTileMetadataBadge(tile, label);
  } else if (lockup) {
    injected = appendLockupOverlayBadge(lockup, label);
  }

  if (!injected) return null;
  markedItems.set(target, severity);
  return severity;
}

/** Badges every listed item in a feed batch (called from the response transform). */
export function applyAiSlopBadgesToItems(items: FeedItem[]): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    applyAiSlopBadge(item);
  }
}
