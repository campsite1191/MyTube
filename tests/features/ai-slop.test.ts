import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AI_SLOP_BLOCKLIST_URL,
  AI_SLOP_REFRESH_INTERVAL_MS,
  AI_SLOP_STORAGE_KEYS,
  AI_SLOP_WARNLIST_URL,
  applyAiSlopBadge,
  applyAiSlopBadgesToItems,
  extractChannelIdentity,
  getAiSlopSeverity,
  loadAiSlopListFromCache,
  normalizeChannelHandle,
  normalizeChannelId,
  parseAiSlopList,
  refreshAiSlopList,
} from '../../mods/features/ai-slop.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

const CHANNEL_ID = 'UCabcdefghijklmnopqrstuv';
const EMPTY_IDENTITY = { handles: [], channelIds: [] };
// Real-world scale so `now - fetchedAt` compares against the one-week gate.
const NOW = 2_000_000_000_000;

/** Installs a Map-backed localStorage stand-in and returns it with a restore hook. */
function installMockLocalStorage(initial: Record<string, string> = {}): {
  map: Map<string, string>;
  restore: () => void;
} {
  const globals = globalThis as Record<string, unknown>;
  const prevStorage = globals['localStorage'];
  const map = new Map<string, string>(Object.entries(initial));
  globals['localStorage'] = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  return {
    map,
    restore: () => {
      if (prevStorage === undefined) delete globals['localStorage'];
      else globals['localStorage'] = prevStorage;
    },
  };
}

/** Replaces global fetch with `handler`, recording the requested URLs and headers. */
function installMockFetch(handler: (url: string) => Response | Promise<Response>): {
  urls: string[];
  headers: Array<Record<string, string> | undefined>;
  restore: () => void;
} {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const headers: Array<Record<string, string> | undefined> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    urls.push(String(input));
    headers.push(init?.headers as Record<string, string> | undefined);
    return handler(String(input));
  }) as typeof globalThis.fetch;
  return {
    urls,
    headers,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function makeResponse(options: { status?: number; body?: string; etag?: string | null } = {}): Response {
  const status = options.status ?? 200;
  let headers: { get: (name: string) => string | null } | undefined;
  if (options.etag === null) {
    headers = { get: () => null };
  } else if (options.etag !== undefined) {
    const etag = options.etag;
    headers = { get: (name: string) => (name === 'ETag' ? etag : null) };
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => options.body ?? '',
  } as unknown as Response;
}

/** Stores the given list texts and rebuilds the in-memory lists from them. */
function loadLists(blockText: string, warnText = ''): { map: Map<string, string>; restore: () => void } {
  const storage = installMockLocalStorage({
    [AI_SLOP_STORAGE_KEYS.block]: blockText,
    [AI_SLOP_STORAGE_KEYS.warn]: warnText,
  });
  loadAiSlopListFromCache();
  return storage;
}

function makeTile(extra: Record<string, unknown> = {}): FeedItem {
  return {
    tileRenderer: {
      contentId: 'vid000000001',
      ...extra,
    },
  };
}

describe('list parsing', () => {
  test('normalizes handles case-insensitively and validates channel ids', () => {
    assert.equal(normalizeChannelHandle('  @SomeHandle '), 'somehandle');
    assert.equal(normalizeChannelHandle('@'), null);
    assert.equal(normalizeChannelHandle('   '), null);
    assert.equal(normalizeChannelHandle(42), null);

    assert.equal(normalizeChannelId(` ${CHANNEL_ID} `), CHANNEL_ID);
    assert.equal(normalizeChannelId('ucabcdefghijklmnopqrstuv'), null);
    assert.equal(normalizeChannelId('UCtooShort'), null);
    assert.equal(normalizeChannelId(null), null);
  });

  test('parses handles and UC ids, skipping comments, blanks and junk', () => {
    const parsed = parseAiSlopList(`! header\n\n@SomeHandle\n  @Other  \n${CHANNEL_ID}\nnot-a-channel\n@\n`);
    assert.deepEqual([...parsed].sort(), [`c:${CHANNEL_ID}`, 'h:other', 'h:somehandle']);
    assert.equal(parseAiSlopList(null).size, 0);
    assert.equal(parseAiSlopList(undefined).size, 0);
  });
});

describe('channel identity extraction', () => {
  test('reads handles and ids from channel links and browse endpoints', () => {
    const item = makeTile({
      menu: {
        menuRenderer: {
          items: [
            {
              navigationEndpoint: {
                browseEndpoint: { browseId: CHANNEL_ID, canonicalBaseUrl: '/@SomeHandle' },
              },
            },
          ],
        },
      },
    });
    assert.deepEqual(extractChannelIdentity(item), {
      handles: ['somehandle'],
      channelIds: [CHANNEL_ID],
    });
  });

  test('reads handles and ids from webCommandMetadata urls', () => {
    const handleUrl = makeTile({
      commandMetadata: { webCommandMetadata: { url: 'https://www.youtube.com/@UrlHandle' } },
    });
    assert.deepEqual(extractChannelIdentity(handleUrl).handles, ['urlhandle']);

    const channelUrl = makeTile({
      commandMetadata: { webCommandMetadata: { url: `/channel/${CHANNEL_ID}/videos` } },
    });
    assert.deepEqual(extractChannelIdentity(channelUrl).channelIds, [CHANNEL_ID]);
  });

  test('unwraps rich items and walks arrays', () => {
    const wrapped: FeedItem = {
      richItemRenderer: {
        content: makeTile({ items: [{ canonicalBaseUrl: '/@InArray' }] }),
      },
    };
    assert.deepEqual(extractChannelIdentity(wrapped).handles, ['inarray']);
  });

  test('ignores non-identity strings, non-objects, and non-media entries', () => {
    const noisy = makeTile({
      title: { simpleText: '/@notAChannel' },
      viewCount: 5,
      maybeNull: null,
      canonicalBaseUrl: '/user/legacyName',
    });
    assert.deepEqual(extractChannelIdentity(noisy), EMPTY_IDENTITY);

    assert.deepEqual(extractChannelIdentity(null), EMPTY_IDENTITY);
    assert.deepEqual(
      extractChannelIdentity({ shelfRenderer: { content: { canonicalBaseUrl: '/@shelfChild' } } }),
      EMPTY_IDENTITY
    );
  });

  test('never reads getter-backed or noise subtrees', () => {
    let getterReads = 0;
    const tile = makeTile({
      thumbnail: { url: '/@thumbnailNoise' },
      trackingParams: 'tracking',
    });
    Object.defineProperty(tile.tileRenderer as Record<string, unknown>, 'badges', {
      enumerable: true,
      get() {
        getterReads++;
        return [{ metadataBadgeRenderer: { label: 'HD' } }];
      },
    });

    assert.deepEqual(extractChannelIdentity(tile), EMPTY_IDENTITY);
    assert.equal(getterReads, 0);
  });

  test('stops walking past the depth cap', () => {
    let deep: Record<string, unknown> = { canonicalBaseUrl: '/@deep' };
    for (let index = 0; index < 12; index++) {
      deep = { nested: deep };
    }
    assert.deepEqual(extractChannelIdentity(makeTile({ deep })), EMPTY_IDENTITY);
  });
});

describe('severity matching', () => {
  test('blocklist wins over warnlist; handles and channel ids both match', (t) => {
    const storage = loadLists(`@Blocked\n${CHANNEL_ID}\n@Both`, '@Warned\n@Both');
    t.after(storage.restore);

    assert.equal(getAiSlopSeverity({ handles: ['blocked'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [CHANNEL_ID] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['warned'], channelIds: [] }), 'warn');
    assert.equal(getAiSlopSeverity({ handles: ['both'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['unknown'], channelIds: [] }), null);
    assert.equal(getAiSlopSeverity(EMPTY_IDENTITY), null);
  });
});

describe('cache', () => {
  test('loads both cached lists', (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@cached',
      [AI_SLOP_STORAGE_KEYS.warn]: '@cachedWarn',
    });
    t.after(storage.restore);

    loadAiSlopListFromCache();

    assert.equal(getAiSlopSeverity({ handles: ['cached'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['cachedwarn'], channelIds: [] }), 'warn');
  });

  test('throwing storage degrades to empty lists', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['localStorage']);

    // No storage at all, then a storage whose getItem throws.
    delete globals['localStorage'];
    assert.doesNotThrow(() => loadAiSlopListFromCache());

    globals['localStorage'] = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {},
    };
    assert.doesNotThrow(() => loadAiSlopListFromCache());
    assert.equal(getAiSlopSeverity({ handles: ['anything'], channelIds: [] }), null);
  });
});

describe('weekly refresh', () => {
  test('skips the download while the cache is fresh', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 1000 }),
    });
    t.after(storage.restore);
    const mockFetch = installMockFetch(() => makeResponse());
    t.after(mockFetch.restore);

    await refreshAiSlopList(1000 + AI_SLOP_REFRESH_INTERVAL_MS - 1);

    assert.equal(mockFetch.urls.length, 0);
  });

  test('downloads both lists when the cache is stale and swaps them in', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@old',
      [AI_SLOP_STORAGE_KEYS.warn]: '@oldWarn',
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 0, blockEtag: '"b0"', warnEtag: '"w0"' }),
    });
    t.after(storage.restore);
    loadAiSlopListFromCache();

    const mockFetch = installMockFetch((url) =>
      url === AI_SLOP_BLOCKLIST_URL
        ? makeResponse({ body: '@newBlock\n', etag: '"b1"' })
        : makeResponse({ body: '@newWarn\n', etag: '"w1"' })
    );
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW);

    assert.deepEqual(mockFetch.urls, [AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL]);
    assert.deepEqual(mockFetch.headers[0], { 'If-None-Match': '"b0"' });
    assert.deepEqual(mockFetch.headers[1], { 'If-None-Match': '"w0"' });
    assert.equal(storage.map.get(AI_SLOP_STORAGE_KEYS.block), '@newBlock\n');
    assert.equal(storage.map.get(AI_SLOP_STORAGE_KEYS.warn), '@newWarn\n');
    assert.deepEqual(JSON.parse(storage.map.get(AI_SLOP_STORAGE_KEYS.meta) ?? ''), {
      fetchedAt: NOW,
      blockEtag: '"b1"',
      warnEtag: '"w1"',
    });
    assert.equal(getAiSlopSeverity({ handles: ['newblock'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), null);
  });

  test('refetches when the cached timestamp lies in the future', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 5000 }),
    });
    t.after(storage.restore);
    const mockFetch = installMockFetch(() => makeResponse({ body: '@future', etag: null }));
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW - 1000);

    assert.equal(mockFetch.urls.length, 2);
  });

  test('keeps the cached lists on 304 and still moves the timestamp', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@cached',
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 0, blockEtag: '"b"' }),
    });
    t.after(storage.restore);
    loadAiSlopListFromCache();
    const mockFetch = installMockFetch(() => makeResponse({ status: 304 }));
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW);

    assert.equal(getAiSlopSeverity({ handles: ['cached'], channelIds: [] }), 'block');
    assert.deepEqual(JSON.parse(storage.map.get(AI_SLOP_STORAGE_KEYS.meta) ?? ''), {
      fetchedAt: NOW,
      blockEtag: '"b"',
    });
  });

  test('a failed list keeps the old timestamp for a retry next startup', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@old',
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 0 }),
    });
    t.after(storage.restore);
    loadAiSlopListFromCache();
    const mockFetch = installMockFetch((url) => {
      if (url === AI_SLOP_BLOCKLIST_URL) return makeResponse({ body: '@fresh' });
      throw new Error('offline');
    });
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW);

    assert.equal(getAiSlopSeverity({ handles: ['fresh'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), null);
    assert.equal(storage.map.get(AI_SLOP_STORAGE_KEYS.meta), JSON.stringify({ fetchedAt: 0 }));
  });

  test('both failed downloads leave the cache untouched', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@old',
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 0 }),
    });
    t.after(storage.restore);
    loadAiSlopListFromCache();
    const mockFetch = installMockFetch(() => {
      throw new Error('offline');
    });
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW);

    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), 'block');
    assert.equal(storage.map.get(AI_SLOP_STORAGE_KEYS.meta), JSON.stringify({ fetchedAt: 0 }));
  });

  test('an HTTP error keeps the cached list and timestamp', async (t) => {
    const storage = installMockLocalStorage({
      [AI_SLOP_STORAGE_KEYS.block]: '@old',
      [AI_SLOP_STORAGE_KEYS.meta]: JSON.stringify({ fetchedAt: 0 }),
    });
    t.after(storage.restore);
    loadAiSlopListFromCache();
    const mockFetch = installMockFetch(() => makeResponse({ status: 500 }));
    t.after(mockFetch.restore);

    await refreshAiSlopList(NOW);

    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), 'block');
    assert.equal(storage.map.get(AI_SLOP_STORAGE_KEYS.meta), JSON.stringify({ fetchedAt: 0 }));
  });

  test('ignores corrupt cache metadata and non-string etags', async (t) => {
    const mockFetch = installMockFetch(() => makeResponse({ body: '@parsed' }));
    t.after(mockFetch.restore);

    for (const rawMeta of [
      'not-json',
      '5',
      '{"fetchedAt":"x"}',
      '{"fetchedAt":1e999}',
      '{"fetchedAt":0,"blockEtag":5}',
    ]) {
      const storage = installMockLocalStorage({ [AI_SLOP_STORAGE_KEYS.meta]: rawMeta });
      await refreshAiSlopList(NOW);
      storage.restore();
      assert.deepEqual(JSON.parse(storage.map.get(AI_SLOP_STORAGE_KEYS.meta) ?? ''), { fetchedAt: NOW });
    }
    assert.equal(mockFetch.urls.length, 10);
  });

  test('does nothing without fetch', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const originalFetch = globals['fetch'];
    globals['fetch'] = undefined;
    t.after(() => {
      globals['fetch'] = originalFetch;
    });

    await refreshAiSlopList();
  });

  test('survives a quota error when writing the cache', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['localStorage']);
    globals['localStorage'] = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    const mockFetch = installMockFetch(() => makeResponse({ body: '@quota' }));
    t.after(mockFetch.restore);

    await refreshAiSlopList(1);

    assert.equal(getAiSlopSeverity({ handles: ['quota'], channelIds: [] }), 'block');
  });
});

describe('badge injection', () => {
  test('adds a thumbnail-overlay badge to a listed tile and is idempotent', (t) => {
    const storage = loadLists('@Blocked');
    t.after(storage.restore);
    const overlays: Array<Record<string, unknown>> = [];
    const lineItems: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: overlays } },
      metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: lineItems } }] } },
      menu: { menuRenderer: { items: [{ browseEndpoint: { canonicalBaseUrl: '/@Blocked' } }] } },
    });

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.equal(overlays.length, 1);
    assert.deepEqual(overlays[0], {
      thumbnailOverlayBadgeRenderer: {
        badge: { metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_SIMPLE', label: 'AI' } },
      },
    });
    // The overlay succeeded, so the metadata line is left alone.
    assert.equal(lineItems.length, 0);

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.equal(overlays.length, 1);
  });

  test('uses the warn label for warnlisted channels', (t) => {
    const storage = loadLists('', '@Warned');
    t.after(storage.restore);
    const overlays: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: overlays } },
      browseEndpoint: { canonicalBaseUrl: '/@Warned' },
    });

    assert.equal(applyAiSlopBadge(tile), 'warn');
    assert.match(JSON.stringify(overlays[0]), /"label":"AI\?"/);
  });

  test('falls back to a metadata-line badge and covers missing structures', (t) => {
    const storage = loadLists('@Blocked');
    t.after(storage.restore);
    const lineItems: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      metadata: {
        tileMetadataRenderer: {
          lines: [{}, { lineRenderer: { items: lineItems } }],
        },
      },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.deepEqual(lineItems[0], {
      badgeRenderer: { badgeStyle: 'BADGE_STYLE_TYPE_SIMPLE', label: 'AI' },
    });

    // Listed tile with neither overlays nor a badgeable line: nothing to inject.
    assert.equal(
      applyAiSlopBadge(
        makeTile({
          metadata: { tileMetadataRenderer: { lines: [] } },
          browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
        })
      ),
      null
    );
    assert.equal(applyAiSlopBadge(makeTile({ browseEndpoint: { canonicalBaseUrl: '/@Blocked' } })), null);
  });

  test('badges a listed lockup overlay and skips lockups without overlays', (t) => {
    const storage = loadLists(CHANNEL_ID);
    t.after(storage.restore);
    const overlays: Array<Record<string, unknown>> = [];
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000002',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    };

    assert.equal(applyAiSlopBadge(lockup), 'block');
    assert.deepEqual(overlays[0], {
      thumbnailOverlayBadgeView: { thumbnailBadges: [{ text: 'AI', badgeStyle: 'BADGE_STYLE_TYPE_SIMPLE' }] },
    });

    const bareLockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000003',
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    };
    assert.equal(applyAiSlopBadge(bareLockup), null);
  });

  test('ignores unlisted channels, unbadgeable shorts lockups, and non-items', (t) => {
    const storage = loadLists('@Blocked');
    t.after(storage.restore);

    assert.equal(applyAiSlopBadge(makeTile({ browseEndpoint: { canonicalBaseUrl: '/@Someone' } })), null);
    assert.equal(applyAiSlopBadge(null), null);
    assert.equal(applyAiSlopBadge('not-an-item' as unknown as FeedItem), null);
    assert.equal(
      applyAiSlopBadge({
        shortsLockupViewModel: {
          overlayMetadata: {},
          onTap: { innertubeCommand: { browseEndpoint: { canonicalBaseUrl: '/@Blocked' } } },
        },
      }),
      null
    );
  });

  test('keeps the first severity when the list changes later', (t) => {
    const storage = loadLists('@Blocked');
    t.after(storage.restore);
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    assert.equal(applyAiSlopBadge(tile), 'block');

    const warnStorage = loadLists('', '@Blocked');
    t.after(warnStorage.restore);
    assert.equal(applyAiSlopBadge(tile), 'block');
  });

  test('batch entrypoint applies to every item and tolerates non-arrays', (t) => {
    const storage = loadLists('@Blocked');
    t.after(storage.restore);
    const marked = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    const unmarked = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Other' },
    });

    applyAiSlopBadgesToItems([marked, unmarked]);
    assert.equal(((marked.tileRenderer?.header?.tileHeaderRenderer?.thumbnailOverlays ?? []) as unknown[]).length, 1);
    assert.equal(((unmarked.tileRenderer?.header?.tileHeaderRenderer?.thumbnailOverlays ?? []) as unknown[]).length, 0);
    assert.doesNotThrow(() => applyAiSlopBadgesToItems('nope' as unknown as FeedItem[]));
  });
});
