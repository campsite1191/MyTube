import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL } from '../mods/features/ai-slop.ts';
import { preserveGlobals } from './helpers/sandbox.ts';

interface MockEl {
  tagName: string;
  id: string;
  className: string;
  rel?: string;
  href?: string;
  crossOrigin?: string;
  textContent: string;
  isConnected: boolean;
  style: Record<string, string>;
  children: MockEl[];
  appendChild: (child: MockEl) => MockEl;
  remove: () => void;
}

describe('mods/index.ts entrypoint bootstrap', () => {
  test('wires synchronous hooks, seeds preferences, and schedules post-first-paint modules on ready', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'localStorage', 'MutationObserver', 'CSSStyleSheet', 'fetch'], () => {
      for (const id of activeTimeouts) origClearTimeout(id);
      globals['setTimeout'] = origSetTimeout;
      globals['clearTimeout'] = origClearTimeout;
      JSON.parse = prevJsonParse;
      Response.prototype.json = prevRespJson;
    });
    const prevJsonParse = JSON.parse;
    const prevRespJson = Response.prototype.json;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    // The AiSList download starts at document-start and is never cached, so it
    // must be stubbed here: a unit test never reaches the network.
    const listFetches: string[] = [];
    globals['fetch'] = (async (input: string | URL | Request) => {
      listFetches.push(String(input));
      return { ok: true, status: 200, text: async () => '@listed' } as unknown as Response;
    }) as typeof globalThis.fetch;

    const headChildren: MockEl[] = [];
    const bodyChildren: MockEl[] = [];
    const storageMap = new Map<string, string>();
    const activeTimeouts = new Set<ReturnType<typeof setTimeout>>();
    const docListeners: string[] = [];

    globals['setTimeout'] = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = origSetTimeout(() => {
        activeTimeouts.delete(id);
        fn(...args);
      }, ms);
      activeTimeouts.add(id);
      return id;
    }) as typeof setTimeout;
    globals['clearTimeout'] = ((id: ReturnType<typeof setTimeout>) => {
      activeTimeouts.delete(id);
      origClearTimeout(id);
    }) as typeof clearTimeout;

    const makeEl = (tag: string): MockEl => {
      const el: MockEl = {
        tagName: tag.toUpperCase(),
        id: '',
        className: '',
        textContent: '',
        isConnected: true,
        style: {},
        children: [],
        appendChild(child: MockEl) {
          this.children.push(child);
          return child;
        },
        remove() {
          el.isConnected = false;
        },
      };
      return el;
    };

    const headEl = makeEl('head');
    headEl.children = headChildren;
    const bodyEl = makeEl('body');
    bodyEl.children = bodyChildren;
    const docEl = makeEl('html');

    const findById = (root: MockEl[], id: string): MockEl | null => {
      for (const node of root) {
        if (node.id === id) return node;
        const nested = findById(node.children, id);
        if (nested) return nested;
      }
      return null;
    };

    const idleQueue: Array<() => void> = [];
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['localStorage'] = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
    };
    globals['document'] = {
      readyState: 'complete',
      hidden: false,
      head: headEl,
      body: bodyEl,
      documentElement: docEl,
      adoptedStyleSheets: [],
      createElement: makeEl,
      getElementById: (id: string) => findById(bodyChildren, id),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string) => {
        docListeners.push(type);
      },
      removeEventListener: () => {},
    };
    const fakeWin: Record<string, unknown> = {
      location: { hash: '#/', search: '' },
      fetch: async () => new Response('{}', { status: 200 }),
      requestIdleCallback: (cb: () => void) => {
        idleQueue.push(cb);
        return 1;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        host: { instance: { resolveCommand: () => true } },
      },
    };
    fakeWin['top'] = fakeWin;
    globals['window'] = fakeWin;

    // Top-level frame runs full bootstrap.
    globals['window'] = fakeWin;
    const { bootstrapMods } = await import('../mods/index.ts');
    assert.ok(storageMap.has('yt.leanback.default::recurring_actions'));
    assert.ok(storageMap.has('yt-player-quality'));
    assert.ok(storageMap.has('yt-player-drc-pref'));

    // Missing window and subframe execution (window !== window.top) skip bootstrap cleanly.
    const savedEntries = [...storageMap.entries()];
    storageMap.clear();
    delete globals['window'];
    bootstrapMods();
    globals['window'] = { top: {} };
    bootstrapMods();
    assert.equal(storageMap.size, 0);
    for (const [k, v] of savedEntries) storageMap.set(k, v);
    globals['window'] = fakeWin;
    assert.ok(docListeners.includes('error'));
    assert.ok(docListeners.includes('keydown'));
    assert.ok(docListeners.includes('click'));

    const parsedEndscreen = JSON.parse('{"endscreen":{"endscreenRenderer":{}}}') as { endscreen: unknown };
    assert.equal(parsedEndscreen.endscreen, null);
    const respEndscreen = (await new Response(JSON.stringify({ endscreen: { endscreenRenderer: {} } })).json()) as {
      endscreen: unknown;
    };
    assert.equal(respEndscreen.endscreen, null);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(headChildren.length, 2);
    assert.equal(headChildren.find((el) => el.href === 'https://sponsor.ajay.app')?.crossOrigin, 'anonymous');
    assert.equal(headChildren.find((el) => el.href === 'https://dearrow-thumb.ajay.app')?.crossOrigin, undefined);

    // Both lists are requested during the synchronous installs, before first
    // paint: nothing is cached, so the download cannot wait for the deferred
    // phase without leaving the first feed unbadged.
    assert.deepEqual(listFetches, [AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL]);
    assert.equal(idleQueue.length, 1);

    // The startup marker is the line `adb logcat` is grepped for, so its
    // presence and shape are part of the contract.
    const infos: string[] = [];
    const prevInfo = console.info;
    console.info = (...args: unknown[]) => {
      infos.push(args.map(String).join(' '));
    };
    try {
      idleQueue[0]?.();
    } finally {
      console.info = prevInfo;
    }
    const markers = infos.filter((entry) => entry.startsWith('[MyTube] userscript active'));
    assert.equal(markers.length, 1);
    assert.match(markers[0] ?? '', /^\[MyTube\] userscript active \(\d+ installs\)$/);

    assert.equal(headChildren.length, 2);
    assert.equal(
      headChildren.find((el) => el.href === 'https://returnyoutubedislikeapi.com'),
      undefined
    );
    assert.ok(bodyChildren.some((el) => el.id === 'custom-clock'));
    // The deferred phase must not fetch the lists a second time.
    assert.equal(listFetches.length, 2);
  });

  test('a failing install logs its name and does not stop the remaining installs', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevError = console.error;
    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      console.error = prevError;
    });

    const { bootstrapMods } = await import('../mods/index.ts');

    const errors: unknown[][] = [];
    const featureLogs: string[] = [];
    const prevInfo = console.info;
    const recordFeature = (args: unknown[]): void => {
      const text = args.map(String).join(' ');
      // `ok` goes to console.info (DevTools/qa only — gold TV logcat only
      // surfaces warn/error), `failed` to console.error (logcat-visible);
      // the test collects both.
      if (text.startsWith('[MyTube] feature ')) featureLogs.push(text);
    };
    console.error = (...args: unknown[]) => {
      errors.push(args);
      recordFeature(args);
    };
    console.info = (...args: unknown[]) => {
      recordFeature(args);
    };
    t.after(() => {
      console.info = prevInfo;
    });

    const fakeWin: Record<string, unknown> = {
      location: { hash: '#/', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    fakeWin['top'] = fakeWin;
    globals['window'] = fakeWin;
    // Minimal document for the post-ready preconnect + idle scheduling that
    // follows the synchronous installs; the deferred list below is empty.
    globals['document'] = {
      readyState: 'complete',
      head: { appendChild: () => {} },
      createElement: () => ({}),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const ran: string[] = [];
    bootstrapMods(
      [
        { name: 'First', run: () => ran.push('First') },
        {
          name: 'Boom',
          run: () => {
            throw new Error('boom');
          },
        },
        { name: 'Third', run: () => ran.push('Third') },
      ],
      []
    );

    assert.deepEqual(ran, ['First', 'Third']);
    // A failed install logs two lines: the machine-readable feature state
    // logcat carries, and the human-readable error with the exception.
    assert.equal(errors.length, 2);
    assert.match(String(errors[0]?.[0]), /\[MyTube\] feature Boom=failed/);
    assert.match(String(errors[1]?.[0]), /Boom/);
    assert.ok(errors[1]?.[1] instanceof Error);

    // Every install reports its outcome on one line; `adb logcat` on a real
    // TV is read feature by feature, so the format is a contract.
    assert.deepEqual(featureLogs, [
      '[MyTube] feature First=ok',
      '[MyTube] feature Boom=failed',
      '[MyTube] feature Third=ok',
    ]);

    // Let the post-ready preconnect/idle microtasks settle against the mock document.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test('uncaught errors and unhandled rejections are re-logged with a [MyTube] prefix', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document'], () => {
      console.error = prevError;
    });
    const prevError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    const { bootstrapMods } = await import('../mods/index.ts');
    const handlers = new Map<string, (event: never) => void>();
    const fakeWin: Record<string, unknown> = {
      location: { hash: '#/', search: '' },
      addEventListener: (type: string, cb: (event: never) => void) => {
        handlers.set(type, cb);
      },
      removeEventListener: () => {},
    };
    fakeWin['top'] = fakeWin;
    globals['window'] = fakeWin;
    globals['document'] = {
      readyState: 'complete',
      head: { appendChild: () => {} },
      createElement: () => ({}),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    bootstrapMods([], []);

    const onError = handlers.get('error');
    assert.ok(onError, 'bootstrap must register an error collector');
    const boom = new Error('kaboom');
    onError({ message: 'kaboom', error: boom, filename: 'userscript.js', lineno: 7 } as never);
    assert.match(String(errors[0]?.[0]), /^\[MyTube\] uncaught error: kaboom$/);
    assert.equal(errors[0]?.[1], boom);

    // Message-only events (no Error object) fall back to filename:line.
    onError({ message: 'plain', filename: 'userscript.js', lineno: 9 } as never);
    assert.match(String(errors[1]?.[0]), /^\[MyTube\] uncaught error: plain$/);
    assert.equal(errors[1]?.[1], 'userscript.js:9');

    const onRejection = handlers.get('unhandledrejection');
    assert.ok(onRejection, 'bootstrap must register a rejection collector');
    const reason = new Error('later failure');
    onRejection({ reason } as never);
    assert.match(String(errors[2]?.[0]), /^\[MyTube\] unhandled rejection:$/);
    assert.equal(errors[2]?.[1], reason);

    // A window without addEventListener must not break bootstrap.
    const bareWin: Record<string, unknown> = { location: { hash: '#/', search: '' } };
    bareWin['top'] = bareWin;
    globals['window'] = bareWin;
    assert.doesNotThrow(() => bootstrapMods([], []));

    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});
