/**
 * Shared Shorts data layer: fetching and caching real metadata for Shorts
 * (`/youtubei/v1/reel/reel_item_watch`) plus parsing/formatting that metadata
 * (`"views • uploaded"`) out of reel payloads. Used by the Shorts feed
 * feature (`features/shorts-metadata.ts`) and the Shorts player overlay
 * transform (`transforms/shorts-overlay.ts`).
 */
import pLimit from 'p-limit';
import { asDisposable } from '../core/lifecycle.ts';
import { withRequestTimeout } from '../core/request-timeout.ts';
import { formatCompactCount } from '../utils/feed-helpers.ts';
import { META_SEPARATOR, readFormattedText } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

const COMPACT_VIEWS_RE = /^\d+(?:\.\d+)?[KMBT]\s+views?$/i;
const RAW_VIEWS_NUM_RE = /^([\d,]+)\s+views?\b/i;

export let suppressOverlayEnrichmentCount = 0;

/**
 * Increments or decrements the re-entrancy guard used when internal Shorts
 * metadata prefetches parse `/youtubei/v1/reel/reel_item_watch` responses.
 *
 * Prefer `suppressOverlayEnrichment` (below) in new code: it cannot leave the
 * counter unbalanced when the parse throws.
 */
export function adjustOverlayEnrichmentSuppression(delta: 1 | -1): void {
  suppressOverlayEnrichmentCount = Math.max(0, suppressOverlayEnrichmentCount + delta);
}

/**
 * Runs `work` with overlay enrichment suppressed, restoring the counter on
 * every exit path — including a throw, which a hand-written
 * increment/try/finally/decrement has to get right every time.
 *
 * @param work - The parse to run under suppression.
 * @returns Whatever `work` returns.
 */
async function suppressOverlayEnrichment<T>(work: () => Promise<T> | T): Promise<T> {
  using guard = asDisposable(() => {
    suppressOverlayEnrichmentCount = Math.max(0, suppressOverlayEnrichmentCount - 1);
  });
  // A `using` binding is still a local: noUnusedLocals wants it referenced.
  void guard;
  suppressOverlayEnrichmentCount += 1;
  return await work();
}

/**
 * Normalizes a view-count string (e.g. `"12,318,166 views"`) into compact form (`"12.3M views"`).
 */
export function formatShortsViewCount(rawViews: string | null | undefined): string | null {
  if (typeof rawViews !== 'string') return null;
  const trimmed = rawViews.trim();
  if (!trimmed) return null;
  if (COMPACT_VIEWS_RE.test(trimmed)) return trimmed;

  const match = trimmed.match(RAW_VIEWS_NUM_RE);
  if (match?.[1]) {
    const count = Number(match[1].replace(/,/g, ''));
    if (Number.isFinite(count) && count > 0) {
      if (count < 1000) return `${Math.round(count)} ${count === 1 ? 'view' : 'views'}`;
      return `${formatCompactCount(count)} views`;
    }
  }
  return trimmed;
}

/**
 * Resolves the relative timestamp (e.g. `"1 day ago"`) with a cleaned publish-date fallback.
 */
export function formatShortsUploadedAt(
  timestampText: string | null | undefined,
  publishDateText: string | null | undefined
): string | null {
  const ts = typeof timestampText === 'string' ? timestampText.trim() : '';
  if (ts) return ts;
  const pub = typeof publishDateText === 'string' ? publishDateText.trim().replace(/^Published on\s+/i, '') : '';
  return pub || null;
}

function findVideoDescriptionHeader(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const panels = Array.isArray(payload['engagementPanels']) ? payload['engagementPanels'] : [];
  for (const panel of panels) {
    const sdcr = readRecordPath(
      panel,
      'engagementPanelSectionListRenderer',
      'content',
      'structuredDescriptionContentRenderer'
    );
    const items = Array.isArray(sdcr?.['items']) ? sdcr['items'] : [];
    for (const item of items) {
      if (isRecord(item) && isRecord(item['videoDescriptionHeaderRenderer'])) {
        return item['videoDescriptionHeaderRenderer'];
      }
    }
  }
  return undefined;
}

function readViewsFromDescription(descHeader: Record<string, unknown> | undefined): string | null {
  if (!descHeader) return null;
  const directViews = readFormattedText(descHeader['views']);
  if (directViews) return formatShortsViewCount(directViews);

  const factoids = Array.isArray(descHeader['factoid']) ? descHeader['factoid'] : [];
  for (const entry of factoids) {
    const factoid = readRecordPath(entry, 'factoidRenderer');
    if (!factoid) continue;
    const label = readFormattedText(factoid['label']);
    if (!/^views?$/i.test(label)) continue;
    const val = readFormattedText(factoid['value']);
    if (val) return formatShortsViewCount(`${val} views`);
  }
  return null;
}

/** Reads the reel header renderer (title/timestamp) out of a `reel_item_watch` payload. */
export function readHeaderRenderer(payload: unknown): Record<string, unknown> | null {
  return readRecordPath(
    payload,
    'overlay',
    'reelPlayerOverlayRenderer',
    'reelPlayerHeaderSupportedRenderers',
    'reelPlayerHeaderRenderer'
  );
}

/**
 * Extracts formatted `"views • uploaded"` metadata from a `/youtubei/v1/reel/reel_item_watch` payload.
 */
export function extractShortsMetadataFromReel(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const hdr = readHeaderRenderer(payload);
  const desc = findVideoDescriptionHeader(payload);
  const views = readViewsFromDescription(desc);
  const uploaded = formatShortsUploadedAt(
    readFormattedText(hdr?.['timestampText']),
    readFormattedText(desc?.['publishDate'])
  );
  const combined = [views, uploaded].filter(Boolean).join(META_SEPARATOR);
  return combined || null;
}

/** InnerTube client name for the TV client, used when `ytcfg` omits it. */
const DEFAULT_TV_CLIENT_NAME = 7;
/** Pinned recent TV client build, used when `ytcfg` omits the client version. */
const PINNED_TV_CLIENT_VERSION = '7.20261118.19.00';
/** Max concurrent `reel_item_watch` metadata fetches — 1 keeps shelf prefetch strictly serial so it never floods the TV's network. */
const MAX_SHORTS_META_CONCURRENCY = 1;
const shortsMetaLimit = pLimit(MAX_SHORTS_META_CONCURRENCY);
/** In-flight metadata fetches by videoId, so concurrent callers share one request per Short. */
export const inFlightShortsMeta = new Map<string, Promise<string | null>>();

/**
 * Reads the InnerTube request context out of the page's `ytcfg` (via `data_` or the `d()`
 * reader), with the TV client name/version and visitor data needed to call
 * `/youtubei/v1/reel/reel_item_watch`. Returns null when there is no usable config yet.
 * The client version falls back to a pinned recent TV build when `ytcfg` omits it.
 */
export function readYtcfgContext(): {
  context: Record<string, unknown>;
  clientName: string;
  clientVersion: string;
  visitorData?: string | undefined;
} | null {
  if (typeof window === 'undefined') return null;
  const rawYtcfg = window.ytcfg;
  let ytcfg = readRecordPath(rawYtcfg, 'data_');
  if (!ytcfg && typeof rawYtcfg?.d === 'function') {
    try {
      ytcfg = readRecordPath(rawYtcfg.d());
    } catch {
      return null;
    }
  }
  if (!ytcfg || !isRecord(ytcfg['INNERTUBE_CONTEXT'])) return null;
  return {
    context: ytcfg['INNERTUBE_CONTEXT'],
    clientName: String(ytcfg['INNERTUBE_CONTEXT_CLIENT_NAME'] ?? DEFAULT_TV_CLIENT_NAME),
    clientVersion: String(ytcfg['INNERTUBE_CONTEXT_CLIENT_VERSION'] ?? PINNED_TV_CLIENT_VERSION),
    visitorData: typeof ytcfg['VISITOR_DATA'] === 'string' ? ytcfg['VISITOR_DATA'] : undefined,
  };
}

function parseJsonUnderSuppression(parse: () => Promise<unknown> | unknown): Promise<unknown> {
  return suppressOverlayEnrichment(parse);
}

/**
 * Fetches the `"views • uploaded"` label for one Short via `reel_item_watch`
 * (`disablePlayerResponse` keeps the response metadata-only). Deduped through
 * `inFlightShortsMeta`, concurrency-limited, and abort-aware. The parse runs under the
 * overlay-enrichment suppression counter so the overlay transform doesn't re-enrich its
 * own prefetch response. Returns null when the fetch can't run or fails.
 */
export function fetchShortsMetadata(videoId: string, controller: AbortController): Promise<string | null> {
  const pending = inFlightShortsMeta.get(videoId);
  if (pending) return pending;

  const ytcfg = readYtcfgContext();
  if (!ytcfg || typeof fetch !== 'function') return Promise.resolve(null);

  const { signal } = controller;
  const request = shortsMetaLimit(async (): Promise<string | null> => {
    if (signal.aborted) return null;

    let label: string | null = null;
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': ytcfg.clientName,
        'X-YouTube-Client-Version': ytcfg.clientVersion,
      };
      if (ytcfg.visitorData) headers['X-Goog-Visitor-Id'] = ytcfg.visitorData;

      const response = await fetch('/youtubei/v1/reel/reel_item_watch?prettyPrint=false', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({
          context: ytcfg.context,
          playerRequest: { videoId },
          disablePlayerResponse: true,
        }),
        // A deadline: one stalled call would otherwise block the serial
        // queue behind it and leave every later shelf card blank.
        signal: withRequestTimeout(signal),
      });
      if (response.ok) {
        let json: unknown;
        if (typeof response.text === 'function') {
          const rawText = await response.text();
          json = await parseJsonUnderSuppression(() => JSON.parse(rawText));
        } else {
          json = await parseJsonUnderSuppression(() => response.json());
        }
        const resolved = extractShortsMetadataFromReel(json) ?? '';
        label = resolved;
      }
    } catch {
      // Ignore aborted navigations, network failures, or JSON parse errors.
    }
    return label;
  });

  inFlightShortsMeta.set(videoId, request);
  // Identity-checked delete in a chained finally (the dearrow pattern):
  // runs on every exit path without the async body referencing `request`
  // before assignment, which the previous in-body finally relied on
  // p-limit's microtask deferral for.
  void request.finally(() => {
    if (inFlightShortsMeta.get(videoId) === request) {
      inFlightShortsMeta.delete(videoId);
    }
  });
  return request;
}
