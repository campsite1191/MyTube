/**
 * Long-press menus for feed tiles/lockups: strips queue/playlist clutter,
 * restores the Not Interested / Don't Recommend Channel feedback actions when
 * the menu lacks them, normalises menu labels to sentence case, and builds a
 * `showMenuCommand` menu for items that have none — so every video tile
 * offers the same long-press actions.
 */
import { t } from '../core/i18n.ts';
import { findFeedbackToken } from '../core/innertube-calls.ts';
import type { FeedItem, InnertubeCommand, Thumbnail, WatchEndpoint } from '../types/innertube.ts';
import { buildLongPressMenu, menuServiceItemRenderer } from '../ui/yt-ui.ts';
import { buildLongPressPayload, unwrapFeedItem } from '../utils/feed-helpers.ts';
import {
  extractCustomAction,
  extractItemChannelName,
  findCommand,
  getExistingMenuItemLists,
  readFormattedText,
  walkCommands,
} from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

// YouTube ships some menu labels in Title Case / ALL CAPS; these map them to
// sentence-case i18n strings (the curly apostrophe in "don't" is folded to a
// straight one before lookup — see normalizeMenuItemText).
const MENU_SENTENCE_CASE_KEYS: Readonly<Record<string, string>> = {
  'save to watch later': 'videoMenu.saveToWatchLater',
  'remove from watch later': 'videoMenu.removeFromWatchLater',
  'not interested': 'videoMenu.notInterested',
  "don't recommend channel": 'videoMenu.dontRecommendChannel',
  'go to channel': 'videoMenu.goToChannel',
};

function getCustomActionName(serviceEndpoint: unknown): string {
  return extractCustomAction(serviceEndpoint)?.action ?? '';
}

/**
 * Only plain video tiles/lockups get a long-press menu — Shorts, channels,
 * playlists and video ads are excluded.
 */
function isLongPressVideoItem(item: FeedItem): boolean {
  if (item?.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') return true;
  const tr = item?.tileRenderer;
  if (!tr) return false;
  if (tr.style === 'TILE_STYLE_YTLR_SHORTS') return false;
  if (
    tr.contentType === 'TILE_CONTENT_TYPE_SHORTS' ||
    tr.contentType === 'TILE_CONTENT_TYPE_CHANNEL' ||
    tr.contentType === 'TILE_CONTENT_TYPE_PLAYLIST' ||
    tr.contentType === 'TILE_CONTENT_TYPE_VIDEO_AD'
  ) {
    return false;
  }
  return tr.style === 'TILE_STYLE_YTLR_DEFAULT' || tr.contentType === 'TILE_CONTENT_TYPE_VIDEO';
}

/** The item's long-press command: on the tile itself, or under the lockup's renderer context. */
function readLongPressCommand(item: FeedItem): unknown {
  return item.tileRenderer
    ? item.tileRenderer.onLongPressCommand
    : item.lockupViewModel?.rendererContext?.commandContext?.onLongPress;
}

/** First `watchEndpoint` found anywhere in the item's commands. */
function findWatchEndpoint(node: unknown): WatchEndpoint | null {
  const found = findCommand(node, (n) => isRecord(n['watchEndpoint']));
  return found ? (found['watchEndpoint'] as WatchEndpoint) : null;
}

/** The service- or navigation-item renderer behind one menu item, whichever shape YouTube shipped. */
function getMenuItemRenderer(menuItem: Record<string, unknown>): Record<string, unknown> | null {
  return readRecordPath(menuItem, 'menuServiceItemRenderer') ?? readRecordPath(menuItem, 'menuNavigationItemRenderer');
}

function readMenuItemText(menuItem: Record<string, unknown>): string {
  const renderer = getMenuItemRenderer(menuItem);
  return readFormattedText(renderer?.['text']).trim();
}

function setMenuItemText(menuItem: Record<string, unknown>, newText: string): void {
  const renderer = getMenuItemRenderer(menuItem);
  if (!renderer || !isRecord(renderer['text'])) return;

  if (Array.isArray(renderer['text']['runs'])) {
    renderer['text']['runs'] = [{ text: newText }];
  } else if ('simpleText' in renderer['text']) {
    renderer['text']['simpleText'] = newText;
  } else {
    renderer['text'] = { runs: [{ text: newText }] };
  }
}

function normalizeMenuItemText(menuItem: Record<string, unknown>): void {
  const raw = readMenuItemText(menuItem);
  if (!raw) return;
  const i18nKey = MENU_SENTENCE_CASE_KEYS[raw.toLowerCase().replace(/\u2019/g, "'")];
  if (!i18nKey) return;
  const replacement = t(i18nKey);
  if (replacement && replacement !== raw) setMenuItemText(menuItem, replacement);
}

function shouldRemoveLongPressMenuItem(menuItem: Record<string, unknown>): boolean {
  const navEp = readRecordPath(menuItem, 'menuNavigationItemRenderer', 'navigationEndpoint');
  if (navEp?.['addToPlaylistEndpoint']) return true;

  const service = readRecordPath(menuItem, 'menuServiceItemRenderer');
  if (getCustomActionName(service?.['serviceEndpoint']) === 'ADD_TO_QUEUE') return true;

  const label = readMenuItemText(menuItem).toLowerCase();
  return label === 'save to playlist' || label === 'add to queue';
}

/** The feedback panel (id + params) behind the item's long-press engagement panel, if any. */
function getFeedbackPanel(item: FeedItem): { panelId: string; params: string } | null {
  const onLongPress = readLongPressCommand(item);
  const found = findCommand(onLongPress, (n) => isRecord(n['showEngagementPanelEndpoint']));
  const endpoint = found
    ? (found['showEngagementPanelEndpoint'] as InnertubeCommand['showEngagementPanelEndpoint'])
    : null;
  if (endpoint?.identifier?.tag && endpoint?.globalConfiguration?.params) {
    return {
      panelId: endpoint.identifier.tag,
      params: endpoint.globalConfiguration.params,
    };
  }
  return null;
}

function menuHasFeedbackItems(menuItems: readonly Record<string, unknown>[]): boolean {
  return menuItems.some((menuItem) => {
    const serviceEp = readRecordPath(menuItem, 'menuServiceItemRenderer')?.['serviceEndpoint'];
    const navEp = readRecordPath(menuItem, 'menuNavigationItemRenderer')?.['navigationEndpoint'];
    const act = getCustomActionName(serviceEp);
    return (
      act === 'NOT_INTERESTED' ||
      act === 'DONT_RECOMMEND_CHANNEL' ||
      Boolean(findFeedbackToken(serviceEp)) ||
      Boolean(findFeedbackToken(navEp))
    );
  });
}

/**
 * Re-adds the feedback actions when the menu has none. The actions need the
 * feedback panel id + params from the item's engagement-panel endpoint —
 * without them they can't be built, so the menu is left alone.
 */
function restoreFeedbackMenuItems(item: FeedItem, menuItems: Record<string, unknown>[]): void {
  const panel = getFeedbackPanel(item);
  if (!panel || menuHasFeedbackItems(menuItems)) return;
  menuItems.push(
    menuServiceItemRenderer(t('videoMenu.notInterested'), {
      clickTrackingParams: null,
      playlistEditEndpoint: {
        customAction: { action: 'NOT_INTERESTED', parameters: panel },
      },
    }) as Record<string, unknown>,
    menuServiceItemRenderer(t('videoMenu.dontRecommendChannel'), {
      clickTrackingParams: null,
      playlistEditEndpoint: {
        customAction: { action: 'DONT_RECOMMEND_CHANNEL', parameters: panel },
      },
    }) as Record<string, unknown>
  );
}

/**
 * Ensures video items have a clean long-press menu without queue/playlist clutter,
 * restoring feedback actions and generating fallback `showMenuCommand` menus when absent.
 */
export function addLongPress(items: FeedItem[]): void {
  if (!Array.isArray(items)) return;
  for (const entry of items) {
    const item = unwrapFeedItem(entry);
    if (!item || !isLongPressVideoItem(item)) continue;

    const menuLists = getExistingMenuItemLists(item);
    if (menuLists.length > 0) {
      for (const menuItems of menuLists) {
        // Backwards so splicing a removed item doesn't skip the next one.
        for (let i = menuItems.length - 1; i >= 0; i--) {
          const menuItem = menuItems[i];
          if (!menuItem) continue;
          if (shouldRemoveLongPressMenuItem(menuItem)) {
            menuItems.splice(i, 1);
          } else {
            normalizeMenuItemText(menuItem);
          }
        }
        restoreFeedbackMenuItems(item, menuItems);
      }

      // The long-press command lives on the tile itself, or under the
      // lockup's renderer context; either shape can carry the showMenuCommand.
      const onLongPress = readLongPressCommand(item);
      let hasShowMenuCmd = false;
      walkCommands(onLongPress, (n) => {
        if (n['showMenuCommand']) {
          hasShowMenuCmd = true;
          return true;
        }
        return false;
      });
      // A tile or lockup with menu items but no showMenuCommand can't open
      // its menu on long-press; synthesise one from the contentId.
      if (item.tileRenderer && !hasShowMenuCmd && item.tileRenderer.contentId) {
        item.tileRenderer.onLongPressCommand = {
          showMenuCommand: { contentId: item.tileRenderer.contentId } as unknown as NonNullable<
            InnertubeCommand['showMenuCommand']
          >,
        };
      } else if (item.lockupViewModel && !hasShowMenuCmd && item.lockupViewModel.contentId) {
        // The lockup command needs the innertubeCommand wrapper (same shape
        // the fallback path uses); without a command context there is
        // nowhere to attach it, so the menu is left command-less.
        const commandContext = item.lockupViewModel.rendererContext?.commandContext;
        if (commandContext) {
          commandContext.onLongPress = {
            innertubeCommand: {
              showMenuCommand: {
                contentId: item.lockupViewModel.contentId,
              } as unknown as NonNullable<InnertubeCommand['showMenuCommand']>,
            },
          };
        }
      }
      continue;
    }

    const tr = item.tileRenderer;
    const lv = item.lockupViewModel;
    const thumbnails: Thumbnail[] | undefined = tr
      ? tr.header?.tileHeaderRenderer?.thumbnail?.thumbnails
      : (lv?.contentImage?.thumbnailViewModel?.image?.sources ??
        lv?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.image?.sources);
    const videoId = tr?.contentId || lv?.contentId;
    const title = readFormattedText(
      tr ? tr.metadata?.tileMetadataRenderer?.title : lv?.metadata?.lockupMetadataViewModel?.title
    ).trim();
    const watchEndpointData = findWatchEndpoint(tr ? tr.onSelectCommand : lv?.rendererContext?.commandContext?.onTap);
    if (!videoId || !thumbnails || !title || !watchEndpointData) continue;

    const subtitle = extractItemChannelName(item);
    const data = buildLongPressMenu({
      videoId,
      thumbnails,
      title,
      subtitle,
      watchEndpointData,
      item: buildLongPressPayload(item, videoId, watchEndpointData),
    }) as unknown as { showMenuCommand: { menu: { menuRenderer: { items: Record<string, unknown>[] } } } };

    restoreFeedbackMenuItems(item, data.showMenuCommand.menu.menuRenderer.items);

    if (tr) {
      tr.onLongPressCommand = data;
    } else if (lv) {
      // Guard the attach: reaching here normally requires the command
      // context (it supplied onTap above), but never assume it — without
      // one there is nowhere to put the menu, so the item is skipped.
      const commandContext = lv.rendererContext?.commandContext;
      if (commandContext) {
        commandContext.onLongPress = { innertubeCommand: data };
      }
    }
  }
}
