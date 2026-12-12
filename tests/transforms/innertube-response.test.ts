import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { transformInnertubeResponseSync } from '../../mods/transforms/innertube-response.ts';
import { clearStoredStreamingFormats, readStoredStreamingFormats } from '../../mods/utils/streaming-formats.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('innertube-response previews per page', () => {
  test('strips the previews of an object first enriched on the feed when a watch page parses it again', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);

    const tile: { tileRenderer: Record<string, unknown> } = {
      tileRenderer: {
        contentId: 'prev1',
        onSelectCommand: { watchEndpoint: { videoId: 'prev1' } },
        metadata: { tileMetadataRenderer: { title: { simpleText: 't' } } },
      },
    };
    const payload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items: [tile] } } } }],
                },
              },
            },
          },
        },
      },
    };

    // The feed adds the inline preview command.
    transformInnertubeResponseSync(payload);
    assert.ok(tile.tileRenderer['onFocusCommand']);

    // The same item object, reached from a fresh watch-page payload: the
    // preview is stripped (a payload container is parsed once, so the item
    // object is what has to be re-enriched).
    const watchPayload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items: [tile] } } } }],
                },
              },
            },
          },
        },
      },
    };
    globals['window'] = { location: { hash: '#/watch?v=prev1', search: '' } };
    transformInnertubeResponseSync(watchPayload);
    assert.deepEqual(tile.tileRenderer['onFocusCommand'], {});

    // Third leg: back on the feed, the same object gains its preview again
    // (the recorded mode flipped, instead of the stale "already enriched"
    // state suppressing it), and a fourth leg strips it once more.
    const feedAgainPayload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items: [tile] } } } }],
                },
              },
            },
          },
        },
      },
    };
    globals['window'] = { location: { hash: '#/', search: '' } };
    transformInnertubeResponseSync(feedAgainPayload);
    // Re-injection wraps the preview in a command executor around the
    // emptied command left by stripping.
    assert.ok(JSON.stringify(tile.tileRenderer['onFocusCommand']).includes('startInlinePlaybackCommand'));

    const watchAgainPayload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items: [tile] } } } }],
                },
              },
            },
          },
        },
      },
    };
    globals['window'] = { location: { hash: '#/watch?v=prev1', search: '' } };
    transformInnertubeResponseSync(watchAgainPayload);
    // Stripped again: no preview command remains anywhere in the (now
    // executor-wrapped) focus command.
    assert.ok(!JSON.stringify(tile.tileRenderer['onFocusCommand']).includes('startInlinePlaybackCommand'));
  });
});

describe('innertube-response emptied rows', () => {
  test('drops a section row whose entries were all hidden and keeps one with entries', () => {
    const row = (contents: unknown[]): Record<string, unknown> => ({ sectionListRenderer: { contents } });
    const payload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    row([{ feedNudgeRenderer: {} }]),
                    row([
                      {
                        shelfRenderer: {
                          content: {
                            horizontalListRenderer: {
                              items: [
                                {
                                  tileRenderer: {
                                    contentId: 'keep1',
                                    onSelectCommand: { watchEndpoint: { videoId: 'keep1' } },
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ]),
                  ],
                },
              },
            },
          },
        },
      },
    };

    transformInnertubeResponseSync(payload);

    const rows = payload.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer
      .contents as Array<{ sectionListRenderer: { contents: unknown[] } }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.sectionListRenderer.contents.length, 1);

    // A rich grid row emptied the same way is dropped too, and a row without
    // a contents list is left alone.
    const grid = {
      richGridRenderer: {
        contents: [{ richItemRenderer: { content: { feedNudgeRenderer: {} } } }],
      },
    };
    const emptyGrid = { richGridRenderer: {} };
    const gridPayload = {
      contents: {
        tvBrowseRenderer: {
          content: { tvSurfaceContentRenderer: { content: { sectionListRenderer: { contents: [grid, emptyGrid] } } } },
        },
      },
    };
    transformInnertubeResponseSync(gridPayload);
    const gridRows = gridPayload.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer
      .contents as unknown[];
    assert.deepEqual(gridRows, [emptyGrid]);
  });
});

describe('innertube-response synchronous transforms', () => {
  test('isolates a feed item whose getter throws during enrichment and retries it later', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['console']);
    const errors: unknown[][] = [];
    globals['console'] = {
      error: (...args: unknown[]) => {
        errors.push(args);
      },
      warn: () => {},
      log: () => {},
      info: () => {},
      debug: () => {},
    };

    const makeItem = (id: string) => ({
      tileRenderer: {
        contentId: id,
        style: 'TILE_STYLE_YTLR_DEFAULT',
        onSelectCommand: { watchEndpoint: { videoId: id } },
        header: {
          tileHeaderRenderer: {
            thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480 }] },
          },
        },
      },
    });
    const makePayload = (items: unknown[]) => ({
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items } } } }],
                },
              },
            },
          },
        },
      },
    });

    // Thumbnail reads succeed through the filter stage, then throw during
    // the per-item thumbnail upgrade (the identity walk skips thumbnail
    // keys, so only the enrichment pass trips on it). The counter threshold
    // counts reads from the filter stage onward; shelf containers no longer
    // descend into items with the badge walk, so fewer reads precede it.
    let thumbReads = 0;
    const badItem = makeItem('bbbb12345');
    const realThumb = { thumbnails: [{ url: 'https://i.ytimg.com/vi/bbbb12345/hqdefault.jpg', width: 480 }] };
    Object.defineProperty(badItem.tileRenderer.header.tileHeaderRenderer, 'thumbnail', {
      get() {
        thumbReads++;
        if (thumbReads >= 2) throw new Error('thumb getter boom');
        return realThumb;
      },
    });
    const goodItem = makeItem('good1234');

    assert.doesNotThrow(() => transformInnertubeResponseSync(makePayload([badItem, goodItem])));
    assert.ok(
      errors.some((args) => String(args[0]).includes('Feed item enrichment failed')),
      'per-item enrichment failure is isolated and logged'
    );
    // The healthy sibling was still enriched (thumbnail upgraded, long-press added).
    const goodTile = goodItem.tileRenderer as unknown as Record<string, unknown>;
    assert.ok(JSON.stringify(goodTile).includes('hq720'));
    assert.ok('onFocusCommand' in goodTile);

    // The bad item was not marked enriched, so a later payload retries it
    // (thumbnail reads increase again instead of it being skipped forever).
    const readsBefore = thumbReads;
    transformInnertubeResponseSync(makePayload([badItem]));
    assert.ok(thumbReads > readsBefore, 'unmarked bad item is retried on the next payload');
  });

  test('transforms tvBrowseRenderer home feed shelves synchronously', () => {
    const homePayload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    { feedNudgeRenderer: {} },
                    { adSlotRenderer: {} },
                    {
                      shelfRenderer: {
                        content: {
                          horizontalListRenderer: {
                            items: [
                              { adSlotRenderer: {} },
                              {
                                tileRenderer: {
                                  contentId: 'abc123',
                                  style: 'TILE_STYLE_YTLR_DEFAULT',
                                  onSelectCommand: {
                                    watchEndpoint: { videoId: 'abc123' },
                                  },
                                  header: {
                                    tileHeaderRenderer: {
                                      thumbnail: {
                                        thumbnails: [
                                          { url: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg', width: 480 },
                                        ],
                                      },
                                    },
                                  },
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    };

    const parsed = transformInnertubeResponseSync(homePayload) as {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: Array<{
                    shelfRenderer: {
                      content: {
                        horizontalListRenderer: {
                          items: Array<{
                            tileRenderer: {
                              onFocusCommand?: {
                                startInlinePlaybackCommand?: {
                                  playbackEndpoint?: { watchEndpoint?: { videoId?: string } };
                                };
                              };
                              header: {
                                tileHeaderRenderer: {
                                  thumbnail: { thumbnails: Array<{ url: string }> };
                                };
                              };
                            };
                          }>;
                        };
                      };
                    };
                  }>;
                };
              };
            };
          };
        };
      };
    };
    const shelves =
      parsed.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents;
    assert.equal(shelves.length, 1);

    const items = shelves[0]?.shelfRenderer.content.horizontalListRenderer.items;
    assert.equal(items?.length, 1);
    assert.equal(
      items?.[0]?.tileRenderer.onFocusCommand?.startInlinePlaybackCommand?.playbackEndpoint?.watchEndpoint?.videoId,
      'abc123'
    );
    assert.equal(
      items?.[0]?.tileRenderer.header.tileHeaderRenderer.thumbnail.thumbnails[0]?.url,
      'https://i.ytimg.com/vi/abc123/hq720.jpg?v=1'
    );

    // Ensure native settings payloads pass through untouched.
    const settingsPayload = {
      title: { runs: [{ text: 'Settings' }] },
      items: [{ settingCategoryCollectionRenderer: { categoryId: 'ABOUT', items: [] } }],
    };
    transformInnertubeResponseSync(settingsPayload);
    assert.equal(settingsPayload.items.length, 1);

    // Non-record / irrelevant / duplicate objects short-circuit cleanly.
    assert.equal(transformInnertubeResponseSync(null), null);
    assert.deepEqual(transformInnertubeResponseSync({ unrelated: true }), { unrelated: true });
    assert.equal(transformInnertubeResponseSync(homePayload), homePayload);

    // Verify Previous/Next transport controls are stripped while Like and Comments remain intact.
    const nextPayload = {
      transportControls: {
        transportControlsRenderer: {
          skipPreviousButton: { buttonRenderer: {} },
          skipNextButton: { buttonRenderer: {} },
          promotedActions: [
            {
              type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_PREVIOUS',
              button: { buttonRenderer: { icon: { iconType: 'SKIP_PREVIOUS' } } },
            },
            {
              type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT',
              button: {
                buttonRenderer: {
                  icon: { iconType: 'SKIP_NEXT' },
                  navigationEndpoint: { signalAction: { signal: 'PLAYER_PLAY_NEXT' } },
                },
              },
            },
            {
              type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT',
              button: {
                buttonRenderer: {
                  icon: { iconType: 'SKIP_NEXT' },
                  navigationEndpoint: { customAction: { action: 'SKIP', parameters: { time: 42 } } },
                },
              },
            },
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON', button: { likeButtonRenderer: {} } },
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_COMMENTS', button: { buttonRenderer: {} } },
          ],
        },
      },
    };
    transformInnertubeResponseSync(nextPayload);
    const tc = nextPayload.transportControls.transportControlsRenderer;
    // Native Previous/Next are kept (user call): only unwanted buttons strip.
    assert.equal('skipPreviousButton' in tc, true);
    assert.equal('skipNextButton' in tc, true);
    assert.deepEqual(
      tc.promotedActions.map((entry) => entry.type),
      [
        'TRANSPORT_CONTROLS_BUTTON_TYPE_PREVIOUS',
        'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT',
        'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT',
        'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON',
        'TRANSPORT_CONTROLS_BUTTON_TYPE_COMMENTS',
      ]
    );

    // A direct transportControlsRenderer (no transportControls wrapper) must
    // reach the transport stage through the pipeline gates, not just the
    // standalone transform.
    const directPayload = {
      transportControlsRenderer: {
        promotedActions: [
          { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT' },
          { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON', button: { likeButtonRenderer: {} } },
        ],
      },
    };
    transformInnertubeResponseSync(directPayload);
    assert.deepEqual(
      directPayload.transportControlsRenderer.promotedActions.map((entry) => entry.type),
      ['TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT', 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON']
    );
  });

  test('filters Channels you watch and Explore more topics across listMutationCommand and standalone headers', () => {
    const payload = {
      onResponseReceivedCommands: [
        {
          listMutationCommand: {
            operations: {
              operations: [
                {
                  insertItemSectionContent: {
                    contents: [
                      { sectionHeaderViewModel: { headline: { text: { content: 'Channels you watch' } } } },
                      { shelfRenderer: { content: { horizontalListRenderer: { items: [] } } } },
                      {
                        shelfRenderer: {
                          headerRenderer: { shelfHeaderRenderer: { title: { simpleText: 'Explore more topics' } } },
                        },
                      },
                      {
                        shelfRenderer: {
                          headerRenderer: { shelfHeaderRenderer: { title: { simpleText: 'Recommended' } } },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      ],
    };

    transformInnertubeResponseSync(payload);
    const contents =
      payload.onResponseReceivedCommands[0]?.listMutationCommand.operations.operations[0]?.insertItemSectionContent
        .contents ?? [];
    assert.equal(contents.length, 1);
    assert.equal(
      (
        contents[0] as {
          shelfRenderer?: { headerRenderer?: { shelfHeaderRenderer?: { title?: { simpleText?: string } } } };
        }
      )?.shelfRenderer?.headerRenderer?.shelfHeaderRenderer?.title?.simpleText,
      'Recommended'
    );
  });

  test('transforms richSectionRenderer, continuationContents, browse actions, secondary nav, and watchNext pivot', () => {
    const payload = {
      endscreen: { endscreenRenderer: {} },
      messages: [{ youThereRenderer: {} }, { mealbarPromoRenderer: {} }],
      contents: {
        singleColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                content: {
                  richGridRenderer: {
                    contents: [
                      {
                        richSectionRenderer: {
                          content: {
                            richShelfRenderer: {
                              contents: [
                                { adSlotRenderer: {} },
                                {
                                  richItemRenderer: {
                                    content: {
                                      tileRenderer: {
                                        contentId: 'richVid1',
                                        style: 'TILE_STYLE_YTLR_DEFAULT',
                                        onSelectCommand: { watchEndpoint: { videoId: 'richVid1' } },
                                        header: {
                                          tileHeaderRenderer: {
                                            thumbnail: {
                                              thumbnails: [
                                                { url: 'https://i.ytimg.com/vi/richVid1/hqdefault.jpg', width: 480 },
                                              ],
                                            },
                                          },
                                        },
                                      },
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                      {
                        itemSectionRenderer: {
                          contents: [{ adSlotRenderer: {} }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        singleColumnWatchNextResults: {
          pivot: {
            sectionListRenderer: {
              contents: [
                { alertWithActionsRenderer: {} },
                {
                  shelfRenderer: {
                    content: {
                      items: [
                        { adSlotRenderer: {} },
                        {
                          tileRenderer: {
                            contentId: 'pivotVid1',
                            style: 'TILE_STYLE_YTLR_DEFAULT',
                            onSelectCommand: { watchEndpoint: { videoId: 'pivotVid1' } },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      },
      tvBrowseContent: {
        tvSecondaryNavRenderer: {
          sections: [
            {
              tvSecondaryNavSectionRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      title: 'SubA',
                      endpoint: { browseEndpoint: { browseId: 'UC1' } },
                      content: {
                        tvSurfaceContentRenderer: {
                          content: {
                            gridRenderer: {
                              items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'subVid1' } }],
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      continuationContents: {
        sectionListContinuation: {
          contents: [{ adSlotRenderer: {} }, { shelfRenderer: { title: { simpleText: 'ContShelf' } } }],
        },
        horizontalListContinuation: {
          items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'hCont1' } }],
        },
        gridContinuation: {
          items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'gCont1' } }],
        },
        tvSurfaceContentContinuation: {
          content: {
            sectionListRenderer: {
              contents: [{ adSlotRenderer: {} }, { shelfRenderer: { title: { simpleText: 'SurfCont' } } }],
            },
          },
        },
      },
      onResponseReceivedActions: [
        {
          reloadContinuationItemsCommand: {
            continuationItems: [
              { adSlotRenderer: {} },
              {
                sectionListContinuation: {
                  contents: [{ adSlotRenderer: {} }, { shelfRenderer: { title: { simpleText: 'ReloadCont' } } }],
                },
              },
            ],
          },
        },
        {
          appendContinuationItemsAction: {
            continuationItems: [
              {
                tvSurfaceContentContinuation: {
                  content: {
                    gridRenderer: {
                      items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'appendVid1' } }],
                    },
                  },
                },
              },
            ],
          },
        },
        {
          replaceEnclosingAction: {
            item: {
              tileRenderer: {
                contentId: 'repVid1',
                style: 'TILE_STYLE_YTLR_DEFAULT',
                onSelectCommand: { watchEndpoint: { videoId: 'repVid1' } },
              },
            },
          },
        },
      ],
    };

    transformInnertubeResponseSync(payload);

    assert.equal(payload.endscreen, null);
    assert.equal(payload.messages.length, 1);

    const richGridContents =
      payload.contents.singleColumnBrowseResultsRenderer.tabs[0]?.tabRenderer.content.richGridRenderer.contents ?? [];
    assert.equal(richGridContents.length, 1);

    const pivotContents = payload.contents.singleColumnWatchNextResults.pivot.sectionListRenderer.contents;
    assert.equal(pivotContents.length, 1);
    const pivotItems = (
      pivotContents[0] as { shelfRenderer?: { content?: { items?: Array<Record<string, unknown>> } } }
    )?.shelfRenderer?.content?.items;
    assert.equal(pivotItems?.length, 1);
    assert.equal((pivotItems?.[0]?.['tileRenderer'] as Record<string, unknown>)?.['onFocusCommand'], undefined);

    assert.equal(payload.continuationContents.sectionListContinuation.contents.length, 1);
    assert.equal(payload.continuationContents.horizontalListContinuation.items.length, 1);
    assert.equal(payload.continuationContents.gridContinuation.items.length, 1);
    assert.equal(
      payload.continuationContents.tvSurfaceContentContinuation.content.sectionListRenderer.contents.length,
      1
    );
  });

  test('strips nested playerResponse noise, handles direct list/action/nav paths, and isolates broken getters', () => {
    const playerNestedPayload = {
      playerResponse: {
        adPlacements: [{}],
        endscreen: { endscreenRenderer: {} },
        messages: [{ youThereRenderer: {} }, { mealbarPromoRenderer: {} }],
        streamingData: {
          adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4', audioTrack: { id: 'en.4', displayName: 'English' } }],
        },
      },
      overlay: {
        reelPlayerOverlayRenderer: {},
      },
    };
    transformInnertubeResponseSync(playerNestedPayload);
    assert.deepEqual(playerNestedPayload.playerResponse.adPlacements, []);
    assert.equal(playerNestedPayload.playerResponse.endscreen, null);
    assert.equal(playerNestedPayload.playerResponse.messages.length, 1);

    const replacePaid = {
      onResponseReceivedCommand: {
        replaceEnclosingAction: {
          item: { tileRenderer: { onSelectCommand: { ypcGetOffersEndpoint: {} } } },
        },
      },
    };
    transformInnertubeResponseSync(replacePaid);
    assert.equal('item' in replacePaid.onResponseReceivedCommand.replaceEnclosingAction, false);

    const complexPayload: Record<string, unknown> = {
      tvBrowseContent: {
        tvSecondaryNavRenderer: {
          sections: [
            {
              tvSecondaryNavSectionRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      title: 'Zebra Tab',
                      endpoint: { browseEndpoint: { browseId: 'FEhistory' } },
                      content: {
                        tvSurfaceContentRenderer: {
                          content: {
                            gridRenderer: { items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'h1' } }] },
                          },
                        },
                      },
                    },
                  },
                  {
                    tabRenderer: {
                      title: 'Alpha Tab',
                      endpoint: { browseEndpoint: { browseId: 'FElibrary' } },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      contents: {
        sectionListRenderer: {
          contents: [
            {
              richSectionRenderer: {
                content: {
                  horizontalListRenderer: { items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'rs1' } }] },
                },
              },
            },
            {
              sectionListRenderer: {
                contents: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'nestedSl1' } }],
              },
            },
            {
              horizontalListRenderer: {
                items: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'hl1' } }],
              },
            },
          ],
        },
      },
      onResponseReceivedCommand: {
        replaceEnclosingAction: { item: { adSlotRenderer: {} } },
      },
      listMutationCommand: {
        operations: {
          operations: [
            {
              insertItemSectionContent: {
                contents: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'lm1' } }],
              },
            },
          ],
        },
      },
      onResponseReceivedActions: [
        {
          replaceEnclosingAction: { item: { surveyRenderer: {} } },
        },
      ],
    };

    transformInnertubeResponseSync(complexPayload);
    const navTabs =
      (
        complexPayload['tvBrowseContent'] as {
          tvSecondaryNavRenderer: {
            sections: Array<{ tvSecondaryNavSectionRenderer: { tabs: Array<{ tabRenderer: { title: string } }> } }>;
          };
        }
      ).tvSecondaryNavRenderer.sections[0]?.tvSecondaryNavSectionRenderer.tabs ?? [];
    assert.deepEqual(
      navTabs.map((t) => t.tabRenderer.title),
      ['Zebra Tab', 'Alpha Tab']
    );
    assert.equal(
      'item' in
        (complexPayload['onResponseReceivedCommand'] as { replaceEnclosingAction: Record<string, unknown> })
          .replaceEnclosingAction,
      false
    );
    const firstAction = (
      complexPayload['onResponseReceivedActions'] as Array<{ replaceEnclosingAction: Record<string, unknown> }>
    )[0];
    assert.equal(firstAction ? 'item' in firstAction.replaceEnclosingAction : true, false);

    // Per-stage try/catch handles throwing getters cleanly.
    const origError = console.error;
    let errorCount = 0;
    console.error = () => {
      errorCount++;
    };
    try {
      const broken = {
        adPlacements: [],
        get endscreen() {
          throw new Error('bad getter');
        },
      };
      transformInnertubeResponseSync(broken);
      assert.equal(errorCount, 1);
    } finally {
      console.error = origError;
    }
  });

  test('records the ordered adaptive formats for the player bar codec labels', (t) => {
    t.after(() => clearStoredStreamingFormats());
    clearStoredStreamingFormats();

    // A /player payload: top-level streamingData + videoDetails.
    transformInnertubeResponseSync({
      videoDetails: { videoId: 'vidA' },
      streamingData: {
        adaptiveFormats: [
          { itag: 399, mimeType: 'video/mp4; codecs="av01.0.08M.08"', qualityLabel: '1080p', height: 1080 },
          { itag: 251, mimeType: 'audio/webm; codecs="opus"' },
        ],
      },
    });
    assert.deepEqual(readStoredStreamingFormats('vidA'), [
      { itag: 399, qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="av01.0.08M.08"', isAudio: false },
      { itag: 251, qualityLabel: null, height: 0, mimeType: 'audio/webm; codecs="opus"', isAudio: true },
    ]);

    // A /next payload: nested playerResponse streamingData + videoDetails.
    transformInnertubeResponseSync({
      playerResponse: {
        videoDetails: { videoId: 'vidB' },
        streamingData: {
          adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"' }],
        },
      },
    });
    assert.deepEqual(readStoredStreamingFormats('vidB'), [
      { itag: 140, qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="mp4a.40.2"', isAudio: true },
    ]);
    assert.equal(readStoredStreamingFormats('vidA'), null);

    // No video id: nothing is recorded, and the previous snapshot survives.
    transformInnertubeResponseSync({
      streamingData: {
        adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"' }],
      },
    });
    assert.deepEqual(readStoredStreamingFormats('vidB'), [
      { itag: 140, qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="mp4a.40.2"', isAudio: true },
    ]);
  });

  test('gates inline preview injection off during active Watch/Shorts playback and on Watch/next continuations', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);

    const fakeLocation = { hash: '#/watch?v=mainVid', search: '' };
    globals['window'] = { location: fakeLocation };
    globals['document'] = { body: { classList: { contains: () => false } } };

    const makeTile = (
      videoId: string
    ): {
      tileRenderer: {
        contentId: string;
        style: string;
        onSelectCommand: { watchEndpoint: { videoId: string } };
        onFocusCommand?: unknown;
      };
    } => ({
      tileRenderer: {
        contentId: videoId,
        style: 'TILE_STYLE_YTLR_DEFAULT',
        onSelectCommand: { watchEndpoint: { videoId } },
      },
    });

    const watchContinuationPayload = {
      continuationContents: {
        horizontalListContinuation: { items: [makeTile('sugH1')] },
        sectionListContinuation: {
          contents: [{ shelfRenderer: { content: { horizontalListRenderer: { items: [makeTile('sugS1')] } } } }],
        },
      },
      onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [makeTile('sugAct1')] } }],
    };
    transformInnertubeResponseSync(watchContinuationPayload);
    assert.equal(
      watchContinuationPayload.continuationContents.horizontalListContinuation.items[0]?.tileRenderer.onFocusCommand,
      undefined
    );
    assert.equal(
      watchContinuationPayload.continuationContents.sectionListContinuation.contents[0]?.shelfRenderer.content
        .horizontalListRenderer.items[0]?.tileRenderer.onFocusCommand,
      undefined
    );
    assert.equal(
      watchContinuationPayload.onResponseReceivedActions[0]?.appendContinuationItemsAction.continuationItems[0]
        ?.tileRenderer.onFocusCommand,
      undefined
    );

    fakeLocation.hash = '#/';
    const watchNextPayload = {
      playerOverlays: { playerOverlayRenderer: {} },
      continuationContents: {
        horizontalListContinuation: { items: [makeTile('sugOverlay1')] },
      },
    };
    transformInnertubeResponseSync(watchNextPayload);
    assert.equal(
      watchNextPayload.continuationContents.horizontalListContinuation.items[0]?.tileRenderer.onFocusCommand,
      undefined
    );

    const homeContinuationPayload = {
      continuationContents: {
        horizontalListContinuation: { items: [makeTile('homeSug1')] },
      },
    };
    transformInnertubeResponseSync(homeContinuationPayload);
    assert.ok(
      homeContinuationPayload.continuationContents.horizontalListContinuation.items[0]?.tileRenderer.onFocusCommand
    );
  });

  test('[M5] processShelvesSync filters direct browse items once instead of double-scanning badges', () => {
    let badgeReads = 0;
    const tile: Record<string, unknown> = {
      contentId: 'directOnce1',
      style: 'TILE_STYLE_YTLR_DEFAULT',
      onSelectCommand: { watchEndpoint: { videoId: 'directOnce1' } },
    };
    Object.defineProperty(tile, 'badges', {
      enumerable: true,
      get() {
        badgeReads++;
        return [{ metadataBadgeRenderer: { label: 'HD' } }];
      },
    });

    const browsePayload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{ tileRenderer: tile }],
                },
              },
            },
          },
        },
      },
    };

    transformInnertubeResponseSync(browsePayload);
    assert.equal(badgeReads, 1);
  });

  test('handles malformed list slots, richItemRenderer replace actions, non-record continuations, and missing tabs', () => {
    const edgePayload: Record<string, unknown> = {
      tvBrowseContent: {
        tvSecondaryNavRenderer: {
          sections: [null, { tvSecondaryNavSectionRenderer: { tabs: 'not-an-array' } }],
        },
      },
      contents: {
        sectionListRenderer: {
          contents: [
            null,
            { sectionHeaderViewModel: { headline: { text: { content: 'Channels you watch' } } } },
            { tileRenderer: { contentId: 'afterHiddenHeader' } },
          ],
        },
      },
      continuationContents: {
        tvSurfaceContentContinuation: { content: 'invalid-content' },
      },
      onResponseReceivedActions: [
        null,
        { appendContinuationItemsAction: { continuationItems: [null] } },
        {
          replaceEnclosingAction: {
            item: {
              richItemRenderer: {
                content: { tileRenderer: { onSelectCommand: { ypcGetOffersEndpoint: {} } } },
              },
            },
          },
        },
        {
          replaceEnclosingAction: {
            item: {
              richItemRenderer: {},
            },
          },
        },
      ],
    };

    transformInnertubeResponseSync(edgePayload);
    transformInnertubeResponseSync({ tvBrowseContent: { sectionListRenderer: { contents: [] } } });
    const actions = edgePayload['onResponseReceivedActions'] as Array<{
      replaceEnclosingAction?: Record<string, unknown>;
    }>;
    assert.equal('item' in (actions[2]?.replaceEnclosingAction ?? {}), false);
    assert.ok(actions[3]?.replaceEnclosingAction?.['item']);

    // Browse payloads do not invoke injectChapters on feed frameworkUpdates; videoDetails payloads do.
    let browseFwRead = false;
    const browseWithFramework = {
      contents: { sectionListRenderer: { contents: [] } },
      frameworkUpdates: {
        get entityBatchUpdate() {
          browseFwRead = true;
          return { mutations: [] };
        },
      },
    };
    transformInnertubeResponseSync(browseWithFramework);
    assert.equal(browseFwRead, false);

    const playerWithChapters: Record<string, unknown> = {
      videoDetails: {
        videoId: 'chapGate001',
        lengthSeconds: '120',
        shortDescription: '0:00 Intro\n1:00 Main',
      },
    };
    transformInnertubeResponseSync(playerWithChapters);
    assert.ok(playerWithChapters['frameworkUpdates']);
  });

  test('a throwing stage logs its name and does not stop later stages', () => {
    const origError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const payload: Record<string, unknown> = {
        streamingData: {
          get adaptiveFormats() {
            throw new Error('adaptiveFormats boom');
          },
        },
        captions: {
          playerCaptionsTracklistRenderer: { captionsInitialState: 'CAPTIONS_INITIAL_STATE_ON_REQUIRED' },
        },
      };
      transformInnertubeResponseSync(payload);
      // The failing stage is logged with its name, and the later
      // disableAutoCaptions stage still ran.
      assert.equal(errors.length, 1);
      assert.ok(errors.some((args) => typeof args[0] === 'string' && args[0].includes('streamingFormats')));
      const tracklist = (payload['captions'] as Record<string, Record<string, unknown>>)[
        'playerCaptionsTracklistRenderer'
      ];
      assert.equal(tracklist?.['captionsInitialState'], 'CAPTIONS_INITIAL_STATE_OFF_REQUIRED');
    } finally {
      console.error = origError;
    }
  });

  test('a payload that fails outside a stage is not marked processed, so a retry re-processes it', () => {
    const origError = console.error;
    let errorCount = 0;
    console.error = () => {
      errorCount++;
    };
    try {
      let firstAccess = true;
      const contentsObj = {
        sectionListRenderer: {
          contents: [{ adSlotRenderer: {} }, { tileRenderer: { contentId: 'retry1' } }],
        },
      };
      const payload: Record<string, unknown> = {
        adPlacements: [],
        get contents() {
          if (firstAccess) {
            firstAccess = false;
            throw new Error('contents getter boom');
          }
          return contentsObj;
        },
      };
      // First call fails outside any stage (reading contents) and is not marked.
      transformInnertubeResponseSync(payload);
      assert.equal(errorCount, 1);
      assert.equal(contentsObj.sectionListRenderer.contents.length, 2);
      // Retry re-processes the same object: the ad item is filtered out.
      transformInnertubeResponseSync(payload);
      assert.equal(errorCount, 1);
      assert.equal(contentsObj.sectionListRenderer.contents.length, 1);
      assert.deepEqual(contentsObj.sectionListRenderer.contents[0], { tileRenderer: { contentId: 'retry1' } });
    } finally {
      console.error = origError;
    }
  });

  test('a slow stage logs an info naming the stage', () => {
    // Info level: gold TV logcat only surfaces warn/error, and a slow but
    // successful stage is a profiling diagnostic, not a failure.
    const origNow = performance.now;
    const origInfo = console.info;
    const infos: unknown[][] = [];
    console.info = (...args: unknown[]) => {
      infos.push(args);
    };
    const values = [0, 25];
    let i = 0;
    performance.now = () => values[Math.min(i++, values.length - 1)] ?? 0;
    try {
      transformInnertubeResponseSync({ adPlacements: [] });
      assert.equal(infos.length, 1);
      const firstInfo = infos[0];
      assert.ok(firstInfo);
      assert.ok(typeof firstInfo[0] === 'string' && firstInfo[0].includes('stripPlayerNoise'));
      assert.ok(typeof firstInfo[0] === 'string' && firstInfo[0].includes('took'));
    } finally {
      performance.now = origNow;
      console.info = origInfo;
    }
  });

  test('stages still run (without timing) when performance is unavailable', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const origPerformance = globals['performance'];
    const origWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    t.after(() => {
      if (origPerformance === undefined) delete globals['performance'];
      else globals['performance'] = origPerformance;
      console.warn = origWarn;
    });

    const payload = { contents: { sectionListRenderer: { contents: [] } } };

    // performance entirely absent (e.g. a vm sandbox without the API).
    delete globals['performance'];
    assert.equal(transformInnertubeResponseSync(payload), payload);
    assert.equal(warnings.length, 0);

    // performance present but without a now() function.
    globals['performance'] = {};
    const payload2 = { contents: { sectionListRenderer: { contents: [] } } };
    assert.equal(transformInnertubeResponseSync(payload2), payload2);
    assert.equal(warnings.length, 0);
  });

  test('the same item object reached via two shelves is enriched once, not stacked twice', () => {
    const sharedTile = {
      tileRenderer: {
        contentId: 'dup123',
        style: 'TILE_STYLE_YTLR_DEFAULT',
        onSelectCommand: { watchEndpoint: { videoId: 'dup123' } },
        header: {
          tileHeaderRenderer: {
            thumbnail: {
              thumbnails: [{ url: 'https://i.ytimg.com/vi/dup123/hqdefault.jpg', width: 480 }],
            },
          },
        },
      },
    };
    const payload = {
      contents: {
        sectionListRenderer: {
          contents: [
            { shelfRenderer: { content: { horizontalListRenderer: { items: [sharedTile] } } } },
            { shelfRenderer: { content: { horizontalListRenderer: { items: [sharedTile] } } } },
          ],
        },
      },
    };
    transformInnertubeResponseSync(payload);
    const thumbs = sharedTile.tileRenderer.header.tileHeaderRenderer.thumbnail.thumbnails;
    // hq720 prepended exactly once (not stacked by a second enrichment pass).
    assert.equal(thumbs.length, 2);
    assert.equal(thumbs[0]?.url, 'https://i.ytimg.com/vi/dup123/hq720.jpg?v=1');
    assert.equal(thumbs[1]?.url, 'https://i.ytimg.com/vi/dup123/hqdefault.jpg');
  });

  test('processes a captured real-world browse surface without losing shelves', () => {
    // tv-browse-surface.json: real tvSurfaceContentRenderer captured from
    // youtube.com/tv (see tests/fixtures/README.md). The pipeline must run
    // clean over the real shelf shapes and keep the feed populated.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const surface = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-browse-surface.json'), 'utf8')
    ) as Record<string, unknown>;
    const payload = {
      contents: { tvBrowseRenderer: { content: surface } },
    };
    assert.doesNotThrow(() => transformInnertubeResponseSync(payload));
    const contents = (
      payload.contents.tvBrowseRenderer.content as { content: { sectionListRenderer: { contents: unknown[] } } }
    ).content.sectionListRenderer.contents;
    const expectedContents = (surface['content'] as { sectionListRenderer: { contents: unknown[] } })
      .sectionListRenderer.contents;
    assert.equal(contents.length, expectedContents.length, 'every captured shelf survives the pipeline');
    assert.doesNotMatch(JSON.stringify(payload), /"adSlotRenderer"/);
  });
});

describe('innertube-response poison shelf entries', () => {
  test('a shelf entry whose fields throw is kept as-is and later shelves still process', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);
    globals['window'] = { location: { hash: '#/', search: '' } };

    const poison: Record<string, unknown> = {};
    Object.defineProperty(poison, 'shelfRenderer', {
      enumerable: true,
      get() {
        throw new Error('poison');
      },
    });
    const goodItems: unknown[] = [
      { adSlotRenderer: {} },
      {
        tileRenderer: {
          contentId: 'good1',
          onSelectCommand: { watchEndpoint: { videoId: 'good1' } },
          metadata: { tileMetadataRenderer: { title: { simpleText: 't' } } },
        },
      },
    ];
    const payload = {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    // Standalone hidden header first, so the header pass reads
                    // the poison entry next (untitled-shelf check).
                    {
                      shelfHeaderRenderer: {},
                      shelfRenderer: { title: { runs: [{ text: 'Top channels you watch' }] } },
                    },
                    poison,
                    { shelfRenderer: { content: { horizontalListRenderer: { items: goodItems } } } },
                  ],
                },
              },
            },
          },
        },
      },
    };

    assert.doesNotThrow(() => transformInnertubeResponseSync(payload));
    const contents = payload.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer
      .contents as Array<Record<string, unknown>>;
    // Poison entry retained (not dropped as emptied); the good shelf behind
    // it was still filtered (ad removed).
    assert.equal(contents.length, 2);
    assert.strictEqual(contents[0], poison);
    const goodShelf = contents[1];
    assert.ok(goodShelf);
    const goodShelfItems = (goodShelf['shelfRenderer'] as { content: { horizontalListRenderer: { items: unknown[] } } })
      .content.horizontalListRenderer.items;
    assert.equal(goodShelfItems.length, 1);
  });
});
