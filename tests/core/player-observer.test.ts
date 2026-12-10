import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { observeBodyMutations, observeVideo, onPlayer } from '../../mods/core/player-observer.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('player-observer document-start guard', () => {
  test('defers MutationObserver until DOMContentLoaded when body and documentElement are null', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevRaf = globals['requestAnimationFrame'];

    t.after(() => {
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;

      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;

      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    let domContentLoadedCb: (() => void) | undefined;
    let playerReady = false;
    const fakePlayer = { id: 'movie_player' };
    const observedTargets: unknown[] = [];
    let disconnected = 0;

    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };

    globals['MutationObserver'] = class {
      observe(target: unknown): void {
        observedTargets.push(target);
      }
      disconnect(): void {
        disconnected++;
      }
    };

    const fakeDoc: Record<string, unknown> = {
      body: null,
      documentElement: null,
      querySelector: () => (playerReady ? fakePlayer : null),
      addEventListener: (event: string, cb: () => void) => {
        if (event === 'DOMContentLoaded') domContentLoadedCb = cb;
      },
    };
    globals['document'] = fakeDoc;

    let receivedPlayer: unknown = null;
    onPlayer((player) => {
      receivedPlayer = player;
    });
    // Enqueueing another waiter while body/documentElement are still null hits the domReadyListenerAttached guard.
    onPlayer(() => {});

    assert.equal(observedTargets.length, 0);
    assert.equal(typeof domContentLoadedCb, 'function');
    assert.equal(receivedPlayer, null);

    // Simulate DOM ready with player element present.
    const fakeBody = { nodeName: 'BODY' };
    fakeDoc['body'] = fakeBody;
    playerReady = true;
    domContentLoadedCb?.();

    assert.equal(receivedPlayer, fakePlayer);
    assert.deepEqual(observedTargets, []);
    assert.equal(disconnected, 0);

    // Synchronous hit and pre-aborted guard on onPlayer when player already exists.
    let syncPlayer: unknown = null;
    onPlayer((p) => {
      syncPlayer = p;
    });
    assert.equal(syncPlayer, fakePlayer);
    const abortedPlayer = new AbortController();
    abortedPlayer.abort();
    onPlayer(() => {
      syncPlayer = null;
    }, abortedPlayer.signal);
    assert.equal(syncPlayer, fakePlayer);
  });

  test('supports AbortSignal cancellation, deferred onVideo queues, setTimeout fallback, and waiter error isolation', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame']);

    let observerCallback: (() => void) | null = null;
    const fireObserver = () => observerCallback?.();
    let disconnectCalls = 0;
    let videoReady = false;
    const fakeVideo = { nodeName: 'VIDEO' };

    delete globals['requestAnimationFrame'];
    globals['MutationObserver'] = class {
      constructor(cb: () => void) {
        observerCallback = cb;
      }
      observe(): void {}
      disconnect(): void {
        disconnectCalls++;
      }
    };
    globals['document'] = {
      body: { nodeName: 'BODY' },
      documentElement: { nodeName: 'HTML' },
      querySelector: (sel: string) => (sel === 'video' && videoReady ? fakeVideo : null),
    };

    const { onVideo } = await import('../../mods/core/player-observer.ts');

    // Already-aborted signal is ignored immediately.
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalled = false;
    onPlayer(() => {
      preAbortedCalled = true;
    }, preAborted.signal);
    onVideo(() => {
      preAbortedCalled = true;
    }, preAborted.signal);
    assert.equal(preAbortedCalled, false);

    // Aborting the sole queued waiter disconnects domObserver immediately.
    const cancelCtrl = new AbortController();
    let canceledCalled = false;
    onVideo(() => {
      canceledCalled = true;
    }, cancelCtrl.signal);
    assert.equal(disconnectCalls, 0);
    cancelCtrl.abort();
    assert.equal(disconnectCalls, 1);
    assert.equal(canceledCalled, false);

    // Error in one waiter does not prevent subsequent waiters or domObserver cleanup.
    const origError = console.error;
    const loggedErrors: unknown[] = [];
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };
    try {
      const received: unknown[] = [];
      const activeCtrl = new AbortController();
      onVideo(() => {
        throw new Error('Waiter failure');
      }, activeCtrl.signal);
      onVideo((video) => {
        received.push(video);
      }, activeCtrl.signal);

      videoReady = true;
      fireObserver();
      fireObserver(); // Second mutation before setTimeout flush hits pendingFlush guard.
      await new Promise((r) => setTimeout(r, 20));

      assert.deepEqual(received, [fakeVideo]);
      assert.equal(loggedErrors.length, 1);
      assert.equal(disconnectCalls, 2);

      // Immediate synchronous path when video is already mounted.
      let syncVideo: unknown = null;
      onVideo((video) => {
        syncVideo = video;
      });
      assert.equal(syncVideo, fakeVideo);
    } finally {
      console.error = origError;
    }
  });
});

describe('observeVideo', () => {
  test('binds immediately, dedupes the same element, rebinds on replacement, and unbinds on disconnect and abort', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const ctrl = new AbortController();
    preserveGlobals(t, ['document', 'MutationObserver'], () => ctrl.abort());

    interface FakeVideo {
      isConnected: boolean;
    }
    const videoA: FakeVideo = { isConnected: true };
    const videoB: FakeVideo = { isConnected: true };
    let current: FakeVideo | null = videoA;
    const activeObservers = new Set<() => void>();
    globals['MutationObserver'] = class {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        activeObservers.add(cb);
      }
      observe(): void {}
      disconnect(): void {
        activeObservers.delete(this.cb);
      }
    };
    const fakeBody = { nodeName: 'BODY' };
    globals['document'] = {
      body: fakeBody,
      documentElement: fakeBody,
      querySelector: (sel: string) => (sel === 'video' ? current : null),
    };
    const fireMutations = (): void => {
      for (const cb of [...activeObservers]) cb();
    };

    const binds: Array<{ video: unknown; signal: AbortSignal }> = [];
    observeVideo((video, signal) => binds.push({ video, signal }), ctrl.signal);
    assert.deepEqual(
      binds.map((b) => b.video),
      [videoA]
    );
    assert.equal(binds[0]?.signal.aborted, false);

    // Same element again: deduped, no rebind, bind signal still live.
    fireMutations();
    assert.equal(binds.length, 1);
    assert.equal(binds[0]?.signal.aborted, false);

    // Replacement: old bind signal aborts, new element binds.
    videoA.isConnected = false;
    current = videoB;
    fireMutations();
    assert.deepEqual(
      binds.map((b) => b.video),
      [videoA, videoB]
    );
    assert.equal(binds[0]?.signal.aborted, true);
    assert.equal(binds[1]?.signal.aborted, false);

    // Element gone but the bound node still connected: sync leaves the bind alone.
    current = null;
    fireMutations();
    assert.equal(binds[1]?.signal.aborted, false);

    // Bound element disconnected with nothing to replace it: unbind.
    videoB.isConnected = false;
    fireMutations();
    assert.equal(binds[1]?.signal.aborted, true);

    // A fresh element afterwards binds again; aborting the outer signal drops it too.
    videoB.isConnected = true;
    current = videoB;
    fireMutations();
    assert.equal(binds.length, 3);
    ctrl.abort();
    assert.equal(binds[2]?.signal.aborted, true);
  });

  test('binds when the video appears later, isolates throwing binds, and never binds after abort', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const ctrl = new AbortController();
    preserveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame'], () => ctrl.abort());
    delete globals['requestAnimationFrame'];

    interface FakeVideo {
      isConnected: boolean;
    }
    const videoA: FakeVideo = { isConnected: true };
    const videoB: FakeVideo = { isConnected: true };
    let current: FakeVideo | null = null;
    const activeObservers = new Set<() => void>();
    globals['MutationObserver'] = class {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        activeObservers.add(cb);
      }
      observe(): void {}
      disconnect(): void {
        activeObservers.delete(this.cb);
      }
    };
    const fakeBody = { nodeName: 'BODY' };
    globals['document'] = {
      body: fakeBody,
      documentElement: fakeBody,
      querySelector: (sel: string) => (sel === 'video' ? current : null),
    };
    const fireMutations = (): void => {
      for (const cb of [...activeObservers]) cb();
    };

    // Aborting before any bind (and before any element exists) is a clean no-op.
    const earlyCtrl = new AbortController();
    observeVideo(() => {}, earlyCtrl.signal);
    earlyCtrl.abort();

    const origError = console.error;
    const loggedErrors: unknown[] = [];
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args);
    };
    t.after(() => {
      console.error = origError;
    });

    let attempts = 0;
    observeVideo(() => {
      attempts++;
      throw new Error('bind boom');
    }, ctrl.signal);
    assert.equal(attempts, 0);

    current = videoA;
    fireMutations();
    assert.equal(attempts, 1);
    assert.equal(loggedErrors.length, 1);

    // The shared onVideo waiter flush also runs sync, but the same element dedupes.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(attempts, 1);

    ctrl.abort();
    current = videoB;
    fireMutations();
    assert.equal(attempts, 1);
  });

  test('guards pre-aborted signals, missing document, missing signal, and the documentElement fallback', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver']);

    const observedTargets: unknown[] = [];
    globals['MutationObserver'] = class {
      observe(target: unknown): void {
        observedTargets.push(target);
      }
      disconnect(): void {}
    };
    const fakeVideo = { nodeName: 'VIDEO', isConnected: true };
    const fakeDocumentElement = { nodeName: 'HTML' };
    globals['document'] = {
      body: null,
      documentElement: fakeDocumentElement,
      querySelector: (sel: string) => (sel === 'video' ? fakeVideo : null),
    };

    let calls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    observeVideo(() => {
      calls++;
    }, preAborted.signal);
    assert.equal(calls, 0);

    // With a signal: binds immediately, observing from documentElement (no body).
    const liveCtrl = new AbortController();
    observeVideo(() => {
      calls++;
    }, liveCtrl.signal);
    assert.equal(calls, 1);
    assert.deepEqual(observedTargets, [fakeDocumentElement]);
    liveCtrl.abort();

    delete globals['document'];
    observeVideo(() => {
      calls++;
    });
    assert.equal(calls, 1);
  });

  test('shares one body observer across subscribers and disconnects when the last leaves', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const ctrlC = new AbortController();
    preserveGlobals(t, ['document', 'MutationObserver'], () => {
      ctrlA.abort();
      ctrlB.abort();
      ctrlC.abort();
    });

    class FakeMO {
      static instances: FakeMO[] = [];
      readonly cb: MutationCallback;
      target: unknown = null;
      disconnects = 0;
      constructor(cb: MutationCallback) {
        this.cb = cb;
        FakeMO.instances.push(this);
      }
      observe(target: unknown): void {
        this.target = target;
      }
      disconnect(): void {
        this.disconnects++;
      }
    }
    globals['MutationObserver'] = FakeMO;

    const fakeVideo = { isConnected: true };
    const bodyA = { isConnected: true };
    const bodyB = { isConnected: true };
    const fakeDoc: Record<string, unknown> = {
      body: bodyA,
      documentElement: bodyA,
      querySelector: () => fakeVideo,
    };
    globals['document'] = fakeDoc;

    observeVideo(() => {}, ctrlA.signal);
    observeVideo(() => {}, ctrlB.signal);
    assert.equal(FakeMO.instances.length, 1);
    assert.equal(FakeMO.instances[0]?.target, bodyA);

    ctrlA.abort();
    assert.equal(FakeMO.instances[0]?.disconnects, 0);

    // The observed body detaches while subscribed: the next subscribe
    // replaces the stale observer instead of reusing it.
    bodyA.isConnected = false;
    fakeDoc['body'] = bodyB;
    observeVideo(() => {}, ctrlC.signal);
    assert.equal(FakeMO.instances.length, 2);
    assert.equal(FakeMO.instances[0]?.disconnects, 1);
    assert.equal(FakeMO.instances[1]?.target, bodyB);

    ctrlB.abort();
    assert.equal(FakeMO.instances[1]?.disconnects, 0);
    ctrlC.abort();
    assert.equal(FakeMO.instances[1]?.disconnects, 1);

    // A stale dispatcher invocation with zero subscribers is a no-op.
    FakeMO.instances[1]?.cb([], FakeMO.instances[1] as unknown as MutationObserver);
  });

  test('defers the shared observer until DOMContentLoaded when no body exists yet', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const ctrlC = new AbortController();
    preserveGlobals(t, ['document', 'MutationObserver'], () => {
      ctrlA.abort();
      ctrlB.abort();
      ctrlC.abort();
    });

    const instances: Array<{ target: unknown }> = [];
    globals['MutationObserver'] = class {
      target: unknown = null;
      constructor() {
        instances.push(this);
      }
      observe(target: unknown): void {
        this.target = target;
      }
      disconnect(): void {}
    };

    const domReadyCallbacks: Array<() => void> = [];
    const fakeBody = { isConnected: true };
    const fakeVideo = { isConnected: true };
    const fakeDoc: Record<string, unknown> = {
      body: null,
      documentElement: null,
      querySelector: () => fakeVideo,
      addEventListener: (type: string, cb: () => void) => {
        if (type === 'DOMContentLoaded') domReadyCallbacks.push(cb);
      },
    };
    globals['document'] = fakeDoc;

    observeVideo(() => {}, ctrlA.signal);
    observeVideo(() => {}, ctrlB.signal);
    assert.equal(instances.length, 0);
    assert.equal(domReadyCallbacks.length, 1);

    fakeDoc['body'] = fakeBody;
    domReadyCallbacks[0]?.();
    assert.equal(instances.length, 1);
    assert.equal(instances[0]?.target, fakeBody);

    // Subscribing with no document at all is a no-op, not a throw.
    delete globals['document'];
    assert.doesNotThrow(() => observeBodyMutations(() => {}, ctrlC.signal));
  });
});
