import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  findFeedbackToken,
  getFeedbackPanelTokens,
  requestNextAndNavigateChannel,
  sendFeedbackToken,
} from '../../mods/core/innertube-calls.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('innertube-calls deadlines', () => {
  test('gives up on a stalled stream and unsubscribes on every exit', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'setTimeout']);

    let unsubscribed = 0;
    const serviceMap = new Map<string, unknown>([
      [
        'KabukiInnerTubeClient',
        {
          fetch: () => ({
            subscribe: () => ({
              unsubscribe: () => {
                unsubscribed += 1;
              },
            }),
          }),
        },
      ],
    ]);
    globals['window'] = { _yttv: { services: { mappings: serviceMap } } };

    let fireImmediately = true;
    const timers: Array<() => void> = [];
    globals['setTimeout'] = ((cb: () => void) => {
      if (fireImmediately) cb();
      else timers.push(cb);
      return timers.length;
    }) as unknown as typeof setTimeout;

    // A deadline that already passed resolves null instead of waiting; the
    // already-aborted signal short-circuits before subscribing at all.
    assert.deepEqual(await getFeedbackPanelTokens('p', 'params'), []);
    assert.equal(unsubscribed, 0);

    // A deadline that fires while the call waits resolves null too.
    fireImmediately = false;
    unsubscribed = 0;
    const pendingCall = getFeedbackPanelTokens('p', 'params');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    while (timers.length > 0) timers.shift()?.();
    assert.deepEqual(await pendingCall, []);
    assert.equal(unsubscribed, 1);

    // A throwing unsubscribe must not mask the call's own result.
    (serviceMap.get('KabukiInnerTubeClient') as { fetch: () => unknown }).fetch = () => ({
      subscribe: () => ({
        unsubscribe: () => {
          throw new Error('unsubscribe failed');
        },
      }),
    });
    const throwingCall = getFeedbackPanelTokens('p', 'params');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    while (timers.length > 0) timers.shift()?.();
    assert.deepEqual(await throwingCall, []);
  });
});

describe('innertube-calls error and fallback paths', () => {
  test('handles missing services, empty panels, lockupViewModel items, and rejections gracefully', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      console.error = origError;
    });
    const origError = console.error;
    const errors: unknown[] = [];
    console.error = (...args: unknown[]) => errors.push(args);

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

    // A fetch that throws synchronously when the request starts lands in
    // the start-failure path instead of escaping the tile tap.
    shouldRejectIdentity = false;
    serviceMap.set('CurrentIdentityService', {
      get: async () => ({ id: 'id-1' }),
    });
    const errorCountBefore = errors.length;
    const kabukiClient = serviceMap.get('KabukiInnerTubeClient') as { fetch: unknown };
    const origFetchMock = kabukiClient.fetch;
    kabukiClient.fetch = () => {
      throw new Error('fetch start failed');
    };
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vidThrow' } });
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(
      errors
        .slice(errorCountBefore)
        .some((args) => String(args).includes('[InnertubeCalls] Failed to start channel navigation request:')),
      'sync fetch throw is logged as a start failure'
    );
    kabukiClient.fetch = origFetchMock;
    const errorCountBeforeSecond = errors.length;

    // A synchronous emit cancels during subscribe; the post-subscribe
    // release then unsubscribes, and a throwing unsubscribe is swallowed.
    kabukiClient.fetch = () => ({
      subscribe: (onNext: (res: unknown) => void) => {
        onNext({});
        return {
          unsubscribe: () => {
            throw new Error('unsubscribe failed');
          },
        };
      },
    });
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vidSync' } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(
      errors.slice(errorCountBeforeSecond).some((args) => String(args).includes('Failed to start channel navigation')),
      false,
      'throwing unsubscribe on the sync-cancel path stays silent'
    );
    kabukiClient.fetch = origFetchMock;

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
    preserveGlobals(t, ['window']);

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

describe('innertube-calls navigation cancel', () => {
  test('gives up on a stream when a navigation happens while it waits', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    let unsubscribed = 0;
    const navigationListeners = new Map<string, Set<() => void>>();
    const serviceMap = new Map<string, unknown>([
      [
        'KabukiInnerTubeClient',
        {
          fetch: () => ({
            subscribe: () => ({
              unsubscribe: () => {
                unsubscribed += 1;
              },
            }),
          }),
        },
      ],
    ]);
    globals['window'] = {
      _yttv: { services: { mappings: serviceMap } },
      addEventListener: (type: string, fn: () => void) => {
        const set = navigationListeners.get(type) ?? new Set<() => void>();
        navigationListeners.set(type, set);
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => navigationListeners.get(type)?.delete(fn),
      history: { pushState: () => {}, replaceState: () => {} },
      location: { hash: '#/', search: '' },
    };

    const pendingCall = getFeedbackPanelTokens('p', 'params');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    for (const fn of [...(navigationListeners.get('hashchange') ?? [])]) fn();
    assert.deepEqual(await pendingCall, []);
    assert.equal(unsubscribed, 1);
  });
});

describe('innertube-calls channel navigation cancel', () => {
  test('cancels a channel navigation whose unsubscribe throws and skips sections without an owner', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    let unsubscribed = 0;
    const captured: { next: ((res: unknown) => void) | null } = { next: null };
    const navigationListeners = new Map<string, Set<() => void>>();
    const serviceMap = new Map<string, unknown>([
      ['CurrentIdentityService', { get: async () => ({ id: 'id-1' }) }],
      [
        'KabukiInnerTubeClient',
        {
          fetch: () => ({
            subscribe: (onNext: (res: unknown) => void) => {
              captured.next = onNext;
              return {
                unsubscribe: () => {
                  unsubscribed += 1;
                  throw new Error('unsubscribe failed');
                },
              };
            },
          }),
        },
      ],
    ]);
    globals['window'] = {
      _yttv: { services: { mappings: serviceMap } },
      addEventListener: (type: string, fn: () => void) => {
        const set = navigationListeners.get(type) ?? new Set<() => void>();
        navigationListeners.set(type, set);
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => navigationListeners.get(type)?.delete(fn),
      history: { pushState: () => {}, replaceState: () => {} },
      location: { hash: '#/', search: '' },
    };
    const originalError = console.error;
    console.error = () => {};
    t.after(() => {
      console.error = originalError;
    });

    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vid1' } });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    // Sections without contents and without an owner dispatch nothing, and the
    // throwing unsubscribe (from the handler's cancel) is caught.
    captured.next?.({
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
    });
    assert.ok(unsubscribed >= 1);

    // A stalling request is cancelled by its deadline.
    let deadlineUnsubscribed = 0;
    const timers: Array<() => void> = [];
    globals['setTimeout'] = ((cb: () => void) => {
      timers.push(cb);
      return timers.length;
    }) as unknown as typeof setTimeout;
    (serviceMap.get('KabukiInnerTubeClient') as { fetch: () => unknown }).fetch = () => ({
      subscribe: () => ({
        unsubscribe: () => {
          deadlineUnsubscribed += 1;
        },
      }),
    });
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vid3' } });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    while (timers.length > 0) timers.shift()?.();
    assert.equal(deadlineUnsubscribed, 1);

    // A stream that completes without a response is cancelled too.
    let completeUnsubscribed = 0;
    (serviceMap.get('KabukiInnerTubeClient') as { fetch: () => unknown }).fetch = () => ({
      subscribe: (_onNext: unknown, _onErr: unknown, complete?: () => void) => {
        complete?.();
        return {
          unsubscribe: () => {
            completeUnsubscribed += 1;
          },
        };
      },
    });
    requestNextAndNavigateChannel({ tileRenderer: { contentId: 'vid4' } });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(completeUnsubscribed, 1);
  });
});
