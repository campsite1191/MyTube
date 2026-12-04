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
  const videoId = params.tileRenderer ? params.tileRenderer.contentId : params.lockupViewModel?.contentId;
  if (!identityService || !client || !videoId) return;

  const paramsValue = params.tileRenderer
    ? params.tileRenderer.onSelectCommand?.watchEndpoint?.params
    : params.lockupViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.params;

  let cancelled = false;
  let subscription: { unsubscribe?: () => void } | undefined;
  let unsubscribeNavigation: (() => void) | null = null;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    unsubscribeNavigation?.();
    unsubscribeNavigation = null;
    subscription?.unsubscribe?.();
    if (activeChannelNavCancel === cancel) activeChannelNavCancel = null;
  };
  activeChannelNavCancel = cancel;
  // Shared navigation signal: a pushState navigation cancels too (a bare
  // hashchange listener would miss it and the late response could dispatch
  // a navigation command for a video the user already left).
  unsubscribeNavigation = onNavigation(cancel);

  void identityService
    .get()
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
          const items = Array.isArray(innerResults?.contents) ? innerResults.contents : undefined;
          if (!items) return;

          for (const section of items) {
            const sectionRenderer = readRecordPath(section, 'itemSectionRenderer');
            const sectionContents = Array.isArray(sectionRenderer?.contents) ? sectionRenderer.contents : undefined;
            const metadataEntry = sectionContents?.find(
              (item) => isRecord(item) && isRecord(item.videoMetadataRenderer)
            );
            const ownerRenderer = readRecordPath(metadataEntry, 'videoMetadataRenderer', 'owner', 'videoOwnerRenderer');
            if (ownerRenderer?.navigationEndpoint) {
              dispatchYttvCommand(ownerRenderer.navigationEndpoint);
              return;
            }
          }
        },
        (err) => {
          cancel();
          console.error('[InnerTubeCalls] Failed to resolve channel navigation:', err);
        }
      );
    })
    .catch((err) => {
      cancel();
      console.error('[InnerTubeCalls] Failed to read active identity:', err);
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
  if (typeof record.feedbackToken === 'string') return record.feedbackToken;
  for (const key in record) {
    const token = findFeedbackToken(record[key], depth + 1);
    if (token) return token;
  }
  return null;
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
  const client = getKabukiInnerTubeClient();
  if (!client) return [];

  const identity = await resolveOptionalIdentity();
  const { promise, resolve, reject } = Promise.withResolvers<string[]>();
  client
    .fetch({
      ...(identity !== undefined ? { identity } : {}),
      path: '/youtubei/v1/get_panel',
      payload: { panelId, params },
    })
    .subscribe(
      (response: unknown) => {
        const listVm = readRecordPath(
          response,
          'content',
          'engagementPanelSectionListRenderer',
          'content',
          'listViewModel'
        );
        const listItems = listVm?.listItems;
        if (!Array.isArray(listItems)) {
          resolve([]);
          return;
        }
        const tokens: string[] = [];
        for (const item of listItems) {
          if (!isRecord(item)) continue;
          const token = findFeedbackToken(item.listItemViewModel);
          if (token) tokens.push(token);
        }
        resolve(tokens);
      },
      reject,
      () => resolve([])
    );
  return promise;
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
  const client = getKabukiInnerTubeClient();
  if (!client) return null;

  const identity = await resolveOptionalIdentity();
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  client
    .fetch({
      ...(identity !== undefined ? { identity } : {}),
      path: '/youtubei/v1/feedback',
      payload: { feedbackTokens: [feedbackToken] },
    })
    .subscribe(resolve, reject, () => resolve(null));
  return promise;
}
