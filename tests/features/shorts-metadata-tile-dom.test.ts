import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { abortPendingShortsMetadataRequests, applyShortsFeedMetadata } from '../../mods/features/shorts-metadata.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';
import { makeReelPayload } from '../helpers/shorts-fixtures.ts';

describe('shorts-metadata tile DOM', () => {
  test('batches mounted tile DOM writes into one requestAnimationFrame', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    const fetchedIds: string[] = [];
    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    // First requestAnimationFrame call is the pre-fetch yield (run it); later
    // calls are DOM flushes (capture them so the batching is observable).
    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    const lineA = { textContent: ' ' };
    const lineB = { textContent: ' ' };
    const thumbA = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/domTileA001/oar2.jpg")' },
      closest: () => tileA,
    };
    const thumbB = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/domTileB001/oar2.jpg")' },
      closest: () => tileB,
    };
    const tileA = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? lineA : null),
    };
    const tileB = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? lineB : null),
    };
    let scanCount = 0;
    // Raw-style-attribute thumb (no parsed backgroundImage) for the same tile
    // as thumbA, plus two style-less thumbs that must be skipped, not crash.
    const thumbRawStyle = {
      style: { backgroundImage: '' },
      getAttribute: () => 'url("https://i.ytimg.com/vi/domTileA001/oar2.jpg")',
      closest: () => tileA,
    };
    const thumbNoStyle = {
      style: {},
      getAttribute: () => null,
      closest: () => null,
    };
    const thumbNoGetter = {
      closest: () => null,
    };
    // A thumb whose style carries a videoId that is NOT pending: the flush must
    // skip it (no pending label matches), not crash or mislabel it.
    const thumbOtherId = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/otherVid001/oar2.jpg")' },
      closest: () => null,
    };
    // Valid style text but no closest(): the per-element apply must no-op,
    // not crash, when the tile cannot be found.
    const thumbNoClosest = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/domTileA001/oar2.jpg")' },
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        scanCount++;
        const found: unknown[] = [];
        if (sel.includes('/domTileA001/')) found.push(thumbA, thumbRawStyle, thumbNoClosest);
        if (sel.includes('/domTileB001/')) found.push(thumbB);
        if (found.length > 0) found.push(thumbNoStyle, thumbNoGetter, thumbOtherId);
        return found;
      },
    };

    const makeTile = (videoId: string): FeedItem => ({
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: videoId,
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'Short' } } },
      },
    });
    await applyShortsFeedMetadata([makeTile('domTileA001'), makeTile('domTileB001')]);
    assert.deepEqual(fetchedIds, ['domTileA001', 'domTileB001']);

    // Both DOM writes are queued for one frame; neither has run yet.
    assert.equal(capturedFlushes.length, 1);
    assert.equal(lineA.textContent, ' ');
    assert.equal(lineB.textContent, ' ');

    capturedFlushes[0]?.();
    assert.equal(scanCount, 1, 'one document scan for the whole batch');
    assert.equal(lineA.textContent, '2.5M views • 2 weeks ago');
    assert.equal(lineB.textContent, '2.5M views • 2 weeks ago');
  });

  test('prefetches Shorts tiles that carry no payload metadata line and labels them in the DOM', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    const fetchedIds: string[] = [];
    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    // First requestAnimationFrame call is the pre-fetch yield (run it); later
    // calls are DOM flushes (capture them).
    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    const line = { textContent: '' };
    const tile = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? line : null),
    };
    const thumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/noMetaTil01/oar2.jpg")' },
      closest: () => tile,
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => (sel.includes('/noMetaTil01/') ? [thumb] : []),
    };

    // Homepage Shorts tiles ship without a metadata block at all: no
    // `metadata.tileMetadataRenderer` to reserve a placeholder line in.
    const tileWithoutMeta: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'noMetaTil01',
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
      },
    };
    await applyShortsFeedMetadata([tileWithoutMeta]);
    assert.deepEqual(fetchedIds, ['noMetaTil01']);
    // No metadata object is fabricated in the payload.
    assert.equal(tileWithoutMeta.tileRenderer?.metadata, undefined);

    assert.equal(capturedFlushes.length, 1);
    assert.equal(line.textContent, '');
    capturedFlushes[0]?.();
    assert.equal(line.textContent, '2.5M views • 2 weeks ago');
  });

  test('prefetches lockup and shortsLockup cards that carry no payload metadata line', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    const fetchedIds: string[] = [];
    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    // First requestAnimationFrame call is the pre-fetch yield (run it); later
    // calls are DOM flushes (capture them).
    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    const lockupLine = { textContent: '' };
    const lockupTile = {
      querySelector: (sel: string) => (sel.includes('yt-core-attributed-string') ? lockupLine : null),
    };
    const lockupThumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/lkNoMeta001/oar2.jpg")' },
      closest: () => lockupTile,
    };
    const shortsLockupLine = { textContent: '' };
    const shortsLockupTile = {
      querySelector: (sel: string) => (sel.includes('yt-core-attributed-string') ? shortsLockupLine : null),
    };
    const shortsLockupThumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/slvNoMeta01/oar2.jpg")' },
      closest: () => shortsLockupTile,
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        const found: unknown[] = [];
        if (sel.includes('/lkNoMeta001/')) found.push(lockupThumb);
        if (sel.includes('/slvNoMeta01/')) found.push(shortsLockupThumb);
        return found;
      },
    };

    // Neither card carries a payload metadata object to reserve a
    // placeholder line in — the lockup has no `metadata` at all, the
    // shortsLockup has no `overlayMetadata` — yet both still get fetched
    // and labelled in the DOM.
    const lockupWithoutMeta: FeedItem = {
      lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_SHORT', contentId: 'lkNoMeta001' },
    };
    const shortsLockupWithoutMeta: FeedItem = {
      shortsLockupViewModel: { onTap: { reelWatchEndpoint: { videoId: 'slvNoMeta01' } } },
    };
    await applyShortsFeedMetadata([lockupWithoutMeta, shortsLockupWithoutMeta]);
    assert.deepEqual(fetchedIds, ['lkNoMeta001', 'slvNoMeta01']);

    assert.equal(capturedFlushes.length, 1);
    assert.equal(lockupLine.textContent, '');
    assert.equal(shortsLockupLine.textContent, '');
    capturedFlushes[0]?.();
    assert.equal(lockupLine.textContent, '2.5M views • 2 weeks ago');
    assert.equal(shortsLockupLine.textContent, '2.5M views • 2 weeks ago');
  });

  test('retries a DOM label whose tile mounts after the first flush', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    const fetchedIds: string[] = [];
    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    const line = { textContent: '' };
    const tile = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? line : null),
    };
    const thumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/lateTile001/oar2.jpg")' },
      closest: () => tile,
    };
    let tileMounted = false;
    let scanCount = 0;
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        scanCount++;
        if (!tileMounted) return [];
        return sel.includes('/lateTile001/') ? [thumb] : [];
      },
    };

    const tileWithoutMeta: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'lateTile001',
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
      },
    };
    await applyShortsFeedMetadata([tileWithoutMeta]);
    assert.deepEqual(fetchedIds, ['lateTile001']);
    assert.equal(capturedFlushes.length, 1);
    // The retry is scheduled during the flush; fake timers make the wait exact.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    capturedFlushes[0]?.();
    // Tile not mounted yet: nothing written, but the label is kept for retry.
    assert.equal(line.textContent, '');
    assert.equal(scanCount, 1);

    tileMounted = true;
    t.mock.timers.tick(250);
    assert.equal(line.textContent, '2.5M views • 2 weeks ago');
    assert.equal(scanCount, 2, 'one retry scan once the tile mounts');
  });

  test('drops a DOM label after the retry budget is spent instead of retrying forever', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    let scanCount = 0;
    globals['document'] = {
      querySelectorAll: () => {
        scanCount++;
        return [];
      },
    };

    const tileWithoutMeta: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'lostTile001',
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
      },
    };
    await applyShortsFeedMetadata([tileWithoutMeta]);
    assert.equal(capturedFlushes.length, 1);
    // The retry timer is scheduled during the flush; advance it deterministically.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    capturedFlushes[0]?.();
    assert.equal(scanCount, 1);

    // 4 retries ~250 ms apart, then no more scans.
    for (let attempt = 2; attempt <= 5; attempt++) {
      t.mock.timers.tick(250);
      assert.equal(scanCount, attempt, `retry ${attempt - 1}`);
    }
    t.mock.timers.tick(250);
    assert.equal(scanCount, 5, 'no scans after the budget is spent');
  });

  test('a pending tile DOM flush dropped by abort writes nothing', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'requestAnimationFrame'], () => {
      abortPendingShortsMetadataRequests();
    });

    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      return {
        ok: true,
        json: async () => makeReelPayload(vid, '2,500,000 views', '2 weeks ago'),
      };
    };

    // First requestAnimationFrame call is the pre-fetch yield (run it); later
    // calls are DOM flushes (capture them).
    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      if (rafCalls === 1) cb();
      else capturedFlushes.push(cb);
      return rafCalls;
    };

    const line = { textContent: ' ' };
    const thumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/abortTile01/oar2.jpg")' },
      closest: () => tile,
    };
    const tile = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? line : null),
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => (sel.includes('/abortTile01/') ? [thumb] : []),
    };

    await applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'abortTile01',
          contentType: 'TILE_CONTENT_TYPE_SHORTS',
          metadata: { tileMetadataRenderer: { title: { simpleText: 'Short' } } },
        },
      },
    ]);
    assert.equal(capturedFlushes.length, 1);
    assert.equal(line.textContent, ' ');

    // Abort clears the pending labels before the frame runs, so the flush
    // finds an empty queue and writes nothing.
    abortPendingShortsMetadataRequests();
    capturedFlushes[0]?.();
    assert.equal(line.textContent, ' ');
  });
});
