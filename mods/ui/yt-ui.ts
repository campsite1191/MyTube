/**
 * Builders for YouTube TV's own overlay/menu renderer JSON — the shapes the
 * app expects when a modal, menu item, or timely action is dispatched through
 * `resolveCommand`. These are plain-data factories (no DOM): they let features
 * open native-looking YouTube UI without reimplementing the TV app's
 * components. Field names mirror the InnerTube renderer schemas.
 */
import { t } from '../core/i18n.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import type { Thumbnail, WatchEndpoint } from '../types/innertube.ts';

interface LongPressDataInput {
  videoId: string;
  thumbnails: Thumbnail[];
  title: string;
  subtitle: string;
  watchEndpointData: WatchEndpoint;
  item: unknown;
}

/**
 * Opens a native YouTube TV modal (title + content list + back button) via
 * `resolveCommand`. `id` must be unique per modal — it is the popup's
 * `uniqueId`, and our own ids use the `tt-` prefix so the command interceptor
 * never rewrites our own popups.
 */
export function showModal(title: string, content: unknown, id: string): void {
  dispatchYttvCommand({
    openPopupAction: {
      popupType: 'MODAL',
      popup: {
        overlaySectionRenderer: {
          overlay: {
            overlayTwoPanelRenderer: {
              actionPanel: {
                overlayPanelRenderer: {
                  header: {
                    overlayPanelHeaderRenderer: {
                      title: { simpleText: title },
                    },
                  },
                  content,
                },
              },
              backButton: {
                buttonRenderer: {
                  accessibilityData: {
                    accessibilityData: { label: t('common.back') },
                  },
                  command: {
                    signalAction: { signal: 'POPUP_BACK' },
                  },
                },
              },
            },
          },
          dismissalCommand: {
            signalAction: { signal: 'POPUP_BACK' },
          },
        },
      },
      uniqueId: id,
    },
  });
}

/** Wraps menu/modal items in an `overlayPanelItemListRenderer` with the focused row pre-selected. */
export function overlayPanelItemListRenderer(items: unknown[], selectedIndex = 0) {
  return {
    overlayPanelItemListRenderer: {
      items,
      selectedIndex,
    },
  };
}

/**
 * Builds a `compactLinkRenderer` menu row that runs the given commands in
 * order when activated (typically POPUP_BACK first, then a `customAction`).
 */
export function buttonItem(title: string, commands: unknown[]) {
  return {
    compactLinkRenderer: {
      title: { simpleText: title },
      serviceEndpoint: {
        commandExecutorCommand: { commands },
      },
    },
  };
}

/**
 * Builds a `timelyActionRenderer`: a button that appears on the player bar
 * from `triggerTimeMs` into playback and disappears `timeoutMs` later.
 * Used for the SponsorBlock skip button.
 */
export function timelyAction(text: string, icon: string, command: unknown, triggerTimeMs: number, timeoutMs: number) {
  return {
    timelyActionRenderer: {
      actionButtons: [
        {
          buttonRenderer: {
            isDisabled: false,
            text: { runs: [{ text }] },
            icon: { iconType: icon },
            trackingParams: null,
            command,
          },
        },
      ],
      triggerTimeMs,
      timeoutMs,
      type: '',
    },
  };
}

/**
 * Builds the `showMenuCommand` payload for a feed item's long-press menu:
 * Play, save to / remove from Watch Later, and Go to channel. The Watch Later
 * row toggles based on whether the item already lives in the `WL` playlist.
 */
export function longPressData(data: LongPressDataInput) {
  const isWatchLaterItem = data.watchEndpointData.playlistId === 'WL';
  const watchLaterAction = isWatchLaterItem
    ? {
        removedVideoId: data.videoId,
        action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID',
      }
    : {
        addedVideoId: data.videoId,
        action: 'ACTION_ADD_VIDEO',
      };

  return {
    clickTrackingParams: null,
    showMenuCommand: {
      contentId: data.videoId,
      thumbnail: { thumbnails: data.thumbnails },
      title: { simpleText: data.title },
      subtitle: { simpleText: data.subtitle },
      menu: {
        menuRenderer: {
          items: [
            menuNavigationItemRenderer(t('videoMenu.play'), {
              clickTrackingParams: null,
              watchEndpoint: data.watchEndpointData,
            }),
            menuServiceItemRenderer(
              isWatchLaterItem ? t('videoMenu.removeFromWatchLater') : t('videoMenu.saveToWatchLater'),
              {
                clickTrackingParams: null,
                commandMetadata: {
                  webCommandMetadata: {
                    sendPost: true,
                    apiUrl: '/youtubei/v1/browse/edit_playlist',
                  },
                },
                playlistEditEndpoint: {
                  playlistId: 'WL',
                  actions: [watchLaterAction],
                },
              }
            ),
            // Go-to-channel rides inside `playlistEditEndpoint.customAction`:
            // that is one of the wrapper shapes `extractCustomAction` unwraps,
            // so the command interceptor picks it up as our GO_TO_CHANNEL action.
            menuServiceItemRenderer(t('videoMenu.goToChannel'), {
              clickTrackingParams: null,
              playlistEditEndpoint: {
                customAction: {
                  action: 'GO_TO_CHANNEL',
                  parameters: data.item,
                },
              },
            }),
          ],
          trackingParams: null,
          accessibility: {
            accessibilityData: { label: t('videoMenu.videoOptions') },
          },
        },
      },
    },
  };
}

/** Builds a `menuServiceItemRenderer` row that runs `serviceEndpoint` on activation. */
export function menuServiceItemRenderer(text: string, serviceEndpoint: unknown) {
  return {
    menuServiceItemRenderer: {
      text: { runs: [{ text }] },
      serviceEndpoint,
      trackingParams: null,
    },
  };
}

/** Builds a `menuNavigationItemRenderer` row that navigates to `navigateEndpoint` on activation. */
function menuNavigationItemRenderer(text: string, navigateEndpoint: unknown) {
  return {
    menuNavigationItemRenderer: {
      text: { runs: [{ text }] },
      navigationEndpoint: navigateEndpoint,
      trackingParams: null,
    },
  };
}

/** Builds a standalone button renderer (text + icon + command), e.g. a player-bar action. */
export function buttonRenderer(text: string, iconType: string, command: unknown) {
  return {
    isDisabled: false,
    text: { runs: [{ text }] },
    icon: { iconType },
    command,
    trackingParams: null,
  };
}
