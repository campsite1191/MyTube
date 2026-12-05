import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { installInnertubeInterceptor } from '../../mods/core/innertube-interceptor.ts';
import { NOOP } from '../../mods/core/lifecycle.ts';
import {
  abortPendingShortsMetadataRequests,
  applyShortsFeedMetadata,
  extractShortsVideoId,
  installShortsMetadata,
} from '../../mods/features/shorts-metadata.ts';
import { transformInnertubeResponseSync } from '../../mods/transforms/innertube-response.ts';
import { enrichShortsPlayerOverlay } from '../../mods/transforms/shorts-overlay.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';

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
        buttonBar: {
          reelActionBarViewModel: {
            buttonViewModels: [
              {
                reelActionBarButtonViewModel: {
                  buttonViewModel: {
                    likeButtonViewModel: {
                      toggleButtonViewModel: {
                        toggleButtonViewModel: {
                          defaultButtonViewModel: {
                            buttonViewModel: {
                              iconName: 'EMPTY_HEART',
                              title: '385K',
                              onTap: {
                                innertubeCommand: {
                                  likeEndpoint: { target: { videoId } },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
              {
                reelActionBarButtonViewModel: {
                  buttonViewModel: {
                    buttonViewModel: { iconName: 'COMMENT', title: '6,238' },
                  },
                },
              },
            ],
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

describe('shorts-metadata', () => {
  test('applyShortsFeedMetadata prefetches visible Short shelf tiles and ignores regular videos', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevFetch = globals['fetch'];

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

    const uninstallShortsMeta = installShortsMetadata();
    t.after(() => {
      uninstallShortsMeta();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      globals['fetch'] = prevFetch;
    });

    const regularVideo: FeedItem = {
      tileRenderer: {
        contentId: 'regVid00001',
        contentType: 'TILE_CONTENT_TYPE_VIDEO',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'Regular' } } },
      },
    };
    const shortTile: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'shortVid001',
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'My Short' } } },
      },
    };

    await applyShortsFeedMetadata([regularVideo, shortTile]);
    assert.deepEqual(fetchedIds, ['shortVid001']);
    assert.equal(regularVideo.tileRenderer?.metadata?.tileMetadataRenderer?.lines, undefined);
    const shortLines = shortTile.tileRenderer?.metadata?.tileMetadataRenderer?.lines as Array<{
      lineRenderer: { items: Array<{ lineItemRenderer: { text: { simpleText: string } } }> };
    }>;
    assert.equal(
      shortLines?.[0]?.lineRenderer?.items?.[0]?.lineItemRenderer?.text?.simpleText,
      '2.5M views • 2 weeks ago'
    );

    // A subsequent call refetches (no cache) and re-applies the same label.
    const shortTileCached: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'shortVid001',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'My Short Again' } } },
      },
    };
    await applyShortsFeedMetadata([shortTileCached]);
    assert.deepEqual(fetchedIds, ['shortVid001', 'shortVid001']);
    const cachedLines = shortTileCached.tileRenderer?.metadata?.tileMetadataRenderer?.lines as typeof shortLines;
    assert.equal(
      cachedLines?.[0]?.lineRenderer?.items?.[0]?.lineItemRenderer?.text?.simpleText,
      '2.5M views • 2 weeks ago'
    );
  });

  test('installShortsMetadata lazily fetches off-screen Short metadata on focusin and updates mounted DOM tiles', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];

    class MockElement {}
    globals['Element'] = MockElement;

    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    let hashChangeHandler: (() => void) | undefined;
    const lineTextEl = { textContent: '\u00A0' };
    const thumbDetailsEl = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/focusShort1/oar2.jpg")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
    };
    const tileEl = Object.assign(new MockElement(), {
      classList: { contains: (cls: string) => cls === 'ytLrTileRendererShorts' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') return thumbDetailsEl;
        if (sel.includes('yt-formatted-string')) return lineTextEl;
        return null;
      },
    });

    globals['window'] = {
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'hashchange') hashChangeHandler = cb;
      },
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
          VISITOR_DATA: 'vis-123',
        },
      },
    };
    globals['document'] = {
      addEventListener: (type: string, cb: (ev: { target: unknown }) => void) => {
        if (type === 'focusin') focusInHandler = cb;
      },
      querySelectorAll: (sel: string) => (sel.includes('/focusShort1/') ? [thumbDetailsEl] : []),
    };
    let fetchCount = 0;
    globals['fetch'] = async () => {
      fetchCount++;
      return {
        ok: true,
        text: async () => JSON.stringify(makeReelPayload('focusShort1', '98,400 views', '5 hours ago')),
      };
    };

    const uninstallShortsMeta = installShortsMetadata();
    t.after(() => {
      uninstallShortsMeta();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      globals['fetch'] = prevFetch;
    });

    assert.equal(typeof focusInHandler, 'function');
    assert.equal(typeof hashChangeHandler, 'function');

    focusInHandler?.({ target: tileEl });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(fetchCount, 1);
    assert.equal(lineTextEl.textContent, '98.4K views • 5 hours ago');

    // Focusing again refetches (no cache) and re-applies the label.
    lineTextEl.textContent = '';
    focusInHandler?.({ target: tileEl });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(fetchCount, 2);
    assert.equal(lineTextEl.textContent, '98.4K views • 5 hours ago');

    // Focusing a regular video tile with empty text must NOT call reel_item_watch.
    const regularTile = Object.assign(new MockElement(), {
      classList: { contains: () => false },
      closest: () => regularTile,
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') {
          return { style: { backgroundImage: 'url("https://i.ytimg.com/vi/regVideo123/hq720.jpg")' } };
        }
        if (sel.includes('yt-formatted-string')) return { textContent: '' };
        return null;
      },
    });
    focusInHandler?.({ target: regularTile });
    assert.equal(fetchCount, 2);

    hashChangeHandler?.();
  });

  test('aborts in-flight focusin metadata fetch on pushState navigation (no hashchange event)', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];

    abortPendingShortsMetadataRequests();

    class MockElement {}
    globals['Element'] = MockElement;

    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    const lineTextEl = { textContent: ' ' };
    const thumbDetailsEl = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/focusShort1/oar2.jpg")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
    };
    const tileEl = Object.assign(new MockElement(), {
      classList: { contains: (cls: string) => cls === 'ytLrTileRendererShorts' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') return thumbDetailsEl;
        if (sel.includes('yt-formatted-string')) return lineTextEl;
        return null;
      },
    });

    const fakeLocation = { hash: '#/', search: '' };
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: (_s: unknown, _t: string) => {} };
    globals['window'] = {
      location: fakeLocation,
      history: fakeHist,
      addEventListener: () => {},
      removeEventListener: () => {},
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
          VISITOR_DATA: 'vis-123',
        },
      },
    };
    globals['document'] = {
      addEventListener: (type: string, cb: (ev: { target: unknown }) => void) => {
        if (type === 'focusin') focusInHandler = cb;
      },
      querySelectorAll: (sel: string) => (sel.includes('/focusShort1/') ? [thumbDetailsEl] : []),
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

    const uninstallShortsMeta = installShortsMetadata();
    t.after(() => {
      uninstallShortsMeta();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      globals['fetch'] = prevFetch;
    });

    focusInHandler?.({ target: tileEl });
    await started;
    assert.equal(fetchSignal?.aborted, false);

    // pushState navigation fires no hashchange event; the shared navigation
    // signal must still abort the in-flight metadata fetch.
    fakeLocation.hash = '#/watch?v=pushStateVid2';
    fakeHist.pushState(null, '', '#/watch?v=pushStateVid2');
    assert.equal(fetchSignal?.aborted, true);
    assert.deepEqual(histCalls, ['push:#/watch?v=pushStateVid2']);
  });

  test('installShortsMetadata owns its focusin listener via an install AbortSignal and removes it on uninstall', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];

    abortPendingShortsMetadataRequests();

    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();
    const fakeLocation = { hash: '#/', search: '' };
    const origPush = (_s: unknown, _t: string, _url?: string | URL | null) => {};
    const fakeHist = { pushState: origPush, replaceState: (_s: unknown, _t: string) => {} };
    globals['window'] = {
      location: fakeLocation,
      history: fakeHist,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['document'] = {
      addEventListener: (
        type: string,
        cb: (ev: unknown) => void,
        options?: { signal?: AbortSignal; capture?: boolean }
      ) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(cb);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        // Honor the install AbortSignal the way a real document does, so the
        // test proves the listener is signal-owned, not removeEventListener-owned.
        options?.signal?.addEventListener('abort', () => set.delete(cb), { once: true });
      },
      removeEventListener: (type: string, cb: (ev: unknown) => void) => {
        docListeners.get(type)?.delete(cb);
      },
    };

    const uninstall = installShortsMetadata();
    t.after(() => {
      uninstall();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
    });

    // focusin is registered once, capture-phase, owned by an install AbortSignal.
    assert.equal(docListeners.get('focusin')?.size, 1);
    const options = docListenerOptions.get('focusin');
    assert.equal(options?.capture, true);
    assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(options?.signal?.aborted, false);

    uninstall();
    // Uninstall aborts the install signal, which removes the listener — no
    // bare removeEventListener pair owns it anymore.
    assert.equal(options?.signal?.aborted, true);
    assert.equal(docListeners.get('focusin')?.size ?? 0, 0);
    assert.equal(fakeHist.pushState, origPush);
  });

  test('suppresses overlay enrichment during response.json() with interceptor active, enforces 6-item cap, deduplicates in-flight, and handles rAF/errors', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

    const fetchedIds: string[] = [];
    let overlayTriggeredDuringPrefetch = false;

    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };
    globals['window'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
      ytcfg: {
        d: () => ({
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        }),
      },
    };
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      if (vid === 'errShort001') {
        return { ok: false, status: 500 };
      }
      // Deliberately expose only .json() (not .text()) while Response.prototype.json is intercepted.
      const resp = new Response(JSON.stringify(makeReelPayload(vid, '10,000 views', '1 day ago')), { status: 200 });
      const origJson = resp.json.bind(resp);
      Object.defineProperty(resp, 'text', { value: undefined });
      resp.json = async () => {
        const data = (await origJson()) as Record<string, unknown>;
        if (enrichShortsPlayerOverlay(data)) {
          overlayTriggeredDuringPrefetch = true;
        }
        return data;
      };
      return resp;
    };

    const restoreInterceptor = installInnertubeInterceptor(transformInnertubeResponseSync);
    t.after(() => {
      restoreInterceptor();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    const shortsBatch: FeedItem[] = [];
    for (let i = 1; i <= 8; i++) {
      const id = i === 1 ? 'errShort001' : `capShort00${i}`;
      shortsBatch.push({
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: id,
          metadata: { tileMetadataRenderer: { title: { simpleText: `Short ${i}` } } },
        },
      });
    }
    shortsBatch.push(
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'capShort002',
          metadata: { tileMetadataRenderer: { title: { simpleText: 'Dup Short 2' } } },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'alreadyFull1',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '1K views' } } }] } }],
            },
          },
        },
      }
    );

    await applyShortsFeedMetadata(shortsBatch);
    assert.equal(fetchedIds.length, 6);
    assert.equal(overlayTriggeredDuringPrefetch, false);

    // Calling ytcfg.d() throwing returns null safely; aborting mid-yield skips fetches cleanly.
    (globals['window'] as { ytcfg: { d: () => unknown } }).ytcfg = {
      d: () => {
        throw new Error('broken ytcfg');
      },
    };
    const sixthShort = shortsBatch[6];
    assert.ok(sixthShort);
    await applyShortsFeedMetadata([sixthShort]);

    globals['window'] = {
      ytcfg: {
        data_: { INNERTUBE_CONTEXT: {} },
      },
    };
    const abortBatch = applyShortsFeedMetadata([sixthShort]);
    abortPendingShortsMetadataRequests();
    await abortBatch;

    delete globals['requestAnimationFrame'];
    const unidentifiableShortTile: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        header: {
          tileHeaderRenderer: {
            thumbnail: { thumbnails: [{ url: 'https://example.com/no-video-id.jpg', width: 100, height: 100 }] },
          },
        },
      },
    };
    const shortPlaceholderTile: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        header: {
          tileHeaderRenderer: {
            thumbnail: {
              thumbnails: [{ url: 'https://i.ytimg.com/vi/thumbShort1/oar2.jpg', width: 720, height: 1280 }],
            },
          },
        },
        metadata: {
          tileMetadataRenderer: {
            lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
          },
        },
      },
    };
    globals['fetch'] = async () => {
      throw new Error('network down');
    };
    await applyShortsFeedMetadata([unidentifiableShortTile, shortPlaceholderTile]);

    const emptyPayloadTile: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'emptyShort2',
        metadata: { tileMetadataRenderer: {} },
      },
    };
    globals['fetch'] = async () => ({
      ok: true,
      text: async () => JSON.stringify({}),
    });
    await applyShortsFeedMetadata([emptyPayloadTile]);
    globals['window'] = { ytcfg: { data_: {} } };
    await applyShortsFeedMetadata([emptyPayloadTile]);
  });

  test('[M1] aborts in-flight Home shelf reel_item_watch fetches when entering WEB_PAGE_TYPE_SHORTS without hashchange', async (t) => {
    abortPendingShortsMetadataRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];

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
    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };

    const bodyClasses = new Set<string>();
    const bodyEl = {
      classList: {
        contains: (cls: string) => bodyClasses.has(cls),
      },
    };
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      ytcfg: {
        d: () => ({
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        }),
      },
    };
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelectorAll: () => [],
    };

    let fetchSignal: AbortSignal | undefined;
    let notifyStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    globals['fetch'] = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal ?? undefined;
        notifyStarted();
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })) as typeof fetch;

    const uninstallShortsMeta = installShortsMetadata();
    t.after(() => {
      uninstallShortsMeta();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    const pending = applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'homeShortM1',
          metadata: { tileMetadataRenderer: { title: { simpleText: 'Short M1' } } },
        },
      },
    ]);
    await fetchStarted;

    bodyClasses.add('WEB_PAGE_TYPE_SHORTS');
    for (const obs of observers.filter(
      (o) => !o.disconnected && (o.target === bodyEl || o.target === globals['document'])
    )) {
      obs.cb([{ type: 'attributes', attributeName: 'class', target: bodyEl }]);
    }

    assert.equal(fetchSignal?.aborted, true);
    await pending;
  });

  test('[M4] empty 200 OK reel_item_watch responses clear the placeholder; focusin refetches without a negative cache (deduped while in flight)', async (t) => {
    abortPendingShortsMetadataRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];
    const prevRaf = globals['requestAnimationFrame'];

    class MockElement {}
    globals['Element'] = MockElement;
    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };

    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    const lineTextEl = { textContent: '\u00A0' };
    const thumbDetailsEl = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/emptyMeta01/oar2.jpg")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
    };
    const tileEl = Object.assign(new MockElement(), {
      classList: { contains: () => true },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') return thumbDetailsEl;
        if (sel.includes('yt-formatted-string')) return lineTextEl;
        return null;
      },
    });

    globals['window'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['document'] = {
      addEventListener: (type: string, cb: (ev: { target: unknown }) => void) => {
        if (type === 'focusin') focusInHandler = cb;
      },
      removeEventListener: () => {},
      querySelectorAll: (sel: string) => (sel.includes('/emptyMeta01/') ? [thumbDetailsEl] : []),
    };

    let fetchCount = 0;
    globals['fetch'] = async () => {
      fetchCount++;
      return {
        ok: true,
        text: async () => JSON.stringify({}),
      };
    };

    const uninstallShortsMeta = installShortsMetadata();
    t.after(() => {
      uninstallShortsMeta();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    await applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'emptyMeta01',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
            },
          },
        },
      },
    ]);

    // Without a negative cache, focusing the tile refetches; the second
    // focusin while the first fetch is in flight is deduped.
    focusInHandler?.({ target: tileEl });
    focusInHandler?.({ target: tileEl });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(fetchCount, 2);
    assert.equal(lineTextEl.textContent, '');
  });

  test('covers tile videoId resolution, concurrency/cache/abort paths, and missing DOM guards', async (t) => {
    abortPendingShortsMetadataRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];
    const prevRaf = globals['requestAnimationFrame'];

    // 1. installShortsMetadata and applyShortsFeedMetadata no-op when window or document is absent.
    delete globals['window'];
    assert.doesNotThrow(() => installShortsMetadata()());
    await applyShortsFeedMetadata([{ tileRenderer: { style: 'TILE_STYLE_YTLR_SHORTS', contentId: 'noWinSh0001' } }]);
    globals['window'] = {};
    delete globals['document'];
    assert.doesNotThrow(() => installShortsMetadata()());

    // 2. DOM focusin edge cases, inFlight dedup, network reject, and aborted navigation after yield.
    class MockElement {}
    globals['Element'] = MockElement;
    delete globals['requestAnimationFrame'];

    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    const resolvers = new Map<string, { resolve: (v: Response) => void; reject: (e: unknown) => void }>();
    let ytcfgMode: 'valid' | 'missing' = 'valid';
    globals['window'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
      get ytcfg() {
        return ytcfgMode === 'valid'
          ? {
              data_: {
                INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
                INNERTUBE_CONTEXT_CLIENT_NAME: 7,
                INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
              },
            }
          : undefined;
      },
    };
    globals['document'] = {
      addEventListener: (type: string, cb: (ev: { target: unknown }) => void) => {
        if (type === 'focusin') focusInHandler = cb;
      },
      removeEventListener: () => {},
      querySelectorAll: () => [],
    };
    globals['fetch'] = ((_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      return new Promise((resolve, reject) => {
        resolvers.set(vid, { resolve, reject });
      });
    }) as typeof fetch;

    const uninstall = installShortsMetadata();
    t.after(() => {
      uninstall();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    focusInHandler?.({ target: {} });
    const detachedEl = Object.assign(new MockElement(), { closest: () => null });
    focusInHandler?.({ target: detachedEl });

    const badBgTile = Object.assign(new MockElement(), {
      closest: () => badBgTile,
      querySelector: () => ({ style: { backgroundImage: 'none' } }),
    });
    focusInHandler?.({ target: badBgTile });

    const noThumbTile = Object.assign(new MockElement(), {
      closest: () => noThumbTile,
      querySelector: () => null,
    });
    focusInHandler?.({ target: noThumbTile });

    const noLineTile = Object.assign(new MockElement(), {
      closest: () => noLineTile,
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === 'ytlr-thumbnail-details'
          ? { style: { backgroundImage: 'url("https://i.ytimg.com/vi/noLineSh001/hq720.jpg")' } }
          : null,
    });
    focusInHandler?.({ target: noLineTile });

    const emptyPlaceholderTile = Object.assign(new MockElement(), {
      closest: () => emptyPlaceholderTile,
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === 'ytlr-thumbnail-details'
          ? { style: { backgroundImage: 'url("https://i.ytimg.com/vi/inFlySh0001/hq720.jpg")' } }
          : { textContent: '\u00A0' },
    });
    ytcfgMode = 'missing';
    focusInHandler?.({ target: emptyPlaceholderTile });
    ytcfgMode = 'valid';
    focusInHandler?.({ target: emptyPlaceholderTile });
    focusInHandler?.({ target: emptyPlaceholderTile });
    // p-limit starts the fetch on a microtask; yield so the mocked fetch runs
    // and registers its resolver before rejecting, or the reject is silently
    // dropped and the fetch holds the concurrency slot forever.
    await new Promise((r) => setTimeout(r, 15));
    resolvers.get('inFlySh0001')?.reject(new Error('network boom'));
    await new Promise((r) => setTimeout(r, 15));

    await applyShortsFeedMetadata(null as unknown as FeedItem[]);
    const abortBatch = applyShortsFeedMetadata([
      null as unknown as FeedItem,
      { tileRenderer: { style: 'TILE_STYLE_YTLR_SHORTS', contentId: 'noMetaSh001' } },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          onSelectCommand: { reelWatchEndpoint: { videoId: 'epShort0001' } },
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '5K views' } } }] } }],
            },
          },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'badItemsSh1',
          metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: 'invalid' } }] } },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'emptyItems1',
          metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: [] } }] } },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          header: {
            tileHeaderRenderer: {
              thumbnail: {
                thumbnails: [
                  null as unknown as { url: string; width: number; height: number },
                  { url: 123 as unknown as string, width: 1080, height: 1920 },
                  { url: 'https://i.ytimg.com/vi/thShort0001/oar2.jpg', width: 1080, height: 1920 },
                ],
              },
            },
          },
          metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: [{ lineItemRenderer: {} }] } }] } },
        },
      },
    ]);
    abortPendingShortsMetadataRequests();
    await abortBatch;

    ytcfgMode = 'missing';
    await applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'noCfgSh0001',
          metadata: { tileMetadataRenderer: { title: { simpleText: 'No Config' } } },
        },
      },
    ]);

    ytcfgMode = 'valid';
    const abortMidQueue = applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'queueSh0001',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
            },
          },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'queueSh0002',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
            },
          },
        },
      },
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'queueSh0003',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
            },
          },
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 15));
    abortPendingShortsMetadataRequests();
    resolvers.get('queueSh0001')?.resolve({ ok: false } as Response);
    resolvers.get('queueSh0002')?.resolve({ ok: false } as Response);
    await abortMidQueue;

    const rejBatch = applyShortsFeedMetadata([
      {
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          contentId: 'rejShort001',
          metadata: {
            tileMetadataRenderer: {
              lines: [{ lineRenderer: { items: [{ lineItemRenderer: { text: { simpleText: '\u00A0' } } }] } }],
            },
          },
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 15));
    resolvers.get('rejShort001')?.reject(new Error('boom'));
    await rejBatch;
  });

  test('supports lockupViewModel (LOCKUP_CONTENT_TYPE_SHORT) and shortsLockupViewModel feed cards and DOM updates', async (t) => {
    abortPendingShortsMetadataRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];
    const prevRaf = globals['requestAnimationFrame'];

    class MockElement {}
    globals['Element'] = MockElement;
    delete globals['requestAnimationFrame'];

    const lockupAttrEl = { textContent: '\u00A0' };
    const lockupImageEl = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/lkShort0001/oar2.jpg")' },
      closest: (sel: string) => (sel.includes('yt-lockup-view-model') ? lockupDomEl : null),
    };
    const lockupDomEl = Object.assign(new MockElement(), {
      classList: { contains: () => false },
      closest: (sel: string) => (sel.includes('yt-lockup-view-model') ? lockupDomEl : null),
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') return null;
        if (sel === 'image') return lockupImageEl;
        if (sel.includes('yt-core-attributed-string')) return lockupAttrEl;
        return null;
      },
    });

    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    const fetchedIds: string[] = [];
    globals['window'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
    };
    globals['document'] = {
      addEventListener: (type: string, cb: (ev: { target: unknown }) => void) => {
        if (type === 'focusin') focusInHandler = cb;
      },
      removeEventListener: () => {},
      querySelectorAll: (sel: string) => (sel.includes('/lkShort0001/') ? [lockupImageEl] : []),
    };
    globals['fetch'] = (async (_url: unknown, init?: { body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as { playerRequest?: { videoId?: string } }) : {};
      const vid = parsed.playerRequest?.videoId ?? '';
      fetchedIds.push(vid);
      return {
        ok: true,
        text: async () => JSON.stringify(makeReelPayload(vid, '420,000 views', '3 days ago')),
      };
    }) as typeof fetch;

    const uninstall = installShortsMetadata();
    t.after(() => {
      uninstall();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    // 1. Cold fetch across LOCKUP_CONTENT_TYPE_SHORT, shortsLockupViewModel, existing-metadata preservation, and edge fallbacks.
    const lockupShortMissingMeta: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
        contentId: 'lkShort0001',
        metadata: { lockupMetadataViewModel: {} },
      },
    };
    const lockupShortPlaceholder: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORTS',
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'lkShort0002' } } } },
        },
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: '\u00A0' } }] }],
              },
            },
          },
        },
      },
    };
    const lockupShortFromThumb: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: 'https://i.ytimg.com/vi/lkShort0003/oar2.jpg', width: 720, height: 1280 }] },
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [null, { metadataParts: null as unknown as [] }],
              },
            },
          },
        },
      },
    };
    const lockupShortAlreadyPopulated: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
        contentId: 'lkShortSkip',
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: '9K views' } }] }],
              },
            },
          },
        },
      },
    };
    const lockupRegularVideo: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'regLockup01',
        metadata: { lockupMetadataViewModel: {} },
      },
    };
    const lockupNoIdOrMeta: FeedItem = {
      lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_SHORT' },
    };
    const shortsLockupCold: FeedItem = {
      shortsLockupViewModel: {
        onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'slvShort001' } } },
        overlayMetadata: {},
      },
    };
    const shortsLockupDirectTap: FeedItem = {
      shortsLockupViewModel: {
        onTap: { reelWatchEndpoint: { videoId: 'slvShort002' } },
        overlayMetadata: { secondaryText: { content: '\u00A0' } },
      },
    };
    const shortsLockupThumb: FeedItem = {
      shortsLockupViewModel: {
        thumbnail: { sources: [{ url: 'https://i.ytimg.com/vi/slvShort003/oar2.jpg' }] },
        overlayMetadata: { secondaryText: { content: 'Existing subtitle' } },
      },
    };
    const shortsLockupMissingOverlay: FeedItem = {
      shortsLockupViewModel: {
        onTap: { reelWatchEndpoint: { videoId: 'slvNoOverlay' } },
      },
    };
    const unknownCard: FeedItem = { gridVideoRenderer: {} } as unknown as FeedItem;

    await applyShortsFeedMetadata([
      lockupShortMissingMeta,
      lockupShortPlaceholder,
      lockupShortFromThumb,
      lockupShortAlreadyPopulated,
      lockupRegularVideo,
      lockupNoIdOrMeta,
      shortsLockupCold,
      shortsLockupDirectTap,
      shortsLockupThumb,
      shortsLockupMissingOverlay,
      unknownCard,
    ]);

    assert.deepEqual(fetchedIds, ['lkShort0001', 'lkShort0002', 'lkShort0003', 'slvShort001', 'slvShort002']);
    assert.equal(lockupAttrEl.textContent, '420K views • 3 days ago');
    assert.equal(
      (
        lockupShortMissingMeta.lockupViewModel?.metadata?.lockupMetadataViewModel?.metadata as
          | {
              contentMetadataViewModel: {
                metadataRows: Array<{ metadataParts: Array<{ text: { content: string } }> }>;
              };
            }
          | undefined
      )?.contentMetadataViewModel.metadataRows[0]?.metadataParts[0]?.text.content,
      '420K views • 3 days ago'
    );
    assert.equal(
      (
        shortsLockupCold.shortsLockupViewModel?.['overlayMetadata'] as
          | { secondaryText: { content: string } }
          | undefined
      )?.secondaryText.content,
      '420K views • 3 days ago'
    );
    assert.equal(
      (
        shortsLockupDirectTap.shortsLockupViewModel?.['overlayMetadata'] as
          | {
              secondaryText: { content: string };
            }
          | undefined
      )?.secondaryText.content,
      '420K views • 3 days ago'
    );
    assert.equal(
      (
        shortsLockupThumb.shortsLockupViewModel?.['overlayMetadata'] as
          | { secondaryText: { content: string } }
          | undefined
      )?.secondaryText.content,
      'Existing subtitle'
    );

    // 2. A subsequent feed batch refetches (no cache) and re-applies the label.
    const cachedLockup: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
        contentId: 'lkShort0001',
        metadata: { lockupMetadataViewModel: {} },
      },
    };
    await applyShortsFeedMetadata([cachedLockup]);
    assert.equal(fetchedIds.length, 6);
    assert.equal(
      (
        cachedLockup.lockupViewModel?.metadata?.lockupMetadataViewModel?.metadata as
          | {
              contentMetadataViewModel: {
                metadataRows: Array<{ metadataParts: Array<{ text: { content: string } }> }>;
              };
            }
          | undefined
      )?.contentMetadataViewModel.metadataRows[0]?.metadataParts[0]?.text.content,
      '420K views • 3 days ago'
    );

    // 3. focusin on <yt-lockup-view-model> with <image> refetches (no cache) and updates mounted DOM.
    lockupAttrEl.textContent = '\u00A0';
    focusInHandler?.({ target: lockupDomEl });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lockupAttrEl.textContent, '420K views • 3 days ago');

    // Focusin with cold lockup <image> placeholder fetches reel_item_watch too.
    const coldLockupEl = Object.assign(new MockElement(), {
      closest: (sel: string) => (sel.includes('yt-lockup-view-model') ? coldLockupEl : null),
      querySelector: (sel: string) => {
        if (sel === 'image') {
          return { style: { backgroundImage: 'url("https://i.ytimg.com/vi/focusLk0001/oar2.jpg")' } };
        }
        if (sel.includes('yt-core-attributed-string')) return { textContent: '\u00A0' };
        return null;
      },
    });
    focusInHandler?.({ target: coldLockupEl });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchedIds.includes('focusLk0001'), true);
  });

  test('extractShortsVideoId returns Shorts videoIds for tile and lockup forms and null otherwise', () => {
    assert.equal(
      extractShortsVideoId({ tileRenderer: { style: 'TILE_STYLE_YTLR_SHORTS', contentId: 'shortVid001' } }),
      'shortVid001'
    );
    assert.equal(
      extractShortsVideoId({
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          onSelectCommand: { reelWatchEndpoint: { videoId: 'epShort0001' } },
        },
      }),
      'epShort0001'
    );
    assert.equal(
      extractShortsVideoId({
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_SHORTS',
          header: {
            tileHeaderRenderer: {
              thumbnail: {
                thumbnails: [{ url: 'https://i.ytimg.com/vi/thumbVid001/oar2.jpg', width: 360, height: 640 }],
              },
            },
          },
        },
      }),
      'thumbVid001'
    );
    assert.equal(
      extractShortsVideoId({
        lockupViewModel: { contentId: 'shortLk0001', contentType: 'LOCKUP_CONTENT_TYPE_SHORT' },
      }),
      'shortLk0001'
    );
    assert.equal(
      extractShortsVideoId({
        lockupViewModel: {
          contentType: 'LOCKUP_CONTENT_TYPE_SHORTS',
          rendererContext: {
            commandContext: { onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'lkReel00001' } } } },
          },
        },
      }),
      'lkReel00001'
    );
    assert.equal(
      extractShortsVideoId({
        tileRenderer: {
          style: 'TILE_STYLE_YTLR_DEFAULT',
          contentId: 'regVid00001',
          contentType: 'TILE_CONTENT_TYPE_VIDEO',
        },
      }),
      null
    );
    assert.equal(
      extractShortsVideoId({
        lockupViewModel: { contentId: 'lockup-vid-1', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' },
      }),
      null
    );
    assert.equal(
      extractShortsVideoId({ shortsLockupViewModel: { onTap: { reelWatchEndpoint: { videoId: 'mobileSh001' } } } }),
      null
    );
    assert.equal(extractShortsVideoId({ tileRenderer: { style: 'TILE_STYLE_YTLR_SHORTS' } }), null);
    // No recognised card form at all.
    assert.equal(extractShortsVideoId({ otherRenderer: {} }), null);
    assert.equal(extractShortsVideoId(null), null);
    assert.equal(extractShortsVideoId(undefined), null);
  });

  test('prefetches near-visible tiles at idle time and leaves the rest for focusin', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevFetch = globals['fetch'];

    const fetchedIds: string[] = [];
    let idleCallback: (() => void) | undefined;
    globals['window'] = {
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
        },
      },
      requestIdleCallback: (cb: () => void) => {
        idleCallback = cb;
        return 1;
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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      globals['fetch'] = prevFetch;
    });

    const makeTile = (videoId: string): FeedItem => ({
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: videoId,
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
        metadata: { tileMetadataRenderer: { title: { simpleText: 'Short' } } },
      },
    });
    const ids = Array.from({ length: 13 }, (_, i) => `sh${String(i + 1).padStart(9, '0')}`);
    const items = ids.map((id) => makeTile(id));

    await applyShortsFeedMetadata(items);

    // The first 6 fetch immediately; tiles 7-12 wait for idle time; tile 13 is untouched.
    assert.deepEqual(fetchedIds, ids.slice(0, 6));
    assert.equal(typeof idleCallback, 'function');

    idleCallback?.();
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(fetchedIds, ids.slice(0, 12));

    // The idle batch applied its labels to the payload text.
    const seventhTile = items[6];
    assert.ok(seventhTile);
    const seventhLines = seventhTile.tileRenderer?.metadata?.tileMetadataRenderer?.lines as Array<{
      lineRenderer: { items: Array<{ lineItemRenderer: { text: { simpleText: string } } }> };
    }>;
    assert.equal(
      seventhLines?.[0]?.lineRenderer?.items?.[0]?.lineItemRenderer?.text?.simpleText,
      '2.5M views • 2 weeks ago'
    );
  });

  test('batches mounted tile DOM writes into one requestAnimationFrame', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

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
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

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
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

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
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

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
    capturedFlushes[0]?.();
    // Tile not mounted yet: nothing written, but the label is kept for retry.
    assert.equal(line.textContent, '');
    assert.equal(scanCount, 1);

    tileMounted = true;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(line.textContent, '2.5M views • 2 weeks ago');
    assert.equal(scanCount, 2, 'one retry scan once the tile mounts');
  });

  test('drops a DOM label after the retry budget is spent instead of retrying forever', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    const tileWithoutMeta: FeedItem = {
      tileRenderer: {
        style: 'TILE_STYLE_YTLR_SHORTS',
        contentId: 'lostTile001',
        contentType: 'TILE_CONTENT_TYPE_SHORTS',
      },
    };
    await applyShortsFeedMetadata([tileWithoutMeta]);
    assert.equal(capturedFlushes.length, 1);
    capturedFlushes[0]?.();
    assert.equal(scanCount, 1);

    // 4 retries ~250 ms apart, then no more scans.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(scanCount, 5, 'initial flush + 4 retries');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(scanCount, 5, 'no scans after the budget is spent');
  });

  test('a pending tile DOM flush dropped by abort writes nothing', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevRaf = globals['requestAnimationFrame'];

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

    t.after(() => {
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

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

  test('installShortsMetadata uninstall runs teardowns in reverse order and aborts pending requests', async (t) => {
    abortPendingShortsMetadataRequests();
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevElement = globals['Element'];
    const prevMutationObserver = globals['MutationObserver'];

    class MockElement {}
    globals['Element'] = MockElement;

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

    const bodyClasses = new Set<string>();
    const bodyEl = {
      classList: {
        add: (cls: string) => bodyClasses.add(cls),
        remove: (cls: string) => bodyClasses.delete(cls),
        contains: (cls: string) => bodyClasses.has(cls),
      },
    };
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        order.push(`nav:${type}`);
        winListeners.get(type)?.delete(fn);
      },
      ytcfg: {
        data_: {
          INNERTUBE_CONTEXT: { client: { clientName: 'TVHTML5' } },
          INNERTUBE_CONTEXT_CLIENT_NAME: 7,
          INNERTUBE_CONTEXT_CLIENT_VERSION: '7.2026',
          VISITOR_DATA: 'vis-123',
        },
      },
    };

    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();
    let focusInHandler: ((ev: { target: unknown }) => void) | undefined;
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: (
        type: string,
        cb: (ev: unknown) => void,
        options?: { signal?: AbortSignal; capture?: boolean }
      ) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(cb);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        if (type === 'focusin') focusInHandler = cb as (ev: { target: unknown }) => void;
        options?.signal?.addEventListener('abort', () => set.delete(cb), { once: true });
      },
      removeEventListener: (type: string, cb: (ev: unknown) => void) => {
        docListeners.get(type)?.delete(cb);
      },
      querySelectorAll: () => [],
    };

    const lineTextEl = { textContent: ' ' };
    const thumbDetailsEl = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/focusShort1/oar2.jpg")' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
    };
    const tileEl = Object.assign(new MockElement(), {
      classList: { contains: (cls: string) => cls === 'ytLrTileRendererShorts' },
      closest: (sel: string) => (sel.includes('ytlr-tile-renderer') ? tileEl : null),
      querySelector: (sel: string) => {
        if (sel === 'ytlr-thumbnail-details') return thumbDetailsEl;
        if (sel.includes('yt-formatted-string')) return lineTextEl;
        return null;
      },
    });

    let fetchSignal: AbortSignal | undefined;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    globals['fetch'] = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal ?? undefined;
        fetchSignal?.addEventListener('abort', () => order.push('fetchAbort'), { once: true });
        notifyStarted();
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevElement === undefined) delete globals['Element'];
      else globals['Element'] = prevElement;
      globals['fetch'] = prevFetch;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    cleanup = installShortsMetadata();
    assert.equal(docListeners.get('focusin')?.size, 1);
    assert.equal(observers.length, 1);
    const installSignal = docListenerOptions.get('focusin')?.signal;
    assert.ok(installSignal instanceof AbortSignal);
    installSignal?.addEventListener('abort', () => order.push('abort'), { once: true });

    focusInHandler?.({ target: tileEl });
    await started;
    assert.equal(fetchSignal?.aborted, false);

    cleanup();
    // Uninstall unsubscribes from navigation, aborts the install signal, and
    // stops the Shorts observer before aborting pending requests — the
    // DisposableStack's LIFO order.
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'abort', 'observer', 'fetchAbort']);
    assert.equal(fetchSignal?.aborted, true);
    assert.equal(docListeners.get('focusin')?.size ?? 0, 0);
    assert.equal(observers[0]?.disconnected, true);

    // A second uninstall is a no-op: dispose() is idempotent.
    assert.doesNotThrow(() => cleanup?.());
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'abort', 'observer', 'fetchAbort']);
    cleanup = undefined;

    // The install flag was reset, so a fresh install works.
    const fresh = installShortsMetadata();
    assert.notEqual(fresh, NOOP);
    cleanup = fresh;
  });

  test('installShortsMetadata uninstall still removes focusin when navigation unsubscribe throws', (t) => {
    abortPendingShortsMetadataRequests();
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
    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();
    globals['document'] = {
      body: bodyEl,
      documentElement: bodyEl,
      addEventListener: (
        type: string,
        cb: (ev: unknown) => void,
        options?: { signal?: AbortSignal; capture?: boolean }
      ) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(cb);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        options?.signal?.addEventListener('abort', () => set.delete(cb), { once: true });
      },
      removeEventListener: (type: string, cb: (ev: unknown) => void) => {
        docListeners.get(type)?.delete(cb);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      abortPendingShortsMetadataRequests();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    cleanup = installShortsMetadata();
    assert.equal(docListeners.get('focusin')?.size, 1);
    assert.equal(observers.length, 1);
    const installSignal = docListenerOptions.get('focusin')?.signal;
    assert.ok(installSignal instanceof AbortSignal);

    // The navigation unsubscribe throws mid-restore; the old sequential
    // cleanup aborted the chain there, leaving the focusin listener attached
    // and the install flag set. The stack runs every teardown.
    assert.throws(() => cleanup?.(), /removeEventListener boom/);
    assert.equal(installSignal?.aborted, true);
    assert.equal(docListeners.get('focusin')?.size ?? 0, 0);
    assert.equal(observers[0]?.disconnected, true);
    cleanup = undefined;

    // The install flag was still reset, so a fresh install works.
    const fresh = installShortsMetadata();
    assert.notEqual(fresh, NOOP);
    cleanup = fresh;
  });
});
