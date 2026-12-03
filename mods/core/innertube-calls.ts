import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { onNavigation } from './lifecycle.ts';
import { dispatchYttvCommand, getCurrentIdentityService, getKabukiInnerTubeClient } from './yttv-bridge.ts';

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

let activeChannelNavCancel: (() => void) | null = null;

async function resolveOptionalIdentity(): Promise<unknown> {
  const identityService = getCurrentIdentityService();
  if (!identityService) return undefined;
  try {
    return await identityService.get();
  } catch {
    return undefined;
  }
}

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

const MAX_FEEDBACK_TOKEN_DEPTH = 12;

/**
 * Recursively locates a `feedbackToken` string inside an InnerTube command or renderer object.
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
