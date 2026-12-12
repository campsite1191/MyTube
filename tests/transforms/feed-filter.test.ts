import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  filterFeedItemsSync,
  filterShelvesInPlaceSync,
  hasBlockedBadge,
  hasPaidOfferEndpoint,
  isBlockedBadge,
  isHiddenShelf,
  isMixItem,
  isStandaloneHeaderNode,
  isSurveyItem,
  shouldHideFeedItem,
} from '../../mods/transforms/feed-filter.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';
import { readFormattedText } from '../../mods/utils/innertube-ast.ts';

describe('ads, sign-in nudges, and surveys', () => {
  test('filters ad slots, wrapped ad slots, and sign-in nudges', () => {
    const adItem: FeedItem = { adSlotRenderer: {} };
    const wrappedAd: FeedItem = { richItemRenderer: { content: { adSlotRenderer: {} } } };
    const nudgeItem: FeedItem = { feedNudgeRenderer: {} };
    const wrappedNudge: FeedItem = { richItemRenderer: { content: { feedNudgeRenderer: {} } } };

    assert.equal(shouldHideFeedItem(adItem), true);
    assert.equal(shouldHideFeedItem(wrappedAd), true);
    assert.equal(shouldHideFeedItem(nudgeItem), true);
    assert.equal(shouldHideFeedItem(wrappedNudge), true);
  });

  test('keeps items whose fields throw instead of aborting the list', () => {
    const poison: Record<string, unknown> = { tileRenderer: { contentId: 'poison' } };
    Object.defineProperty(poison, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('poison');
      },
    });
    assert.equal(shouldHideFeedItem(poison as FeedItem), false);

    const filtered = filterFeedItemsSync([
      { adSlotRenderer: {} } as FeedItem,
      poison as FeedItem,
      { tileRenderer: { contentId: 'ok' } } as FeedItem,
    ]);
    assert.equal(filtered.length, 2);
    assert.strictEqual(filtered[0], poison as FeedItem);
    assert.equal((filtered[1] as unknown as { tileRenderer: { contentId: string } }).tileRenderer.contentId, 'ok');
  });

  test('detects survey renderers, prompt titles, and keeps ordinary items', () => {
    assert.equal(isSurveyItem({ surveyRenderer: {} }), true);
    assert.equal(isSurveyItem({ SURVEYRENDERER: {} }), true);
    assert.equal(isSurveyItem({ richQuestionNaire: {} }), true);
    assert.equal(isSurveyItem({ shelfRenderer: { title: 'HELP US IMPROVE the app' } }), true);
    assert.equal(isSurveyItem({ title: { simpleText: 'Help us make YouTube better' } }), true);
    assert.equal(isSurveyItem({ title: { runs: [{ text: 'Help us ' }, { text: 'improve YouTube' }] } }), true);
    assert.equal(
      isSurveyItem({ shelfRenderer: { headerRenderer: { shelfHeaderRenderer: { title: 'Help us improve' } } } }),
      true
    );
    assert.equal(isSurveyItem(null), false);
    assert.equal(isSurveyItem('survey' as unknown as FeedItem), false);
    assert.equal(isSurveyItem({ tileRenderer: { contentId: 'vid-1' } }), false);
    assert.equal(shouldHideFeedItem(null), false);
    assert.equal(shouldHideFeedItem({ badge: { label: 'New' } }), false);
  });

  test('hides a wrapper carrying a survey key of its own', () => {
    // The survey key sits on the wrapper, not on the unwrapped content, so
    // only the direct key check on the item itself can catch it.
    assert.equal(
      shouldHideFeedItem({
        surveyRenderer: {},
        richItemRenderer: { content: { tileRenderer: { contentId: 'ok' } } },
      } as FeedItem),
      true
    );
  });
});

describe('paid offers and deep badge scanning', () => {
  test('identifies paid/member badges while ignoring paid promotion disclosures', () => {
    assert.equal(isBlockedBadge('BADGE_STYLE_TYPE_MEMBERS_ONLY', ''), true);
    assert.equal(isBlockedBadge('BADGE_STYLE_TYPE_SPONSORS_ONLY', ''), true);
    assert.equal(isBlockedBadge('BADGE_STYLE_TYPE_YPC', 'Included'), true);
    assert.equal(isBlockedBadge('', 'Buy or rent'), true);
    assert.equal(isBlockedBadge('', 'Members-only'), true);
    assert.equal(isBlockedBadge('', 'Includes paid promotion'), false);
    assert.equal(isBlockedBadge('BADGE_STYLE_TYPE_SIMPLE', '4K'), false);

    const nestedTileHeader = {
      thumbnailOverlays: [] as Array<Record<string, unknown>>,
      badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_MEMBERS_ONLY', label: 'Members only' } }],
    };
    const nestedMembersTile: FeedItem = {
      tileRenderer: {
        contentId: 'm1',
        header: {
          tileHeaderRenderer: nestedTileHeader,
        },
      },
    };
    const promoLockup: FeedItem = {
      lockupViewModel: {
        contentId: 'p1',
        badges: [{ badgeViewModel: { badgeText: 'Includes paid promotion' } }],
        menu: {
          menuRenderer: {
            items: [{ badgedItem: { badgeStyle: 'BADGE_STYLE_TYPE_PAID' } }],
          },
        },
      },
    };

    assert.equal(hasBlockedBadge(nestedMembersTile), true);
    assert.equal(shouldHideFeedItem(nestedMembersTile), true);
    assert.equal(hasBlockedBadge(promoLockup), false);
    assert.equal(shouldHideFeedItem(promoLockup), false);
  });

  test('does not walk badge or paid-offer subtrees for shelf containers', () => {
    let badgeChildReads = 0;
    let paidReads = 0;
    const makeBadgeNode = (): Record<string, unknown> => {
      const node: Record<string, unknown> = {};
      Object.defineProperty(node, 'metadataBadgeRenderer', {
        enumerable: true,
        get() {
          badgeChildReads++;
          return { style: 'BADGE_STYLE_TYPE_MEMBERS_ONLY', label: 'Members only' };
        },
      });
      return node;
    };
    const makeShelf = (): Record<string, unknown> => {
      const onTap: Record<string, unknown> = {};
      Object.defineProperty(onTap, 'ypcGetOffersEndpoint', {
        enumerable: true,
        get() {
          paidReads++;
          return {};
        },
      });
      return {
        shelfRenderer: {
          title: { simpleText: 'My shelf' },
          content: { horizontalListRenderer: { items: [{ tileRenderer: { badges: [makeBadgeNode()] } }] } },
        },
        lockupViewModel: { rendererContext: { commandContext: { onTap } } },
      };
    };

    // Shelf verdict ignores badge/paid signals, so neither subtree is read.
    assert.equal(shouldHideFeedItem(makeShelf() as FeedItem), false);
    assert.equal(badgeChildReads, 0);
    assert.equal(paidReads, 0);

    // Control: the same badge subtree on a non-shelf item IS read and hides it.
    const nonShelf: FeedItem = {
      tileRenderer: { contentId: 'm1', header: { tileHeaderRenderer: { badges: [makeBadgeNode()] } } },
    } as FeedItem;
    assert.equal(shouldHideFeedItem(nonShelf), true);
    assert.ok(badgeChildReads > 0);
  });

  test('does not hide an entire shelf container because of nested child badges', () => {
    const shelf: FeedItem = {
      shelfRenderer: {
        title: { simpleText: 'Home Feed' },
        content: {
          horizontalListRenderer: {
            items: [
              {
                tileRenderer: {
                  contentId: 'members-only',
                  metadata: {
                    tileMetadataRenderer: {
                      lines: [
                        {
                          lineRenderer: {
                            items: [{ badgeRenderer: { badgeStyle: 'BADGE_STYLE_TYPE_MEMBERS_ONLY' } }],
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
    };

    assert.equal(shouldHideFeedItem(shelf), false);
  });

  test('ignores badges hidden inside a menu nested in a shelf header', () => {
    // The badge sits under a menu key inside a header: the single-pass walk
    // visits the menu for titles but never badge-checks it (BADGE_SKIP_KEYS),
    // so the members-only badge there must not hide the item.
    const headerMenuBadge: FeedItem = {
      shelfRenderer: {
        headerRenderer: {
          shelfHeaderRenderer: {
            title: { simpleText: 'Keep Me' },
            menu: {
              menuRenderer: {
                items: [{ badge: { label: 'Members only' } }],
              },
            },
          },
        },
      },
    } as FeedItem;

    assert.equal(hasBlockedBadge(headerMenuBadge), false);
    assert.equal(shouldHideFeedItem(headerMenuBadge), false);
  });

  test('does not treat a media card title as a hidden-shelf title', () => {
    // The video's own title happens to match a hidden-shelf title, but a
    // direct media card is never a shelf, so it stays in the feed.
    const card: FeedItem = {
      tileRenderer: { contentId: 'v1' },
      title: { simpleText: 'Channels you watch' },
    };

    assert.equal(isHiddenShelf(card), false);
    assert.equal(shouldHideFeedItem(card), false);
  });

  test('detects ypcGetOffersEndpoint on tiles and lockupViewModel tap commands', () => {
    const paidTile: FeedItem = {
      tileRenderer: { onSelectCommand: { ypcGetOffersEndpoint: { params: 'offer' } } },
    };
    const paidLockup: FeedItem = {
      lockupViewModel: {
        rendererContext: {
          commandContext: {
            onTap: { innertubeCommand: { ypcGetOffersEndpoint: { params: 'offer' } } },
          },
        },
      },
    };

    assert.equal(hasPaidOfferEndpoint(paidTile), true);
    assert.equal(hasPaidOfferEndpoint(paidLockup), true);
    assert.equal(shouldHideFeedItem(paidLockup), true);
    assert.equal(hasPaidOfferEndpoint({ tileRenderer: { contentId: 'free' } }), false);
  });
});

describe('mixes and member videos', () => {
  test('detects mix cards by their auto-generated RD playlist id', () => {
    assert.equal(
      isMixItem({ tileRenderer: { contentId: 'RDEMmix1', contentType: 'TILE_CONTENT_TYPE_PLAYLIST' } }),
      true
    );
    assert.equal(
      isMixItem({
        tileRenderer: { contentId: 'video1', onSelectCommand: { watchPlaylistEndpoint: { playlistId: 'RDMMmix2' } } },
      }),
      true
    );
    assert.equal(
      isMixItem({
        tileRenderer: { contentId: 'video1', onSelectCommand: { watchEndpoint: { playlistId: 'RDCMmix3' } } },
      }),
      true
    );
    assert.equal(
      isMixItem({ lockupViewModel: { contentId: 'RDEMmix4', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' } }),
      true
    );
    assert.equal(
      isMixItem({ lockupViewModel: { contentId: 'RDEMmix5', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' } }),
      true
    );
    assert.equal(
      isMixItem({
        richItemRenderer: {
          content: { tileRenderer: { contentId: 'RDEMmix6', contentType: 'TILE_CONTENT_TYPE_PLAYLIST' } },
        },
      }),
      true
    );
    assert.equal(
      isMixItem({
        lockupViewModel: {
          contentId: 'video1',
          rendererContext: {
            commandContext: { onTap: { innertubeCommand: { watchPlaylistEndpoint: { playlistId: 'RDEMmix7' } } } },
          },
        },
      }),
      true
    );
    assert.equal(
      isMixItem({
        lockupViewModel: {
          contentId: 'video1',
          rendererContext: { commandContext: { onTap: { innertubeCommand: { playlistId: 'RDEMmix8' } } } },
        },
      }),
      true
    );

    // A video whose id starts with "RD" is not a mix: only playlist cards
    // trust the bare content id, and a non-playlist type rejects it.
    assert.equal(
      isMixItem({ tileRenderer: { contentId: 'RDvideo1234', contentType: 'TILE_CONTENT_TYPE_VIDEO' } }),
      false
    );
    assert.equal(isMixItem({ tileRenderer: { contentId: 'RDnoType' } }), false);
    assert.equal(
      isMixItem({ tileRenderer: { contentId: 'PLregular', contentType: 'TILE_CONTENT_TYPE_PLAYLIST' } }),
      false
    );
    assert.equal(isMixItem({ tileRenderer: { contentId: 'PLregular' } }), false);
    assert.equal(
      isMixItem({ tileRenderer: { contentId: 'video1', onSelectCommand: { watchEndpoint: { videoId: 'video1' } } } }),
      false
    );
    assert.equal(isMixItem({ tileRenderer: { contentId: 'video1', onSelectCommand: {} } }), false);
    // A media card that is also a shelf container, and a truthy non-record
    // renderer, are rejected before any id is read.
    assert.equal(isMixItem({ tileRenderer: {}, shelfRenderer: {} }), false);
    assert.equal(isMixItem({ tileRenderer: 'not a record' } as unknown as FeedItem), false);
    assert.equal(isMixItem({ shortsLockupViewModel: {} }), false);
    assert.equal(isMixItem({ shelfRenderer: { title: { simpleText: 'Mixes' } } }), false);
    assert.equal(isMixItem(null), false);
    assert.equal(isMixItem('not an item' as unknown as FeedItem), false);
  });

  test('hides mix cards and members-first videos, keeps regular cards', () => {
    const mixTile: FeedItem = { tileRenderer: { contentId: 'RDEMfeed', contentType: 'TILE_CONTENT_TYPE_PLAYLIST' } };
    const mixLockup: FeedItem = {
      lockupViewModel: { contentId: 'RDMMfeed', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' },
    };
    const memberFirstLabel: FeedItem = {
      tileRenderer: { contentId: 'member1', badges: [{ metadataBadgeRenderer: { label: 'Members first' } }] },
    };
    const memberFirstStyle: FeedItem = {
      tileRenderer: {
        contentId: 'member2',
        badges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_MEMBERS_FIRST' } }],
      },
    };
    const regular: FeedItem = { tileRenderer: { contentId: 'regular', onSelectCommand: { watchEndpoint: {} } } };

    assert.equal(shouldHideFeedItem(mixTile), true);
    assert.equal(shouldHideFeedItem(mixLockup), true);
    assert.equal(shouldHideFeedItem(memberFirstLabel), true);
    assert.equal(shouldHideFeedItem(memberFirstStyle), true);
    assert.equal(shouldHideFeedItem(regular), false);

    assert.equal(isBlockedBadge('BADGE_STYLE_TYPE_MEMBERS_FIRST', ''), true);
    assert.equal(isBlockedBadge('', 'Members first'), true);
  });
});

describe('filterFeedItemsSync and filterShelvesInPlaceSync', () => {
  test('filters hidden entries cleanly in new arrays and in-place shelf arrays', () => {
    const validVideo: FeedItem = { tileRenderer: { contentId: 'ok' } };
    const paidVideo: FeedItem = { tileRenderer: { onSelectCommand: { ypcGetOffersEndpoint: {} } } };
    const adSlot: FeedItem = { adSlotRenderer: {} };

    assert.deepEqual(filterFeedItemsSync([validVideo, paidVideo, adSlot]), [validVideo]);

    const shelves: FeedItem[] = [
      { surveyRenderer: {} },
      { shelfRenderer: { title: { simpleText: 'Keep Me' } } },
      {
        shelfRenderer: { headerRenderer: { shelfHeaderRenderer: { title: { simpleText: 'Channels you watch' } } } },
      },
      {
        shelfRenderer: { headerRenderer: { shelfHeaderRenderer: { title: { simpleText: 'Top channels you watch' } } } },
      },
      {
        richSectionRenderer: {
          content: {
            richShelfRenderer: {
              header: { richShelfHeaderRenderer: { title: { runs: [{ text: 'Explore more topics' }] } } },
            },
          },
        },
      },
      {
        shelfRenderer: {
          header: { sectionHeaderViewModel: { headline: { text: { content: 'Explore more topics' } } } },
        },
      },
      {
        itemSectionRenderer: {
          contents: [{ shelfRenderer: { title: { simpleText: 'Channels you watch' } } }],
        },
      },
      { tileRenderer: { title: { simpleText: 'Channels you watch' } } },
      { adSlotRenderer: {} },
    ];
    const result = filterShelvesInPlaceSync(shelves);
    assert.equal(result, shelves);
    assert.equal(shelves.length, 2);
    assert.equal(readFormattedText(shelves[0]?.shelfRenderer?.title), 'Keep Me');
    assert.equal(readFormattedText(shelves[1]?.tileRenderer?.['title']), 'Channels you watch');

    assert.equal(
      isStandaloneHeaderNode({ sectionHeaderViewModel: { headline: { text: { content: 'Top channels you watch' } } } }),
      true
    );
    assert.equal(isStandaloneHeaderNode({ shelfRenderer: {} }), false);

    assert.equal(hasBlockedBadge({ tileRenderer: { badges: [{ text: { simpleText: 'Members only' } }] } }), true);
    assert.equal(hasBlockedBadge(null), false);
    assert.equal(hasPaidOfferEndpoint(null), false);
    assert.equal(shouldHideFeedItem(null), false);
    assert.equal(shouldHideFeedItem({ richItemRenderer: {} } as FeedItem), false);
    assert.equal(shouldHideFeedItem({ richItemRenderer: { content: { surveyRenderer: {} } } }), true);
    assert.equal(
      shouldHideFeedItem({
        richItemRenderer: { content: { shelfRenderer: { title: { simpleText: 'Explore more topics' } } } },
      }),
      true
    );
    assert.equal(filterFeedItemsSync(null as unknown as FeedItem[]), null);

    // Header depth limit (>5) and HEADER_SKIP_KEYS handling + empty survey title fallback.
    assert.equal(
      isSurveyItem({
        shelfRenderer: {
          title: {},
          header: {
            items: [{}],
            a: { b: { c: { d: { e: { f: { title: { simpleText: 'Help us improve' } } } } } } },
          },
        },
      }),
      false
    );

    // Badge variants: badgeLabel, string text, badgeStyle, depth > 6 inside badge, and checkBlocked depth > 10.
    assert.equal(hasBlockedBadge({ tileRenderer: { badges: [{ badgeLabel: 'Rent' }] } }), true);
    assert.equal(hasBlockedBadge({ tileRenderer: { badges: [{ text: 'Buy' }] } }), true);
    assert.equal(
      hasBlockedBadge({ tileRenderer: { badges: [{ badgeStyle: 'BADGE_STYLE_TYPE_MEMBERS_ONLY' }] } }),
      true
    );
    assert.equal(
      hasBlockedBadge({
        tileRenderer: {
          badges: [{ l1: { l2: { l3: { l4: { l5: { l6: { l7: { label: 'Rent' } } } } } } } }],
        },
      }),
      false
    );
    assert.equal(
      hasBlockedBadge({
        tileRenderer: {
          nestedArr: [{ badges: [{ label: 'Buy' }] }],
        },
      } as FeedItem),
      true
    );
    assert.equal(
      hasBlockedBadge({
        tileRenderer: {
          a1: {
            a2: {
              a3: { a4: { a5: { a6: { a7: { a8: { a9: { a10: { a11: { badges: [{ label: 'Rent' }] } } } } } } } } },
            },
          },
        },
      } as FeedItem),
      false
    );
  });
});
