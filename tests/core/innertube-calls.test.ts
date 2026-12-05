import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  findFeedbackToken,
  getFeedbackPanelTokens,
  requestNextAndNavigateChannel,
  sendFeedbackToken,
} from '../../mods/core/innertube-calls.ts';

describe('innertube-calls error and fallback paths', () => {
  test('handles missing services, empty panels, lockupViewModel items, and rejections gracefully', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const origError = console.error;
    const errors: unknown[] = [];
    console.error = (...args: unknown[]) => errors.push(args);

    t.after(() => {
      console.error = origError;
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    });

    // Missing _yttv services -> safe defaults.
    delete globals['window'];
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vid1' } });
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);
    assert.equal(await sendFeedbackToken('tok'), null);

    // lockupViewModel channel nav without matching videoMetadataRenderer owner, plus error paths.
    const resolved: unknown[] = [];
    let shouldRejectIdentity = false;
    let shouldFailFetch = false;
    let returnEmptyPanel = true;

    const serviceMap = new Map<string, unknown>([
      [
        'CurrentIdentityService',
        {
          get: async () => {
            if (shouldRejectIdentity) throw new Error('Identity error');
            return { id: 'id-1' };
          },
        },
      ],
      [
        'KabukiInnerTubeClient',
        {
          fetch: (req: { path: string }) => ({
            subscribe: (onNext: (res: unknown) => void, onErr?: (e: unknown) => void) => {
              if (shouldFailFetch) {
                onErr?.(new Error('Network fail'));
                return;
              }
              if (req.path === '/youtubei/v1/next') {
                onNext(
                  returnEmptyPanel
                    ? {}
                    : {
                        contents: {
                          singleColumnWatchNextResults: {
                            results: {
                              results: {
                                contents: [
                                  { itemSectionRenderer: {} },
                                  { itemSectionRenderer: { contents: [{ videoMetadataRenderer: {} }] } },
                                ],
                              },
                            },
                          },
                        },
                      }
                );
              } else if (req.path === '/youtubei/v1/get_panel') {
                onNext(
                  returnEmptyPanel
                    ? {}
                    : {
                        content: {
                          engagementPanelSectionListRenderer: {
                            content: {
                              listViewModel: {
                                listItems: [null, { listItemViewModel: { noToken: true } }],
                              },
                            },
                          },
                        },
                      }
                );
              }
            },
          }),
        },
      ],
    ]);

    globals['window'] = {
      _yttv: {
        services: { mappings: serviceMap },
        router: {
          instance: {
            resolveCommand: (cmd: unknown) => {
              resolved.push(cmd);
              return true;
            },
          },
        },
      },
    };

    // Missing listItems resolves []
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);
    returnEmptyPanel = false;
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);

    // lockupViewModel without videoId returns early; with videoId traverses safely without ownerRenderer.
    requestNextAndNavigateChannel({ lockupViewModel: {} });
    requestNextAndNavigateChannel({
      lockupViewModel: {
        contentId: 'lockup1',
        rendererContext: { commandContext: { onTap: { innertubeCommand: { watchEndpoint: { params: 'p2' } } } } },
      },
    });
    await Promise.resolve();
    assert.equal(resolved.length, 0);

    // Fetch error callbacks & identity rejection are logged cleanly.
    shouldFailFetch = true;
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vidErr' } });
    await Promise.resolve();
    await assert.rejects(() => getFeedbackPanelTokens('p', 'params'));
    await assert.rejects(() => sendFeedbackToken('tok'));

    shouldRejectIdentity = true;
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vidIdErr' } });
    await new Promise((r) => setTimeout(r, 0));
    // Rejected or missing identity service falls back to unauthenticated feedback calls cleanly.
    shouldFailFetch = false;
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);
    serviceMap.delete('CurrentIdentityService');
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);
    assert.ok(errors.length >= 2);
    assert.equal(findFeedbackToken(null), null);

    // Superseding or hashchange-cancelled channel navigation unsubscribes and drops late responses.
    let unsubscribed = 0;
    let lateNextCb: ((res: unknown) => void) | undefined;
    let resolvePendingIdentity: ((val: unknown) => void) | undefined;
    let holdIdentity = true;
    const hashListeners: Array<() => void> = [];
    serviceMap.set('CurrentIdentityService', {
      get: () =>
        holdIdentity
          ? new Promise((r) => {
              resolvePendingIdentity = r;
            })
          : Promise.resolve({ id: 'live' }),
    });
    serviceMap.set('KabukiInnerTubeClient', {
      fetch: () => ({
        subscribe: (onNext: (res: unknown) => void) => {
          lateNextCb = onNext;
          return {
            unsubscribe: () => {
              unsubscribed++;
            },
          };
        },
      }),
    });
    (globals['window'] as Record<string, unknown>)['addEventListener'] = (type: string, cb: () => void) => {
      if (type === 'hashchange') hashListeners.push(cb);
    };
    (globals['window'] as Record<string, unknown>)['removeEventListener'] = () => {};

    // 1) Cancelled while identity.get() is still in flight (hashchange)
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'inFlightIdVid' } });
    hashListeners.pop()?.();
    resolvePendingIdentity?.({ id: 'stale' });
    await Promise.resolve();
    assert.equal(lateNextCb, undefined);

    // 2) Superseded while client.fetch().subscribe() is pending -> calls unsubscribe() and ignores late emission
    holdIdentity = false;
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'supersededVid1' } });
    await new Promise((r) => setTimeout(r, 0));
    const capturedStaleCb = lateNextCb as ((res: unknown) => void) | undefined;
    requestNextAndNavigateChannel({ lockupViewModel: {} });
    assert.equal(unsubscribed, 1);
    capturedStaleCb?.({
      contents: {
        singleColumnWatchNextResults: {
          results: {
            results: {
              contents: [
                {
                  itemSectionRenderer: {
                    contents: [
                      {
                        videoMetadataRenderer: {
                          owner: {
                            videoOwnerRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'UCX' } } },
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
    assert.equal(resolved.length, 0);

    // 3) pushState navigation (no hashchange event) cancels a pending channel navigation.
    holdIdentity = true;
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const fakeHist = {
      pushState: origPush,
      replaceState: (_s: unknown, _t: string) => {},
    };
    (globals['window'] as Record<string, unknown>)['history'] = fakeHist;
    const cbBeforePush = lateNextCb;
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'pushStateVid' } });
    fakeHist.pushState(null, '', '#/watch?v=pushStateOther');
    resolvePendingIdentity?.({ id: 'live' });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(lateNextCb, cbBeforePush);
    assert.deepEqual(histCalls, ['push:#/watch?v=pushStateOther']);
    assert.equal(resolved.length, 0);
  });

  test('[L5] getFeedbackPanelTokens and sendFeedbackToken settle when Observable completes empty without emitting next', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    });

    const serviceMap = new Map<string, unknown>([
      [
        'CurrentIdentityService',
        {
          get: async () => ({ id: 'id-empty' }),
        },
      ],
      [
        'KabukiInnerTubeClient',
        {
          fetch: () => ({
            subscribe: (_onNext: unknown, _onError?: unknown, onComplete?: () => void) => {
              onComplete?.();
            },
          }),
        },
      ],
    ]);

    globals['window'] = {
      _yttv: {
        services: { mappings: serviceMap },
      },
    };

    const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_resolve, reject) => {
            timerId = setTimeout(() => reject(new Error(`${label} timed out without settling`)), 40);
          }),
        ]);
      } finally {
        if (timerId !== undefined) clearTimeout(timerId);
      }
    };

    assert.deepEqual(await withTimeout(getFeedbackPanelTokens('p', 'params'), 'getFeedbackPanelTokens'), []);
    assert.equal(await withTimeout(sendFeedbackToken('tok'), 'sendFeedbackToken'), null);
  });

  test('resolves channel navigation, feedback tokens, and depth-bounded token search', async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    const resolvedCmds: unknown[] = [];

    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    assert.equal(findFeedbackToken(cyclic), null);
    assert.equal(findFeedbackToken({ a: { b: { feedbackToken: 'tok-123' } } }), 'tok-123');

    const serviceMap = new Map<string, unknown>([
      [
        'CurrentIdentityService',
        {
          get: async () => ({ id: 'user-1' }),
        },
      ],
      [
        'KabukiInnerTubeClient',
        {
          fetch: (req: { path: string }) => ({
            subscribe: (onNext: (res: unknown) => void) => {
              if (req.path === '/youtubei/v1/next') {
                onNext({
                  contents: {
                    singleColumnWatchNextResults: {
                      results: {
                        results: {
                          contents: [
                            { itemSectionRenderer: { contents: [{ otherRenderer: {} }] } },
                            {
                              itemSectionRenderer: {
                                contents: [
                                  {
                                    videoMetadataRenderer: {
                                      owner: {
                                        videoOwnerRenderer: {
                                          navigationEndpoint: { browseEndpoint: { browseId: 'UC_Target' } },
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
                    },
                  },
                });
              } else if (req.path === '/youtubei/v1/get_panel') {
                onNext({
                  content: {
                    engagementPanelSectionListRenderer: {
                      content: {
                        listViewModel: {
                          listItems: [
                            { listItemViewModel: { rendererContext: { commandContext: { feedbackToken: 'fb-1' } } } },
                            null,
                            { listItemViewModel: { rendererContext: {} } },
                            { listItemViewModel: { rendererContext: { commandContext: { feedbackToken: 'fb-2' } } } },
                          ],
                        },
                      },
                    },
                  },
                });
              } else if (req.path === '/youtubei/v1/feedback') {
                onNext({ feedbackResponses: [{ isProcessed: true }] });
              }
            },
          }),
        },
      ],
    ]);

    try {
      (globalThis as { window: unknown }).window = {
        _yttv: {
          services: { mappings: serviceMap },
          router: {
            instance: {
              resolveCommand: (cmd: unknown) => {
                resolvedCmds.push(cmd);
                return true;
              },
            },
          },
        },
      };

      requestNextAndNavigateChannel({
        tileRenderer: { contentId: 'vid-chan', onSelectCommand: { watchEndpoint: { params: 'p' } } },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(resolvedCmds.at(-1), { browseEndpoint: { browseId: 'UC_Target' } });

      const tokens = await getFeedbackPanelTokens('panel-id', 'panel-params');
      assert.deepEqual(tokens, ['fb-1', 'fb-2']);

      const fbRes = (await sendFeedbackToken('fb-1')) as { feedbackResponses?: Array<{ isProcessed?: boolean }> };
      assert.equal(fbRes?.feedbackResponses?.[0]?.isProcessed, true);

      // Missing innerResults.contents and non-array itemSectionRenderer.contents are ignored safely.
      serviceMap.set('KabukiInnerTubeClient', {
        fetch: () => ({
          subscribe: (onNext: (res: unknown) => void) => {
            onNext({
              contents: { singleColumnWatchNextResults: { results: { results: {} } } },
            });
            onNext({
              contents: {
                singleColumnWatchNextResults: {
                  results: { results: { contents: [{ itemSectionRenderer: { contents: 'invalid' } }] } },
                },
              },
            });
          },
        }),
      });
      requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vid-no-contents' } });
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });
});
