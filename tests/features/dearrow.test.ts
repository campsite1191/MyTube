import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NOOP } from '../../mods/core/lifecycle.ts';
import type { DeArrowBrandingResponse } from '../../mods/features/dearrow.ts';
import {
  abortPendingDeArrowRequests,
  applyDeArrowBrandingToItem,
  applyDeArrowBrandingToItems,
  fetchDeArrowBranding,
  installDeArrow,
  resolveDeArrowBranding,
  selectWinningBrandingEntry,
} from '../../mods/features/dearrow.ts';
import type { FeedItem, LockupViewModel, TileRenderer } from '../../mods/types/innertube.ts';

function createTileFeedItem(overrides: Partial<TileRenderer> = {}): {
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
    ...overrides,
  };

  return { entry: { tileRenderer: tile }, tile };
}

function createLockupFeedItem(overrides: Partial<LockupViewModel> = {}): {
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
    ...overrides,
  };

  return { entry: { lockupViewModel: lockup }, lockup };
}

describe('DeArrow branding helpers', () => {
  test('selectWinningBrandingEntry ignores negative unlocked votes, handles ties, and prioritizes locked entries', () => {
    assert.equal(selectWinningBrandingEntry([]), null);
    assert.equal(selectWinningBrandingEntry([{ title: 'Spam', votes: -3 }]), null);
    assert.deepEqual(
      selectWinningBrandingEntry([
        { title: 'First', votes: 3 },
        { title: 'Tied', votes: 3 },
        { title: 'Lower', votes: 1 },
      ]),
      { title: 'First', votes: 3 }
    );
    assert.deepEqual(
      selectWinningBrandingEntry([
        { title: 'Low', votes: 1 },
        { title: 'Winner', votes: 9 },
      ]),
      { title: 'Winner', votes: 9 }
    );
    assert.deepEqual(
      selectWinningBrandingEntry([
        { title: 'Popular Unlocked', votes: 100, locked: false },
        { title: 'Locked Low', votes: -1, locked: true },
        { title: 'Locked Higher', votes: 2, locked: true },
      ]),
      { title: 'Locked Higher', votes: 2, locked: true }
    );
  });

  test('applyDeArrowBrandingToItem updates titles, prepends thumbnail once, honors original entries, and preserves fallbacks', () => {
    const branding: DeArrowBrandingResponse = {
      titles: [
        { title: 'Less Voted', votes: 1 },
        { title: 'Clean Title', votes: 5 },
      ],
      thumbnails: [{ timestamp: 42.5, votes: 3 }],
    };

    const runsTile = createTileFeedItem({
      metadata: { tileMetadataRenderer: { title: { runs: [{ text: 'Clickbait!' }] } } },
    });
    applyDeArrowBrandingToItem(runsTile.entry, 'vid1', branding.titles ? { titles: branding.titles } : {});
    assert.deepEqual(runsTile.tile.metadata?.tileMetadataRenderer?.title?.runs, [{ text: 'Clean Title' }]);
    assert.equal(runsTile.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.length, 1);

    const lockupCase = createLockupFeedItem();
    applyDeArrowBrandingToItem(lockupCase.entry, 'lockup-vid-1', branding);
    applyDeArrowBrandingToItem(lockupCase.entry, 'lockup-vid-1', branding);
    assert.equal(lockupCase.lockup.metadata?.lockupMetadataViewModel?.title?.content, 'Clean Title');
    const sources = lockupCase.lockup.contentImage?.thumbnailViewModel?.image?.sources;
    assert.equal(
      sources?.[0]?.url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=lockup-vid-1&time=42.5&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2Flockup-vid-1%2Fhq720.jpg%3Fv%3D1'
    );
    assert.equal(sources?.length, 2);

    const originalCase = createLockupFeedItem();
    applyDeArrowBrandingToItem(originalCase.entry, 'lockup-vid-1', {
      titles: [{ title: 'Ignored Original', votes: 10, locked: true, original: true }],
      thumbnails: [{ timestamp: 10, votes: 10, locked: true, original: true }],
    });
    assert.equal(originalCase.lockup.metadata?.lockupMetadataViewModel?.title?.content, 'Original Lockup Title');
    assert.equal(
      originalCase.lockup.contentImage?.thumbnailViewModel?.image?.sources?.[0]?.url,
      'https://i.ytimg.com/vi/lockup-vid-1/hqdefault.jpg'
    );

    const emptyFromOriginal = resolveDeArrowBranding({
      titles: [{ title: 'Ignored', votes: 5, original: true }],
      thumbnails: [{ timestamp: 10, votes: 5, original: true }],
    });
    const emptyFromMissing = resolveDeArrowBranding({});
    assert.deepEqual(emptyFromOriginal, emptyFromMissing);
    assert.deepEqual(
      resolveDeArrowBranding({
        titles: [{ title: 'Kept', votes: 3 }],
        thumbnails: [{ timestamp: 14, votes: 2 }],
      }),
      { title: 'Kept', timestamp: 14 }
    );
  });

  test('applyDeArrowBrandingToItems fetches only for valid videos and survives HTTP/network errors', async () => {
    const tileCase = createTileFeedItem();
    const richLockupCase = createLockupFeedItem();
    const channelCase = createTileFeedItem({ contentType: 'TILE_CONTENT_TYPE_CHANNEL' });
    const failingVideoCase = createTileFeedItem({
      onSelectCommand: { watchEndpoint: { videoId: 'fail-vid' } },
    });

    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    const brandingByPrefix: Record<string, string> = { '102e': 'vid1', fcd1: 'lockup-vid-1' };
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(requestUrl);

      if (requestUrl.endsWith('/f87e')) {
        return new Response(null, { status: 404 });
      }

      const prefix = requestUrl.split('/').pop() ?? '';
      const videoId = brandingByPrefix[prefix] ?? 'vid1';
      return new Response(
        JSON.stringify({
          [videoId]: {
            titles: [{ title: 'Fetched Clean Title', votes: 4 }],
            thumbnails: [{ timestamp: 12, votes: 2 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof globalThis.fetch;

    try {
      await applyDeArrowBrandingToItems([
        tileCase.entry,
        { richItemRenderer: { content: richLockupCase.entry } },
        channelCase.entry,
        failingVideoCase.entry,
      ]);

      globalThis.fetch = (async (): Promise<Response> => {
        throw new Error('Network offline');
      }) as typeof globalThis.fetch;
      await assert.doesNotReject(() => applyDeArrowBrandingToItems([failingVideoCase.entry]));
    } finally {
      globalThis.fetch = originalFetch;
    }

    // The fetches run concurrently, so their order is not deterministic.
    // (Expected list is in sorted order: 'f87e' < 'fcd1' lexicographically.)
    assert.deepEqual([...requestedUrls].sort(), [
      'https://sponsor.ajay.app/api/branding/102e',
      'https://sponsor.ajay.app/api/branding/f87e',
      'https://sponsor.ajay.app/api/branding/fcd1',
    ]);
    assert.equal(tileCase.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Fetched Clean Title');
    assert.equal(richLockupCase.lockup.metadata?.lockupMetadataViewModel?.title?.content, 'Fetched Clean Title');
    assert.equal(failingVideoCase.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');
  });

  test('ignores branding maps that do not contain the requested video', async () => {
    abortPendingDeArrowRequests();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          someOtherVid: {
            titles: [{ title: 'Not Our Video', votes: 10 }],
            thumbnails: [{ timestamp: 3, votes: 5 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof globalThis.fetch;
    try {
      const item = createTileFeedItem({ onSelectCommand: { watchEndpoint: { videoId: 'otherVid01' } } });
      await applyDeArrowBrandingToItems([item.entry]);
      assert.equal(item.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');
    } finally {
      abortPendingDeArrowRequests();
      globalThis.fetch = originalFetch;
    }
  });

  test('applyDeArrowBrandingToItems applies titles and vertical thumbnails to Shorts tiles and lockups', async () => {
    abortPendingDeArrowRequests();
    const shortTile = createTileFeedItem({
      style: 'TILE_STYLE_YTLR_SHORTS',
      contentId: 'shortVid001',
      contentType: 'TILE_CONTENT_TYPE_SHORTS',
      header: {
        tileHeaderRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/shortVid001/oar2.jpg', width: 360, height: 640 }] },
        },
      },
      metadata: { tileMetadataRenderer: { title: { simpleText: 'Clickbait Short Title' } } },
      onSelectCommand: { reelWatchEndpoint: { videoId: 'shortVid001' } },
    });
    const shortLockup = createLockupFeedItem({
      contentId: 'shortLk0001',
      contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
      contentImage: {
        thumbnailViewModel: {
          image: { sources: [{ url: 'https://i.ytimg.com/vi/shortLk0001/oar2.jpg', width: 360, height: 640 }] },
        },
      },
      metadata: { lockupMetadataViewModel: { title: { content: 'Clickbait Lockup Short' } } },
    });

    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    const brandingByPrefix: Record<string, { title: string; timestamp: number }> = {
      '59b4': { title: 'Clean Short Title', timestamp: 4 },
      '673c': { title: 'Clean Lockup Short', timestamp: 9 },
    };
    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(requestUrl);
      const prefix = requestUrl.split('/').pop() ?? '';
      const videoId = prefix === '59b4' ? 'shortVid001' : prefix === '673c' ? 'shortLk0001' : 'shortVid001';
      const branding = brandingByPrefix[prefix] ??
        brandingByPrefix['59b4'] ?? { title: 'Clean Short Title', timestamp: 4 };
      assert.ok(branding);
      return new Response(
        JSON.stringify({
          [videoId]: {
            titles: [{ title: branding.title, votes: 5 }],
            thumbnails: [{ timestamp: branding.timestamp, votes: 3 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof globalThis.fetch;

    // The mock fetch stays installed through the second pass below, so the
    // refetch count is observable; it is restored after that pass.
    await applyDeArrowBrandingToItems([shortTile.entry, shortLockup.entry]);

    // The two fetches run concurrently, so their order is not deterministic.
    assert.deepEqual([...requestedUrls].sort(), [
      'https://sponsor.ajay.app/api/branding/59b4',
      'https://sponsor.ajay.app/api/branding/673c',
    ]);
    assert.equal(shortTile.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Clean Short Title');
    const tileThumbs = shortTile.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails ?? [];
    assert.equal(
      tileThumbs[0]?.url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortVid001&time=4&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FshortVid001%2Foar2.jpg'
    );
    assert.equal(tileThumbs[0]?.width, 360);
    assert.equal(tileThumbs[0]?.height, 640);
    assert.equal(tileThumbs[1]?.url, 'https://i.ytimg.com/vi/shortVid001/oar2.jpg');
    assert.equal(shortLockup.lockup.metadata?.lockupMetadataViewModel?.title?.content, 'Clean Lockup Short');
    const lockupSources = shortLockup.lockup.contentImage?.thumbnailViewModel?.image?.sources ?? [];
    assert.equal(
      lockupSources[0]?.url,
      'https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=shortLk0001&time=9&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FshortLk0001%2Foar2.jpg'
    );
    assert.equal(lockupSources[0]?.width, 360);
    assert.equal(lockupSources[0]?.height, 640);

    // A second pass refetches (no cache) and re-applies the same titles and
    // vertical thumbnails without duplicating the DeArrow thumbnail entry.
    const fetchCountBefore = requestedUrls.length;
    try {
      await applyDeArrowBrandingToItems([shortTile.entry, shortLockup.entry]);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(requestedUrls.length, fetchCountBefore + 2);
    assert.equal(shortTile.tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails?.length, 2);
    assert.equal(shortTile.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Clean Short Title');
    assert.equal(shortLockup.lockup.metadata?.lockupMetadataViewModel?.title?.content, 'Clean Lockup Short');
  });

  test('applyDeArrowBrandingToItems updates already-mounted DOM tile and lockup titles and thumbnails on fresh resolution', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];

    const mountedTitleEl = { textContent: 'Clickbait DOM Title' };
    const mountedTileEl = {
      querySelector: (sel: string) => (sel.includes('title') ? mountedTitleEl : null),
    };
    const mountedThumbEl = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/mountedVid1/hq720.jpg?v=1")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? mountedTileEl : null),
    };

    const mountedLockupTitleEl = { textContent: 'Clickbait Lockup Title' };
    const mountedLockupEl = {
      querySelector: (sel: string) => (sel.includes('prqC5c') ? mountedLockupTitleEl : null),
    };
    const mountedLockupImageEl = {
      tagName: 'IMAGE',
      style: {
        backgroundImage:
          'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.8)), url("https://i.ytimg.com/vi/mountedVid1/hq720.jpg?v=1")',
      },
      closest: (sel: string) => (sel.includes('yt-lockup-view-model') ? mountedLockupEl : null),
    };

    globals['document'] = {
      querySelectorAll: (sel: string) => (sel.includes('/mountedVid1/') ? [mountedThumbEl, mountedLockupImageEl] : []),
    };
    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify({
          mountedVid1: {
            titles: [{ title: 'Mounted DeArrow Title', votes: 8 }],
            thumbnails: [{ timestamp: 19, votes: 4 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
    });

    const tileCase = createTileFeedItem({
      contentId: 'mountedVid1',
      onSelectCommand: { watchEndpoint: { videoId: 'mountedVid1' } },
    });
    await applyDeArrowBrandingToItems([tileCase.entry]);

    assert.equal(mountedTitleEl.textContent, 'Mounted DeArrow Title');
    assert.equal(
      mountedThumbEl.style.backgroundImage,
      'url("https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=mountedVid1&time=19&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FmountedVid1%2Fhq720.jpg%3Fv%3D1")'
    );
    assert.equal(mountedLockupTitleEl.textContent, 'Mounted DeArrow Title');
    assert.equal(
      mountedLockupImageEl.style.backgroundImage,
      'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.8)), url("https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=mountedVid1&time=19&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FmountedVid1%2Fhq720.jpg%3Fv%3D1")'
    );
  });

  test('resolves 404 misses to empty, retries transient 500s, and aborts stale fetches on navigation', async () => {
    abortPendingDeArrowRequests();
    let fetchCount = 0;
    let transientStatus = 500;
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
      fetchCount++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/eaac')) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith('/551c')) {
        if (transientStatus !== 200) {
          return new Response(null, { status: transientStatus });
        }
        return new Response(
          JSON.stringify({ 'transient-500': { titles: [{ title: 'Recovered Title', votes: 5 }], thumbnails: [] } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(null, { status: 404 });
    }) as typeof globalThis.fetch;

    try {
      const missItem = createTileFeedItem({ onSelectCommand: { watchEndpoint: { videoId: 'miss-404' } } });
      await applyDeArrowBrandingToItems([missItem.entry]);
      await applyDeArrowBrandingToItems([missItem.entry]);
      // A 404 resolves to empty (no title applied) and, with no cache, the
      // second pass refetches.
      assert.equal(fetchCount, 2);
      assert.equal(missItem.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');

      const flakyItem = createTileFeedItem({ onSelectCommand: { watchEndpoint: { videoId: 'transient-500' } } });
      await applyDeArrowBrandingToItems([flakyItem.entry]);
      assert.equal(fetchCount, 3);
      assert.equal(flakyItem.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');

      transientStatus = 200;
      await applyDeArrowBrandingToItems([flakyItem.entry]);
      assert.equal(fetchCount, 4);
      assert.equal(flakyItem.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Recovered Title');

      // 1) Synchronous abort before p-limit dispatches queued work skips fetch entirely.
      let queuedFetchCalled = false;
      globalThis.fetch = (async (): Promise<Response> => {
        queuedFetchCalled = true;
        return new Response(null, { status: 404 });
      }) as typeof globalThis.fetch;
      const queuedItem = createTileFeedItem({ onSelectCommand: { watchEndpoint: { videoId: 'queued-abort' } } });
      const pendingQueued = applyDeArrowBrandingToItems([queuedItem.entry]);
      abortPendingDeArrowRequests();
      await pendingQueued;
      assert.equal(queuedFetchCalled, false);

      // 2) Navigation abort while fetch is already in-flight rejects with AbortError, skips stale DOM mutation, and does NOT cache.
      let sawAbort = false;
      let notifyStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          notifyStarted();
          init?.signal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })) as typeof globalThis.fetch;

      const staleItem = createTileFeedItem({ onSelectCommand: { watchEndpoint: { videoId: 'stale-abort' } } });
      const pending = applyDeArrowBrandingToItems([staleItem.entry]);
      await fetchStarted;
      abortPendingDeArrowRequests();
      await pending;

      assert.equal(sawAbort, true);
      assert.equal(staleItem.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');

      // 3) Re-fetching stale-abort must still hit network because aborted results are never cached.
      let refetched = false;
      globalThis.fetch = (async () => {
        refetched = true;
        return new Response(
          JSON.stringify({ 'stale-abort': { titles: [{ title: 'Fresh Title', votes: 3 }], thumbnails: [] } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof globalThis.fetch;
      await applyDeArrowBrandingToItems([staleItem.entry]);
      assert.equal(refetched, true);
      assert.equal(staleItem.tile.metadata?.tileMetadataRenderer?.title?.simpleText, 'Fresh Title');
    } finally {
      abortPendingDeArrowRequests();
      globalThis.fetch = originalFetch;
    }
  });

  test('updates TV tile DOM without Image probes or desktop selectors', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevImage = globals['Image'];
    const prevFetch = globals['fetch'];

    let imageProbeConstructed = 0;
    globals['Image'] = class {
      constructor() {
        imageProbeConstructed++;
      }
    };

    const queriedSelectors: string[] = [];
    const bgThumb = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/probeVid123/hq720.jpg?v=1")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileCard : null),
    };
    const tileTitle = { textContent: 'Old' };
    const tileCard = { querySelector: () => tileTitle };

    globals['document'] = {
      querySelectorAll: (sel: string) => {
        queriedSelectors.push(sel);
        if (sel.includes('/probeVid123/')) return [bgThumb];
        return [];
      },
    };
    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify({
          probeVid123: {
            titles: [{ title: 'New Clean Title', votes: 7 }],
            thumbnails: [{ timestamp: 8, votes: 4 }],
          },
        }),
        { status: 200 }
      )) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevImage === undefined) delete globals['Image'];
      else globals['Image'] = prevImage;
      globals['fetch'] = prevFetch;
    });

    // Invalid videoId must be ignored by updateMountedDeArrowDom without calling querySelectorAll.
    applyDeArrowBrandingToItem(createTileFeedItem().entry, 'bad"]id', {
      titles: [{ title: 'X', votes: 1 }],
    });
    assert.equal(queriedSelectors.length, 0);

    // Cold fetch updates mounted TV tile using only ytlr-tile-renderer selector and no Image probes.
    const probeTile = createTileFeedItem({
      contentId: 'probeVid123',
      onSelectCommand: { watchEndpoint: { videoId: 'probeVid123' } },
    });
    await applyDeArrowBrandingToItems([probeTile.entry]);
    assert.equal(queriedSelectors.length, 1);
    assert.equal(
      queriedSelectors[0],
      'ytlr-tile-renderer ytlr-thumbnail-details[style*="/probeVid123/"], yt-lockup-view-model image[style*="/probeVid123/"]'
    );
    assert.equal(imageProbeConstructed, 0);
    assert.equal(tileTitle.textContent, 'New Clean Title');
    assert.equal(
      bgThumb.style.backgroundImage,
      'url("https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=probeVid123&time=8&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FprobeVid123%2Fhq720.jpg%3Fv%3D1")'
    );

    // Without a cache the second pass refetches and queries the DOM again.
    await applyDeArrowBrandingToItems([probeTile.entry]);
    assert.equal(queriedSelectors.length, 2);

    // Aborting in-flight fetches means a fresh pass refetches and queries the DOM again.
    abortPendingDeArrowRequests();
    await applyDeArrowBrandingToItems([probeTile.entry]);
    assert.equal(queriedSelectors.length, 3);
  });

  test('[H2] sets single-URL DeArrow background-image on mounted TV ytlr-thumbnail-details without multi-layer GPU decode', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];

    const mountedTitleEl = { textContent: 'Original Title' };
    const mountedTileEl = {
      querySelector: (sel: string) => (sel.includes('title') ? mountedTitleEl : null),
    };
    const mountedThumbEl = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/mountedFb01/hq720.jpg?v=1")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? mountedTileEl : null),
    };

    globals['document'] = {
      querySelectorAll: (sel: string) => (sel.includes('/mountedFb01/') ? [mountedThumbEl] : []),
    };
    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify({
          mountedFb01: {
            titles: [{ title: 'Clean Title', votes: 5 }],
            thumbnails: [{ timestamp: 12, votes: 5 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
    });

    const tileCase = createTileFeedItem({
      contentId: 'mountedFb01',
      onSelectCommand: { watchEndpoint: { videoId: 'mountedFb01' } },
    });
    await applyDeArrowBrandingToItems([tileCase.entry]);

    assert.equal(
      mountedThumbEl.style.backgroundImage,
      'url("https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=mountedFb01&time=12&redirectUrl=https%3A%2F%2Fi.ytimg.com%2Fvi%2FmountedFb01%2Fhq720.jpg%3Fv%3D1")'
    );
  });

  test('applyDeArrowBrandingToItems deduplicates concurrent fetches and refetches after they complete', async () => {
    abortPendingDeArrowRequests();
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> => {
      fetchCalls++;
      return new Response(
        JSON.stringify({ dedupVid1: { titles: [{ title: 'Cached Title', votes: 10 }], thumbnails: [] } }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof globalThis.fetch;

    const makeItem = (id: string) => ({
      tileRenderer: {
        contentId: id,
        style: 'TILE_STYLE_YTLR_DEFAULT',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'Orig' } } },
        onSelectCommand: { watchEndpoint: { videoId: id } },
      },
    });

    try {
      const a = makeItem('dedupVid1');
      const b = makeItem('dedupVid1');
      await applyDeArrowBrandingToItems([a, b]);
      assert.equal(fetchCalls, 1);
      assert.equal(a.tileRenderer.metadata.tileMetadataRenderer.title.simpleText, 'Cached Title');
      assert.equal(b.tileRenderer.metadata.tileMetadataRenderer.title.simpleText, 'Cached Title');

      // A later pass refetches (no cache) and re-applies the title.
      const c = makeItem('dedupVid1');
      await applyDeArrowBrandingToItems([c]);
      assert.equal(fetchCalls, 2);
      assert.equal(c.tileRenderer.metadata.tileMetadataRenderer.title.simpleText, 'Cached Title');

      abortPendingDeArrowRequests();
      const d = makeItem('dedupVid1');
      await applyDeArrowBrandingToItems([d]);
      assert.equal(fetchCalls, 3);

      // Original/empty 200 OK branding resolves to EMPTY and is not re-applied,
      // but without a cache the next pass refetches it.
      globalThis.fetch = (async (): Promise<Response> => {
        fetchCalls++;
        return new Response(
          JSON.stringify({ origOnly1: { titles: [{ title: 'Orig', votes: 5, original: true }], thumbnails: [] } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }) as typeof globalThis.fetch;
      const origItem = makeItem('origOnly1');
      await applyDeArrowBrandingToItems([origItem]);
      await applyDeArrowBrandingToItems([origItem]);
      assert.equal(fetchCalls, 5);
      assert.equal(origItem.tileRenderer.metadata.tileMetadataRenderer.title.simpleText, 'Orig');
    } finally {
      abortPendingDeArrowRequests();
      globalThis.fetch = origFetch;
    }
  });
});

describe('installDeArrow lifecycle and edge cases', () => {
  test('[M1] installDeArrow aborts in-flight Home shelf fetches on Shorts entry, handles hashchange, and tears down cleanly', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevMutationObserver = globals['MutationObserver'];

    let uninstall: (() => void) | undefined;

    // Guard check when document is missing -> returns NOOP.
    delete globals['document'];
    const noopCleanup = installDeArrow();
    noopCleanup();

    const observers: Array<{ target: unknown; cb: (mutations: unknown[]) => void; disconnected: boolean }> = [];
    globals['MutationObserver'] = class {
      private readonly rec: { target: unknown; cb: (mutations: unknown[]) => void; disconnected: boolean };
      constructor(cb: (mutations: unknown[]) => void) {
        this.rec = { target: null, cb, disconnected: false };
      }
      observe(target: unknown): void {
        this.rec.target = target;
        observers.push(this.rec);
      }
      disconnect(): void {
        this.rec.disconnected = true;
      }
    };

    const bodyClasses = new Set<string>();
    const bodyEl = {
      classList: {
        add: (cls: string) => bodyClasses.add(cls),
        remove: (cls: string) => bodyClasses.delete(cls),
        contains: (cls: string) => bodyClasses.has(cls),
      },
    };
    const hashListeners: Array<() => void> = [];
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'hashchange') hashListeners.push(listener);
      },
      removeEventListener: (type: string, listener: () => void) => {
        if (type === 'hashchange') {
          const idx = hashListeners.indexOf(listener);
          if (idx >= 0) hashListeners.splice(idx, 1);
        }
      },
    };
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: () => {},
      querySelectorAll: () => [],
    };

    let fetchSignal: AbortSignal | undefined;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    globals['fetch'] = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal ?? undefined;
        notifyStarted();
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    t.after(() => {
      uninstall?.();
      abortPendingDeArrowRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    uninstall = installDeArrow();
    // Second install while active returns NOOP and preserves single listener.
    const secondInstall = installDeArrow();
    secondInstall();
    assert.equal(hashListeners.length, 1);

    const item: FeedItem = {
      tileRenderer: {
        contentId: 'homeCardDe1',
        style: 'TILE_STYLE_YTLR_DEFAULT',
        onSelectCommand: { watchEndpoint: { videoId: 'homeCardDe1' } },
      },
    };
    const pending = applyDeArrowBrandingToItems([item]);
    await started;

    bodyClasses.add('WEB_PAGE_TYPE_SHORTS');
    for (const obs of observers.filter(
      (o) => !o.disconnected && (o.target === bodyEl || o.target === globals['document'])
    )) {
      obs.cb([{ type: 'attributes', attributeName: 'class', target: bodyEl }]);
    }

    assert.equal(fetchSignal?.aborted, true);
    await pending;

    // Leaving Shorts does not trigger an extra abort; hashchange invokes abort listener cleanly.
    bodyClasses.delete('WEB_PAGE_TYPE_SHORTS');
    for (const obs of observers.filter((o) => !o.disconnected)) {
      obs.cb([{ type: 'attributes', attributeName: 'class', target: bodyEl }]);
    }
    hashListeners[0]?.();

    uninstall();
    uninstall = undefined;
    assert.equal(hashListeners.length, 0);

    // Install and uninstall cleanly when window lacks addEventListener/removeEventListener.
    globals['window'] = undefined;
    const winlessCleanup = installDeArrow();
    winlessCleanup();
  });

  test('installDeArrow aborts in-flight fetches on pushState navigation (no hashchange event)', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevMutationObserver = globals['MutationObserver'];

    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    const bodyEl = {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
    };
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: (_s: unknown, _t: string) => {} };
    globals['window'] = {
      location: fakeLocation,
      history: fakeHist,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: () => {},
      querySelectorAll: () => [],
    };

    let fetchSignal: AbortSignal | undefined;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    globals['fetch'] = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal ?? undefined;
        notifyStarted();
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    const uninstall = installDeArrow();
    t.after(uninstall);

    const pending = fetchDeArrowBranding('pushStateVid1');
    await started;
    assert.equal(fetchSignal?.aborted, false);

    // pushState navigation fires no hashchange event; the shared navigation
    // signal must still abort the in-flight fetch.
    fakeLocation.hash = '#/watch?v=pushStateVid2';
    fakeHist.pushState(null, '', '#/watch?v=pushStateVid2');
    assert.equal(fetchSignal?.aborted, true);
    assert.deepEqual(histCalls, ['push:#/watch?v=pushStateVid2']);
    assert.equal(await pending, null);
  });

  test('covers item/DOM edges, and aborted/null DeArrow responses', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];

    applyDeArrowBrandingToItem(null as unknown as FeedItem, 'vid12345678', {
      titles: [{ title: 'NullEntry', votes: 1 }],
    });
    applyDeArrowBrandingToItem({ tileRenderer: {} }, 'vid12345678', { titles: [{ title: 'NoContainer', votes: 1 }] });
    applyDeArrowBrandingToItem({} as FeedItem, 'invalid', { titles: [{ title: 'InvalidId', votes: 1 }] });

    const lockupRuns: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'lockRuns001',
        contentImage: { thumbnailViewModel: { image: {} } },
        metadata: { lockupMetadataViewModel: { title: { runs: [{ text: 'Old' }] } } },
      },
    };
    applyDeArrowBrandingToItem(lockupRuns, 'lockRuns001', {
      titles: [
        { title: '', votes: 5 },
        { title: 'Clean Runs', votes: 6 },
      ],
      thumbnails: [{ timestamp: 4, votes: 3 }],
    });
    assert.deepEqual(lockupRuns.lockupViewModel?.metadata?.lockupMetadataViewModel?.title?.runs, [
      { text: 'Clean Runs' },
    ]);
    applyDeArrowBrandingToItem(lockupRuns, 'lockRuns001', { titles: [], thumbnails: [] });

    globals['document'] = {
      querySelectorAll: () => [
        { style: { backgroundImage: 'url("https://i.ytimg.com/vi/noTile00001/hq720.jpg")' }, closest: () => null },
      ],
    };
    applyDeArrowBrandingToItem(lockupRuns, 'noTile00001', { titles: [{ title: 'New', votes: 1 }] });
    applyDeArrowBrandingToItem(createTileFeedItem({ contentId: 'thumbOnly01' }).entry, 'thumbOnly01', {
      titles: [],
      thumbnails: [{ timestamp: 2, votes: 5 }],
    });

    await applyDeArrowBrandingToItems(null as unknown as FeedItem[]);
    let resolveAbortedFetch!: (r: Response) => void;
    let resolveAbortedJson!: (v: unknown) => void;
    let fetchStep = 0;
    globals['fetch'] = (() => {
      fetchStep++;
      if (fetchStep === 1) {
        return new Promise<Response>((resolve) => {
          resolveAbortedFetch = resolve;
        });
      }
      if (fetchStep === 2) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise((resolve) => {
              resolveAbortedJson = resolve;
            }),
        } as unknown as Response);
      }
      return Promise.resolve(new Response('null', { status: 200 }));
    }) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
    });

    const abortedTask = applyDeArrowBrandingToItems([createTileFeedItem({ contentId: 'abortDe0001' }).entry]);
    await new Promise((r) => setTimeout(r, 10));
    abortPendingDeArrowRequests();
    resolveAbortedFetch(
      new Response(JSON.stringify({ abortDe0001: { titles: [{ title: 'Late', votes: 1 }] } }), { status: 200 })
    );
    await abortedTask;

    const abortedJsonTask = applyDeArrowBrandingToItems([createTileFeedItem({ contentId: 'abortJson01' }).entry]);
    await new Promise((r) => setTimeout(r, 10));
    abortPendingDeArrowRequests();
    resolveAbortedJson({ abortJson01: { titles: [{ title: 'LateJson', votes: 1 }] } });
    await abortedJsonTask;

    await applyDeArrowBrandingToItems([createTileFeedItem({ contentId: 'nullDe00001' }).entry]);
  });

  test('batches mounted DOM writes into one requestAnimationFrame and one document scan, and clears them on abort', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];

    const queriedSelectors: string[] = [];
    let rafCallbacks: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };

    const titleA = { textContent: 'Old A' };
    const titleB = { textContent: 'Old B' };
    const cardA = { querySelector: () => titleA };
    const cardB = { querySelector: () => titleB };
    const thumbA = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/batchVidA01/hq720.jpg?v=1")' },
      closest: () => cardA,
    };
    const thumbB = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/batchVidB01/hq720.jpg?v=1")' },
      closest: () => cardB,
    };
    // Carries its videoId only in the raw style attribute (empty parsed background-image).
    const thumbAttr = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: '' },
      getAttribute: (name: string) =>
        name === 'style' ? 'background-image: url("https://i.ytimg.com/vi/batchVidA01/hq720.jpg?v=1")' : null,
      closest: () => cardA,
    };
    // Carries no usable style text at all: must be skipped, not crash the flush.
    const thumbGhost = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: '' },
      closest: () => cardA,
    };
    // Empty background-image and a null style attribute: also skipped.
    const thumbGhostAttr = {
      tagName: 'YTLR-THUMBNAIL-DETAILS',
      style: { backgroundImage: '' },
      getAttribute: () => null,
      closest: () => cardA,
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        queriedSelectors.push(sel);
        const found: unknown[] = [];
        if (sel.includes('/batchVidA01/')) found.push(thumbA, thumbAttr, thumbGhost, thumbGhostAttr);
        if (sel.includes('/batchVidB01/')) found.push(thumbB, thumbGhost, thumbGhostAttr);
        return found;
      },
    };

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    // Two updates in the same tick schedule a single frame; nothing touches the DOM yet.
    const itemA = createTileFeedItem({
      contentId: 'batchVidA01',
      onSelectCommand: { watchEndpoint: { videoId: 'batchVidA01' } },
    });
    const itemB = createTileFeedItem({
      contentId: 'batchVidB01',
      onSelectCommand: { watchEndpoint: { videoId: 'batchVidB01' } },
    });
    applyDeArrowBrandingToItem(itemA.entry, 'batchVidA01', { titles: [{ title: 'Title A', votes: 5 }] });
    applyDeArrowBrandingToItem(itemB.entry, 'batchVidB01', { titles: [{ title: 'Title B', votes: 5 }] });
    assert.equal(queriedSelectors.length, 0);
    assert.equal(rafCallbacks.length, 1);
    assert.equal(titleA.textContent, 'Old A');

    // The single frame applies both with a single document scan covering both ids.
    rafCallbacks[0]?.();
    assert.equal(queriedSelectors.length, 1);
    assert.ok(queriedSelectors[0]?.includes('/batchVidA01/') && queriedSelectors[0]?.includes('/batchVidB01/'));
    assert.equal(titleA.textContent, 'Title A');
    assert.equal(titleB.textContent, 'Title B');

    // Abort clears a pending frame so stale writes never run.
    rafCallbacks = [];
    applyDeArrowBrandingToItem(itemA.entry, 'batchVidA01', { titles: [{ title: 'Stale', votes: 5 }] });
    assert.equal(rafCallbacks.length, 1);
    const before = queriedSelectors.length;
    abortPendingDeArrowRequests();
    rafCallbacks[0]?.();
    assert.equal(queriedSelectors.length, before);
    assert.equal(titleA.textContent, 'Title A');
  });

  test('defers branding past the first viewport to idle time', async (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevFetch = globals['fetch'];

    let idleCallback: (() => void) | undefined;
    globals['window'] = {
      requestIdleCallback: (cb: () => void) => {
        idleCallback = cb;
        return 1;
      },
    };

    const ids = Array.from({ length: 13 }, (_, i) => `vid${String(i + 1).padStart(8, '0')}`);
    const brandingMap: Record<string, { titles: Array<{ title: string; votes: number }> }> = {};
    for (const id of ids) {
      brandingMap[id] = { titles: [{ title: `Clean ${id}`, votes: 5 }] };
    }
    globals['fetch'] = (async () =>
      new Response(JSON.stringify(brandingMap), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    t.after(() => {
      abortPendingDeArrowRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      globals['fetch'] = prevFetch;
    });

    const items = ids.map(
      (id) => createTileFeedItem({ contentId: id, onSelectCommand: { watchEndpoint: { videoId: id } } }).entry
    );
    await applyDeArrowBrandingToItems(items);

    // The first 12 are branded immediately; the 13th waits for idle time.
    assert.equal(typeof idleCallback, 'function');
    for (let i = 0; i < 12; i++) {
      const tile = items[i] as {
        tileRenderer?: { metadata?: { tileMetadataRenderer?: { title?: { simpleText?: string } } } };
      };
      assert.equal(tile.tileRenderer?.metadata?.tileMetadataRenderer?.title?.simpleText, `Clean ${ids[i]}`);
    }
    const lastTile = items[12] as {
      tileRenderer?: { metadata?: { tileMetadataRenderer?: { title?: { simpleText?: string } } } };
    };
    assert.equal(lastTile.tileRenderer?.metadata?.tileMetadataRenderer?.title?.simpleText, 'Original Tile Title');

    // The idle callback brands the deferred tile.
    idleCallback?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lastTile.tileRenderer?.metadata?.tileMetadataRenderer?.title?.simpleText, `Clean ${ids[12]}`);
  });

  test('installDeArrow uninstall runs teardowns in reverse order and is idempotent', (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevMutationObserver = globals['MutationObserver'];

    const order: string[] = [];
    const observers: Array<{ disconnected: boolean }> = [];
    globals['MutationObserver'] = class {
      private readonly rec: { disconnected: boolean };
      constructor() {
        this.rec = { disconnected: false };
        observers.push(this.rec);
      }
      observe(): void {}
      disconnect(): void {
        this.rec.disconnected = true;
        order.push('observer');
      }
    };
    const bodyEl = {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
    };
    const winListeners = new Map<string, Set<() => void>>();
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        order.push(`nav:${type}`);
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: () => {},
      querySelectorAll: () => [],
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      abortPendingDeArrowRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    cleanup = installDeArrow();
    assert.equal(observers.length, 1);

    cleanup();
    // Uninstall unsubscribes from navigation (hashchange, then popstate)
    // before stopping the Shorts observer — the DisposableStack's LIFO order.
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'observer']);
    assert.equal(observers[0]?.disconnected, true);
    assert.equal(winListeners.get('hashchange')?.size, 0);

    // A second uninstall is a no-op: dispose() is idempotent, so no teardown
    // runs twice and nothing throws.
    assert.doesNotThrow(() => cleanup?.());
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'observer']);
    cleanup = undefined;

    // The install flag was reset, so a fresh install works.
    const fresh = installDeArrow();
    assert.notEqual(fresh, NOOP);
    cleanup = fresh;
  });

  test('installDeArrow uninstall still stops the Shorts observer when navigation unsubscribe throws', (t) => {
    abortPendingDeArrowRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevMutationObserver = globals['MutationObserver'];

    const observers: Array<{ disconnected: boolean }> = [];
    globals['MutationObserver'] = class {
      private readonly rec: { disconnected: boolean };
      constructor() {
        this.rec = { disconnected: false };
        observers.push(this.rec);
      }
      observe(): void {}
      disconnect(): void {
        this.rec.disconnected = true;
      }
    };
    const bodyEl = {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
    };
    const winListeners = new Map<string, Set<() => void>>();
    let throwOnce = true;
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('window removeEventListener boom');
        }
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: () => {},
      querySelectorAll: () => [],
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      abortPendingDeArrowRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    cleanup = installDeArrow();
    assert.equal(observers.length, 1);

    // The navigation unsubscribe throws mid-restore; the old sequential
    // cleanup aborted the chain there, leaving the Shorts observer attached
    // and the install flag set. The stack runs every teardown.
    assert.throws(() => cleanup?.(), /removeEventListener boom/);
    assert.equal(observers[0]?.disconnected, true);
    cleanup = undefined;

    // The install flag was still reset, so a fresh install works.
    const fresh = installDeArrow();
    assert.notEqual(fresh, NOOP);
    cleanup = fresh;
  });
});
