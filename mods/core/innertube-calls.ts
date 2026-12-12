/**
 * Outgoing InnerTube calls made through YouTube TV's own Kabuki client:
 * channel navigation via `/next`, and feedback-panel token fetch/send.
 * Responses are navigated defensively — the InnerTube shape is unversioned
 * and fields may be absent — so missing data is a silent no-op, not a crash.
 */
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { onNavigation } from './lifecycle.ts';
import { dispatchYttvCommand, getCurrentIdentityService, getKabukiInnerTubeClient } from './yttv-bridge.ts';

/** The two renderer shapes a channel tile can arrive in. */
interface NextNavParams {
  tileRenderer?: {
    contentId?: string;
    onSelectCommand?: { watchEndpoint?: { params?: string } };
  };
  lockupViewModel?: {
    contentId?: string;
    rendererContext?: {
      commandContext?: {
        onTap?: {
          innertubeCommand?: { watchEndpoint?: { params?: string } };
        };
      };
    };
  };
}

// Only one channel navigation may be in flight: a newer tile tap cancels
// the previous request so a stale response cannot navigate away from the
// video the user actually chose.
let activeChannelNavCancel: (() => void) | null = null;

/** Reads the active identity, returning `undefined` when signed out or on error. */
async function resolveOptionalIdentity(): Promise<unknown> {
  const identityService = getCurrentIdentityService();
  if (!identityService) return undefined;
  try {
    return await identityService.get();
  } catch {
    return undefined;
  }
}

/**
 * Fetches `/youtubei/v1/next` for a channel tile's video, then dispatches the
 * channel owner's navigation endpoint so the tile behaves like a "go to
 * channel" tap. No-ops when there is no identity, client, or video id, and
 * when the response has no owner navigation endpoint. Any navigation (or a
 * newer tile tap) cancels the in-flight request.
 *
 * @param params - The tile or lockup renderer carrying the video id and its
 *   watch-endpoint params.
 */
export function requestNextAndNavigateChannel(params: NextNavParams): void {
  activeChannelNavCancel?.();
  activeChannelNavCancel = null;

  const identityService = getCurrentIdentityService();
  const client = getKabukiInnerTubeClient();
  const videoId = params.tileRenderer?.contentId ?? params.lockupViewModel?.contentId;
  if (!identityService || !client || !videoId) return;

  const paramsValue =
    params.tileRenderer?.onSelectCommand?.watchEndpoint?.params ??
    params.lockupViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.params;

  let cancelled = false;
  let subscription: { unsubscribe?: () => void } | undefined;
  let unsubscribeNavigation: (() => void) | null = null;
  let wakeIdentity: (() => void) | null = null;
  const cancelledWait = new Promise<void>((resolve) => {
    wakeIdentity = resolve;
  });
  // A stalled response would keep the navigation listener and the
  // subscription alive for the rest of the session.
  const deadline = setTimeout(() => cancel(), INNERTUBE_CALL_TIMEOUT_MS);
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(deadline);
    unsubscribeNavigation?.();
    unsubscribeNavigation = null;
    try {
      subscription?.unsubscribe?.();
    } catch {
      // A throwing unsubscribe must not leave the cancel half done.
    }
    wakeIdentity?.();
    if (activeChannelNavCancel === cancel) activeChannelNavCancel = null;
  };
  activeChannelNavCancel = cancel;
  // Shared navigation signal: a pushState navigation cancels too (a bare
  // hashchange listener would miss it and the late response could dispatch
  // a navigation command for a video the user already left).
  unsubscribeNavigation = onNavigation(cancel);

  // Resolved through `Promise.resolve` so a synchronous throw from the
  // identity lookup lands in the rejection path instead of escaping. The
  // cancelledWait race keeps a hung identity lookup from leaving this chain
  // pending for the rest of the session (cancel() wakes it; `cancelled`
  // then short-circuits the handler below).
  void Promise.resolve()
    .then(() => Promise.race([identityService.get(), cancelledWait.then(() => undefined)]))
    .then((identity) => {
      if (cancelled) return;
      // The request body mirrors what the TV client sends for a watch page:
      // `racyCheckOk`/`contentCheckOk` skip re-validation, and the empty
      // `mdxContext` keeps cast state out of the response.
      const request = {
        identity,
        isPrefetch: false,
        path: '/youtubei/v1/next',
        payload: {
          videoId,
          params: paramsValue,
          racyCheckOk: true,
          contentCheckOk: true,
          playbackContext: {
            lactMilliseconds: -1,
            isLyricsMode: false,
          },
          autonavState: 'STATE_NONE',
          mdxContext: {
            mdxReceiverContext: {
              mdxConnectedDevices: [],
            },
          },
        },
        clickTracking: {
          clickTrackingParams: null,
        },
      };

      try {
        subscription = client.fetch(request).subscribe(
          (response: unknown) => {
            // Cancel before dispatching: the subscription is done either way,
            // and cancelling first guarantees a late navigation cannot
            // re-trigger this handler for a video the user has left.
            const wasCancelled = cancelled;
            cancel();
            if (wasCancelled) return;

            const innerResults = readRecordPath(
              response,
              'contents',
              'singleColumnWatchNextResults',
              'results',
              'results'
            );
            const items = Array.isArray(innerResults?.['contents']) ? innerResults['contents'] : undefined;
            if (!items) return;

            for (const section of items) {
              const sectionRenderer = readRecordPath(section, 'itemSectionRenderer');
              const sectionContents = Array.isArray(sectionRenderer?.['contents'])
                ? sectionRenderer['contents']
                : undefined;
              const metadataEntry = sectionContents?.find(
                (item) => isRecord(item) && isRecord(item['videoMetadataRenderer'])
              );
              const ownerRenderer = readRecordPath(
                metadataEntry,
                'videoMetadataRenderer',
                'owner',
                'videoOwnerRenderer'
              );
              if (ownerRenderer?.['navigationEndpoint']) {
                dispatchYttvCommand(ownerRenderer['navigationEndpoint']);
                return;
              }
            }
          },
          (err) => {
            cancel();
            console.error('[InnertubeCalls] Failed to resolve channel navigation:', err);
          },
          // A stream that completes without a response is done either way.
          () => cancel()
        );
      } catch (err) {
        cancel();
        console.error('[InnertubeCalls] Failed to start channel navigation request:', err);
        return;
      }
      // A synchronous emit already cancelled the request: the subscription
      // was assigned after that, so it has to be released here.
      if (cancelled) {
        try {
          subscription?.unsubscribe?.();
        } catch {
          // Already cancelled above; a throwing unsubscribe is unactionable.
        }
      }
    })
    .catch((err) => {
      cancel();
      console.error('[InnertubeCalls] Failed to read active identity:', err);
    });
}

// Feedback tokens can nest arbitrarily deep in renderers, so the search is
// depth-capped rather than unbounded (a cyclic or pathological payload
// would otherwise recurse forever).
const MAX_FEEDBACK_TOKEN_DEPTH = 12;

/**
 * Recursively locates a `feedbackToken` string inside an InnerTube command or renderer object.
 *
 * @param obj - Object to search (any depth; non-objects return `null`).
 * @param depth - Current recursion depth; callers should omit it.
 * @returns The first token found, or `null`.
 */
export function findFeedbackToken(obj: unknown, depth = 0): string | null {
  if (!obj || typeof obj !== 'object' || depth > MAX_FEEDBACK_TOKEN_DEPTH) return null;
  const record = obj as Record<string, unknown>;
  if (typeof record['feedbackToken'] === 'string') return record['feedbackToken'];
  for (const value of Object.values(record)) {
    const token = findFeedbackToken(value, depth + 1);
    if (token) return token;
  }
  return null;
}

/** Deadline for one Kabuki call: a stalled stream would hang its caller for good. */
const INNERTUBE_CALL_TIMEOUT_MS = 10_000;

/**
 * Single InnerTube call: `null` when there is no client, the stream completes
 * without emitting, the deadline passes, or a navigation happens while it is in
 * flight. The subscription is unsubscribed on every exit path — a stall used to
 * leave it (and the caller) pending for good.
 */
async function fetchInnertube(path: string, payload: Record<string, unknown>): Promise<unknown> {
  const client = getKabukiInnerTubeClient();
  if (!client) return null;
  const cancel = new AbortController();
  const stopNavigation = onNavigation(() => cancel.abort());
  // The deadline covers the identity lookup too: a hanging identity service
  // must not leave the call pending for good. Both awaits race this same
  // abort promise; without the race the timer would abort nobody and the
  // finally cleanup (timer, navigation subscription) would never run.
  const timer = setTimeout(() => cancel.abort(), INNERTUBE_CALL_TIMEOUT_MS);
  let handleAbort: (() => void) | null = null;
  const whenAborted = new Promise<unknown>((resolveCancelled) => {
    if (cancel.signal.aborted) {
      resolveCancelled(null);
      return;
    }
    handleAbort = () => resolveCancelled(null);
    cancel.signal.addEventListener('abort', handleAbort, { once: true });
  });
  let subscription: { unsubscribe?: () => void } | undefined;
  try {
    const identity = await Promise.race([resolveOptionalIdentity(), whenAborted]);
    if (cancel.signal.aborted) return null;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    subscription = client
      .fetch({ ...(identity !== undefined ? { identity } : {}), path, payload })
      .subscribe(resolve, reject, () => resolve(null));
    return await Promise.race([promise, whenAborted]);
  } finally {
    clearTimeout(timer);
    stopNavigation();
    if (handleAbort) cancel.signal.removeEventListener('abort', handleAbort);
    try {
      subscription?.unsubscribe?.();
    } catch {
      // A throwing unsubscribe must not mask the call's own result.
    }
  }
}

/**
 * Fetches the feedback panel (`/youtubei/v1/get_panel`) and returns the
 * feedback tokens of its list items. Returns `[]` with no client or when
 * the panel has no list items.
 *
 * @param panelId - Engagement-panel id to fetch.
 * @param params - Opaque panel params from the originating command.
 * @returns Feedback tokens in panel order.
 */
export async function getFeedbackPanelTokens(panelId: string, params: string): Promise<string[]> {
  const response = await fetchInnertube('/youtubei/v1/get_panel', { panelId, params });
  const listVm = readRecordPath(response, 'content', 'engagementPanelSectionListRenderer', 'content', 'listViewModel');
  const listItems = listVm?.['listItems'];
  if (!Array.isArray(listItems)) return [];
  const tokens: string[] = [];
  for (const item of listItems) {
    if (!isRecord(item)) continue;
    const token = findFeedbackToken(item['listItemViewModel']);
    if (token) tokens.push(token);
  }
  return tokens;
}

/**
 * Sends one feedback token to `/youtubei/v1/feedback`. Returns `null` with
 * no client; resolves `null` (rather than rejecting) when the stream
 * completes without emitting a response.
 *
 * @param feedbackToken - Token from `findFeedbackToken` / `getFeedbackPanelTokens`.
 * @returns The feedback response, or `null`.
 */
export async function sendFeedbackToken(feedbackToken: string): Promise<unknown> {
  return fetchInnertube('/youtubei/v1/feedback', { feedbackTokens: [feedbackToken] });
}
