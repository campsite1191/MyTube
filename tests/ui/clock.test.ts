import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { NOOP } from '../../mods/core/lifecycle.ts';
import { computeEndTimeLabel, formatClockTime, getNextClockDelayMs, initClock } from '../../mods/ui/clock.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('clock helpers', () => {
  test('formatClockTime formats 24h HH:MM', () => {
    const date = new Date(2026, 0, 1, 14, 5, 9);
    assert.equal(formatClockTime(date), '14:05');

    const midnight = new Date(2026, 0, 1, 0, 7, 0);
    assert.equal(formatClockTime(midnight), '00:07');
  });

  test('computeEndTimeLabel projects end time consistently with formatClockTime and suppresses live streams', () => {
    const now = new Date(2026, 0, 1, 10, 0, 0);
    assert.equal(computeEndTimeLabel(now, 120, 0, 1), '\u2192 10:02');
    assert.equal(computeEndTimeLabel(now, 120, 0, 2), '\u2192 10:01');
    assert.equal(computeEndTimeLabel(now, 90, 0, 1), '\u2192 10:01');
    assert.equal(computeEndTimeLabel(now, 120, 0, 0), '\u2192 10:02');
    assert.equal(computeEndTimeLabel(now, 7200, 7190, 1, true), '');
    assert.equal(computeEndTimeLabel(now, Number.POSITIVE_INFINITY, 0, 1), '');
  });

  test('getNextClockDelayMs aligns to next minute boundary', () => {
    const midMinute = new Date(2026, 0, 1, 10, 0, 15, 250);
    assert.equal(getNextClockDelayMs(midMinute), 44_750);
  });

  test('initClock installs a native-font clock a size above the TV text, white and heavier, and hides end-time on MSE live streams', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'location', 'CSSStyleSheet']);

    const adopted: Array<{ cssText: string }> = [];
    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };

    interface MockClockEl {
      id: string;
      className: string;
      textContent: string;
      isConnected: boolean;
      style: { display: string };
      children: MockClockEl[];
      appendChild: (child: MockClockEl) => MockClockEl;
    }
    const windowListeners = new Map<string, Set<() => void>>();
    const makeEl = (): MockClockEl => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [],
      appendChild(child: MockClockEl): MockClockEl {
        this.children.push(child);
        return child;
      },
    });
    const fakeBody = makeEl();
    let isLiveStream = false;
    const fakePlayer = {
      getVideoData: () => ({ isLive: isLiveStream }),
    };
    const fakeVideo = {
      duration: 120,
      currentTime: 0,
      playbackRate: 1,
      ended: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const fakeLocation = { hash: '#/', search: '' };
    globals['location'] = fakeLocation;
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    const createdElements: MockClockEl[] = [];
    const fakeDoc = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: true,
      adoptedStyleSheets: adopted,
      getElementById: (id: string) => createdElements.find((el) => el.id === id) ?? null,
      createElement: () => {
        const el = makeEl();
        createdElements.push(el);
        return el;
      },
      querySelector: (selector: string) => {
        if (selector === 'video') return fakeVideo;
        if (selector === '.html5-video-player') return fakePlayer;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['document'] = fakeDoc;

    const uninstallClock = initClock();

    const css = fakeDoc.adoptedStyleSheets.map((s) => s.cssText).join('\n');
    assert.match(css, /color:\s*#fff/);
    assert.match(css, /font-family:\s*inherit/);
    // The clock is YouTube TV's own line height (1.375) and a heavier weight,
    // drawn a size above YouTube's 1rem text from one scale factor: the
    // end-time line and the shadow follow it, so the block keeps its
    // proportions.
    assert.match(css, /--tt-clock-scale:\s*1\.125/);
    assert.match(css, /\.tt-clock-inner\s*\{[^}]*font-size:\s*calc\(1rem \* var\(--tt-clock-scale\)\)/);
    assert.match(css, /\.tt-clock-inner\s*\{[^}]*font-weight:\s*500/);
    assert.match(css, /\.tt-clock-inner\s*\{[^}]*line-height:\s*1\.375/);
    assert.match(css, /\.tt-clock-inner\s*\{[^}]*text-shadow:\s*0\s+0\.0625em\s+0\.25em/);
    assert.match(css, /\.tt-clock-end\s*\{[^}]*font-size:\s*calc\(0\.875rem \* var\(--tt-clock-scale\)\)/);
    assert.match(css, /\.tt-clock-end\s*\{[^}]*line-height:\s*calc\(1\.25rem \* var\(--tt-clock-scale\)\)/);
    assert.match(css, /\.tt-clock-end\s*\{[^}]*font-weight:\s*500/);
    assert.match(css, /\.tt-clock-end\s*\{[^}]*font-variant-emoji:\s*text/);
    assert.match(css, /\.tt-clock-end\s*\{[^}]*white-space:\s*nowrap/);
    assert.doesNotMatch(css, /'YTSans'/);
    assert.doesNotMatch(css, /\.tt-clock-end\s*\{[^}]*(?:color|opacity)\s*:/);
    assert.doesNotMatch(css, /#aaaaaa/i);

    const endEl = fakeBody.children[0]?.children[0]?.children[1];
    assert.equal(endEl?.textContent, '');

    fakeLocation.hash = '#/watch?v=clockTestVid';
    for (const cb of windowListeners.get('hashchange') ?? []) cb();
    assert.ok(endEl?.textContent.startsWith('\u2192 '), `Expected → HH:MM, got ${endEl?.textContent}`);

    isLiveStream = true;
    fakeLocation.hash = '#/watch?v=liveStreamVid';
    for (const cb of windowListeners.get('hashchange') ?? []) cb();
    assert.equal(endEl?.textContent, '');

    fakeLocation.hash = '#/';
    for (const cb of windowListeners.get('hashchange') ?? []) cb();
    assert.equal(endEl?.textContent, '');
    uninstallClock();
  });

  test('initClock schedules minute-boundary ticks when visible, pauses when hidden, and stops when disconnected', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'location', 'CSSStyleSheet', 'setTimeout', 'clearTimeout'], () => {
      uninstall();
    });

    const scheduled: Array<{ id: number; delay: number; cb: () => void }> = [];
    const cleared: number[] = [];
    let nextId = 1;
    globals['setTimeout'] = ((cb: () => void, delay: number) => {
      const id = nextId++;
      scheduled.push({ id, delay, cb });
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = ((id: number) => {
      cleared.push(id);
    }) as unknown as typeof clearTimeout;
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };

    const docListeners = new Map<string, Set<() => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal }>();
    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [] as unknown[],
      appendChild(c: unknown) {
        this.children.push(c);
        return c;
      },
      remove() {
        this.isConnected = false;
      },
    });
    const fakeBody = makeEl();
    let clockNode: ReturnType<typeof makeEl> | null = null;
    const fakeDoc: {
      body: ReturnType<typeof makeEl> | null;
      documentElement: ReturnType<typeof makeEl> | null;
      hidden: boolean;
      adoptedStyleSheets: unknown[];
      getElementById: () => unknown;
      createElement: () => ReturnType<typeof makeEl>;
      addEventListener: (type: string, fn: () => void, options?: { signal?: AbortSignal }) => void;
      removeEventListener: (type: string, fn: () => void) => void;
    } = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: false,
      adoptedStyleSheets: [],
      getElementById: () => null,
      createElement: () => {
        const el = makeEl();
        if (!clockNode) clockNode = el;
        return el;
      },
      addEventListener: (type: string, fn: () => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        // Honor the install AbortSignal the way a real document does, so the
        // test proves the visibilitychange listener is signal-owned, not
        // removeEventListener-owned.
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    globals['location'] = { hash: '#/', search: '' };
    globals['window'] = {
      location: globals['location'],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['document'] = fakeDoc;

    let uninstall = () => {};

    uninstall = initClock();
    assert.equal(scheduled.length, 1);

    // Executing scheduled tick clears prior tick abort and schedules the next minute boundary.
    scheduled[0]?.cb();
    assert.equal(scheduled.length, 2);

    // Going hidden aborts pending tick without scheduling a new one; becoming visible resumes ticks.
    fakeDoc.hidden = true;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    const secondTickId = scheduled[1]?.id;
    assert.ok(secondTickId !== undefined && cleared.includes(secondTickId));
    assert.equal(scheduled.length, 2);

    fakeDoc.hidden = false;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    assert.equal(scheduled.length, 3);

    // Disconnected clock stops scheduling cleanly.
    const activeClock = clockNode as ReturnType<typeof makeEl> | null;
    assert.ok(activeClock);
    activeClock.isConnected = false;
    scheduled[2]?.cb();
    assert.equal(scheduled.length, 3);
    uninstall();

    // The visibilitychange listener is owned by the install AbortSignal:
    // uninstall aborts it, which removes the listener — no bare
    // removeEventListener pair owns it anymore.
    assert.equal(docListenerOptions.get('visibilitychange')?.signal?.aborted, true);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);

    // Early guards: missing root returns NOOP, existing #custom-clock returns NOOP, and documentElement fallback mounts when body is null.
    const docElem = makeEl();
    fakeDoc.body = null;
    fakeDoc.documentElement = null;
    assert.equal(initClock(), NOOP);

    fakeDoc.documentElement = docElem;
    const stopElemClock = initClock();
    assert.equal(docElem.children.length, 1);
    fakeDoc.getElementById = () => docElem.children[0] ?? null;
    assert.equal(initClock(), NOOP);
    stopElemClock();
  });

  test('initClock uninstall runs teardowns in reverse order and removes the clock exactly once', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'location', 'CSSStyleSheet', 'setTimeout', 'clearTimeout'], () => {
      cleanup();
    });

    const order: string[] = [];
    const scheduled: Array<{ id: number; delay: number; cb: () => void }> = [];
    const cleared: number[] = [];
    let nextId = 1;
    let tickId = -1;
    let removeCount = 0;
    globals['setTimeout'] = ((cb: () => void, delay: number) => {
      const id = nextId++;
      scheduled.push({ id, delay, cb });
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = ((id: number) => {
      cleared.push(id);
      if (id === tickId) order.push('tick');
    }) as unknown as typeof clearTimeout;
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };

    const docListeners = new Map<string, Set<() => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal }>();
    const winListeners = new Map<string, Set<() => void>>();
    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [] as unknown[],
      appendChild(c: unknown) {
        this.children.push(c);
        return c;
      },
      remove() {
        removeCount++;
        order.push('remove');
        this.isConnected = false;
      },
    });
    const fakeBody = makeEl();
    let clockNode: ReturnType<typeof makeEl> | null = null;
    const fakeDoc = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: false,
      adoptedStyleSheets: [] as unknown[],
      getElementById: () => null,
      createElement: () => {
        const el = makeEl();
        if (!clockNode) clockNode = el;
        return el;
      },
      addEventListener: (type: string, fn: () => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    globals['location'] = { hash: '#/', search: '' };
    globals['window'] = {
      location: globals['location'],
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
    globals['document'] = fakeDoc;

    let cleanup: () => void = () => {};

    cleanup = initClock();
    assert.ok(clockNode);
    assert.equal(scheduled.length, 1);
    tickId = scheduled[0]?.id ?? -1;
    const installSignal = docListenerOptions.get('visibilitychange')?.signal;
    assert.ok(installSignal instanceof AbortSignal);
    installSignal?.addEventListener('abort', () => order.push('visibility'), { once: true });

    cleanup();
    // Uninstall clears the pending tick and drops the visibilitychange
    // listener (via the install signal) before leaving the Watch session and
    // removing the clock element — the DisposableStack's LIFO order.
    assert.deepEqual(order, ['tick', 'visibility', 'nav:hashchange', 'nav:popstate', 'remove']);
    assert.equal(removeCount, 1);
    assert.equal(installSignal?.aborted, true);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
    assert.equal(cleared.includes(tickId), true);

    // A second uninstall is a no-op: dispose() is idempotent, so the clock
    // element is not removed twice and no teardown runs twice.
    assert.doesNotThrow(() => cleanup());
    assert.deepEqual(order, ['tick', 'visibility', 'nav:hashchange', 'nav:popstate', 'remove']);
    assert.equal(removeCount, 1);
    cleanup = () => {};
  });

  test('initClock uninstall still removes the clock when leaving the Watch session throws', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'location', 'CSSStyleSheet', 'setTimeout', 'clearTimeout'], () => {
      cleanup();
    });

    const scheduled: Array<{ id: number; delay: number; cb: () => void }> = [];
    const cleared: number[] = [];
    let nextId = 1;
    let tickId = -1;
    let removeCount = 0;
    let throwOnce = true;
    globals['setTimeout'] = ((cb: () => void, delay: number) => {
      const id = nextId++;
      scheduled.push({ id, delay, cb });
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = ((id: number) => {
      cleared.push(id);
    }) as unknown as typeof clearTimeout;
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };

    const docListeners = new Map<string, Set<() => void>>();
    const docListenerOptions = new Map<string, { signal?: AbortSignal }>();
    const winListeners = new Map<string, Set<() => void>>();
    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [] as unknown[],
      appendChild(c: unknown) {
        this.children.push(c);
        return c;
      },
      remove() {
        removeCount++;
        this.isConnected = false;
      },
    });
    const fakeBody = makeEl();
    let clockNode: ReturnType<typeof makeEl> | null = null;
    const fakeDoc = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: false,
      adoptedStyleSheets: [] as unknown[],
      getElementById: () => null,
      createElement: () => {
        const el = makeEl();
        if (!clockNode) clockNode = el;
        return el;
      },
      addEventListener: (type: string, fn: () => void, options?: { signal?: AbortSignal }) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
        docListenerOptions.set(type, options ?? {});
        options?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    globals['location'] = { hash: '#/', search: '' };
    globals['window'] = {
      location: globals['location'],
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
    globals['document'] = fakeDoc;

    let cleanup: () => void = () => {};

    cleanup = initClock();
    assert.ok(clockNode);
    const disconnectedClock = clockNode as ReturnType<typeof makeEl> | null;
    assert.equal(scheduled.length, 1);
    tickId = scheduled[0]?.id ?? -1;
    const installSignal = docListenerOptions.get('visibilitychange')?.signal;
    assert.ok(installSignal instanceof AbortSignal);

    // Leaving the Watch session throws mid-restore; the old sequential
    // cleanup aborted the chain there, leaving the clock mounted and the
    // install flag set so no fresh clock could install. The stack runs every
    // teardown.
    assert.throws(() => cleanup(), /removeEventListener boom/);
    assert.equal(cleared.includes(tickId), true);
    assert.equal(installSignal?.aborted, true);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
    assert.equal(removeCount, 1);
    assert.equal(disconnectedClock?.isConnected, false);

    // The install flag was still reset, so a fresh clock installs, and its
    // own uninstall restores the router cleanly now that the fake no longer
    // throws.
    const reinstall = initClock();
    assert.notEqual(reinstall, NOOP);
    cleanup = reinstall;
    cleanup();
    cleanup = () => {};
    assert.equal(winListeners.get('hashchange')?.size, 0);
    assert.equal(winListeners.get('popstate')?.size, 0);
  });
  test('initClock retries a missing duration every second, then projects the end once the video publishes it', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const scheduled: Array<{ delay: number; cb: () => void }> = [];
    let stopClock = () => {};
    preserveGlobals(t, ['window', 'document', 'location', 'CSSStyleSheet', 'setTimeout', 'clearTimeout'], () => {
      stopClock();
    });

    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['setTimeout'] = ((cb: () => void, delay: number) => {
      scheduled.push({ delay, cb });
      return scheduled.length;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = () => {};

    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [] as unknown[],
      appendChild(child: unknown) {
        this.children.push(child);
        return child;
      },
      remove() {
        this.isConnected = false;
      },
    });
    const created: Array<ReturnType<typeof makeEl>> = [];
    const fakeBody = makeEl();
    let video: { duration: number; currentTime: number; playbackRate: number; ended: boolean } | null = null;
    const location = { hash: '#/', search: '' };
    const windowListeners = new Map<string, Set<() => void>>();
    globals['location'] = location;
    globals['window'] = {
      location,
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    globals['document'] = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: false,
      adoptedStyleSheets: [],
      getElementById: () => null,
      createElement: () => {
        const el = makeEl();
        created.push(el);
        return el;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: (selector: string) => (selector === 'video' ? video : null),
    };

    stopClock = initClock();
    const endEl = created[0]?.children[0] as ReturnType<typeof makeEl> | undefined;
    const endLine = (endEl?.children as ReturnType<typeof makeEl>[] | undefined)?.[1];

    // A Watch session opens while the player is still buffering: no <video> yet,
    // so the end line is hidden and the next read is a one-second retry, not the
    // minute boundary that would leave it blank for up to a minute.
    location.hash = '#/watch?v=buffering';
    for (const cb of windowListeners.get('hashchange') ?? []) cb();
    assert.equal(endLine?.textContent, '');
    assert.equal(scheduled.at(-1)?.delay, 1000);

    // The duration arrives: the next read projects the end and stops retrying.
    video = { duration: 600, currentTime: 0, playbackRate: 1, ended: false };
    scheduled.at(-1)?.cb();
    assert.ok(endLine?.textContent.startsWith('\u2192 '), `Expected → HH:MM, got ${endLine?.textContent}`);
    stopClock();
  });

  test('initClock hides the end line when the video element is removed and re-renders when one re-enters', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const scheduled: Array<{ id: number; delay: number; cb: () => void }> = [];
    let nextId = 1;
    let stopClock = () => {};
    preserveGlobals(
      t,
      ['window', 'document', 'location', 'CSSStyleSheet', 'setTimeout', 'clearTimeout', 'MutationObserver'],
      () => {
        stopClock();
      }
    );
    globals['setTimeout'] = ((cb: () => void, delay: number) => {
      const id = nextId++;
      scheduled.push({ id, delay, cb });
      return id;
    }) as unknown as typeof setTimeout;
    globals['clearTimeout'] = (() => {}) as unknown as typeof clearTimeout;
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };

    const domObservers: MutationCallback[] = [];
    globals['MutationObserver'] = class {
      private readonly cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.cb = cb;
        domObservers.push(cb);
      }
      observe(): void {}
      disconnect(): void {
        const idx = domObservers.indexOf(this.cb);
        if (idx >= 0) domObservers.splice(idx, 1);
      }
    };
    const fireDomMutation = (mutations: unknown): void => {
      for (const cb of [...domObservers]) cb(mutations as MutationRecord[], this as unknown as MutationObserver);
    };

    const makeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: { display: '' },
      children: [] as unknown[],
      appendChild(c: unknown) {
        this.children.push(c);
        return c;
      },
      remove() {
        this.isConnected = false;
      },
    });
    type FakeEl = ReturnType<typeof makeEl>;
    const created: FakeEl[] = [];
    const fakeBody = makeEl();
    const fakeVideo = {
      duration: 120,
      currentTime: 0,
      playbackRate: 1,
      ended: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    let currentVideo: typeof fakeVideo | null = fakeVideo;
    const fakePlayer = { getVideoData: () => ({ isLive: false }) };
    const location = { hash: '#/', search: '' };
    const windowListeners = new Map<string, Set<() => void>>();
    globals['location'] = location;
    globals['window'] = {
      location,
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    globals['document'] = {
      body: fakeBody,
      documentElement: fakeBody,
      hidden: false,
      adoptedStyleSheets: [],
      getElementById: (id: string) => created.find((el) => el.id === id) ?? null,
      createElement: () => {
        const el = makeEl();
        created.push(el);
        return el;
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return currentVideo;
        if (sel === '.html5-video-player') return fakePlayer;
        return null;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    stopClock = initClock();
    const innerEl = created[0]?.children[0] as FakeEl | undefined;
    const endEl = innerEl?.children[1] as FakeEl | undefined;
    assert.ok(endEl);

    location.hash = '#/watch?v=clockRemoval';
    for (const cb of windowListeners.get('hashchange') ?? []) cb();
    assert.ok(endEl?.textContent.startsWith('\u2192 '), `Expected → HH:MM, got ${endEl?.textContent}`);

    // Mutations that do not involve a <video> must not re-render.
    const scheduledBefore = scheduled.length;
    fireDomMutation([{ addedNodes: [{ nodeName: '#text' }], removedNodes: [] }]);
    assert.equal(scheduled.length, scheduledBefore);

    // The only <video> leaves the DOM: no media event fires, so the DOM
    // observer is what hides the stale end line.
    currentVideo = null;
    fireDomMutation([{ addedNodes: [], removedNodes: [{ nodeName: 'VIDEO' }] }]);
    assert.equal(endEl?.textContent, '');
    assert.equal(endEl?.style.display, 'none');

    // A new <video> arriving inside a subtree container re-renders it back.
    currentVideo = fakeVideo;
    fireDomMutation([
      {
        addedNodes: [{ nodeName: 'DIV', querySelector: (sel: string) => (sel === 'video' ? fakeVideo : null) }],
        removedNodes: [],
      },
    ]);
    assert.ok(endEl?.textContent.startsWith('\u2192 '), `Expected → HH:MM again, got ${endEl?.textContent}`);
    stopClock();
  });
});
