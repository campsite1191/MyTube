import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  adjustOverlayEnrichmentSuppression,
  extractShortsMetadataFromReel,
  fetchShortsMetadata,
  formatShortsUploadedAt,
  formatShortsViewCount,
  inFlightShortsMeta,
  readHeaderRenderer,
  readYtcfgContext,
  shortsMetadataCache,
  suppressOverlayEnrichmentCount,
} from '../../mods/features/shorts-data.ts';

function makeReelPayload(
  videoId: string,
  views: string,
  timestamp: string,
  title = 'Cool Short'
): Record<string, unknown> {
  return {
    overlay: {
      reelPlayerOverlayRenderer: {
        reelPlayerHeaderSupportedRenderers: {
          reelPlayerHeaderRenderer: {
            reelTitleText: { runs: [{ text: title }] },
            timestampText: { simpleText: timestamp },
            channelTitleText: { runs: [{ text: '@Creator' }] },
          },
        },
      },
    },
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            structuredDescriptionContentRenderer: {
              items: [
                {
                  videoDescriptionHeaderRenderer: {
                    views: { simpleText: views },
                    publishDate: { simpleText: 'Published on Nov 20, 2026' },
                  },
                },
              ],
            },
          },
        },
      },
    ],
    __videoId: videoId,
  };
}

function setWindowYtcfg(data: Record<string, unknown> | null, d?: () => unknown): void {
  const globals = globalThis as Record<string, unknown>;
  globals.window = { ytcfg: d ? { d } : { data_: data } };
}

describe('shorts-data', () => {
  test('formats view counts', () => {
    assert.equal(formatShortsViewCount(null), null);
    assert.equal(formatShortsViewCount(undefined), null);
    assert.equal(formatShortsViewCount(''), null);
    assert.equal(formatShortsViewCount('   '), null);
    assert.equal(formatShortsViewCount('12,318,166 views'), '12.3M views');
    assert.equal(formatShortsViewCount('4,500 views'), '4.5K views');
    assert.equal(formatShortsViewCount('842 views'), '842 views');
    assert.equal(formatShortsViewCount('1 view'), '1 view');
    assert.equal(formatShortsViewCount('0 views'), '0 views');
    assert.equal(formatShortsViewCount('93M views'), '93M views');
    assert.equal(formatShortsViewCount('12.5K views'), '12.5K views');
    assert.equal(formatShortsViewCount('No views'), 'No views');
    assert.equal(formatShortsViewCount('  842 views  '), '842 views');
  });

  test('formats upload timestamps with a cleaned publish-date fallback', () => {
    assert.equal(formatShortsUploadedAt(null, null), null);
    assert.equal(formatShortsUploadedAt(undefined, undefined), null);
    assert.equal(formatShortsUploadedAt('   ', null), null);
    assert.equal(formatShortsUploadedAt('1 day ago', 'Published on Nov 20, 2026'), '1 day ago');
    assert.equal(formatShortsUploadedAt('  3 hours ago  ', null), '3 hours ago');
    assert.equal(formatShortsUploadedAt('', 'Published on Nov 20, 2026'), 'Nov 20, 2026');
    assert.equal(formatShortsUploadedAt('', 'Nov 20, 2026'), 'Nov 20, 2026');
    assert.equal(formatShortsUploadedAt('', ''), null);
  });

  test('readHeaderRenderer resolves the reel header renderer or null', () => {
    const payload = makeReelPayload('hdrVid01', '500 views', '1 day ago');
    const hdr = readHeaderRenderer(payload);
    assert.ok(hdr);
    assert.equal((hdr.reelTitleText as { runs: Array<{ text: string }> }).runs[0]?.text, 'Cool Short');
    assert.equal(readHeaderRenderer({}), null);
    assert.equal(readHeaderRenderer({ overlay: { reelPlayerOverlayRenderer: {} } }), null);
    assert.equal(readHeaderRenderer(null), null);
  });

  test('extractShortsMetadataFromReel combines views and upload time', () => {
    assert.equal(extractShortsMetadataFromReel(null), null);
    assert.equal(extractShortsMetadataFromReel(42), null);
    assert.equal(extractShortsMetadataFromReel({}), null);
    assert.equal(
      extractShortsMetadataFromReel(makeReelPayload('WjCH5JUNzao', '12,318,166 views', '1 day ago')),
      '12.3M views • 1 day ago'
    );

    const viewsOnly: Record<string, unknown> = {
      overlay: {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { timestampText: { simpleText: '' } },
          },
        },
      },
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [{ videoDescriptionHeaderRenderer: { views: { simpleText: '500 views' } } }],
              },
            },
          },
        },
      ],
    };
    assert.equal(extractShortsMetadataFromReel(viewsOnly), '500 views');

    const uploadedOnly: Record<string, unknown> = {
      overlay: {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { timestampText: { simpleText: '' } },
          },
        },
      },
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [
                  {
                    videoDescriptionHeaderRenderer: {
                      publishDate: { simpleText: 'Published on Nov 20, 2026' },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    };
    assert.equal(extractShortsMetadataFromReel(uploadedOnly), 'Nov 20, 2026');

    const factoidPayload: Record<string, unknown> = {
      overlay: {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { timestampText: { simpleText: '3 hours ago' } },
          },
        },
      },
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [
                  {
                    videoDescriptionHeaderRenderer: {
                      factoid: [
                        { factoidRenderer: { label: { simpleText: 'Views' }, value: { simpleText: '4,500' } } },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    };
    assert.equal(extractShortsMetadataFromReel(factoidPayload), '4.5K views • 3 hours ago');

    assert.equal(
      extractShortsMetadataFromReel({
        overlay: {
          reelPlayerOverlayRenderer: {
            reelPlayerHeaderSupportedRenderers: {
              reelPlayerHeaderRenderer: { timestampText: { simpleText: '2 days ago' } },
            },
          },
        },
        engagementPanels: [],
      }),
      '2 days ago'
    );
  });

  test('adjustOverlayEnrichmentSuppression moves the shared counter', () => {
    const before = suppressOverlayEnrichmentCount;
    adjustOverlayEnrichmentSuppression(1);
    assert.equal(suppressOverlayEnrichmentCount, before + 1);
    adjustOverlayEnrichmentSuppression(1);
    assert.equal(suppressOverlayEnrichmentCount, before + 2);
    adjustOverlayEnrichmentSuppression(-1);
    adjustOverlayEnrichmentSuppression(-1);
    assert.equal(suppressOverlayEnrichmentCount, before);
  });

  test('readYtcfgContext reads the innertube context from window.ytcfg', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
    });

    delete globals.window;
    assert.equal(readYtcfgContext(), null);

    globals.window = {};
    assert.equal(readYtcfgContext(), null);

    globals.window = { ytcfg: { data_: { SOMETHING_ELSE: {} } } };
    assert.equal(readYtcfgContext(), null);

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
      VISITOR_DATA: 'visitor123',
    });
    assert.deepEqual(readYtcfgContext(), {
      context: { client: { clientName: 'WEB' } },
      clientName: 'WEB',
      clientVersion: '2.0',
      visitorData: 'visitor123',
    });

    setWindowYtcfg({ INNERTUBE_CONTEXT: { client: {} } });
    assert.deepEqual(readYtcfgContext(), {
      context: { client: {} },
      clientName: '7',
      clientVersion: '7.20261118.19.00',
      visitorData: undefined,
    });

    setWindowYtcfg(null, () => ({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'TV',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '3.0',
    }));
    assert.deepEqual(readYtcfgContext(), {
      context: { client: {} },
      clientName: 'TV',
      clientVersion: '3.0',
      visitorData: undefined,
    });

    setWindowYtcfg(null, () => {
      throw new Error('ytcfg unavailable');
    });
    assert.equal(readYtcfgContext(), null);
  });

  test('fetchShortsMetadata returns null without ytcfg or fetch', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
    });

    delete globals.window;
    assert.equal(await fetchShortsMetadata('noYtcfg01', new AbortController()), null);
    assert.equal(inFlightShortsMeta.has('noYtcfg01'), false);

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
    });
    delete globals.fetch;
    assert.equal(await fetchShortsMetadata('noFetch01', new AbortController()), null);
    assert.equal(inFlightShortsMeta.has('noFetch01'), false);
  });

  test('fetchShortsMetadata fetches, caches, and dedupes in-flight requests', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
    });

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
      VISITOR_DATA: 'visitor123',
    });
    const seen: Array<{ url: string; init: Record<string, unknown> }> = [];
    globals.fetch = (async (url: string, init: Record<string, unknown>) => {
      seen.push({ url, init });
      return {
        ok: true,
        text: async () => JSON.stringify(makeReelPayload('dedupVid01', '12,318,166 views', '1 day ago')),
      };
    }) as typeof fetch;

    const before = suppressOverlayEnrichmentCount;
    const first = fetchShortsMetadata('dedupVid01', new AbortController());
    const second = fetchShortsMetadata('dedupVid01', new AbortController());
    assert.equal(first, second);
    assert.equal(await first, '12.3M views • 1 day ago');
    assert.equal(await second, '12.3M views • 1 day ago');
    assert.equal(seen.length, 1);
    assert.match(seen[0]?.url ?? '', /\/youtubei\/v1\/reel\/reel_item_watch/);
    assert.equal(seen[0]?.init.method, 'POST');
    assert.match(String(seen[0]?.init.body ?? ''), /dedupVid01/);
    const headers = seen[0]?.init.headers as Record<string, string>;
    assert.equal(headers['X-YouTube-Client-Name'], 'WEB');
    assert.equal(headers['X-Goog-Visitor-Id'], 'visitor123');
    assert.equal(shortsMetadataCache.get('dedupVid01'), '12.3M views • 1 day ago');
    assert.equal(inFlightShortsMeta.has('dedupVid01'), false);
    assert.equal(suppressOverlayEnrichmentCount, before);
  });

  test('fetchShortsMetadata supports the json() response path and omits the visitor header', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
    });

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
    });
    const seen: Array<{ init: Record<string, unknown> }> = [];
    globals.fetch = (async (_url: string, init: Record<string, unknown>) => {
      seen.push({ init });
      return {
        ok: true,
        json: async () => makeReelPayload('jsonVid01', '842 views', '3 hours ago'),
      };
    }) as typeof fetch;

    assert.equal(await fetchShortsMetadata('jsonVid01', new AbortController()), '842 views • 3 hours ago');
    const headers = seen[0]?.init.headers as Record<string, string>;
    assert.equal('X-Goog-Visitor-Id' in headers, false);
    assert.equal(shortsMetadataCache.get('jsonVid01'), '842 views • 3 hours ago');
  });

  test('fetchShortsMetadata returns null on non-ok responses, fetch errors, and bad JSON', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
    });

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
    });

    globals.fetch = (async () => ({ ok: false, status: 404 })) as typeof fetch;
    assert.equal(await fetchShortsMetadata('notOkVid01', new AbortController()), null);
    assert.equal(shortsMetadataCache.has('notOkVid01'), false);

    globals.fetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;
    assert.equal(await fetchShortsMetadata('throwVid01', new AbortController()), null);

    const before = suppressOverlayEnrichmentCount;
    globals.fetch = (async () => ({
      ok: true,
      text: async () => 'this is not json',
    })) as typeof fetch;
    assert.equal(await fetchShortsMetadata('badJson01', new AbortController()), null);
    assert.equal(suppressOverlayEnrichmentCount, before);
  });

  test('fetchShortsMetadata returns null when the controller is already aborted', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
    });

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
    });
    globals.fetch = (async () => ({
      ok: true,
      text: async () => JSON.stringify(makeReelPayload('abortVid01', '500 views', '1 day ago')),
    })) as typeof fetch;

    const controller = new AbortController();
    controller.abort();
    assert.equal(await fetchShortsMetadata('abortVid01', controller), null);
    assert.equal(inFlightShortsMeta.has('abortVid01'), false);
  });

  test('fetchShortsMetadata leaves a replaced in-flight entry alone', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevFetch = globals.fetch;
    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      globals.fetch = prevFetch;
      inFlightShortsMeta.delete('replaced01');
    });

    setWindowYtcfg({
      INNERTUBE_CONTEXT: { client: {} },
      INNERTUBE_CONTEXT_CLIENT_NAME: 'WEB',
      INNERTUBE_CONTEXT_CLIENT_VERSION: '2.0',
    });
    globals.fetch = (async () => ({
      ok: true,
      text: async () => JSON.stringify(makeReelPayload('replaced01', '500 views', '1 day ago')),
    })) as typeof fetch;

    const pending = fetchShortsMetadata('replaced01', new AbortController());
    const sentinel = Promise.resolve(null);
    inFlightShortsMeta.set('replaced01', sentinel);
    assert.equal(await pending, '500 views • 1 day ago');
    assert.equal(inFlightShortsMeta.get('replaced01'), sentinel);
  });
});
