import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ensureResolveHooksOnActionKey, installUiHooks } from '../../mods/ui/install-hooks.ts';

describe('ui bootstrap and event hooks', () => {
  test('installUiHooks registers and cleans up document/window listeners without re-dispatching FEtopics on startup', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevLocation = globals['location'];

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(e: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();
    const resolvedCommands: unknown[] = [];

    const origResolve = (cmd: unknown) => {
      resolvedCommands.push(cmd);
      return true;
    };
    const host = {
      instance: {
        resolveCommand: origResolve,
      },
    };
    globals['location'] = { hash: '#/' };
    globals['window'] = {
      _yttv: { host },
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
      addEventListener: (type: string, fn: (e: unknown) => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        if (type === 'keydown' || type === 'click') docListenerOptions.set(type, options ?? {});
        // Honor the install AbortSignal the way a real document does, so the
        // test proves the listeners are signal-owned, not removeEventListener-owned.
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevLocation === undefined) delete globals['location'];
      else globals['location'] = prevLocation;
    });

    cleanup = installUiHooks();
    assert.notEqual(host.instance.resolveCommand, origResolve);
    assert.deepEqual(resolvedCommands, []);
    // The window hashchange/popstate listeners belong to lifecycle.ts's shared
    // navigation router (via onNavigation), not to a direct ui hashchange hook.
    assert.equal(winListeners.get('hashchange')?.size, 1);
    assert.equal(winListeners.get('popstate')?.size, 1);
    assert.equal(docListeners.get('keydown')?.size, 1);
    assert.equal(docListeners.get('click')?.size, 1);
    // keydown/click are owned by the install AbortController, not by a bare
    // addEventListener/removeEventListener pair.
    for (const type of ['keydown', 'click']) {
      const options = docListenerOptions.get(type);
      assert.equal(options?.capture, true);
      assert.ok(options?.signal instanceof AbortSignal);
      assert.equal(options?.signal?.aborted, false);
    }

    // Calling installUiHooks again while installed returns a no-op.
    const noopCleanup = installUiHooks();
    noopCleanup();
    assert.equal(docListeners.get('click')?.size, 1);

    cleanup();
    cleanup = undefined;
    assert.equal(winListeners.get('hashchange')?.size, 0);
    assert.equal(winListeners.get('popstate')?.size, 0);
    assert.equal(docListeners.get('keydown')?.size, 0);
    assert.equal(docListeners.get('click')?.size, 0);
    for (const type of ['keydown', 'click']) {
      assert.equal(docListenerOptions.get(type)?.signal?.aborted, true);
    }
  });

  test('installUiHooks re-patches resolveCommand on pushState/replaceState navigation and stops after uninstall', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevLocation = globals['location'];

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(e: unknown) => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const histCalls: string[] = [];
    const origPush = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`push:${String(url ?? '')}`);
    };
    const origReplace = (_s: unknown, _t: string, url?: string | URL | null) => {
      histCalls.push(`replace:${String(url ?? '')}`);
    };
    const fakeHist = { pushState: origPush, replaceState: origReplace };

    const origResolve = (_cmd: unknown) => true;
    const host = { instance: { resolveCommand: origResolve } };
    globals['location'] = { hash: '#/' };
    globals['window'] = {
      _yttv: { host },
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
      addEventListener: (type: string, fn: (e: unknown) => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevLocation === undefined) delete globals['location'];
      else globals['location'] = prevLocation;
    });

    cleanup = installUiHooks();
    assert.notEqual(host.instance.resolveCommand, origResolve);

    // A fresh (unpatched) resolveCommand is re-patched by pushState navigation
    // alone — the old direct hashchange listener missed SPA navigations.
    const freshResolve = (_cmd: unknown) => true;
    host.instance.resolveCommand = freshResolve;
    fakeLocation.hash = '#/watch?v=navVid1';
    fakeHist.pushState(null, '', '#/watch?v=navVid1');
    assert.notEqual(host.instance.resolveCommand, freshResolve);
    assert.deepEqual(histCalls, ['push:#/watch?v=navVid1']);

    // replaceState navigations re-patch too.
    const freshResolve2 = (_cmd: unknown) => true;
    host.instance.resolveCommand = freshResolve2;
    fakeLocation.hash = '#/watch?v=navVid2';
    fakeHist.replaceState(null, '', '#/watch?v=navVid2');
    assert.notEqual(host.instance.resolveCommand, freshResolve2);

    // Navigate away from Watch so no session state lingers in lifecycle.ts.
    fakeLocation.hash = '#/browse?c=FEtopics';
    fakeHist.pushState(null, '', '#/browse?c=FEtopics');

    cleanup();
    cleanup = undefined;
    assert.equal(winListeners.get('hashchange')?.size ?? 0, 0);
    assert.equal(winListeners.get('popstate')?.size ?? 0, 0);
    assert.equal(docListeners.get('keydown')?.size ?? 0, 0);
    assert.equal(docListeners.get('click')?.size ?? 0, 0);
    assert.equal(fakeHist.pushState, origPush);
    assert.equal(fakeHist.replaceState, origReplace);

    // After uninstall, pushState navigation no longer re-patches.
    const freshResolve3 = (_cmd: unknown) => true;
    host.instance.resolveCommand = freshResolve3;
    fakeLocation.hash = '#/watch?v=navVid3';
    fakeHist.pushState(null, '', '#/watch?v=navVid3');
    assert.equal(host.instance.resolveCommand, freshResolve3);
  });

  test('ensureResolveHooksOnActionKey patches resolveCommand only on action keys', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const origCalls: unknown[] = [];
    const origResolve = (cmd: unknown) => {
      origCalls.push(cmd);
      return true;
    };
    const host = { instance: { resolveCommand: origResolve } };
    globals['window'] = { _yttv: { host } };

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    });

    // Non-action key leaves resolveCommand unpatched.
    ensureResolveHooksOnActionKey({ key: 'ArrowDown', keyCode: 40 } as KeyboardEvent);
    assert.equal(host.instance.resolveCommand, origResolve);

    for (const keyEvent of [
      { key: 'Enter' },
      { key: ' ' },
      { keyCode: 13 },
      { keyCode: 23 },
      { keyCode: 32 },
    ] as unknown as KeyboardEvent[]) {
      host.instance.resolveCommand = origResolve;
      ensureResolveHooksOnActionKey(keyEvent);
      assert.notEqual(host.instance.resolveCommand, origResolve);
    }
  });

  test('installUiHooks uninstall runs teardowns in reverse order and is idempotent', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevLocation = globals['location'];

    const order: string[] = [];
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(e: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();

    const origResolve = (_cmd: unknown) => true;
    const host = { instance: { resolveCommand: origResolve } };
    globals['location'] = { hash: '#/' };
    globals['window'] = {
      _yttv: { host },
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
      addEventListener: (type: string, fn: (e: unknown) => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        if (type === 'keydown' || type === 'click') docListenerOptions.set(type, options ?? {});
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevLocation === undefined) delete globals['location'];
      else globals['location'] = prevLocation;
    });

    cleanup = installUiHooks();
    const installSignal = docListenerOptions.get('keydown')?.signal;
    assert.ok(installSignal instanceof AbortSignal);
    installSignal?.addEventListener('abort', () => order.push('abort'), { once: true });

    cleanup();
    // Uninstall unsubscribes from navigation (hashchange, then popstate)
    // before aborting the install signal — the DisposableStack's LIFO order.
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'abort']);
    assert.equal(winListeners.get('hashchange')?.size, 0);
    assert.equal(winListeners.get('popstate')?.size, 0);
    assert.equal(docListeners.get('keydown')?.size, 0);
    assert.equal(docListeners.get('click')?.size, 0);

    // A second uninstall is a no-op: dispose() is idempotent, so no teardown
    // runs twice and nothing throws.
    assert.doesNotThrow(() => cleanup?.());
    assert.deepEqual(order, ['nav:hashchange', 'nav:popstate', 'abort']);
    cleanup = undefined;
  });

  test('installUiHooks uninstall still aborts the install signal when navigation unsubscribe throws', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevLocation = globals['location'];

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(e: unknown) => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal; capture?: boolean }>();
    let throwOnce = true;

    const origResolve = (_cmd: unknown) => true;
    const host = { instance: { resolveCommand: origResolve } };
    globals['location'] = { hash: '#/' };
    globals['window'] = {
      _yttv: { host },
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
      addEventListener: (type: string, fn: (e: unknown) => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        if (type === 'keydown' || type === 'click') docListenerOptions.set(type, options ?? {});
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevLocation === undefined) delete globals['location'];
      else globals['location'] = prevLocation;
    });

    cleanup = installUiHooks();
    const installSignal = docListenerOptions.get('keydown')?.signal;
    assert.ok(installSignal instanceof AbortSignal);

    // The navigation unsubscribe throws mid-restore; the old sequential
    // cleanup aborted the chain there, leaving the install signal live and
    // the keydown/click listeners attached. The stack runs every teardown.
    assert.throws(() => cleanup?.(), /removeEventListener boom/);
    assert.equal(installSignal?.aborted, true);
    assert.equal(docListeners.get('keydown')?.size, 0);
    assert.equal(docListeners.get('click')?.size, 0);
    cleanup = undefined;

    // The install flag was still reset, so a fresh install works and its own
    // uninstall restores the router cleanly now that the fake no longer throws.
    cleanup = installUiHooks();
    assert.equal(docListeners.get('keydown')?.size, 1);
    cleanup();
    cleanup = undefined;
    assert.equal(winListeners.get('hashchange')?.size, 0);
    assert.equal(winListeners.get('popstate')?.size, 0);
  });

  test('installUiHooks attaches safely when document is defined without window', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    delete globals['window'];
    globals['document'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const cleanup = installUiHooks();
    t.after(() => {
      cleanup();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
    });
    assert.equal(typeof cleanup, 'function');
  });
});
