import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { installPlayerBarInfo } from '../../mods/features/player-bar-info.ts';
import { clearStoredStreamingFormats, recordStreamingFormats } from '../../mods/utils/streaming-formats.ts';

describe('installPlayerBarInfo guards', () => {
  test('installPlayerBarInfo no-ops safely when window or document is missing', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
    });

    delete globals['window'];
    assert.doesNotThrow(() => installPlayerBarInfo()());

    globals['window'] = {};
    delete globals['document'];
    assert.doesNotThrow(() => installPlayerBarInfo()());
  });
});

describe('installPlayerBarInfo Watch session lifecycle', () => {
  test('binds video and player-bar observer during Watch, skips hidden bar updates, and cleans up on exit', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];

    const winListeners = new Map<string, Set<() => void>>();
    const videoListeners = new Map<string, Set<(e?: Event) => void>>();
    const observerCbs: Array<() => void> = [];
    let disconnectedCount = 0;

    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };
    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      constructor(cb: () => void) {
        observerCbs.push(cb);
      }
      observe(): void {}
      disconnect(): void {
        disconnectedCount++;
      }
    };

    const elapsedEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:30 / 2:00',
      dataset: {} as Record<string, string>,
      childNodes: [] as Node[],
      parentElement: null,
      closest: () => null,
    };
    const durationEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [] as Node[],
      parentElement: null,
      closest: () => null,
    };
    let qualityLabel = '720p';
    const playerListeners = new Map<string, Set<() => void>>();
    const playerEl = {
      getPlaybackQualityLabel: () => qualityLabel,
      addEventListener: (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) return;
        let set = playerListeners.get(type);
        if (!set) {
          set = new Set();
          playerListeners.set(type, set);
        }
        set.add(fn);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };
    let barFocusable = 'false';
    const progressBar = {
      isConnected: true,
      getAttribute: (name: string) => (name === 'hybridnavfocusable' ? barFocusable : null),
      querySelectorAll: (selector: string) => {
        if (selector.includes('elapsedTime')) return [elapsedEl];
        if (selector.includes('duration')) return [durationEl];
        return [];
      },
    };
    const videoEl = {
      duration: 120,
      currentTime: 30,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      addEventListener: (type: string, fn: (e?: Event) => void, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) return;
        let set = videoListeners.get(type);
        if (!set) {
          set = new Set();
          videoListeners.set(type, set);
        }
        set.add(fn);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };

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
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: (selector: string) => {
        if (selector === 'video') return videoEl;
        if (selector === 'ytlr-progress-bar') return progressBar;
        if (selector === '.html5-video-player') return playerEl;
        return null;
      },
    };

    const uninstallPlayerBar = installPlayerBarInfo();
    try {
      assert.equal(videoListeners.get('timeupdate')?.size ?? 0, 0);

      fakeLocation.hash = '#/watch?v=remVid1';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.equal(videoListeners.get('timeupdate')?.size ?? 0, 1);

      // Player bar hidden via hybridnavfocusable or zylon-hidden -> timeupdate does not touch DOM.
      for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
      assert.equal(elapsedEl.textContent, '0:30 / 2:00');
      assert.equal(durationEl.textContent, '2:00');

      barFocusable = 'true';
      const classes = new Set(['zylon-hidden']);
      (progressBar as { classList?: { contains: (cls: string) => boolean } }).classList = {
        contains: (cls: string) => classes.has(cls),
      };
      for (const cb of [...observerCbs]) cb();
      assert.equal(elapsedEl.textContent, '0:30 / 2:00');

      // Player bar becomes visible -> observer refreshes data-tt-remaining + right-side quality • total time without mutating elapsed textContent.
      classes.delete('zylon-hidden');
      for (const cb of [...observerCbs]) cb();
      assert.equal(elapsedEl.textContent, '0:30 / 2:00');
      assert.equal(elapsedEl.dataset['ttRemaining'], '-1:30');
      assert.equal(durationEl.textContent, '720p • 2:00');

      // Non-1x rate and quality changes update right-side label dynamically, omitting speed again when reset to 1x.
      videoEl.playbackRate = 1.25;
      for (const fn of videoListeners.get('ratechange') ?? []) fn({ type: 'ratechange' } as Event);
      assert.equal(durationEl.textContent, '1.25x • 720p • 2:00');

      qualityLabel = '1080p60';
      for (const fn of playerListeners.get('onPlaybackQualityChange') ?? []) fn();
      assert.equal(durationEl.textContent, '1.25x • 1080p60 • 2:00');

      videoEl.playbackRate = 1;
      for (const fn of videoListeners.get('ratechange') ?? []) fn({ type: 'ratechange' } as Event);
      assert.equal(durationEl.textContent, '1080p60 • 2:00');

      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      assert.equal(videoListeners.get('timeupdate')?.size ?? 0, 0);
      assert.equal(playerListeners.get('onPlaybackQualityChange')?.size ?? 0, 0);
      assert.equal(disconnectedCount >= 1, true);
    } finally {
      uninstallPlayerBar();
      delete globals['window'];
      if (prevWindow !== undefined) globals['window'] = prevWindow;
      delete globals['document'];
      if (prevDocument !== undefined) globals['document'] = prevDocument;
      globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
    }
  });

  test('shows codecs from the recorded player-response formats when the player has no getVideoStats', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];

    t.after(() => clearStoredStreamingFormats());
    clearStoredStreamingFormats();

    const winListeners = new Map<string, Set<() => void>>();
    const observerCbs: Array<() => void> = [];

    globals['requestAnimationFrame'] = (cb: () => void) => {
      cb();
      return 1;
    };
    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      constructor(cb: () => void) {
        observerCbs.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    };

    const elapsedEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:30 / 2:00',
      dataset: {} as Record<string, string>,
      childNodes: [] as Node[],
      parentElement: null,
      closest: () => null,
    };
    const durationEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [] as Node[],
      parentElement: null,
      closest: () => null,
    };
    // Cobalt's player element: quality label yes, getVideoStats no.
    const playerEl = {
      getPlaybackQualityLabel: () => '720p',
      addEventListener: () => {},
    };
    let barFocusable = 'false';
    const progressBar = {
      isConnected: true,
      getAttribute: (name: string) => (name === 'hybridnavfocusable' ? barFocusable : null),
      classList: { contains: () => false },
      querySelectorAll: (selector: string) => {
        if (selector.includes('elapsedTime')) return [elapsedEl];
        if (selector.includes('duration')) return [durationEl];
        return [];
      },
    };
    const videoEl = {
      duration: 120,
      currentTime: 30,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      addEventListener: () => {},
    };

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
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: (selector: string) => {
        if (selector === 'video') return videoEl;
        if (selector === 'ytlr-progress-bar') return progressBar;
        if (selector === '.html5-video-player') return playerEl;
        return null;
      },
    };

    // The player response's formats were recorded for this video before playback.
    recordStreamingFormats('remVid1', [
      { mimeType: 'video/webm; codecs="vp09.00.51.08"', qualityLabel: '720p', height: 720 },
      { mimeType: 'audio/webm; codecs="opus"' },
    ]);

    const uninstallPlayerBar = installPlayerBarInfo();
    try {
      fakeLocation.hash = '#/watch?v=remVid1';
      for (const fn of winListeners.get('hashchange') ?? []) fn();

      barFocusable = 'true';
      for (const cb of [...observerCbs]) cb();
      assert.equal(durationEl.textContent, '720p • VP9 • Opus • 2:00');

      // A stale snapshot recorded for another video must not leak in.
      durationEl.textContent = '2:00';
      recordStreamingFormats('otherVid', [
        { mimeType: 'video/mp4; codecs="av01.0.12M.08"', qualityLabel: '720p', height: 720 },
      ]);
      for (const cb of [...observerCbs]) cb();
      assert.equal(durationEl.textContent, '720p • 2:00');

      // A throwing codec lookup must degrade to "no codecs" instead of breaking the render.
      durationEl.textContent = '2:00';
      Object.defineProperty(videoEl, 'videoHeight', {
        get: () => {
          throw new Error('videoHeight unavailable');
        },
      });
      recordStreamingFormats('remVid1', [{ mimeType: 'video/webm; codecs="vp09.00.51.08"', qualityLabel: '720p' }]);
      assert.doesNotThrow(() => {
        for (const cb of [...observerCbs]) cb();
      });
    } finally {
      uninstallPlayerBar();
      delete globals['window'];
      if (prevWindow !== undefined) globals['window'] = prevWindow;
      delete globals['document'];
      if (prevDocument !== undefined) globals['document'] = prevDocument;
      globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
    }
  });

  test('updates on D-pad scrub and hidden speed/quality changes, supports text nodes/markers/fallback/storyboard, and clears on livestreams', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];

    const winListeners = new Map<string, Set<() => void>>();
    const videoListeners = new Map<string, Set<(e?: Event) => void>>();
    const observerCbs: Array<() => void> = [];
    let pendingRaf: (() => void) | null = null;
    const flushRaf = () => {
      const cb = pendingRaf;
      pendingRaf = null;
      cb?.();
    };

    globals['requestAnimationFrame'] = (cb: () => void) => {
      pendingRaf = cb;
      return 1;
    };
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['MutationObserver'] = class {
      constructor(cb: () => void) {
        observerCbs.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    };

    const storyboardNode = {
      closest: (s: string) => (s === 'ytlr-storyboard' ? {} : null),
      querySelector: () => null,
      textContent: '9:99',
    };
    const textNode = { nodeType: 3, isConnected: true, nodeValue: '0:10' };
    const markerEl = { textContent: 'Chapter 1', dataset: {} as Record<string, string> };
    const elapsedEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:10',
      dataset: {} as Record<string, string>,
      childNodes: [{ nodeType: 1, childNodes: [textNode] }],
      closest: () => null,
      querySelector: (sel: string) => (sel === '[idomkey="marker-title"]' ? markerEl : null),
    };
    const durationEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [] as unknown[],
      closest: () => null,
    };
    const qualityLabel = '720p';
    let barVisible = true;
    let useFallbackTimeLabel = false;
    const fallbackLabelEl: {
      nodeType: number;
      isConnected: boolean;
      textContent: string;
      dataset: Record<string, string>;
      childNodes: unknown[];
      closest: () => null;
      querySelector: (sel: string) => unknown;
    } = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:20 / 2:00',
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      closest: () => null,
      querySelector: () => null,
    };

    const progressBar = {
      isConnected: true,
      getAttribute: (n: string) => (n === 'hybridnavfocusable' ? (barVisible ? 'true' : 'false') : null),
      classList: { contains: () => false },
      querySelectorAll: (sel: string) => {
        if (useFallbackTimeLabel) {
          if (sel.includes('[idomkey="time-label"]')) return [storyboardNode, fallbackLabelEl];
          return [];
        }
        if (sel.includes('elapsedTime')) return [storyboardNode, elapsedEl];
        if (sel.includes('duration')) return [storyboardNode, durationEl];
        return [];
      },
    };
    const videoEl = {
      duration: 120,
      currentTime: 10,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      addEventListener: (type: string, fn: (e?: Event) => void, opts?: { signal?: AbortSignal }) => {
        const set = videoListeners.get(type) ?? new Set();
        set.add(fn);
        videoListeners.set(type, set);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };
    const fakeLocation = { hash: '#/watch?v=pbAdv1', search: '' };
    globals['window'] = {
      location: fakeLocation,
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
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel === 'ytlr-progress-bar') return progressBar;
        if (sel === '.html5-video-player') return { getPlaybackQualityLabel: () => qualityLabel };
        return null;
      },
    };

    const uninstallPlayerBar = installPlayerBarInfo();
    t.after(() => {
      uninstallPlayerBar();
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
    });

    for (const fn of winListeners.get('hashchange') ?? []) fn();

    // Initial render writes remaining on marker-title (skipping storyboard element).
    assert.equal(markerEl.dataset['ttRemaining'], '-1:50');
    assert.equal(elapsedEl.dataset['ttRemaining'], undefined);

    // D-pad scrubbing changes elapsed text node while paused -> observer updates remaining time!
    textNode.nodeValue = '0:40';
    for (const cb of [...observerCbs]) cb();
    assert.equal(markerEl.dataset['ttRemaining'], '-1:20');

    // Speed change while bar is hidden sets pendingForceRender; re-opening bar while paused updates right-side label.
    barVisible = false;
    videoEl.playbackRate = 1.5;
    for (const fn of videoListeners.get('ratechange') ?? []) fn({ type: 'ratechange' } as Event);
    barVisible = true;
    for (const cb of [...observerCbs]) cb();
    assert.equal(durationEl.textContent, '1.5x • 720p • 2:00');

    // Coalesces multiple timeupdates in same second into one rAF and skips same-second duplicate render.
    videoEl.currentTime = 40.2;
    for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    videoEl.currentTime = 40.8;
    for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    flushRaf();

    // Transition to livestream clears data-tt-remaining from both elapsed and marker,
    // and clearing marker text moves remaining attribute from marker to elapsed.
    markerEl.textContent = '';
    textNode.nodeValue = '0:30';
    videoEl.duration = 120;
    videoEl.currentTime = 30;
    for (const cb of [...observerCbs]) cb();
    assert.equal(markerEl.dataset['ttRemaining'], undefined);
    assert.equal(elapsedEl.dataset['ttRemaining'], '-1:30');

    videoEl.duration = Number.POSITIVE_INFINITY;
    for (const fn of videoListeners.get('durationchange') ?? []) fn({ type: 'durationchange' } as Event);
    flushRaf();
    assert.equal(markerEl.dataset['ttRemaining'], undefined);
    assert.equal(elapsedEl.dataset['ttRemaining'], undefined);

    // Combined time-label without child span/duration (`fallbackDur: false`): sets `data-tt-remaining`.
    fakeLocation.hash = '#/watch?v=pbFallback2';
    videoEl.duration = 120;
    videoEl.currentTime = 20;
    useFallbackTimeLabel = true;
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(fallbackLabelEl.dataset['ttRemaining'], '-1:40');

    // Time-label with duration child containing a clock text node (`fallbackDur: true`, `isText: true`): updates nodeValue.
    const durChildTextNode = { nodeType: 3, isConnected: true, nodeValue: '2:00' };
    const durChildEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [durChildTextNode] as unknown[],
      closest: () => null,
    };
    fallbackLabelEl.querySelector = (sel: string) => (sel.includes('duration') ? durChildEl : null);
    fakeLocation.hash = '#/watch?v=pbFallbackDurOnly';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(durChildTextNode.nodeValue, '2:00 • -1:40');

    // Time-label with elapsed span and no dataset covers non-text clock target + dataset guard + null duration target.
    const spanNoDataset = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:20',
      childNodes: [] as unknown[],
      closest: () => null,
    };
    fallbackLabelEl.querySelector = (sel: string) => (sel.includes('elapsedTime') ? spanNoDataset : null);
    fakeLocation.hash = '#/watch?v=pbFallbackSpanOnly';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(spanNoDataset.textContent, '0:20');

    // No valid clock labels in time-label returns null elapsed target gracefully.
    fallbackLabelEl.querySelector = () => null;
    fallbackLabelEl.textContent = 'no clock here';
    fakeLocation.hash = '#/watch?v=pbNoElapsed';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(fallbackLabelEl.textContent, 'no clock here');
  });

  test('[L5] scheduleRender falls back to timer when requestAnimationFrame is unavailable', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];

    const winListeners = new Map<string, Set<() => void>>();
    const videoListeners = new Map<string, Set<(e?: Event) => void>>();
    const fakeLocation = { hash: '#/watch?v=noRafVid', search: '' };

    delete globals['requestAnimationFrame'];
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };

    const elapsedEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '0:10',
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      closest: () => null,
      querySelector: () => null,
    };
    const durationEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [] as unknown[],
      closest: () => null,
    };
    const progressBar = {
      isConnected: true,
      getAttribute: (n: string) => (n === 'hybridnavfocusable' ? 'true' : null),
      classList: { contains: () => false },
      querySelectorAll: (sel: string) => {
        if (sel.includes('elapsedTime')) return [elapsedEl];
        if (sel.includes('duration')) return [durationEl];
        return [];
      },
    };
    const videoEl = {
      duration: 120,
      currentTime: 10,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      addEventListener: (type: string, fn: (e?: Event) => void, opts?: { signal?: AbortSignal }) => {
        const set = videoListeners.get(type) ?? new Set();
        set.add(fn);
        videoListeners.set(type, set);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };

    globals['window'] = {
      location: fakeLocation,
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
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel === 'ytlr-progress-bar') return progressBar;
        return null;
      },
    };

    const uninstallPlayerBar = installPlayerBarInfo();
    t.after(() => {
      uninstallPlayerBar();
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
    });

    videoEl.currentTime = 30;
    elapsedEl.textContent = '0:30';
    assert.doesNotThrow(() => {
      for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(elapsedEl.dataset['ttRemaining'], '-1:30');
  });

  test('covers time-label fallbacks, text-node/duration edges, rAF aborts, video swap, and late player quality events', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    const prevMutationObserver = globals['MutationObserver'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];

    const winListeners = new Map<string, Set<() => void>>();
    const observers: Array<{ target: unknown; cb: (m: unknown[]) => void }> = [];
    const rafQueue: Array<() => void> = [];
    const fakeLocation = { hash: '#/watch?v=edgeVid1', search: '' };
    const videoListeners = new Map<string, Set<(e?: Event) => void>>();
    const playerListeners = new Map<string, Set<(e?: Event) => void>>();

    let currentVideo: Record<string, unknown> | null = null;
    let currentPlayer: Record<string, unknown> | null = null;
    let barVisible = true;
    let currentBar: Record<string, unknown> | null = null;

    const makeBarEl = () => ({
      isConnected: true,
      getAttribute: (n: string) => (n === 'hybridnavfocusable' ? String(barVisible) : null),
      classList: { contains: () => false },
    });

    const elapsedDirectBad = { nodeType: 1, textContent: '', closest: () => null };
    const spanPositionText = { nodeType: 3, nodeValue: '' as string | null, isConnected: true };
    const spanPositionEl = {
      nodeType: 1,
      isConnected: true,
      textContent: '',
      dataset: {} as Record<string, string>,
      childNodes: [{ nodeType: 3, nodeValue: null }, { nodeType: 1, childNodes: undefined }, spanPositionText],
      closest: () => null,
      querySelector: () => null,
    };
    const fallbackLabelDurOnly = {
      nodeType: 1,
      isConnected: true,
      textContent: '',
      dataset: {} as Record<string, string>,
      childNodes: [] as unknown[],
      closest: () => null,
      querySelector: () => null,
    };
    const durBad = { nodeType: 1, textContent: '', closest: () => null };
    const durTextNode = { nodeType: 3, nodeValue: '2:00', isConnected: true };
    const durGood = {
      nodeType: 1,
      isConnected: true,
      textContent: '2:00',
      childNodes: [durTextNode],
      closest: () => null,
    };

    let mode: 'position-span' | 'dur-fallback' | 'bare-label' | 'disconnected' = 'position-span';
    let labelText = '';
    const timeLabelNode = {
      isConnected: true,
      closest: () => null,
      querySelector: (sel: string) => {
        if (mode === 'position-span' && sel.includes('position')) return spanPositionEl;
        if (mode === 'dur-fallback' && sel.includes('duration')) return fallbackLabelDurOnly;
        return null;
      },
      get textContent() {
        return labelText;
      },
      set textContent(v: string) {
        labelText = v;
      },
      childNodes: [] as unknown[],
    };

    currentBar = {
      ...makeBarEl(),
      querySelectorAll: (sel: string) => {
        if (sel === '[idomkey="elapsedTime"]') return [elapsedDirectBad];
        if (sel === '[idomkey="time-label"]') return mode === 'bare-label' ? [timeLabelNode] : [timeLabelNode];
        if (sel === '[idomkey="duration"]') return mode === 'dur-fallback' ? [durBad] : [durBad, durGood];
        return [];
      },
    };

    const makeVideo = (duration = 120) => ({
      duration,
      currentTime: 20,
      playbackRate: 1,
      videoWidth: 0,
      videoHeight: 0,
      isConnected: true,
      addEventListener: (type: string, fn: (e?: Event) => void, opts?: { signal?: AbortSignal }) => {
        const set = videoListeners.get(type) ?? new Set();
        set.add(fn);
        videoListeners.set(type, set);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    });
    const video1 = makeVideo(0);
    const video2 = makeVideo(120);

    currentPlayer = {
      addEventListener: (type: string, fn: (e?: Event) => void) => {
        const set = playerListeners.get(type) ?? new Set();
        set.add(fn);
        playerListeners.set(type, set);
      },
    };

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      private readonly cb: (m: unknown[]) => void;
      constructor(cb: (m: unknown[]) => void) {
        this.cb = cb;
      }
      observe(target: unknown): void {
        observers.push({ target, cb: this.cb });
      }
      disconnect(): void {}
    };
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globals['window'] = {
      location: fakeLocation,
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
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: (sel: string) => {
        if (sel === 'video') return currentVideo;
        if (sel === 'ytlr-progress-bar') return currentBar;
        if (sel === '.html5-video-player') return currentPlayer;
        return null;
      },
    };

    const uninstall = installPlayerBarInfo();
    t.after(() => {
      uninstall();
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
    });

    // 1. Mount Watch before video exists: observePlayerBar sees !video and exits cleanly (line 454), plus non-clock fallbacks.
    const barObs = observers.find((o) => o.target === currentBar);
    assert.ok(barObs);
    currentBar['querySelectorAll'] = (sel: string) => {
      if (sel === '[idomkey="elapsedTime"]') return [elapsedDirectBad];
      if (sel === '[idomkey="time-label"]') return [timeLabelNode];
      return [];
    };
    currentVideo = video1;
    barObs.cb([]);
    mode = 'dur-fallback';
    fallbackLabelDurOnly.textContent = '';
    barObs.cb([]);
    mode = 'position-span';
    currentBar['querySelectorAll'] = (sel: string) => {
      if (sel === '[idomkey="elapsedTime"]') return [elapsedDirectBad];
      if (sel === '[idomkey="time-label"]') return [timeLabelNode];
      if (sel === '[idomkey="duration"]') return [durBad, durGood];
      return [];
    };

    // 2. Mount video1 (duration = 0) with position span + durGood ('2:00' -> durOverride 120) and empty quality.
    spanPositionEl.textContent = '0:20';
    spanPositionText.nodeValue = '0:20';
    barObs.cb([]);

    // Same-second timeupdate queues rAF then skips flush when sec === lastAppliedSec (line 437).
    for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    while (rafQueue.length) rafQueue.shift()?.();

    // Queue rAF then hide bar before flush runs (line 435); also scheduleRender while bar hidden (line 426).
    video1.currentTime = 21;
    for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    barVisible = false;
    while (rafQueue.length) rafQueue.shift()?.();
    for (const fn of videoListeners.get('timeupdate') ?? []) fn({ type: 'timeupdate' } as Event);
    barVisible = true;

    // Video removed from DOM: resolveLiveVideo keeps boundVideo when isConnected !== false, drops when false (line 326).
    currentVideo = null;
    video1.isConnected = true;
    barObs.cb([]);
    video1.isConnected = false;
    barObs.cb([]);

    // Swap to video2 with new video element (aborts videoAbort line 312), plus text/element empty fallback in readTarget.
    currentVideo = video2;
    for (const obs of observers) obs.cb([]);
    spanPositionText.nodeValue = null;
    durTextNode.nodeValue = '';
    video2.duration = 0;
    mode = 'dur-fallback';
    for (const obs of observers) obs.cb([]);

    // Switch session 2: dur-fallback combined label with video.duration=120 covers fallbackDur desiredElapsed check (line 458).
    fakeLocation.hash = '#/watch?v=edgeVid2';
    mode = 'dur-fallback';
    currentPlayer = null;
    fallbackLabelDurOnly.textContent = '0:20 / 2:00';
    video2.duration = 120;
    currentBar['querySelectorAll'] = (sel: string) => {
      if (sel === '[idomkey="elapsedTime"]') return [];
      if (sel === '[idomkey="time-label"]') return [timeLabelNode];
      if (sel === '[idomkey="duration"]') return [];
      return [];
    };
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    const barObs2 = observers.at(-1);
    assert.ok(barObs2);
    barObs2.cb([]);
    fallbackLabelDurOnly.textContent = '0:20 • -1:40 / 2:00';
    barObs2.cb([]);

    // Switch session 3: bare TIME_LABEL fallback, empty textContent readTarget, queued rAF aborted mid-flight, and late player listener.
    fakeLocation.hash = '#/watch?v=edgeVid3';
    mode = 'bare-label';
    labelText = '0:25';
    timeLabelNode.childNodes = [];
    currentBar['querySelectorAll'] = (sel: string) => {
      if (sel === '[idomkey="elapsedTime"]') return [elapsedDirectBad];
      if (sel === '[idomkey="time-label"]') return [timeLabelNode];
      if (sel === '[idomkey="duration"]') return [durBad];
      return [];
    };
    currentPlayer = {
      addEventListener: (type: string, fn: (e?: Event) => void) => {
        const set = playerListeners.get(type) ?? new Set();
        set.add(fn);
        playerListeners.set(type, set);
      },
    };
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    observers.at(-1)?.cb([]);
    labelText = '';
    video2.duration = 0;
    observers.at(-1)?.cb([]);
    while (rafQueue.length) rafQueue.shift()?.();
    for (const fn of videoListeners.get('seeked') ?? []) fn({ type: 'seeked' } as Event);
    assert.ok(rafQueue.length >= 1);
    fakeLocation.hash = '#/';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    while (rafQueue.length) rafQueue.shift()?.();
    for (const fn of playerListeners.get('onPlaybackQualityChange') ?? []) fn();
  });
});
