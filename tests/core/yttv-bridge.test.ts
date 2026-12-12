import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  dispatchYttvCommand,
  findResolveCommandHost,
  getCurrentIdentityService,
  getKabukiInnerTubeClient,
  registerCommandDispatcher,
  showSubtitleToast,
  showToast,
  whenYttvReady,
} from '../../mods/core/yttv-bridge.ts';
import resolveCommand, { patchResolveCommand } from '../../mods/ui/resolve-command.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('yttv-bridge service lookup and dispatching', () => {
  test('returns null when _yttv or required services are missing', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    delete globals['window'];
    assert.equal(getKabukiInnerTubeClient(), null);
    assert.equal(getCurrentIdentityService(), null);
    assert.equal(findResolveCommandHost(), null);

    const mappings = new Map<string, unknown>([['KabukiInnerTubeClient', {}]]);
    globals['window'] = {
      _yttv: {
        empty: {},
        primitive: 42,
        services: { mappings },
      },
    };
    assert.equal(getKabukiInnerTubeClient(), null);
    assert.equal(getCurrentIdentityService(), null);
    assert.equal(findResolveCommandHost(), null);

    // Explicitly no valid mappings Map in any _yttv entry returns null (hits fallback return null).
    globals['window'] = {
      _yttv: {
        onlyInvalidMappings: { mappings: 'not-a-map' },
      },
    };
    assert.equal(getKabukiInnerTubeClient(), null);
  });

  test('follows a replaced mappings Map on the same _yttv object', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    const oldClient = { fetch: () => {} };
    const oldService = { get: () => {} };
    const yttv = {
      services: {
        mappings: new Map<string, unknown>([
          ['KabukiInnerTubeClient', oldClient],
          ['CurrentIdentityService', oldService],
        ]),
      },
    };
    globals['window'] = { _yttv: yttv };
    assert.equal(getKabukiInnerTubeClient(), oldClient);
    assert.equal(getCurrentIdentityService(), oldService);

    // YouTube replaces the mappings Map in place: lookups must follow the
    // new Map, not the one found on the first lookup.
    const newClient = { fetch: () => {} };
    const newService = { get: () => {} };
    yttv.services = {
      mappings: new Map<string, unknown>([
        ['KabukiInnerTubeClient', newClient],
        ['CurrentIdentityService', newService],
      ]),
    };
    assert.equal(getKabukiInnerTubeClient(), newClient);
    assert.equal(getCurrentIdentityService(), newService);

    // A replacement Map that drops the service returns null, not the stale one.
    yttv.services = { mappings: new Map<string, unknown>() };
    assert.equal(getKabukiInnerTubeClient(), null);
    assert.equal(getCurrentIdentityService(), null);
  });

  test('dispatchYttvCommand and showToast fall back cleanly to host resolveCommand when dispatcher is unset', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      registerCommandDispatcher(resolveCommand);
    });

    const dispatched: unknown[] = [];
    registerCommandDispatcher(null as unknown as (cmd: unknown) => unknown);
    delete globals['window'];
    assert.equal(dispatchYttvCommand({ test: true }), false);

    globals['window'] = {
      _yttv: {
        router: {
          instance: {
            resolveCommand: (cmd: unknown) => {
              dispatched.push(cmd);
              return true;
            },
          },
        },
      },
    };
    assert.equal(showToast('Title', 'Subtitle'), true);
    assert.equal(dispatched.length, 1);
    const withTitle = dispatched[0] as {
      openPopupAction: { popup: { overlayToastRenderer: Record<string, unknown> } };
    };
    assert.deepEqual(withTitle.openPopupAction.popup.overlayToastRenderer, {
      title: { simpleText: 'Title' },
      subtitle: { simpleText: 'Subtitle' },
    });

    // Subtitle-only notices omit the title entirely so the native toast
    // renders the compact single-line card.
    assert.equal(showSubtitleToast('Subtitle only'), true);
    assert.equal(dispatched.length, 2);
    const subtitleOnly = dispatched[1] as typeof withTitle;
    assert.deepEqual(subtitleOnly.openPopupAction.popup.overlayToastRenderer, {
      subtitle: { simpleText: 'Subtitle only' },
    });
  });
});

describe('whenYttvReady watcher paths', () => {
  test('fires synchronously when already populated, handles event/timer triggers without DOM MutationObserver, isolates exceptions, and handles timeouts', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'setTimeout', 'clearTimeout']);

    // 1. Fast path when host is already populated, and safe no-op when window/document missing.
    delete globals['window'];
    whenYttvReady(() => {});

    globals['window'] = {
      _yttv: {
        host: { instance: { resolveCommand: () => true } },
      },
    };
    let fastCalled = 0;
    whenYttvReady(() => {
      fastCalled++;
    });
    assert.equal(fastCalled, 1);

    // A throwing immediate callback is isolated and logged, not propagated.
    const prevError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      assert.doesNotThrow(() =>
        whenYttvReady(() => {
          throw new Error('immediate callback boom');
        })
      );
    } finally {
      console.error = prevError;
    }
    assert.ok(logged.some((args) => String(args[0]).includes('[YttvBridge] Ready callback failed:')));

    // 2. DOMContentLoaded / timer trigger + throwing callback + deduplicated waiters.
    let nextTimerId = 1;
    const scheduledTimers = new Map<number, () => void>();
    globals['setTimeout'] = ((fn: () => void) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, fn);
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = ((id: number) => {
      scheduledTimers.delete(id);
    }) as unknown as typeof clearTimeout;

    const docReadyCbs: Array<() => void> = [];
    const fakeWindow: Record<string, unknown> = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['window'] = fakeWindow;
    globals['document'] = {
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'DOMContentLoaded') docReadyCbs.push(cb);
      },
      removeEventListener: () => {},
    };

    const origError = console.error;
    const loggedErrors: unknown[] = [];
    console.error = (...args: unknown[]) => loggedErrors.push(args);

    try {
      let secondCalled = 0;
      whenYttvReady(() => {
        throw new Error('boom');
      });
      whenYttvReady(() => {
        secondCalled++;
      });

      // DOMContentLoaded fires before _yttv populates -> remains waiting.
      docReadyCbs[0]?.();
      assert.equal(secondCalled, 0);

      // Populate host -> next poll flushes all callbacks and isolates exception.
      fakeWindow['_yttv'] = { host: { instance: { resolveCommand: () => true } } };
      const firstTimer = scheduledTimers.entries().next().value as [number, () => void] | undefined;
      if (firstTimer) {
        scheduledTimers.delete(firstTimer[0]);
        firstTimer[1]();
      }
      assert.equal(secondCalled, 1);
      assert.equal(loggedErrors.length, 1);

      // 3. Max-attempts timeout with non-empty _yttv (without resolveCommand) flushes callbacks.
      scheduledTimers.clear();
      fakeWindow['_yttv'] = { partialKey: {} };
      let fallbackFlushed = 0;
      whenYttvReady(() => {
        fallbackFlushed++;
      });
      for (let i = 0; i < 160 && scheduledTimers.size > 0; i++) {
        const entry = scheduledTimers.entries().next().value as [number, () => void] | undefined;
        if (!entry) break;
        scheduledTimers.delete(entry[0]);
        entry[1]();
      }
      assert.equal(fallbackFlushed, 1);

      // 4. Max-attempts timeout with empty _yttv cleans up without invoking callbacks.
      scheduledTimers.clear();
      delete fakeWindow['_yttv'];
      let emptyTimedOutCalled = 0;
      whenYttvReady(() => {
        emptyTimedOutCalled++;
      });
      for (let i = 0; i < 160 && scheduledTimers.size > 0; i++) {
        const entry = scheduledTimers.entries().next().value as [number, () => void] | undefined;
        if (!entry) break;
        scheduledTimers.delete(entry[0]);
        entry[1]();
      }
      assert.equal(emptyTimedOutCalled, 0);
    } finally {
      console.error = origError;
    }
  });

  test('keeps the waiters past the fast poll and flushes them on the next interaction', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'setTimeout', 'clearTimeout']);

    let nextTimerId = 1;
    const scheduledTimers = new Map<number, () => void>();
    globals['setTimeout'] = ((fn: () => void) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, fn);
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = ((id: number) => {
      scheduledTimers.delete(id);
    }) as unknown as typeof clearTimeout;

    const interactions = new Map<string, () => void>();
    const fakeWindow: Record<string, unknown> = { addEventListener: () => {}, removeEventListener: () => {} };
    globals['window'] = fakeWindow;
    globals['document'] = {
      addEventListener: (type: string, cb: () => void) => {
        interactions.set(type, cb);
      },
      removeEventListener: () => {},
    };

    const originalWarn = console.warn;
    const originalError = console.error;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.error = () => {};
    t.after(() => {
      console.warn = originalWarn;
      console.error = originalError;
    });

    let lateCalled = 0;
    whenYttvReady(() => {
      lateCalled++;
    });
    // Drain the fast poll with no `_yttv` at all: the waiter is kept.
    for (let i = 0; i < 160 && scheduledTimers.size > 0; i++) {
      const entry = scheduledTimers.entries().next().value as [number, () => void] | undefined;
      if (!entry) break;
      scheduledTimers.delete(entry[0]);
      entry[1]();
    }
    assert.equal(lateCalled, 0);
    assert.equal(warnings.length, 1);

    // An interaction before `_yttv` appears flushes nothing.
    interactions.get('click')?.();
    assert.equal(lateCalled, 0);

    // The next interaction after `_yttv` appears flushes the kept waiter.
    fakeWindow['_yttv'] = { host: { instance: { resolveCommand: () => true } } };
    interactions.get('click')?.();
    assert.equal(lateCalled, 1);

    // A second fast poll that gives up re-registers its own re-check.
    delete fakeWindow['_yttv'];
    const secondInteractions = new Map<string, () => void>();
    globals['document'] = {
      addEventListener: (type: string, cb: () => void) => {
        secondInteractions.set(type, cb);
      },
      removeEventListener: () => {},
    };
    whenYttvReady(() => {});
    for (let i = 0; i < 160 && scheduledTimers.size > 0; i++) {
      const entry = scheduledTimers.entries().next().value as [number, () => void] | undefined;
      if (!entry) break;
      scheduledTimers.delete(entry[0]);
      entry[1]();
    }
    assert.equal(secondInteractions.size, 3);
  });

  test('whenYttvReady waits for resolveCommand host and patchResolveCommand re-patches replaced or late hosts', async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDoc = (globalThis as { document?: unknown }).document;
    const listeners = new Map<string, Set<() => void>>();

    try {
      const fakeWindow: Record<string, unknown> = {
        _yttv: { bootstrapOnly: { version: 1 } },
        addEventListener: (type: string, cb: () => void) => {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(cb);
        },
        removeEventListener: (type: string, cb: () => void) => listeners.get(type)?.delete(cb),
      };
      const fakeDoc: Record<string, unknown> = {
        readyState: 'complete',
        documentElement: {},
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      (globalThis as { window: unknown }).window = fakeWindow;
      (globalThis as { document: unknown }).document = fakeDoc;

      let readyCount = 0;
      whenYttvReady(() => {
        readyCount++;
        patchResolveCommand();
      });

      assert.equal(readyCount, 0);

      const firstCalls: unknown[] = [];
      function firstHost(): void {}
      firstHost.instance = {
        resolveCommand: (cmd: unknown) => {
          firstCalls.push(cmd);
          return 'orig-first';
        },
      };
      (fakeWindow['_yttv'] as Record<string, unknown>)['mainRouter'] = firstHost;

      await new Promise((resolve) => setTimeout(resolve, 260));
      assert.equal(readyCount, 1);

      const secondCalls: unknown[] = [];
      firstHost.instance.resolveCommand = (cmd: unknown) => {
        secondCalls.push(cmd);
        return 'replaced-first';
      };
      patchResolveCommand();

      const lateCalls: unknown[] = [];
      const lateHost = {
        instance: {
          resolveCommand: (cmd: unknown) => {
            lateCalls.push(cmd);
            return 'late';
          },
        },
      };
      (fakeWindow['_yttv'] as Record<string, unknown>)['lateRouter'] = lateHost;
      patchResolveCommand();

      firstHost.instance.resolveCommand({ customAction: { action: 'TT_SPEED_SETTINGS_SHOW', parameters: [] } });
      assert.equal(secondCalls.length, 1);
      assert.equal(
        (secondCalls[0] as { openPopupAction?: { uniqueId?: string } }).openPopupAction?.uniqueId,
        'tt-speed'
      );

      lateHost.instance.resolveCommand({
        signalAction: { customAction: { action: 'TT_SPEED_SETTINGS_SHOW', parameters: [] } },
      });
      assert.equal(lateCalls.length, 1);
      assert.equal((lateCalls[0] as { openPopupAction?: { uniqueId?: string } }).openPopupAction?.uniqueId, 'tt-speed');
      assert.equal(firstCalls.length, 0);

      const settingsMenuItems = [
        { compactLinkRenderer: { title: { runs: [{ text: 'Quality' }] }, icon: { iconType: 'SETTINGS' } } },
        {
          compactLinkRenderer: {
            title: { runs: [{ text: 'Speed' }] },
            icon: { iconType: 'SPEEDOMETER' },
            subtitle: { simpleText: 'Normal' },
          },
        },
        { compactLinkRenderer: { title: { simpleText: 'Report video' }, icon: { iconType: 'OUTLINED_FLAG' } } },
        { compactLinkRenderer: { title: { simpleText: 'Bug' }, serviceEndpoint: { sendFeedbackEndpoint: {} } } },
        {
          compactLinkRenderer: {
            title: { runs: [{ text: 'Stats for nerds' }] },
            icon: { iconType: 'BUG_REPORT' },
            serviceEndpoint: { signalAction: { signal: 'TOGGLE_VIDEO_INFO' } },
          },
        },
      ];
      lateHost.instance.resolveCommand({
        openPopupAction: {
          uniqueId: 'playback-settings',
          popup: {
            overlaySectionRenderer: {
              overlay: {
                overlayTwoPanelRenderer: {
                  actionPanel: {
                    overlayPanelRenderer: {
                      content: {
                        overlayPanelItemListRenderer: {
                          items: settingsMenuItems,
                          selectedIndex: 4,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      assert.equal(settingsMenuItems.length, 3);
      assert.equal(
        (settingsMenuItems[0]?.compactLinkRenderer.title as { runs?: Array<{ text?: string }> } | undefined)?.runs?.[0]
          ?.text,
        'Quality'
      );
      assert.equal(settingsMenuItems[1]?.compactLinkRenderer.subtitle?.simpleText, 'Normal');
      assert.equal(
        (settingsMenuItems[2]?.compactLinkRenderer.title as { runs?: Array<{ text?: string }> } | undefined)?.runs?.[0]
          ?.text,
        'Stats for nerds'
      );
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { document?: unknown }).document = origDoc;
    }
  });

  test('[H4] unsubscribe drops its own waiter, keeps other waiters alive, and is safe after a flush', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);

    const fakeWindow: Record<string, unknown> = { addEventListener: () => {}, removeEventListener: () => {} };
    globals['window'] = fakeWindow;
    globals['document'] = { addEventListener: () => {}, removeEventListener: () => {}, documentElement: {} };

    let firstCalled = 0;
    let secondCalled = 0;
    const unsubscribeFirst = whenYttvReady(() => {
      firstCalled++;
    });
    whenYttvReady(() => {
      secondCalled++;
    });

    // Removing one of two waiters must not stop the shared watcher for the other.
    unsubscribeFirst();

    fakeWindow['_yttv'] = { host: { instance: { resolveCommand: () => true } } };
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(firstCalled, 0, 'unsubscribed waiter must never fire');
    assert.equal(secondCalled, 1, 'remaining waiter still fires once the runtime is ready');

    // The flush already stopped the watcher; unsubscribing again is a safe no-op.
    unsubscribeFirst();
    assert.equal(secondCalled, 1);
  });
});
