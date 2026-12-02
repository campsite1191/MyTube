import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ensureResolveHooksOnActionKey, installUiHooks } from '../../mods/ui/ui.ts';

describe('ui bootstrap and event hooks', () => {
  test('installUiHooks registers and cleans up document/window listeners without re-dispatching FEtopics on startup', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevDocument = globals.document;
    const prevLocation = globals.location;

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<(e: unknown) => void>>();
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
    globals.location = { hash: '#/' };
    globals.window = {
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
    globals.document = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    let cleanup: (() => void) | undefined;
    t.after(() => {
      cleanup?.();
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevDocument === undefined) delete globals.document;
      else globals.document = prevDocument;
      if (prevLocation === undefined) delete globals.location;
      else globals.location = prevLocation;
    });

    cleanup = installUiHooks();
    assert.notEqual(host.instance.resolveCommand, origResolve);
    assert.deepEqual(resolvedCommands, []);
    assert.equal(winListeners.get('hashchange')?.size, 1);
    assert.equal(docListeners.get('keydown')?.size, 1);
    assert.equal(docListeners.get('click')?.size, 1);

    // Calling installUiHooks again while installed returns a no-op.
    const noopCleanup = installUiHooks();
    noopCleanup();
    assert.equal(docListeners.get('click')?.size, 1);

    cleanup();
    cleanup = undefined;
    assert.equal(winListeners.get('hashchange')?.size, 0);
    assert.equal(docListeners.get('keydown')?.size, 0);
    assert.equal(docListeners.get('click')?.size, 0);
  });

  test('ensureResolveHooksOnActionKey patches resolveCommand only on action keys', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const origCalls: unknown[] = [];
    const origResolve = (cmd: unknown) => {
      origCalls.push(cmd);
      return true;
    };
    const host = { instance: { resolveCommand: origResolve } };
    globals.window = { _yttv: { host } };

    t.after(() => {
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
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

  test('installUiHooks attaches safely when document is defined without window', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevDocument = globals.document;
    delete globals.window;
    globals.document = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const cleanup = installUiHooks();
    t.after(() => {
      cleanup();
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevDocument === undefined) delete globals.document;
      else globals.document = prevDocument;
    });
    assert.equal(typeof cleanup, 'function');
  });
});
