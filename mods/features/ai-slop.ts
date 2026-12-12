/**
 * AiSList (aisloplist.com) feed markers: the community blocklist/warnlist of
 * AI-generated YouTube channels, downloaded at every app start and kept in
 * RAM only.
 *
 * The published lists change constantly, so a persisted copy would be stale by
 * the time it is read - and the parsed sets are the expensive part (the
 * blocklist is 1.2 MB of text, ~6 MB of heap once parsed), so nothing is worth
 * keeping on disk. The download starts at document-start and never blocks feed
 * load: the previous sets stay active until the new ones are fully parsed and
 * swapped in atomically. Listed items get a native "AI" (block) or "AI?" (warn)
 * badge; nothing is hidden.
 *
 * The published lists are handle-only today, so matching accepts whichever
 * identity a payload exposes: channel handle and/or `UC...` channel id. A
 * channel id seen next to its own handle is remembered, because YouTube TV's
 * home tiles carry only the id while the watch page's related shelf carries
 * both: the pair is learned there and the home feed matches through it.
 *
 * Tiles carrying neither id nor handle (captured home tiles expose no channel
 * identity at all) are resolved lazily: the first sighting queues one
 * metadata fetch per video (`/youtubei/v1/player`), whose severity is cached
 * by video id, so later sightings of that video badge synchronously
 * in-payload. The player payload exposes only the channel id (no handle), so
 * fetched resolution matches id listings and pairs learned elsewhere;
 * negative results are cached as attempted, so an unlisted channel costs
 * one fetch per video, not one per sighting.
 */
import pLimit from 'p-limit';

import { onNavigation } from '../core/lifecycle.ts';
import { LIST_REQUEST_TIMEOUT_MS, withRequestTimeout } from '../core/request-timeout.ts';
import type { FeedItem } from '../types/innertube.ts';
import { isDirectMediaCard, unwrapFeedItem } from '../utils/feed-helpers.ts';
import { VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { readYtcfgContext } from './shorts-data.ts';

// Fetched via the jsDelivr GitHub mirror rather than raw.githubusercontent.com:
// identical content, but jsDelivr chains to the long-standing USERTrust root
// while GitHub's chain goes through ISRG Root YR, which older Android cert
// stores may not carry (observed as -202 handshake failures on the TV).
export const AI_SLOP_BLOCKLIST_URL =
  'https://cdn.jsdelivr.net/gh/Override92/AiSList@main/AiSList/aislist_blocklist.txt';
export const AI_SLOP_WARNLIST_URL = 'https://cdn.jsdelivr.net/gh/Override92/AiSList@main/AiSList/aislist_warnlist.txt';
export type AiSlopSeverity = 'block' | 'warn';

const BADGE_LABELS: Record<AiSlopSeverity, string> = { block: 'AI', warn: 'AI?' };
const BADGE_STYLE = 'BADGE_STYLE_TYPE_SIMPLE';
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE_PATH_RE = /\/@([^/?#]+)/;
const HANDLE_TEXT_RE = /^@([A-Za-z0-9_.-]+)$/;
const CHANNEL_PATH_RE = /\/channel\/(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/;
// 14, not 10: a TV lockup's channel endpoint sits ~11 levels deep
// (metadata → lockupMetadataViewModel → metadata → contentMetadataViewModel
// → metadataRows → metadataParts → part → navigationEndpoint →
// browseEndpoint), and identity came back empty at 10 on-device.
const MAX_IDENTITY_DEPTH = 14;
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
 * Channel id (`UC...`) to handle, learned from payloads carrying both. The
 * lists are handle-only and a home tile has no handle anywhere, so this map
 * is what lets a home tile match at all. It grows with the channels the page
 * has already shown — a session's feeds, not time — at ~70 bytes a pair, and
 * is cleared wholesale once it reaches the cap below so a long-lived TV
 * session cannot grow it without bound.
 */
const channelHandleById = new Map<string, string>();

const MAX_LEARNED_CHANNEL_HANDLES = 1024;

/** Records one id/handle pair, skipping a rewrite of the pair already known. */
function rememberChannelHandle(channelId: string, handle: string): void {
  if (channelHandleById.get(channelId) === handle) return;
  // Dropping the whole cache on overflow only loses learned matches until
  // related shelves re-teach them.
  if (channelHandleById.size >= MAX_LEARNED_CHANNEL_HANDLES) channelHandleById.clear();
  channelHandleById.set(channelId, handle);
}

/**
 * Collects the channel handles and ids a feed item references (channel links,
 * menu commands, browse endpoints), walking at most MAX_IDENTITY_DEPTH levels
 * deep. Non-media entries (shelves, headers) collect no identity: their
 * children are processed individually and a shelf aggregates many channels.
 *
 * Also records each id seen next to its own handle (`channelHandleById`), so a
 * later item carrying only the id — what the home feed sends — can match.
 * Channel lockups additionally pair their browse id with the "@handle" text
 * run (TV payloads keep those in separate nodes).
 */
export function extractChannelIdentity(item: FeedItem | null | undefined): ChannelIdentity {
  const target = unwrapFeedItem(item);
  if (!target) return EMPTY_IDENTITY;
  // Non-media items (channel lockups, shelves) collect no identity for
  // matching — a shelf aggregates many channels — but they still TEACH the
  // id↔handle map below: a channel lockup is often the only payload carrying
  // both, and its video tiles (same response, processed after it) may carry
  // only the channel id.
  const isMediaCard = isDirectMediaCard(target);
  // Channel lockups teach the id↔handle pair even when the two never share a
  // node: TV payloads put the browse id in the tap endpoint and the
  // "@handle" as a plain metadata text run elsewhere in the lockup.
  const lockupRecord = isRecord(target['lockupViewModel']) ? target['lockupViewModel'] : null;
  const isChannelLockup =
    typeof lockupRecord?.['contentType'] === 'string' && lockupRecord['contentType'].includes('CHANNEL');
  let pairChannelId: string | null = null;
  let pairHandle: string | null = null;

  const handles = new Set<string>();
  const channelIds = new Set<string>();

  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > MAX_IDENTITY_DEPTH) return;
    if (Array.isArray(node)) {
      for (const element of node) visit(element, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const ownChannelId = normalizeChannelId(record['browseId']);
    if (ownChannelId) {
      if (isChannelLockup && !pairChannelId) pairChannelId = ownChannelId;
      const ownHandle = normalizeChannelHandle(HANDLE_PATH_RE.exec(String(record['canonicalBaseUrl'] ?? ''))?.[1]);
      if (ownHandle) rememberChannelHandle(ownChannelId, ownHandle);
    }
    for (const key of Object.keys(node)) {
      if (IDENTITY_SKIP_KEYS.has(key)) continue;
      const value: unknown = (node as Record<string, unknown>)[key];
      if (typeof value === 'string') {
        if (isChannelLockup && !pairHandle && (key === 'simpleText' || key === 'content' || key === 'text')) {
          const textHandle = normalizeChannelHandle(HANDLE_TEXT_RE.exec(value)?.[1]);
          if (textHandle) pairHandle = textHandle;
        }
        if (!isMediaCard || !IDENTITY_STRING_KEYS.has(key)) continue;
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
  if (pairChannelId && pairHandle) rememberChannelHandle(pairChannelId, pairHandle);
  return { handles: [...handles], channelIds: [...channelIds] };
}

function identityMatchesList(list: ReadonlySet<string>, identity: ChannelIdentity): boolean {
  for (const handle of identity.handles) {
    if (list.has(`h:${handle}`)) return true;
  }
  for (const channelId of identity.channelIds) {
    if (list.has(`c:${channelId}`)) return true;
    const learned = channelHandleById.get(channelId);
    if (learned && list.has(`h:${learned}`)) return true;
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

async function fetchAiSlopList(url: string): Promise<string | null> {
  const response = await fetch(url, { signal: withRequestTimeout(undefined, LIST_REQUEST_TIMEOUT_MS) });
  if (!response.ok) return null;
  return response.text();
}

let refreshInFlight = false;
let listRetryUnsub: (() => void) | null = null;

/**
 * Downloads both lists and swaps them in atomically. A list that fails keeps
 * whatever is already in memory, so a bad network never empties a working
 * list. Called once at startup, from the document-start phase; the feed path
 * never awaits it. While nothing has ever loaded (offline or certificate
 * failure at launch), each navigation retries the download until a list
 * lands, instead of leaving badges silently absent for the whole session.
 * Concurrent calls share the one in-flight download.
 */
export async function refreshAiSlopList(): Promise<void> {
  if (typeof fetch !== 'function' || refreshInFlight) return;
  refreshInFlight = true;
  try {
    const [block, warn] = await Promise.allSettled([
      fetchAiSlopList(AI_SLOP_BLOCKLIST_URL),
      fetchAiSlopList(AI_SLOP_WARNLIST_URL),
    ]);

    const blockText = block.status === 'fulfilled' ? block.value : null;
    const warnText = warn.status === 'fulfilled' ? warn.value : null;
    if (blockText !== null) {
      const parsed = parseAiSlopList(blockText);
      // A 200 body that parses to nothing (an error page) is not a list: keep
      // the one already in memory instead of replacing it with nothing.
      if (parsed.size > 0) blocklist = parsed;
    }
    if (warnText !== null) {
      const parsed = parseAiSlopList(warnText);
      if (parsed.size > 0) warnlist = parsed;
    }
  } finally {
    refreshInFlight = false;
  }

  if (isAnyAiSlopListLoaded()) {
    listRetryUnsub?.();
    listRetryUnsub = null;
  } else if (!listRetryUnsub && typeof window !== 'undefined') {
    listRetryUnsub = onNavigation(() => {
      void refreshAiSlopList();
    });
  }
}

/** Drops the loaded lists, learned handles, and any armed retry (tests; the app never needs to forget the lists mid-session). */
export function resetAiSlopListsForTests(): void {
  blocklist = new Set();
  warnlist = new Set();
  channelHandleById.clear();
  fetchedSeverityByKey.clear();
  attemptedIdentityFetches.clear();
  inFlightIdentityFetches.clear();
  identityFetchGeneration++;
  markedItems = new WeakMap();
  refreshInFlight = false;
  listRetryUnsub?.();
  listRetryUnsub = null;
}

/** Items already badged, so a re-processed object never gets duplicate badges. */
let markedItems = new WeakMap<object, AiSlopSeverity>();

let badgeFailureLogged = false;

/** A throwing getter on one item must not abort badging for the rest of the batch. */
function warnBadgeFailure(error: unknown): void {
  if (badgeFailureLogged) return;
  badgeFailureLogged = true;
  console.error('[AiSlop] Badge pass failed for an item (further failures suppressed):', error);
}

/**
 * Severities learned from per-video metadata fetches for identity-less tiles,
 * keyed by video id. Bounded by markIdentityAttempted's cap clear (every
 * remembered severity was preceded by an attempted mark for its video).
 */
const fetchedSeverityByKey = new Map<string, AiSlopSeverity>();
/** Video ids whose identity fetch completed (listed or not): no refetch storms. */
const attemptedIdentityFetches = new Set<string>();
const inFlightIdentityFetches = new Map<string, Promise<void>>();
const identityFetchLimit = pLimit(4);
const MAX_FETCHED_IDENTITIES = 1024;
/** Bumped by test resets so a pre-reset fetch settling late cannot repopulate. */
let identityFetchGeneration = 0;

function rememberFetchedSeverity(key: string, severity: AiSlopSeverity): void {
  fetchedSeverityByKey.set(key, severity);
}

function markIdentityAttempted(videoId: string): void {
  if (attemptedIdentityFetches.size >= MAX_FETCHED_IDENTITIES) {
    attemptedIdentityFetches.clear();
    fetchedSeverityByKey.clear();
  }
  attemptedIdentityFetches.add(videoId);
}

/** The video id a tile/lockup carries, when it is a well-formed one. */
function validVideoIdOf(target: Record<string, unknown>): string | null {
  const media = readRecordPath(target, 'tileRenderer') ?? readRecordPath(target, 'lockupViewModel');
  const contentId = media?.['contentId'];
  return typeof contentId === 'string' && VIDEO_ID_RE.test(contentId) ? contentId : null;
}

/**
 * Channel identity from a `/player` response: the feed-item walk only
 * collects ids on media cards, so merge `videoDetails.channelId` (the one
 * stable field the response carries; it exposes no handle) with whatever
 * the walk finds.
 */
function extractPlayerChannelIdentity(payload: unknown): ChannelIdentity {
  const walked = extractChannelIdentity(payload as FeedItem);
  const channelId = normalizeChannelId(readRecordPath(payload, 'videoDetails')?.['channelId']);
  const channelIds = [...new Set([channelId, ...walked.channelIds].filter((id): id is string => id !== null))];
  return { handles: walked.handles, channelIds };
}

/**
 * Queues one metadata fetch for an identity-less tile and caches the channel
 * severity it resolves to. Deduped by video id (in-flight + attempted);
 * transient failures stay unattempted so a later batch retries. The fetch
 * mirrors shorts-metadata's reel fetch (ytcfg context, deadline-bounded).
 */
function queueIdentityFetch(videoId: string): void {
  if (attemptedIdentityFetches.has(videoId) || inFlightIdentityFetches.has(videoId)) return;
  const ytcfg = readYtcfgContext();
  if (!ytcfg || typeof fetch !== 'function') return;
  const generation = identityFetchGeneration;
  const task = identityFetchLimit(async (): Promise<void> => {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': ytcfg.clientName,
        'X-YouTube-Client-Version': ytcfg.clientVersion,
      };
      if (ytcfg.visitorData) headers['X-Goog-Visitor-Id'] = ytcfg.visitorData;
      const response = await fetch('/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ context: ytcfg.context, videoId }),
        signal: withRequestTimeout(undefined, LIST_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return;
      const identity = extractPlayerChannelIdentity(await response.json());
      if (generation !== identityFetchGeneration) return;
      markIdentityAttempted(videoId);
      const severity = getAiSlopSeverity(identity);
      if (severity) {
        rememberFetchedSeverity(`v:${videoId}`, severity);
      }
    } catch {
      // Transient network/parse failure: stays unattempted, later batches retry.
    }
  });
  inFlightIdentityFetches.set(videoId, task);
  void task.finally(() => {
    if (inFlightIdentityFetches.get(videoId) === task) {
      inFlightIdentityFetches.delete(videoId);
    }
  });
}

function appendTileOverlayBadge(tile: Record<string, unknown>, label: string): boolean {
  const header = readRecordPath(tile, 'header', 'tileHeaderRenderer');
  if (!isRecord(header)) return false;
  // Tiles without a duration overlay carry no overlays array at all; create
  // it so the badge slot exists instead of silently skipping the badge. A
  // present-but-non-array value is not ours to overwrite: fall through to
  // the metadata badge instead.
  const existingOverlays = header['thumbnailOverlays'];
  if (existingOverlays !== undefined && !Array.isArray(existingOverlays)) return false;
  const overlays = Array.isArray(existingOverlays) ? existingOverlays : [];
  header['thumbnailOverlays'] = overlays;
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
    // Real tile line items wrap text as {lineItemRenderer:{text:{simpleText}}}
    // (see tests/fixtures/tv-browse-surface.json); mirror that wrapper and
    // put the badge FIRST, ahead of the channel name.
    lineItems.unshift({ lineItemRenderer: { text: { simpleText: label } } });
    return true;
  }
  return false;
}

/**
 * The dark pill style TV lockups use for duration/quality badges
 * (`thumbnailBadgeViewModel.badgeStyle` in captured payloads — the 4K
 * badge look: translucent dark pill, white bold text).
 */
const LOCKUP_BADGE_STYLE = 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT';

/**
 * Inserts the badge FIRST in the thumbnail bottom-overlay badges (ahead
 * of the duration badge, where YouTube puts its own 4K badge), using the
 * exact `thumbnailBottomOverlayViewModel` shape captured from TV payloads
 * (see tests/fixtures/tv-search-lockups.json). The earlier
 * `thumbnailOverlayBadgeView` shape does not exist in real lockups and
 * never rendered on TV. Verified on-device (r117): the pill renders
 * on SHORT, VIDEO, and CHANNEL lockups alike — the single badge,
 * 4K-style, first in the bottom-overlay badges.
 */
function appendLockupOverlayBadge(lockup: Record<string, unknown>, label: string): boolean {
  const thumbnail = readRecordPath(lockup, 'contentImage', 'thumbnailViewModel');
  if (!isRecord(thumbnail)) return false;
  // Lockups without a duration overlay carry no overlays array at all (TV
  // Shorts lockups in lockupViewModel form never do); create it so the badge
  // slot exists instead of silently skipping the badge. A
  // present-but-non-array value is not ours to overwrite.
  const existingOverlays = thumbnail['overlays'];
  if (existingOverlays !== undefined && !Array.isArray(existingOverlays)) return false;
  const overlays = Array.isArray(existingOverlays) ? existingOverlays : [];
  thumbnail['overlays'] = overlays;
  const badge = { thumbnailBadgeViewModel: { text: label, badgeStyle: LOCKUP_BADGE_STYLE } };
  for (const entry of overlays) {
    const bottom = isRecord(entry) ? readRecordPath(entry, 'thumbnailBottomOverlayViewModel') : undefined;
    if (!isRecord(bottom)) continue;
    const badges = bottom['badges'];
    if (badges !== undefined && !Array.isArray(badges)) return false;
    const list = Array.isArray(badges) ? badges : [];
    bottom['badges'] = list;
    list.unshift(badge);
    return true;
  }
  overlays.push({ thumbnailBottomOverlayViewModel: { badges: [badge] } });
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

  const identity = extractChannelIdentity(target);
  let severity = getAiSlopSeverity(identity);
  const videoId = validVideoIdOf(target);
  if (!severity && videoId) {
    severity = fetchedSeverityByKey.get(`v:${videoId}`) ?? null;
  }

  const tile = isRecord(target['tileRenderer']) ? target['tileRenderer'] : null;
  const lockup = isRecord(target['lockupViewModel']) ? target['lockupViewModel'] : null;
  let injected = false;
  if (severity) {
    const label = BADGE_LABELS[severity];
    if (tile) {
      // Unlike lockups (where the bottom-overlay pill is TV-verified), the
      // legacy tile overlay-badge shape is unproven on Kabuki TV tiles, so
      // also place the metadata text badge — injected:true has burned us
      // before. Drop the metadata part once tile overlay rendering is
      // confirmed on-device.
      injected = appendTileOverlayBadge(tile, label);
      injected = appendTileMetadataBadge(tile, label) || injected;
    } else if (lockup) {
      injected = appendLockupOverlayBadge(lockup, label);
    }
  }

  // Identity-less media tile (home tiles carry no channel identity in the
  // payload): resolve its channel lazily so later sightings badge in-payload.
  if (!severity && videoId) queueIdentityFetch(videoId);

  if (!severity || !injected) return null;
  markedItems.set(target, severity);
  return severity;
}

/** Badges every listed item in a feed batch (called from the response transform). */
export function applyAiSlopBadgesToItems(items: FeedItem[]): void {
  if (!Array.isArray(items)) return;
  // First pass: channel lockups teach id↔handle pairs, so UC-only video
  // tiles later in the same batch can match regardless of payload order.
  // Both passes isolate per item: a throwing getter on one item (the
  // identity walk reads arbitrary keys) skips only that item.
  for (const item of items) {
    try {
      const target = unwrapFeedItem(item);
      const lockup = isRecord(target?.['lockupViewModel']) ? target['lockupViewModel'] : null;
      const contentType = lockup?.['contentType'];
      if (typeof contentType === 'string' && contentType.includes('CHANNEL')) {
        extractChannelIdentity(item);
      }
    } catch (error) {
      warnBadgeFailure(error);
    }
  }
  for (const item of items) {
    try {
      applyAiSlopBadge(item);
    } catch (error) {
      warnBadgeFailure(error);
    }
  }
}
