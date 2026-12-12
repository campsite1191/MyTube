import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  asDisposable,
  extractWatchVideoId,
  getActiveWatchVideoId,
  isPlaybackPageActive,
  NOOP,
  observeDom,
  onAbort,
  onNavigation,
  onShortsSession,
  onWatchSession,
  scheduleAbortableTimeout,
} from '../../mods/core/lifecycle.ts';
import { isPlayerBarVisible, observePlayerBar } from '../../mods/core/player-observer.ts';
// fast-check lives in mods/node_modules (no node_modules at the repo root),
// so tests reach it by relative path instead of a bare specifier.
import fc from '../../mods/node_modules/fast-check/lib/fast-check.js';
import { preserveGlobals } from '../helpers/sandbox.ts';
import { waitFor } from '../helpers/wait.ts';

describe('AbortSignal lifecycle helpers', () => {
  test('onAbort runs cleanup on abort or immediately when already aborted', () => {
    const controller = new AbortController();
    let count = 0;

    onAbort(controller.signal, () => {
      count++;
    });
    assert.equal(count, 0);

    controller.abort();
    assert.equal(count, 1);

    // Already aborted signals execute synchronously once and undefined signals no-op.
    onAbort(controller.signal, () => {
      count++;
    });
    onAbort(undefined, () => {
      count++;
    });
    assert.equal(count, 2);
  });

  test('observeDom disconnects automatically on abort and returns null when already aborted', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevObserver = globals['MutationObserver'];
    let disconnectCount = 0;

    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {
        disconnectCount++;
      }
    };

    try {
      const controller = new AbortController();
      const target = {} as Node;
      const obs = observeDom(target, () => {}, { childList: true }, controller.signal);
      assert.ok(obs !== null);
      assert.equal(disconnectCount, 0);

      controller.abort();
      assert.equal(disconnectCount, 1);

      const skipped = observeDom(target, () => {}, { childList: true }, controller.signal);
      assert.equal(skipped, null);
    } finally {
      globals['MutationObserver'] = prevObserver;
    }
  });

  test('scheduleAbortableTimeout cancels pending callback on abort and fires normally otherwise', async () => {
    const abortController = new AbortController();
    let abortedRan = false;
    scheduleAbortableTimeout(
      () => {
        abortedRan = true;
      },
      10,
      abortController.signal
    );
    abortController.abort();

    const activeController = new AbortController();
    let completed = false;
    scheduleAbortableTimeout(
      () => {
        completed = true;
      },
      10,
      activeController.signal
    );

    await waitFor(() => completed, { message: 'abortable timeout completion' });
    assert.equal(abortedRan, false);

    const preAborted = new AbortController();
    preAborted.abort();
    assert.equal(
      scheduleAbortableTimeout(() => {}, 5, preAborted.signal),
      null
    );

    let unsignaledCompleted = false;
    scheduleAbortableTimeout(() => {
      unsignaledCompleted = true;
    }, 5);
    await waitFor(() => unsignaledCompleted, { message: 'unsignaled timeout completion' });
    assert.equal(extractWatchVideoId(null), null);
    NOOP();
  });
});

describe('asDisposable helper', () => {
  test('asDisposable runs teardown exactly once across direct dispose, stack use, and using declarations', () => {
    let directCount = 0;
    const direct = asDisposable(() => {
      directCount++;
    });
    direct[Symbol.dispose]();
    direct[Symbol.dispose]();
    assert.equal(directCount, 1);

    // A DisposableStack disposes its members LIFO and is itself idempotent.
    let stackCount = 0;
    const stack = new DisposableStack();
    stack.use(
      asDisposable(() => {
        stackCount++;
      })
    );
    stack.defer(() => {
      stackCount += 10;
    });
    stack.dispose();
    stack.dispose();
    assert.equal(stackCount, 11);

    // A lexical `using` declaration disposes at scope exit, not before.
    let scopedCount = 0;
    const runScoped = (): void => {
      using scoped = asDisposable(() => {
        scopedCount++;
      });
      assert.equal(scopedCount, 0);
      assert.ok(scoped !== null);
    };
    runScoped();
    assert.equal(scopedCount, 1);
  });
});

describe('onWatchSession helper', () => {
  test('starts scoped sessions for active videoIds and aborts on navigation or video switch', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };

    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const events: string[] = [];
    const unsubscribe = onWatchSession((videoId, signal) => {
      events.push(`start:${videoId}`);
      onAbort(signal, () => {
        events.push(`abort:${videoId}`);
      });
    });

    try {
      assert.deepEqual(events, []);

      fakeLocation.hash = '#/watch?v=firstVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(events, ['start:firstVid']);

      // Adding another handler mid-Watch receives active session immediately; throwing handler is isolated.
      const origError = console.error;
      let loggedErrors = 0;
      console.error = () => {
        loggedErrors++;
      };
      const lateEvents: string[] = [];
      const unsubLate = onWatchSession((videoId) => {
        lateEvents.push(videoId);
      });
      const unsubThrowing = onWatchSession((videoId) => {
        if (videoId === 'secondVid') throw new Error('session error');
      });
      assert.deepEqual(lateEvents, ['firstVid']);

      fakeLocation.hash = '#/?v=secondVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      console.error = origError;
      assert.equal(loggedErrors, 1);
      assert.deepEqual(events, ['start:firstVid', 'abort:firstVid', 'start:secondVid']);
      assert.deepEqual(lateEvents, ['firstVid', 'secondVid']);

      // Entry-object registrations: a handler unsubscribed mid-notify by an
      // earlier handler is skipped that round, and a stale unsubscribe
      // closure cannot delete a newer registration of the same function.
      const midEvents: string[] = [];
      let unsubMid: (() => void) | null = null;
      const unsubFirst = onWatchSession(() => {
        unsubMid?.();
      });
      unsubMid = onWatchSession((videoId) => {
        midEvents.push(videoId);
      });
      const sharedHandler = (videoId: string): void => {
        midEvents.push(`shared:${videoId}`);
      };
      const unsubShared1 = onWatchSession(sharedHandler);
      unsubShared1();
      const unsubShared2 = onWatchSession(sharedHandler);
      unsubShared1();
      fakeLocation.hash = '#/?v=thirdVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(midEvents, ['secondVid', 'shared:secondVid', 'shared:secondVid', 'shared:thirdVid']);
      unsubFirst();
      unsubMid?.();
      unsubShared2();

      // Navigation unsubscribe is idempotent through the entry flag.
      const navEvents: string[] = [];
      const unsubNav = onNavigation(() => {
        navEvents.push('nav');
      });
      unsubNav();
      unsubNav();
      fakeLocation.hash = '#/?v=fifthVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(navEvents, []);

      // A navigation handler disposed mid-notify is skipped that round.
      const navMid: string[] = [];
      let unsubNavMid: (() => void) | null = null;
      const unsubNavFirst = onNavigation(() => {
        unsubNavMid?.();
      });
      unsubNavMid = onNavigation(() => {
        navMid.push('second');
      });
      fakeLocation.hash = '#/?v=sixthVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(navMid, []);
      unsubNavFirst();

      unsubLate();
      unsubThrowing();

      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(events, [
        'start:firstVid',
        'abort:firstVid',
        'start:secondVid',
        'abort:secondVid',
        'start:thirdVid',
        'abort:thirdVid',
        'start:fifthVid',
        'abort:fifthVid',
        'start:sixthVid',
        'abort:sixthVid',
      ]);
    } finally {
      unsubscribe();
      assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
      delete globals['window'];
      if (prevWindow !== undefined) globals['window'] = prevWindow;
    }

    // History pushState/replaceState transitions and deep-link location.search clearing after hash navigation.
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const origReplace = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`replace:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: origReplace };
    const histLocation = { hash: '', search: '?v=deepSearchVid' };
    globals['window'] = {
      location: histLocation,
      history: fakeHist,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      const histEvents: string[] = [];
      const unsubHist = onWatchSession((vid, sig) => {
        histEvents.push(`start:${vid}`);
        onAbort(sig, () => histEvents.push(`abort:${vid}`));
      });
      assert.deepEqual(histEvents, ['start:deepSearchVid']);

      // Navigating via pushState to #/browse clears Watch session even though location.search still holds ?v=deepSearchVid.
      histLocation.hash = '#/browse?c=FEtopics';
      fakeHist.pushState(null, '', '#/browse?c=FEtopics');
      assert.deepEqual(histEvents, ['start:deepSearchVid', 'abort:deepSearchVid']);

      // Advancing via replaceState to a new Watch video starts a new session.
      histLocation.hash = '#/watch?v=autoNavVid';
      fakeHist.replaceState(null, '', '#/watch?v=autoNavVid');
      assert.deepEqual(histEvents, ['start:deepSearchVid', 'abort:deepSearchVid', 'start:autoNavVid']);
      assert.equal(histCalls.length, 2);

      unsubHist();
      assert.equal(fakeHist.pushState, origPush);
      assert.equal(fakeHist.replaceState, origReplace);

      // Missing window guard when unsubscribing last handler.
      delete globals['window'];
      const unsubNoWin = onWatchSession(() => {});
      unsubNoWin();
    } finally {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    }
  });

  test('observePlayerBar waits for late mount, re-binds on parent detachment or manual getter, and cleans up on abort', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver']);

    const observers: Array<{ target: unknown; cb: () => void; disconnected: boolean }> = [];
    globals['MutationObserver'] = class {
      private readonly entry: { target: unknown; cb: () => void; disconnected: boolean };
      constructor(cb: () => void) {
        this.entry = { target: null, cb, disconnected: false };
      }
      observe(target: unknown): void {
        this.entry.target = target;
        observers.push(this.entry);
      }
      disconnect(): void {
        this.entry.disconnected = true;
      }
    };

    const parentNode = { nodeName: 'YTLR-WATCH' };
    let activeBar: {
      isConnected: boolean;
      parentNode: unknown;
      getAttribute: () => string | null;
      classList: { contains: () => boolean };
    } | null = null;

    globals['document'] = {
      body: { nodeName: 'BODY' },
      documentElement: { nodeName: 'HTML' },
      querySelector: (sel: string) => (sel === 'ytlr-progress-bar' ? activeBar : null),
    };

    const controller = new AbortController();
    const seenBars: unknown[] = [];
    const getBar = observePlayerBar(controller.signal, (bar) => {
      seenBars.push(bar);
    });

    // Not yet mounted: getBar returns null and wait observer watches body.
    assert.equal(getBar(), null);
    assert.equal(observers.length, 1);

    // Mount first bar and trigger wait observer.
    const bar1 = {
      isConnected: true,
      parentNode,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    activeBar = bar1;
    assert.equal(isPlayerBarVisible(bar1 as unknown as Element), true);
    observers[0]?.cb();
    assert.deepEqual(seenBars, [bar1]);
    assert.equal(observers[0]?.disconnected, true);
    assert.equal(getBar(), bar1);

    // Trigger normal bar mutation while connected -> invokes onBar again.
    const barObs = observers.find((o) => o.target === bar1 && !o.disconnected);
    const parentObs = observers.find((o) => o.target === parentNode && !o.disconnected);
    assert.ok(barObs && parentObs);
    barObs.cb();
    assert.equal(seenBars.length, 2);

    // Detach bar1 -> parent observer immediately triggers re-bind to bar2.
    const bar2 = {
      isConnected: true,
      parentNode,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    bar1.isConnected = false;
    activeBar = bar2;
    parentObs.cb();
    assert.equal(seenBars.at(-1), bar2);

    // Detach bar2 without parent callback -> manual getBar() rebinds or returns null cleanly.
    const bar2Obs = observers.find((o) => o.target === bar2 && !o.disconnected);
    bar2.isConnected = false;
    activeBar = null;
    assert.equal(getBar(), null);
    bar2Obs?.cb();

    controller.abort();
    assert.equal(getBar(), null);
    assert.equal(
      observers.every((o) => o.disconnected),
      true
    );
  });

  test('isPlaybackPageActive detects Watch routes and active Shorts playback without matching browse routes', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);

    const bodyClasses = new Set<string>();
    const fakeLocation = { hash: '#/', search: '' };
    globals['window'] = { location: fakeLocation };
    globals['document'] = { body: { classList: { contains: (cls: string) => bodyClasses.has(cls) } } };

    assert.equal(isPlaybackPageActive(), false);

    fakeLocation.hash = '#/browse?c=FEtopics';
    assert.equal(isPlaybackPageActive(), false);

    fakeLocation.hash = '#/watch?v=abc123XYZ';
    assert.equal(isPlaybackPageActive(), true);

    fakeLocation.hash = '#/watch';
    assert.equal(isPlaybackPageActive(), true);

    fakeLocation.hash = '#/';
    bodyClasses.add('WEB_PAGE_TYPE_SHORTS');
    assert.equal(isPlaybackPageActive(), true);

    bodyClasses.delete('WEB_PAGE_TYPE_SHORTS');
    globals['window'] = {};
    assert.equal(isPlaybackPageActive(), false);
  });

  test('[M3] onWatchSession isolates synchronous exceptions when joining an already-active Watch session', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      for (const unsub of [...unsubscribers].reverse()) unsub();
      console.error = origError;
    });
    const origError = console.error;

    let loggedErrors = 0;
    console.error = () => {
      loggedErrors++;
    };

    const unsubscribers: Array<() => void> = [];
    globals['window'] = {
      location: { hash: '#/watch?v=deepLinkVid', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const healthy: string[] = [];
    unsubscribers.push(onWatchSession(() => {}));
    assert.doesNotThrow(() => {
      unsubscribers.push(
        onWatchSession(() => {
          throw new Error('late join boom');
        })
      );
    });
    unsubscribers.push(onWatchSession((vid) => healthy.push(vid)));

    assert.equal(loggedErrors, 1);
    assert.deepEqual(healthy, ['deepLinkVid']);
  });
});

describe('onShortsSession helper', () => {
  test('starts scoped sessions for active shorts and aborts on navigation or swipe', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };

    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    const fireHashChange = (): void => {
      for (const fn of winListeners.get('hashchange') ?? []) fn();
    };

    const events: string[] = [];
    const unsubscribe = onShortsSession((videoId, signal) => {
      events.push(`start:${videoId}`);
      onAbort(signal, () => {
        events.push(`abort:${videoId}`);
      });
    });

    try {
      assert.deepEqual(events, []);

      fakeLocation.hash = '#/shorts/firstShort';
      fireHashChange();
      assert.deepEqual(events, ['start:firstShort']);

      // A late subscriber joins the active session immediately.
      const lateEvents: string[] = [];
      const unsubLate = onShortsSession((videoId) => {
        lateEvents.push(videoId);
      });
      assert.deepEqual(lateEvents, ['firstShort']);

      // Swipe to another short aborts the previous session first.
      fakeLocation.hash = '#/shorts/secondShort';
      fireHashChange();
      assert.deepEqual(events, ['start:firstShort', 'abort:firstShort', 'start:secondShort']);
      assert.deepEqual(lateEvents, ['firstShort', 'secondShort']);

      // Same-short re-navigation does not restart the session.
      fireHashChange();
      assert.deepEqual(events, ['start:firstShort', 'abort:firstShort', 'start:secondShort']);

      unsubLate();

      // Mid-notify disposal skips the disposed handler that round; double
      // unsubscribe is a no-op for both registrations.
      const midShortEvents: string[] = [];
      let unsubMidShort: (() => void) | null = null;
      const unsubFirstShort = onShortsSession(() => {
        unsubMidShort?.();
      });
      unsubMidShort = onShortsSession((videoId) => {
        midShortEvents.push(videoId);
      });
      assert.deepEqual(midShortEvents, ['secondShort']);
      fakeLocation.hash = '#/shorts/thirdShort';
      fireHashChange();
      assert.deepEqual(midShortEvents, ['secondShort']);
      unsubFirstShort();
      unsubFirstShort();
      unsubMidShort?.();
      unsubMidShort?.();

      fakeLocation.hash = '#/';
      fireHashChange();
      assert.deepEqual(events, [
        'start:firstShort',
        'abort:firstShort',
        'start:secondShort',
        'abort:secondShort',
        'start:thirdShort',
        'abort:thirdShort',
      ]);
    } finally {
      unsubscribe();
      assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
      delete globals['window'];
      if (prevWindow !== undefined) globals['window'] = prevWindow;
    }
  });

  test('isolates throwing handlers on switch and stops dispatch when a handler aborts the session', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    const fireHashChange = (): void => {
      for (const fn of winListeners.get('hashchange') ?? []) fn();
    };

    const origError = console.error;
    let loggedErrors = 0;
    console.error = () => {
      loggedErrors++;
    };
    const unsubscribers: Array<() => void> = [];
    const seen: string[] = [];
    try {
      unsubscribers.push(
        onShortsSession((videoId) => {
          seen.push(`thrower:${videoId}`);
          if (videoId === 'secondShort') throw new Error('switch boom');
        })
      );
      unsubscribers.push(onShortsSession((videoId) => seen.push(`healthy:${videoId}`)));

      fakeLocation.hash = '#/shorts/secondShort';
      fireHashChange();
      assert.deepEqual(seen, ['thrower:secondShort', 'healthy:secondShort']);
      assert.equal(loggedErrors, 1);

      // A handler that navigates mid-dispatch aborts the in-flight session
      // signal, so the outer dispatch stops before later handlers run for
      // that short; the reentrant navigation dispatches the new short to all.
      const lateSeen: string[] = [];
      unsubscribers.push(
        onShortsSession((videoId) => {
          if (videoId !== 'thirdShort') return;
          fakeLocation.hash = '#/shorts/fourthShort';
          fireHashChange();
        })
      );
      unsubscribers.push(onShortsSession((videoId) => lateSeen.push(videoId)));
      assert.deepEqual(lateSeen, ['secondShort']);
      fakeLocation.hash = '#/shorts/thirdShort';
      fireHashChange();
      assert.deepEqual(lateSeen, ['secondShort', 'fourthShort']);
      assert.deepEqual(seen, [
        'thrower:secondShort',
        'healthy:secondShort',
        'thrower:thirdShort',
        'healthy:thirdShort',
        'thrower:fourthShort',
        'healthy:fourthShort',
      ]);
    } finally {
      for (const unsub of [...unsubscribers].reverse()) unsub();
      console.error = origError;
      delete globals['window'];
      if (prevWindow !== undefined) globals['window'] = prevWindow;
    }
  });

  test('[M3] onShortsSession isolates synchronous exceptions when joining an already-active Shorts session', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      for (const unsub of [...unsubscribers].reverse()) unsub();
      console.error = origError;
    });
    const origError = console.error;

    let loggedErrors = 0;
    console.error = () => {
      loggedErrors++;
    };

    const unsubscribers: Array<() => void> = [];
    globals['window'] = {
      location: { hash: '#/shorts/deepLinkShort', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const healthy: string[] = [];
    unsubscribers.push(onShortsSession(() => {}));
    assert.doesNotThrow(() => {
      unsubscribers.push(
        onShortsSession(() => {
          throw new Error('late join boom');
        })
      );
    });
    unsubscribers.push(onShortsSession((vid) => healthy.push(vid)));

    assert.equal(loggedErrors, 1);
    assert.deepEqual(healthy, ['deepLinkShort']);
  });
});

describe('onNavigation helper', () => {
  test('fires on hashchange, popstate, pushState and replaceState; isolates throwing handlers; restores router only when all subscribers leave', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const origReplace = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`replace:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: origReplace };

    globals['window'] = {
      location: fakeLocation,
      history: fakeHist,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const calls: string[] = [];
    const origError = console.error;
    let loggedErrors = 0;
    console.error = () => {
      loggedErrors++;
    };

    try {
      const stopA = onNavigation(() => {
        calls.push('a');
      });
      const stopThrowing = onNavigation(() => {
        throw new Error('nav handler error');
      });
      const stopB = onNavigation(() => {
        calls.push('b');
      });

      // hashchange fires every handler; a throwing handler is isolated.
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(calls, ['a', 'b']);
      assert.equal(loggedErrors, 1);

      // popstate fires them too.
      for (const fn of winListeners.get('popstate') ?? []) fn();
      assert.deepEqual(calls, ['a', 'b', 'a', 'b']);
      assert.equal(loggedErrors, 2);

      // pushState runs the original, then fires the handlers (no hashchange event).
      fakeLocation.hash = '#/browse?c=FEtopics';
      fakeHist.pushState(null, '', '#/browse?c=FEtopics');
      assert.deepEqual(calls, ['a', 'b', 'a', 'b', 'a', 'b']);
      assert.equal(loggedErrors, 3);
      assert.deepEqual(histCalls, ['push:#/browse?c=FEtopics']);

      // replaceState likewise.
      fakeLocation.hash = '#/watch?v=navVid';
      fakeHist.replaceState(null, '', '#/watch?v=navVid');
      assert.deepEqual(calls, ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b']);
      assert.equal(loggedErrors, 4);
      assert.deepEqual(histCalls, ['push:#/browse?c=FEtopics', 'replace:#/watch?v=navVid']);

      // Unsubscribing one handler leaves the others firing.
      stopThrowing();
      stopA();
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.deepEqual(calls, ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b', 'b']);

      // Last navigation subscriber leaving restores the original history methods.
      stopB();
      assert.equal(fakeHist.pushState, origPush);
      assert.equal(fakeHist.replaceState, origReplace);
      assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
      assert.equal(winListeners.get('popstate')?.size ?? 0, 0);

      // Router stays installed while a Watch-session subscriber remains.
      const stopC = onNavigation(() => {
        calls.push('c');
      });
      const unsubSession = onWatchSession(() => {});
      stopC();
      assert.notEqual(fakeHist.pushState, origPush);
      assert.notEqual(fakeHist.replaceState, origReplace);

      // Last session subscriber leaving (with no navigation subscribers) restores it.
      unsubSession();
      assert.equal(fakeHist.pushState, origPush);
      assert.equal(fakeHist.replaceState, origReplace);

      // Last session subscriber leaving while a navigation subscriber remains keeps it installed.
      const unsubSession2 = onWatchSession(() => {});
      const stopD = onNavigation(() => {
        calls.push('d');
      });
      unsubSession2();
      assert.notEqual(fakeHist.pushState, origPush);
      stopD();
      assert.equal(fakeHist.pushState, origPush);
      assert.equal(fakeHist.replaceState, origReplace);
      assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
    } finally {
      console.error = origError;
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    }
  });
});

test('[M1] observeShortsPage handles pre-aborted signals and defers to DOMContentLoaded when document.body is null', async (t) => {
  const { observeShortsPage } = await import('../../mods/core/lifecycle.ts');
  const abortedController = new AbortController();
  abortedController.abort();
  const noopCleanup = observeShortsPage(() => {}, abortedController.signal);
  noopCleanup();

  const origDoc = (globalThis as { document?: unknown }).document;
  const origMutationObserver = (globalThis as { MutationObserver?: unknown }).MutationObserver;
  t.after(() => {
    if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDoc;
    if (origMutationObserver === undefined) delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
    else (globalThis as { MutationObserver?: unknown }).MutationObserver = origMutationObserver;
  });

  const docListeners = new Map<string, Set<EventListener>>();
  const bodyClasses = new Set<string>();
  let observerCount = 0;
  let disconnectedCount = 0;

  class LocalMockObserver {
    constructor(_cb: MutationCallback) {
      observerCount++;
    }
    observe(): void {}
    disconnect(): void {
      disconnectedCount++;
    }
    takeRecords(): MutationRecord[] {
      return [];
    }
  }
  (globalThis as { MutationObserver?: unknown }).MutationObserver = LocalMockObserver;

  const fakeDoc: {
    body: { classList: { contains: (cls: string) => boolean } } | null;
    addEventListener: (type: string, fn: EventListener) => void;
    removeEventListener: (type: string, fn: EventListener) => void;
  } = {
    body: null,
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  (globalThis as { document?: unknown }).document = fakeDoc;

  const states: boolean[] = [];
  const controller = new AbortController();
  const cleanup = observeShortsPage((active) => {
    states.push(active);
  }, controller.signal);

  assert.equal(docListeners.get('DOMContentLoaded')?.size, 1);
  assert.equal(observerCount, 0);

  bodyClasses.add('WEB_PAGE_TYPE_SHORTS');
  fakeDoc.body = {
    classList: {
      contains: (cls: string) => bodyClasses.has(cls),
    },
  };
  for (const listener of [...(docListeners.get('DOMContentLoaded') ?? [])]) {
    listener(new Event('DOMContentLoaded'));
  }

  assert.deepEqual(states, [true]);
  assert.equal(observerCount, 1);

  controller.abort();
  cleanup();
  assert.equal(disconnectedCount, 1);
  assert.equal(docListeners.get('DOMContentLoaded')?.size, 0);

  // When document.body is already present, observeShortsPage attaches immediately and fires only on transitions.
  const capture: { cb: MutationCallback | null } = { cb: null };
  class CapturingObserver extends LocalMockObserver {
    constructor(cb: MutationCallback) {
      super(cb);
      capture.cb = cb;
    }
  }
  (globalThis as { MutationObserver?: unknown }).MutationObserver = CapturingObserver;
  const directStates: boolean[] = [];
  const cleanupDirect = observeShortsPage((active) => {
    directStates.push(active);
  });
  capture.cb?.([], {} as MutationObserver);
  bodyClasses.delete('WEB_PAGE_TYPE_SHORTS');
  capture.cb?.([], {} as MutationObserver);
  assert.deepEqual(directStates, [false]);
  cleanupDirect();

  // DOMContentLoaded firing while doc.body is still null is ignored safely, and handleRouteChange stops if aborted mid-loop.
  fakeDoc.body = null;
  const nullBodyCleanup = observeShortsPage(() => {});
  for (const listener of [...(docListeners.get('DOMContentLoaded') ?? [])]) {
    listener(new Event('DOMContentLoaded'));
  }
  nullBodyCleanup();

  const origWindow = (globalThis as { window?: unknown }).window;
  try {
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    (globalThis as { window?: unknown }).window = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => winListeners.get(type)?.delete(fn),
    };
    let secondRan = false;
    const unsubA = onWatchSession(() => {
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
    });
    const unsubB = onWatchSession(() => {
      secondRan = true;
    });
    fakeLocation.hash = '#/watch?v=midLoopAbort';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(secondRan, false);
    unsubA();
    unsubB();
  } finally {
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
  }
});

describe('property: random navigation sequences', () => {
  type NavRoute = { hash: string; search: string };
  type NavOp = { kind: 'hash' | 'push' | 'replace' | 'pop'; route: NavRoute } | { kind: 'resolve'; pick: number };

  const navRouteArb: fc.Arbitrary<NavRoute> = fc.oneof(
    fc.constant({ hash: '#/watch?v=vidA', search: '' }),
    fc.constant({ hash: '#/watch?v=vidB', search: '' }),
    fc.constant({ hash: '#/watch?v=vidC', search: '' }),
    fc.constant({ hash: '#/watch?v=vidA&t=42', search: '' }),
    fc.constant({ hash: '#/watch?v=vidB&list=PL1', search: '' }),
    fc.constant({ hash: '#/browse?c=FEtopics', search: '' }),
    fc.constant({ hash: '#/', search: '' }),
    fc.constant({ hash: '', search: '?v=vidA' }),
    fc.constant({ hash: '#', search: '?v=vidC' })
  );
  const navOpArb: fc.Arbitrary<NavOp> = fc.oneof(
    fc.record({ kind: fc.constant('hash'), route: navRouteArb }),
    fc.record({ kind: fc.constant('push'), route: navRouteArb }),
    fc.record({ kind: fc.constant('replace'), route: navRouteArb }),
    fc.record({ kind: fc.constant('pop'), route: navRouteArb }),
    fc.record({ kind: fc.constant('resolve'), pick: fc.nat(4) })
  );

  function runNavigationSequence(ops: NavOp[]): void {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const origReplace = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`replace:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: origReplace };

    globals['window'] = {
      location: fakeLocation,
      history: fakeHist,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    const started: string[] = [];
    const aborted: string[] = [];
    const startSignals: AbortSignal[] = [];
    const fetches: Array<{ video: string; signal: AbortSignal; resolved: boolean }> = [];
    let navCount = 0;
    let pushReplaceOps = 0;
    let unsubSession: (() => void) | null = null;
    let unsubNav: (() => void) | null = null;

    const fire = (type: string): void => {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn();
    };

    const checkInvariants = (navOpsSoFar: number): void => {
      assert.equal(navCount, navOpsSoFar, 'navigation handler must fire exactly once per navigation');
      const expected = getActiveWatchVideoId();
      const liveCount = started.length - aborted.length;
      if (expected === null) {
        assert.equal(liveCount, 0, 'no session may stay live off a Watch route');
      } else {
        assert.equal(liveCount, 1, 'exactly one session may be live on a Watch route');
        assert.equal(started.at(-1), expected, 'live session must be the current video');
        assert.equal(startSignals.at(-1)?.aborted, false, 'live session signal must not be aborted');
      }
      // Every aborted session matches a start, in order, exactly once.
      assert.deepEqual(aborted, started.slice(0, started.length - liveCount));
      for (let i = 0; i < started.length - liveCount; i++) {
        assert.equal(startSignals[i]?.aborted, true, 'aborted session signal must be aborted');
      }
    };

    try {
      unsubSession = onWatchSession((videoId, signal) => {
        started.push(videoId);
        startSignals.push(signal);
        fetches.push({ video: videoId, signal, resolved: false });
        onAbort(signal, () => {
          aborted.push(videoId);
        });
      });
      unsubNav = onNavigation(() => {
        navCount++;
      });

      let navOps = 0;
      for (const op of ops) {
        if (op.kind === 'resolve') {
          const pending = fetches.filter((f) => !f.resolved);
          if (pending.length > 0) {
            const fetch = pending[op.pick % pending.length];
            assert.ok(fetch);
            fetch.resolved = true;
            if (!fetch.signal.aborted) {
              // A live fetch may only resolve for the currently active video.
              assert.equal(fetch.video, getActiveWatchVideoId());
            }
          }
          // Resolve ops never navigate: session state must be unchanged.
          checkInvariants(navOps);
          continue;
        }
        navOps++;
        fakeLocation.hash = op.route.hash;
        fakeLocation.search = op.route.search;
        if (op.kind === 'hash') fire('hashchange');
        else if (op.kind === 'pop') fire('popstate');
        else if (op.kind === 'push') {
          pushReplaceOps++;
          fakeHist.pushState(null, '', op.route.hash);
        } else {
          pushReplaceOps++;
          fakeHist.replaceState(null, '', op.route.hash);
        }
        checkInvariants(navOps);
      }

      unsubSession();
      unsubNav();
      unsubSession = null;
      unsubNav = null;
      // Uninstall must leave no listeners and restore the history methods.
      assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
      assert.equal(winListeners.get('popstate')?.size ?? 0, 0);
      assert.equal(fakeHist.pushState, origPush);
      assert.equal(fakeHist.replaceState, origReplace);
      // The original history methods still ran exactly once per push/replace op.
      assert.equal(histCalls.length, pushReplaceOps);
      // The last session subscriber leaving aborts any live session.
      assert.equal(aborted.length, started.length);
    } finally {
      // Unsubscribe on failure too, so a shrinking run cannot contaminate the next run.
      unsubSession?.();
      unsubNav?.();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    }
  }

  test('session aborts, nav notifications, and stale-fetch guards hold for arbitrary navigation interleavings', () => {
    fc.assert(fc.property(fc.array(navOpArb, { minLength: 1, maxLength: 14 }), runNavigationSequence), {
      seed: 20261203,
      numRuns: 100,
    });
  });
});
