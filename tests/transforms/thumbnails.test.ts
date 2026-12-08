import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  applyDeArrowThumbnailToItem,
  applyDeArrowThumbnailToMountedElement,
  applyThumbnailUpgrade,
  buildHq720Url,
  buildTvBackground,
  extractVideoIdForThumbnail,
  installThumbnailErrorFallback,
  resolveFallbackThumbnailUrl,
  upgradeFeedItemThumbnails,
  upgradeFeedThumbnails,
} from '../../mods/transforms/thumbnails.ts';
import type { FeedItem, LockupViewModel, Thumbnail, TileRenderer } from '../../mods/types/innertube.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

/** Renderer fixtures deliberately pass `undefined` to exercise missing-field fallbacks. */
type Overrides<T> = { [K in keyof T]?: T[K] | undefined };

function createTileFeedItem(overrides: Overrides<TileRenderer> = {}): {
  entry: FeedItem;
  tile: TileRenderer;
} {
  const tile: TileRenderer = {
    style: 'TILE_STYLE_YTLR_DEFAULT',
    contentId: 'tile-fallback-id',
    header: {
      tileHeaderRenderer: {
        thumbnail: {
          thumbnails: [{ url: 'https://i.ytimg.com/vi/vid1/hqdefault.jpg', width: 480, height: 360 }],
        },
      },
    },
    metadata: {
      tileMetadataRenderer: {
        title: { simpleText: 'Original Tile Title' },
      },
    },
    onSelectCommand: {
      watchEndpoint: { videoId: 'vid1' },
    },
    ...(overrides as Partial<TileRenderer>),
  };

  return { entry: { tileRenderer: tile }, tile };
}

function createLockupFeedItem(overrides: Overrides<LockupViewModel> = {}): {
  entry: FeedItem;
  lockup: LockupViewModel;
} {
  const lockup: LockupViewModel = {
    contentId: 'lockup-vid-1',
    contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
    contentImage: {
      thumbnailViewModel: {
        image: {
          sources: [{ url: 'https://i.ytimg.com/vi/lockup-vid-1/hqdefault.jpg', width: 480, height: 360 }],
        },
      },
    },
    metadata: {
      lockupMetadataViewModel: {
        title: { content: 'Original Lockup Title' },
      },
    },
    ...(overrides as Partial<LockupViewModel>),
  };

  return { entry: { lockupViewModel: lockup }, lockup };
}

describe('extractVideoIdForThumbnail', () => {
  test('resolves video IDs across tile, lockup, fallback paths, and richItemRenderer wrappers', () => {
    assert.equal(extractVideoIdForThumbnail(createTileFeedItem().entry), 'vid1');
    assert.equal(
      extractVideoIdForThumbnail(
        createTileFeedItem({ style: undefined, contentType: 'TILE_CONTENT_TYPE_VIDEO' }).entry
      ),
      'vid1'
    );
    assert.equal(extractVideoIdForThumbnail(createTileFeedItem({ onSelectCommand: {} }).entry), 'tile-fallback-id');
    assert.equal(extractVideoIdForThumbnail(createLockupFeedItem().entry), 'lockup-vid-1');
    assert.equal(
      extractVideoIdForThumbnail(
        createLockupFeedItem({
          contentId: undefined,
          rendererContext: {
            commandContext: { onTap: { innertubeCommand: { watchEndpoint: { videoId: 'tap-vid-2' } } } },
          },
        }).entry
      ),
      'tap-vid-2'
    );
    assert.equal(extractVideoIdForThumbnail({ richItemRenderer: { content: createTileFeedItem().entry } }), 'vid1');
    assert.equal(
      extractVideoIdForThumbnail({ richItemRenderer: { content: createLockupFeedItem().entry } }),
      'lockup-vid-1'
    );
  });

  test('skips shorts, channels, playlists, video ads, and invalid inputs', () => {
    assert.equal(extractVideoIdForThumbnail(null), null);
    assert.equal(extractVideoIdForThumbnail(undefined), null);
    assert.equal(extractVideoIdForThumbnail({}), null);
    assert.equal(extractVideoIdForThumbnail(createTileFeedItem({ style: 'TILE_STYLE_YTLR_SHORTS' }).entry), null);
    assert.equal(
      extractVideoIdForThumbnail(createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_SHORTS' }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_CHANNEL' }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_PLAYLIST' }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_VIDEO_AD' }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(
        createTileFeedItem({ onSelectCommand: { reelWatchEndpoint: { videoId: 's1' } } }).entry
      ),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(createLockupFeedItem({ contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(createLockupFeedItem({ contentId: undefined, rendererContext: {} }).entry),
      null
    );
    assert.equal(
      extractVideoIdForThumbnail(
        createTileFeedItem({ style: 'TILE_STYLE_UNKNOWN', contentType: 'TILE_CONTENT_TYPE_UNKNOWN' }).entry
      ),
      null
    );
  });
});

describe('applyThumbnailUpgrade and upgradeFeedThumbnails', () => {
  test('prepends hq720 thumbnail and skips already high-res or custom thumbnails', () => {
    const lowRes: Thumbnail[] = [{ url: '/low.jpg', width: 480, height: 360 }];
    const upgraded = applyThumbnailUpgrade(lowRes, 'video-id');
    assert.equal(upgraded.length, 2);
    assert.deepEqual(upgraded[0], {
      url: 'https://i.ytimg.com/vi/video-id/hq720.jpg?v=1',
      width: 1280,
      height: 720,
    });
    assert.equal(buildHq720Url('video-id'), 'https://i.ytimg.com/vi/video-id/hq720.jpg?v=1');
    assert.equal(upgraded[1], lowRes[0]);

    const alreadyHighRes: Thumbnail[] = [{ url: '/hq.jpg', width: 1280, height: 720 }];
    const customThumb: Thumbnail[] = [{ url: '/video_custom_1.jpg', width: 480, height: 360 }];
    assert.equal(applyThumbnailUpgrade(null as unknown as Thumbnail[], 'video-id'), null);
    assert.equal(applyThumbnailUpgrade(alreadyHighRes, ''), alreadyHighRes);
    assert.equal(applyThumbnailUpgrade(alreadyHighRes, 'video-id'), alreadyHighRes);
    assert.equal(applyThumbnailUpgrade(customThumb, 'video-id'), customThumb);
  });

  test('upgrades tile, lockup, and richItemRenderer items while ignoring empty or non-video entries', () => {
    const richTileWrapped = createTileFeedItem({ onSelectCommand: {} });
    assert.equal(upgradeFeedItemThumbnails({ richItemRenderer: { content: richTileWrapped.entry } }), true);
    const richThumbnails = richTileWrapped.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails;
    assert.equal(richThumbnails?.[0]?.url, 'https://i.ytimg.com/vi/tile-fallback-id/hq720.jpg?v=1');

    const lockupCase = createLockupFeedItem();
    assert.equal(upgradeFeedItemThumbnails(lockupCase.entry), true);
    const lockupSources = lockupCase.lockup.contentImage?.thumbnailViewModel?.image?.sources;
    assert.equal(lockupSources?.[0]?.url, 'https://i.ytimg.com/vi/lockup-vid-1/hq720.jpg?v=1');
    assert.equal(lockupSources?.length, 2);

    const emptyThumbTile = createTileFeedItem({ header: { tileHeaderRenderer: { thumbnail: { thumbnails: [] } } } });
    assert.equal(upgradeFeedItemThumbnails(emptyThumbTile.entry), false);
    assert.equal(upgradeFeedItemThumbnails(createTileFeedItem({ header: {} }).entry), false);
  });

  test('upgradeFeedThumbnails upgrades video items and skips non-video entries across batches', () => {
    const videoTile = createTileFeedItem();
    const channelTile = createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_CHANNEL' });
    const lockupCase = createLockupFeedItem();
    upgradeFeedThumbnails([videoTile.entry, channelTile.entry, lockupCase.entry]);

    assert.equal(videoTile.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.length, 2);
    assert.equal(channelTile.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.length, 1);
    assert.equal(lockupCase.lockup.contentImage?.thumbnailViewModel?.image?.sources?.length, 2);
  });
});

describe('resolveFallbackThumbnailUrl and installThumbnailErrorFallback', () => {
  test('steps down DeArrow -> hq720.jpg?v=1 -> hqdefault.jpg and ignores other URLs', () => {
    assert.equal(
      resolveFallbackThumbnailUrl('https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=xyz789&time=12.5'),
      'https://i.ytimg.com/vi/xyz789/hq720.jpg?v=1'
    );
    assert.equal(
      resolveFallbackThumbnailUrl(
        'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=xyz789&time=12.5&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fxyz789%2Fhq720.jpg%3Fv%3D1'
      ),
      'https://i.ytimg.com/vi/xyz789/hq720.jpg?v=1'
    );
    assert.equal(
      resolveFallbackThumbnailUrl('https://i.ytimg.com/vi/xyz789/hq720.jpg?sqp=1'),
      'https://i.ytimg.com/vi/xyz789/hqdefault.jpg'
    );
    assert.equal(
      resolveFallbackThumbnailUrl('https://i.ytimg.com/vi/xyz789/hq720.jpg&forceReload=123'),
      'https://i.ytimg.com/vi/xyz789/hqdefault.jpg'
    );
    assert.equal(resolveFallbackThumbnailUrl('https://i.ytimg.com/vi/xyz789/hqdefault.jpg'), null);
    assert.equal(resolveFallbackThumbnailUrl(''), null);
  });

  test('installThumbnailErrorFallback recovers failed images including recycled DOM nodes', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'HTMLImageElement']);

    class MockHTMLImageElement {
      src: string;
      constructor(src: string) {
        this.src = src;
      }
    }

    let errorHandler: ((event: Event) => void) | undefined;

    globals['HTMLImageElement'] = MockHTMLImageElement;
    globals['document'] = {
      addEventListener: (type: string, listener: (event: Event) => void) => {
        if (type === 'error') errorHandler = listener;
      },
    };

    installThumbnailErrorFallback();
    // Repeated call on the same Document is a no-op.
    installThumbnailErrorFallback();
    assert.ok(errorHandler);

    const img = new MockHTMLImageElement(
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=rec1&time=5&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2Frec1%2Fhq720.jpg%3Fv%3D1'
    );
    errorHandler({ target: img } as unknown as Event);
    assert.equal(img.src, 'https://i.ytimg.com/vi/rec1/hq720.jpg?v=1');

    errorHandler({ target: img } as unknown as Event);
    assert.equal(img.src, 'https://i.ytimg.com/vi/rec1/hqdefault.jpg');

    // Recycled DOM element loads the same failing DeArrow URL again on a later scroll -> still recovers.
    img.src =
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=rec1&time=5&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2Frec1%2Fhq720.jpg%3Fv%3D1';
    errorHandler({ target: img } as unknown as Event);
    assert.equal(img.src, 'https://i.ytimg.com/vi/rec1/hq720.jpg?v=1');

    // Empty src and non-image targets are ignored cleanly.
    errorHandler({ target: new MockHTMLImageElement('') } as unknown as Event);
    errorHandler({ target: {} } as unknown as Event);
  });

  test('[H2] formats single-layer TV background-image preserving leading gradients without attaching permanent DOM MutationObservers', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver']);

    let observerCreated = 0;
    globals['MutationObserver'] = class {
      constructor() {
        observerCreated++;
      }
      observe(): void {}
      disconnect(): void {}
    };

    globals['document'] = {
      body: {},
      documentElement: {},
      addEventListener: () => {},
    };

    installThumbnailErrorFallback();
    assert.equal(observerCreated, 0);

    assert.equal(
      buildTvBackground('https://i.ytimg.com/vi/vid12345678/hq720.jpg?v=1'),
      'url("https://i.ytimg.com/vi/vid12345678/hq720.jpg?v=1")'
    );
    assert.equal(
      buildTvBackground('https://i.ytimg.com/vi/vid12345678/hq720.jpg?v=1', '  , url("x")'),
      'url("https://i.ytimg.com/vi/vid12345678/hq720.jpg?v=1")'
    );
    assert.equal(
      buildTvBackground(
        'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=lockupImg01&time=12',
        'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.8)), url("https://i.ytimg.com/vi/lockupImg01/hq720.jpg")'
      ),
      'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.8)), url("https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=lockupImg01&time=12")'
    );

    const noBgThumb = { style: { backgroundImage: '' } } as unknown as HTMLElement;
    applyDeArrowThumbnailToMountedElement(
      noBgThumb,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=v1&time=1'
    );
    assert.equal(noBgThumb.style.backgroundImage, '');
    applyDeArrowThumbnailToMountedElement(noBgThumb, null);
  });

  test('covers helper edges and missing document guard', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    delete globals['document'];
    installThumbnailErrorFallback();

    const custThumb = { url: 'https://i.ytimg.com/vi/vid12345678/hqdefault_custom_1.jpg', width: 480, height: 360 };
    assert.deepEqual(applyThumbnailUpgrade([custThumb], 'vid12345678'), [custThumb]);
    assert.deepEqual(
      applyThumbnailUpgrade([null as unknown as Thumbnail, { width: 480, height: 360 } as Thumbnail], 'vid12345678'),
      [
        { url: 'https://i.ytimg.com/vi/vid12345678/hq720.jpg?v=1', width: 1280, height: 720 },
        null as unknown as Thumbnail,
        { width: 480, height: 360 } as Thumbnail,
      ]
    );
    assert.equal(extractVideoIdForThumbnail({ tileRenderer: { style: 'TILE_STYLE_YTLR_DEFAULT' } }), null);
    assert.equal(
      upgradeFeedItemThumbnails({
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_DEFAULT',
          contentId: 'alreadyHq01',
          header: {
            tileHeaderRenderer: {
              thumbnail: {
                thumbnails: [{ url: 'https://i.ytimg.com/vi/alreadyHq01/hq720.jpg', width: 1280, height: 720 }],
              },
            },
          },
        },
      }),
      false
    );
    upgradeFeedThumbnails(null as unknown as FeedItem[]);
  });
});

describe('applyDeArrowThumbnailToItem thumbnail handle resolution', () => {
  test('returns the URL without touching thumbnails when the item has no thumbnail container', () => {
    // A tile with no header thumbnail and a lockup with no contentImage both
    // resolve to "no handle": the DeArrow URL is still returned so the caller
    // can use it, but nothing is rewritten in place.
    const bareTile: FeedItem = { tileRenderer: { contentId: 'bareTileVid' } };
    const tileUrl = applyDeArrowThumbnailToItem(bareTile, 'bareTileVid', 5);
    assert.match(tileUrl ?? '', /time=5/);
    assert.equal(bareTile.tileRenderer?.header, undefined);

    const bareLockup: FeedItem = { lockupViewModel: { contentId: 'bareLockupVid' } };
    const lockupUrl = applyDeArrowThumbnailToItem(bareLockup, 'bareLockupVid', 6);
    assert.match(lockupUrl ?? '', /time=6/);
    assert.equal(bareLockup.lockupViewModel?.contentImage, undefined);
  });

  test('ignores items that carry no media renderer at all', () => {
    const container: FeedItem = { shelfRenderer: {} };
    const url = applyDeArrowThumbnailToItem(container, 'shelfVid001', 7);
    assert.match(url ?? '', /time=7/);
    assert.deepEqual(container, { shelfRenderer: {} });
  });
});

describe('applyDeArrowThumbnailToItem for Shorts', () => {
  test('uses the tile vertical thumbnail for dimensions and redirectUrl', () => {
    const { entry, tile } = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      header: {
        tileHeaderRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/shortVid001/oar2.jpg', width: 360, height: 640 }] },
        },
      },
    });
    const url = applyDeArrowThumbnailToItem(entry, 'shortVid001', 12.5, true);
    assert.equal(
      url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=12.5&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FshortVid001%2Foar2.jpg'
    );
    const thumbnails = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(thumbnails.length, 2);
    assert.equal(thumbnails[0]?.url, url);
    assert.equal(thumbnails[0]?.width, 360);
    assert.equal(thumbnails[0]?.height, 640);
    assert.equal(thumbnails[1]?.url, 'https://i.ytimg.com/vi/shortVid001/oar2.jpg');
  });

  test('omits redirectUrl when the existing thumbnail is not on i.ytimg.com but keeps its dimensions', () => {
    const { entry, tile } = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      header: {
        tileHeaderRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://example.com/thumb.jpg', width: 480, height: 854 }] },
        },
      },
    });
    const url = applyDeArrowThumbnailToItem(entry, 'shortVid001', 7, true);
    assert.equal(url, 'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=7');
    const thumbnails = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(thumbnails[0]?.width, 480);
    assert.equal(thumbnails[0]?.height, 854);
  });

  test('falls back to 720x1280 and no redirectUrl when a Short has no usable thumbnail', () => {
    const { entry, tile } = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      header: { tileHeaderRenderer: { thumbnail: { thumbnails: [] } } },
    });
    const url = applyDeArrowThumbnailToItem(entry, 'shortVid001', 3, true);
    assert.equal(url, 'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=3');
    const thumbnails = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(thumbnails.length, 1);
    assert.equal(thumbnails[0]?.width, 720);
    assert.equal(thumbnails[0]?.height, 1280);
  });

  test('falls back to 720x1280 when the existing thumbnail has no dimensions', () => {
    const { entry, tile } = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      header: {
        tileHeaderRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/shortVid001/oar2.jpg' } as Thumbnail] },
        },
      },
    });
    const url = applyDeArrowThumbnailToItem(entry, 'shortVid001', 3, true);
    assert.equal(
      url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=3&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FshortVid001%2Foar2.jpg'
    );
    const thumbnails = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(thumbnails[0]?.width, 720);
    assert.equal(thumbnails[0]?.height, 1280);
  });

  test('returns null and leaves thumbnails alone when a Short has no winning thumbnail', () => {
    const { entry, tile } = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      header: {
        tileHeaderRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/shortVid001/oar2.jpg', width: 360, height: 640 }] },
        },
      },
    });
    assert.equal(applyDeArrowThumbnailToItem(entry, 'shortVid001', null, true), null);
    assert.equal(tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.length, 1);
    assert.equal(
      entry.tileRenderer?.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.[0]?.url,
      'https://i.ytimg.com/vi/shortVid001/oar2.jpg'
    );
  });

  test('returns a vertical thumbnail URL without redirectUrl when the Shorts item has no thumbnail handle', () => {
    const entry: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'shortVid001',
      },
    };
    const url = applyDeArrowThumbnailToItem(entry, 'shortVid001', 3, true);
    assert.equal(url, 'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=3');
  });

  test('keeps 1280x640 and hq720 redirectUrl for regular videos', () => {
    const { entry, tile } = createTileFeedItem();
    const url = applyDeArrowThumbnailToItem(entry, 'vid1', 12);
    assert.equal(
      url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=vid1&time=12&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fvid1%2Fhq720.jpg%3Fv%3D1'
    );
    const thumbnails = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(thumbnails[0]?.width, 1280);
    assert.equal(thumbnails[0]?.height, 640);
  });
});
