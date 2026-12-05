import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { addLongPress } from '../../mods/transforms/long-press.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';
import { getExistingMenuItemLists } from '../../mods/utils/innertube-ast.ts';

describe('addLongPress', () => {
  test('prunes playlist/queue clutter, normalizes text, restores feedback actions, and generates fallback menus', () => {
    const existingMenuTile: FeedItem = {
      tileRenderer: {
        contentId: 'menuVid1',
        style: 'TILE_STYLE_YTLR_DEFAULT',
        menu: {
          menuRenderer: {
            items: [
              { menuNavigationItemRenderer: { text: { simpleText: 'Save to playlist' } } },
              {
                menuServiceItemRenderer: {
                  text: { runs: [{ text: 'Add to queue' }] },
                  serviceEndpoint: { customAction: { action: 'ADD_TO_QUEUE' } },
                },
              },
              { menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } },
            ],
          },
        },
        onLongPressCommand: {
          showEngagementPanelEndpoint: {
            identifier: { tag: 'panel-1' },
            globalConfiguration: { params: 'params-1' },
          },
        },
      },
    };

    const fallbackTile: FeedItem = {
      tileRenderer: {
        contentId: 'fallbackVid2',
        style: 'TILE_STYLE_YTLR_DEFAULT',
        header: {
          tileHeaderRenderer: {
            thumbnail: {
              thumbnails: [{ url: 'https://i.ytimg.com/vi/fallbackVid2/hq720.jpg', width: 1280, height: 720 }],
            },
          },
        },
        metadata: {
          tileMetadataRenderer: {
            title: { simpleText: 'Fallback Video' },
            lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: 'My Channel' } } }] } }],
          },
        },
        onSelectCommand: { watchEndpoint: { videoId: 'fallbackVid2', params: 'wParams' } },
      },
    };

    const fallbackLockup: FeedItem = {
      lockupViewModel: {
        contentId: 'lockupVid3',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: 'https://i.ytimg.com/vi/lockupVid3/hq720.jpg', width: 1280, height: 720 }] },
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            title: { content: 'Lockup Title' },
          },
        },
        rendererContext: {
          commandContext: {
            onTap: { innertubeCommand: { watchEndpoint: { videoId: 'lockupVid3' } } },
          },
        },
      },
    };

    addLongPress([existingMenuTile, fallbackTile, fallbackLockup]);

    const menuItems = existingMenuTile.tileRenderer?.menu?.menuRenderer?.items ?? [];
    assert.equal(menuItems.length, 3);
    assert.equal(
      (menuItems[0] as { menuServiceItemRenderer?: { text?: { simpleText?: string } } })?.menuServiceItemRenderer?.text
        ?.simpleText,
      'Save to Watch later'
    );
    assert.equal(
      (menuItems[1] as { menuServiceItemRenderer?: { text?: { runs?: Array<{ text?: string }> } } })
        ?.menuServiceItemRenderer?.text?.runs?.[0]?.text,
      'Not interested'
    );
    assert.equal(
      (menuItems[2] as { menuServiceItemRenderer?: { text?: { runs?: Array<{ text?: string }> } } })
        ?.menuServiceItemRenderer?.text?.runs?.[0]?.text,
      "Don't recommend channel"
    );

    assert.ok(fallbackTile.tileRenderer?.onLongPressCommand?.showMenuCommand);
    assert.ok(fallbackLockup.lockupViewModel?.rendererContext?.commandContext?.onLongPress?.innertubeCommand);
  });

  test('handles non-video tiles, existing showMenuCommand, missing showMenuCommand, and accessibility text normalization', () => {
    const existingShowMenuTile: FeedItem = {
      tileRenderer: {
        contentType: 'TILE_CONTENT_TYPE_VIDEO',
        contentId: 'v-has-show',
        onLongPressCommand: {
          showMenuCommand: { menu: { menuRenderer: { items: [{ keepExisting: true }] } } },
        },
        menu: {
          menuRenderer: {
            items: [{ menuServiceItemRenderer: { text: { simpleText: 'keep menu' } } }],
          },
        },
      },
    };
    const nonVideoTile: FeedItem = {
      tileRenderer: { contentType: 'TILE_CONTENT_TYPE_CHANNEL', contentId: 'chan1' },
    };
    const menuNoShowCmd: FeedItem = {
      tileRenderer: {
        contentType: 'TILE_CONTENT_TYPE_VIDEO',
        contentId: 'v-menu-no-show',
        onLongPressCommand: {
          signalAction: { signal: 'OTHER' },
        },
        menu: {
          menuRenderer: {
            items: [
              { menuServiceItemRenderer: { text: { runs: [{ text: 'save to watch later' }] } } },
              { menuNavigationItemRenderer: { text: { runs: [{ text: 'add to queue' }] }, navigationEndpoint: {} } },
              { menuServiceItemRenderer: { text: { fallback: true } } },
            ],
          },
        },
      },
    };
    const plainTextTile: FeedItem = {
      tileRenderer: {
        contentType: 'TILE_CONTENT_TYPE_VIDEO',
        contentId: 'v-plain-text',
        menu: {
          menuRenderer: {
            items: [
              {
                menuServiceItemRenderer: {
                  text: { accessibility: { accessibilityData: { label: 'not interested' } } },
                },
              },
            ],
          },
        },
      },
    };
    addLongPress(null as unknown as Parameters<typeof addLongPress>[0]);
    const emptyItem = {};
    const shortsStyledTile = { tileRenderer: { style: 'TILE_STYLE_YTLR_SHORTS' } };
    const navMenuTile = {
      tileRenderer: {
        contentId: 'navMenu1',
        style: 'TILE_STYLE_YTLR_DEFAULT',
        onLongPressCommand: {
          showMenuCommand: {},
          showEngagementPanelEndpoint: {
            identifier: { tag: 'fb-panel' },
            globalConfiguration: { params: 'fb-params' },
          },
        },
        menu: {
          menuRenderer: {
            items: [
              null as unknown as Record<string, unknown>,
              { menuNavigationItemRenderer: { text: 'go to channel' } },
              { menuNavigationItemRenderer: { text: { simpleText: 'GO TO CHANNEL' } } },
              {
                menuNavigationItemRenderer: {
                  text: { simpleText: 'Go to channel' },
                  navigationEndpoint: { feedbackToken: 'nav-fb' },
                },
              },
              {
                menuNavigationItemRenderer: {
                  text: { simpleText: 'Save to playlist' },
                  navigationEndpoint: { addToPlaylistEndpoint: {} },
                },
              },
            ],
          },
        },
      },
    };
    const collectionLockup: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'collVid1',
        contentImage: {
          collectionThumbnailViewModel: {
            primaryThumbnail: {
              thumbnailViewModel: {
                image: { sources: [{ url: 'https://i.ytimg.com/vi/collVid1/hq720.jpg', width: 1280, height: 720 }] },
              },
            },
          },
        },
        metadata: { lockupMetadataViewModel: { title: { content: 'Collection Video' } } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { watchEndpoint: { videoId: 'collVid1' } } } },
        },
      },
    };
    const incompleteLockup: FeedItem = {
      lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_VIDEO', contentId: 'noThumb' },
    };
    addLongPress([
      existingShowMenuTile,
      nonVideoTile,
      menuNoShowCmd,
      plainTextTile,
      emptyItem,
      shortsStyledTile,
      navMenuTile,
      collectionLockup,
      incompleteLockup,
    ]);
    assert.equal(navMenuTile.tileRenderer.menu.menuRenderer.items.length, 4);
    assert.ok(collectionLockup.lockupViewModel?.rendererContext?.commandContext?.onLongPress?.innertubeCommand);
    assert.deepEqual(existingShowMenuTile.tileRenderer?.onLongPressCommand?.showMenuCommand?.menu, {
      menuRenderer: { items: [{ keepExisting: true }] },
    });
    assert.ok(menuNoShowCmd.tileRenderer?.onLongPressCommand?.showMenuCommand);
    assert.equal(
      (
        menuNoShowCmd.tileRenderer?.menu?.menuRenderer?.items?.[0] as {
          menuServiceItemRenderer?: { text?: { runs?: Array<{ text?: string }> } };
        }
      )?.menuServiceItemRenderer?.text?.runs?.[0]?.text,
      'Save to Watch later'
    );
    assert.equal(
      (
        plainTextTile.tileRenderer?.menu?.menuRenderer?.items?.[0] as {
          menuServiceItemRenderer?: { text?: { runs?: Array<{ text?: string }> } };
        }
      )?.menuServiceItemRenderer?.text?.runs?.[0]?.text,
      'Not interested'
    );
  });

  test('synthesises a showMenuCommand for lockups with menus, and never throws without a command context', () => {
    const menuLockupNoShow: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-menu-1',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        menu: {
          menuRenderer: {
            items: [
              { menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } },
              {
                menuNavigationItemRenderer: {
                  text: { simpleText: 'Save to playlist' },
                  navigationEndpoint: { addToPlaylistEndpoint: {} },
                },
              },
            ],
          },
        },
        rendererContext: {
          commandContext: {
            onLongPress: {
              innertubeCommand: {
                showEngagementPanelEndpoint: {
                  identifier: { tag: 'lv-panel' },
                  globalConfiguration: { params: 'lv-params' },
                },
              },
            },
          },
        },
      },
    };
    const menuLockupNoContext: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-menu-2',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        menu: {
          menuRenderer: {
            items: [{ menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } }],
          },
        },
      },
    };
    const menuLockupHasShow: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-menu-3',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        rendererContext: {
          commandContext: {
            onLongPress: {
              innertubeCommand: {
                showMenuCommand: {
                  menu: {
                    menuRenderer: {
                      items: [{ menuServiceItemRenderer: { text: { simpleText: 'keep me' } } }],
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const menuLockupEmptyContext: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-menu-4',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        menu: {
          menuRenderer: {
            items: [{ menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } }],
          },
        },
        rendererContext: {},
      },
    };
    const menuLockupEmptyCommandContext: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-menu-5',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        menu: {
          menuRenderer: {
            items: [{ menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } }],
          },
        },
        rendererContext: { commandContext: {} },
      },
    };
    const menuLockupNoContentId: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        menu: {
          menuRenderer: {
            items: [{ menuServiceItemRenderer: { text: { simpleText: 'save to watch later' } } }],
          },
        },
        rendererContext: {
          commandContext: {
            onLongPress: {
              innertubeCommand: {
                showEngagementPanelEndpoint: {
                  identifier: { tag: 'lv-panel-5' },
                  globalConfiguration: { params: 'lv-params-5' },
                },
              },
            },
          },
        },
      },
    };
    const fallbackLockupNoContext: FeedItem = {
      lockupViewModel: {
        contentId: 'lv-fallback-6',
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: 'https://i.ytimg.com/vi/lv-fallback-6/hq720.jpg', width: 1280, height: 720 }] },
          },
        },
        metadata: { lockupMetadataViewModel: { title: { content: 'No Context Video' } } },
      },
    };

    addLongPress([
      menuLockupNoShow,
      menuLockupNoContext,
      menuLockupHasShow,
      menuLockupEmptyContext,
      menuLockupEmptyCommandContext,
      menuLockupNoContentId,
      fallbackLockupNoContext,
    ]);

    // Menu cleaned (playlist pruned, label normalised, feedback restored)
    // and a showMenuCommand synthesised under the innertubeCommand wrapper.
    const noShowItems = getExistingMenuItemLists(menuLockupNoShow)[0] ?? [];
    assert.equal(noShowItems.length, 3);
    assert.equal(
      (noShowItems[0] as { menuServiceItemRenderer?: { text?: { simpleText?: string } } })?.menuServiceItemRenderer
        ?.text?.simpleText,
      'Save to Watch later'
    );
    assert.deepEqual(menuLockupNoShow.lockupViewModel?.rendererContext?.commandContext?.onLongPress, {
      innertubeCommand: { showMenuCommand: { contentId: 'lv-menu-1' } },
    });

    // No command context to attach to: the menu is still cleaned, nothing
    // is attached, and nothing throws.
    const noContextItems = getExistingMenuItemLists(menuLockupNoContext)[0] ?? [];
    assert.equal(noContextItems.length, 1);
    assert.equal(
      (noContextItems[0] as { menuServiceItemRenderer?: { text?: { simpleText?: string } } })?.menuServiceItemRenderer
        ?.text?.simpleText,
      'Save to Watch later'
    );
    assert.equal(menuLockupNoContext.lockupViewModel?.rendererContext, undefined);
    assert.deepEqual(menuLockupEmptyContext.lockupViewModel?.rendererContext, {});
    const noContentIdCmd = menuLockupNoContentId.lockupViewModel?.rendererContext?.commandContext?.onLongPress as
      | Record<string, unknown>
      | undefined;
    assert.equal(noContentIdCmd?.['showMenuCommand'], undefined);

    // An existing showMenuCommand is left alone.
    assert.deepEqual(menuLockupHasShow.lockupViewModel?.rendererContext?.commandContext?.onLongPress, {
      innertubeCommand: {
        showMenuCommand: {
          menu: {
            menuRenderer: {
              items: [{ menuServiceItemRenderer: { text: { simpleText: 'keep me' } } }],
            },
          },
        },
      },
    });

    // An empty command context still takes the synthesised command.
    assert.deepEqual(menuLockupEmptyCommandContext.lockupViewModel?.rendererContext?.commandContext?.onLongPress, {
      innertubeCommand: { showMenuCommand: { contentId: 'lv-menu-5' } },
    });

    // Fallback path without a command context: skipped, not thrown.
    assert.equal(fallbackLockupNoContext.lockupViewModel?.rendererContext, undefined);
  });
});
