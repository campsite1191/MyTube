import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { extractWatchVideoId } from '../../mods/core/lifecycle.ts';
import type { SponsorBlockSegment } from '../../mods/features/sponsorblock.ts';
import {
  BAR_TYPES,
  computeSegmentBarGeometry,
  computeSha256HexPrefix,
  fetchSponsorBlockSegments,
  getActiveSponsorBlockSegments,
  installSponsorBlock,
  onSponsorBlockSegmentsReady,
} from '../../mods/features/sponsorblock.ts';
// fast-check lives in mods/node_modules (no node_modules at the repo root),
// so tests reach it by relative path instead of a bare specifier.
import fc from '../../mods/node_modules/fast-check/lib/fast-check.js';
import { transformPlayerOverlays, transformTransportControls } from '../../mods/transforms/player-overlays.ts';

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

describe('computeSha256HexPrefix', () => {
  test('computes native WebCrypto SHA-256 hex prefixes for SponsorBlock API lookup', async () => {
    const prefix = await computeSha256HexPrefix('dQw4w9WgXcQ', 4);
    assert.equal(prefix.length, 4);
    assert.match(prefix, /^[0-9a-f]{4}$/);

    const longer = await computeSha256HexPrefix('dQw4w9WgXcQ', 8);
    assert.equal(longer.slice(0, 4), prefix);
  });
});

describe('extractWatchVideoId', () => {
  test('extracts v parameter from YouTube TV hash routes', () => {
    assert.equal(extractWatchVideoId('#/watch?v=abc123XYZ'), 'abc123XYZ');
    assert.equal(extractWatchVideoId('#/watch?list=PL1&v=vid_99&t=12'), 'vid_99');
    assert.equal(extractWatchVideoId('/watch?v=directId'), 'directId');
    assert.equal(extractWatchVideoId('#/'), null);
    assert.equal(extractWatchVideoId('#/browse?c=FEtopics'), null);
    assert.equal(extractWatchVideoId(''), null);
  });
});

describe('computeSegmentBarGeometry', () => {
  test('calculates bar percentages and official poi_highlight marker color and width', () => {
    const sponsor: SponsorBlockSegment = { UUID: 's', category: 'sponsor', segment: [30, 60] };
    assert.deepEqual(computeSegmentBarGeometry(sponsor, 120), {
      leftPercent: 25,
      widthPercent: 25,
      color: BAR_TYPES['sponsor']?.color ?? '#00d400',
      opacity: '0.7',
    });

    const highlight: SponsorBlockSegment = {
      UUID: 'h',
      category: 'poi_highlight',
      actionType: 'poi',
      segment: [60, 60],
    };
    assert.deepEqual(computeSegmentBarGeometry(highlight, 120), {
      leftPercent: 50,
      widthPercent: 1,
      color: '#ff1684',
      opacity: '0.7',
    });

    // Clamps segments extending beyond duration and handles <= 0 / non-finite durations.
    assert.deepEqual(computeSegmentBarGeometry({ UUID: 'over', category: 'unknown', segment: [90, 150] }, 120), {
      leftPercent: 75,
      widthPercent: 25,
      color: 'blue',
      opacity: '0.7',
    });
    assert.deepEqual(computeSegmentBarGeometry({ UUID: 'z', category: 'sponsor', segment: [10, 20] }, 0), {
      leftPercent: 0,
      widthPercent: 0,
      color: '#00d400',
      opacity: '0.7',
    });
    assert.deepEqual(computeSegmentBarGeometry(highlight, Number.NaN), {
      leftPercent: 0,
      widthPercent: 1,
      color: '#ff1684',
      opacity: '0.7',
    });
  });
});

describe('fetchSponsorBlockSegments', () => {
  test('requests actionTypes=["skip","poi"] for enabled categories and skips fetch when empty', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevFetch = globals['fetch'];
    const requestedUrls: string[] = [];
    let status = 200;

    t.after(() => {
      globals['fetch'] = prevFetch;
    });

    globals['fetch'] = (async (input: unknown): Promise<Response> => {
      requestedUrls.push(String(input));
      if (status !== 200) return new Response(null, { status });
      return new Response(
        JSON.stringify([
          {
            videoID: 'sbVid1',
            segments: [
              { UUID: 's2', category: 'outro', actionType: 'skip', segment: [90, 100] },
              { UUID: 'p1', category: 'poi_highlight', segment: [5, 5] },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    // Empty categories skips network fetch completely.
    assert.deepEqual(await fetchSponsorBlockSegments('sbVid1', undefined, []), []);
    assert.equal(requestedUrls.length, 0);

    const loaded = await fetchSponsorBlockSegments('sbVid1');
    assert.equal(requestedUrls.length, 1);
    const parsedUrl = new URL(requestedUrls[0] ?? '');
    assert.deepEqual(JSON.parse(parsedUrl.searchParams.get('categories') ?? '[]'), [
      'sponsor',
      'intro',
      'outro',
      'interaction',
      'selfpromo',
      'poi_highlight',
    ]);
    assert.deepEqual(JSON.parse(parsedUrl.searchParams.get('actionTypes') ?? '[]'), ['skip', 'poi']);
    assert.deepEqual(
      loaded.map((s) => [s.UUID, s.actionType]),
      [
        ['p1', 'poi'],
        ['s2', 'skip'],
      ]
    );

    status = 404;
    assert.deepEqual(await fetchSponsorBlockSegments('sb404', undefined, ['sponsor']), []);
  });

  test('[M2] fetchSponsorBlockSegments drops non-record entries and malformed segments instead of trusting them', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevFetch = globals['fetch'];
    t.after(() => {
      globals['fetch'] = prevFetch;
    });

    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify([
          null,
          { videoID: 'otherVid' },
          {
            videoID: 'm2Vid',
            segments: [
              null,
              { UUID: 7, category: 'sponsor', segment: [0, 1] },
              { UUID: 'nan', category: 'sponsor', segment: [Number.NaN, 1] },
              { UUID: 'inverted', category: 'sponsor', segment: [10, 5] },
              { UUID: 'ok', category: 'sponsor', actionType: 'skip', segment: [1, 2] },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    // A null results element must not throw; only the well-formed segment survives.
    const loaded = await fetchSponsorBlockSegments('m2Vid');
    assert.deepEqual(
      loaded.map((seg) => seg.UUID),
      ['ok']
    );
    assert.equal(loaded[0]?.actionType, 'skip');

    // A non-array `segments` field yields [] instead of a TypeError mid-render.
    globals['fetch'] = (async () =>
      new Response(JSON.stringify([{ videoID: 'm2Vid2', segments: 'oops' }]), { status: 200 })) as typeof fetch;
    assert.deepEqual(await fetchSponsorBlockSegments('m2Vid2'), []);
  });

  test('installSponsorBlock injects timely actions and highlight button even when /next parses before SponsorBlock responds', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    let resolveFetch: ((resp: Response) => void) | undefined;

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
    };
    const trackEl = {
      classList: { contains: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() },
      getBoundingClientRect: () => ({ left: 10, top: 5, width: 800, height: 8 }),
    };
    const appendedOverlays: Array<{ children: unknown[] }> = [];
    const hostEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 20 }),
      appendChild: (el: { children: unknown[] }) => appendedOverlays.push(el),
    };
    const barEl = {
      isConnected: true,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    const videoEl = {
      duration: 200,
      addEventListener: () => {},
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      createElement: () => {
        const children: unknown[] = [];
        return {
          classList: { add: () => {} },
          style: { display: '', setProperty: () => {} },
          children,
          append: (...els: unknown[]) => children.push(...els),
          replaceChildren: (...els: unknown[]) => {
            children.length = 0;
            children.push(...els);
          },
          remove: () => {},
        };
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel.includes('slider')) return trackEl;
        if (sel === 'ytlr-redux-connect-ytlr-progress-bar') return hostEl;
        if (sel === 'ytlr-progress-bar') return barEl;
        return null;
      },
    };
    globals['fetch'] = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);
    fakeLocation.hash = '#/watch?v=raceVid1';
    for (const fn of winListeners.get('hashchange') ?? []) fn();

    // /youtubei/v1/next arrives while fetchSponsorBlockSegments is still pending
    const nextPayload: Record<string, unknown> = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'raceVid1' } },
      playerOverlays: {
        playerOverlayRenderer: {
          timelyActionRenderers: [{ timelyActionRenderer: { type: 'TIMELY_ACTION_TYPE_SHOPPING' } }],
        },
      },
      transportControls: {
        transportControlsRenderer: {
          promotedActions: [],
        },
      },
    };
    transformPlayerOverlays(nextPayload);
    transformTransportControls(nextPayload);

    const timelyList = (
      nextPayload['playerOverlays'] as { playerOverlayRenderer: { timelyActionRenderers: unknown[] } }
    ).playerOverlayRenderer.timelyActionRenderers;
    const promotedList = (
      nextPayload['transportControls'] as { transportControlsRenderer: { promotedActions: unknown[] } }
    ).transportControlsRenderer.promotedActions;
    assert.equal(timelyList.length, 0);
    assert.equal(promotedList.length, 0);

    // Wait for computeSha256HexPrefix to reach fetch, then resolve SponsorBlock segments
    await waitFor(() => typeof resolveFetch === 'function');
    resolveFetch?.(
      new Response(
        JSON.stringify([
          {
            videoID: 'raceVid1',
            segments: [
              // preview, not an enabled category: every enabled skip category
              // auto-skips now, so preview is the stand-in that still prompts.
              { UUID: 'skip1', category: 'preview', actionType: 'skip', segment: [15, 30] },
              { UUID: 'poi1', category: 'poi_highlight', actionType: 'poi', segment: [45, 45] },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await waitFor(() => getActiveSponsorBlockSegments('raceVid1').length === 2 && appendedOverlays.length === 1);

    assert.equal(getActiveSponsorBlockSegments('raceVid1').length, 2);
    assert.equal(getActiveSponsorBlockSegments('otherVid').length, 0);
    assert.equal(timelyList.length, 1);
    assert.equal(promotedList.length, 1);
    assert.equal(appendedOverlays.length, 1);
    assert.equal(appendedOverlays[0]?.children.length, 2);

    // Navigating away clears activeSegments
    fakeLocation.hash = '#/';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(getActiveSponsorBlockSegments().length, 0);
  });

  test('installSponsorBlock fetches segments and draws bars for each Short, bars only', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '', pathname: '/' };
    const fetchCalls: Array<{ url: string; resolve: (resp: Response) => void }> = [];

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
    };
    const trackEl = {
      classList: { contains: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() },
      getBoundingClientRect: () => ({ left: 10, top: 5, width: 800, height: 8 }),
    };
    const appendedOverlays: Array<{ children: unknown[] }> = [];
    const hostEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 20 }),
      appendChild: (el: { children: unknown[] }) => appendedOverlays.push(el),
    };
    const barEl = {
      isConnected: true,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    const videoEl = {
      duration: 60,
      addEventListener: () => {},
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      createElement: () => {
        const children: unknown[] = [];
        return {
          classList: { add: () => {} },
          style: { display: '', setProperty: () => {} },
          children,
          append: (...els: unknown[]) => children.push(...els),
          replaceChildren: (...els: unknown[]) => {
            children.length = 0;
            children.push(...els);
          },
          remove: () => {},
        };
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel.includes('slider')) return trackEl;
        if (sel === 'ytlr-redux-connect-ytlr-progress-bar') return hostEl;
        if (sel === 'ytlr-progress-bar') return barEl;
        return null;
      },
    };
    globals['fetch'] = ((url: unknown) =>
      new Promise<Response>((resolve) => {
        fetchCalls.push({ url: String(url), resolve });
      })) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);

    // First short: fetch goes out for its hash prefix and the bars mount.
    const hash1 = await computeSha256HexPrefix('shortVid1', 4);
    fakeLocation.hash = '#/shorts/shortVid1';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    await waitFor(() => fetchCalls.length === 1);
    assert.ok(fetchCalls[0]?.url.includes(`/skipSegments/${hash1}`));

    fetchCalls[0]?.resolve(
      new Response(
        JSON.stringify([
          {
            videoID: 'shortVid1',
            segments: [
              { UUID: 's1', category: 'sponsor', actionType: 'skip', segment: [5, 15] },
              { UUID: 's2', category: 'intro', actionType: 'skip', segment: [0, 3] },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await waitFor(() => appendedOverlays.length === 1);
    assert.equal(appendedOverlays[0]?.children.length, 2);
    // Shorts stay out of the Watch-only bookkeeping: no timely actions or
    // highlight button can consume these segments.
    assert.equal(getActiveSponsorBlockSegments('shortVid1').length, 0);

    // Swipe to the next short: a fresh fetch and a fresh overlay for it.
    const hash2 = await computeSha256HexPrefix('shortVid2', 4);
    fakeLocation.hash = '#/shorts/shortVid2';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    await waitFor(() => fetchCalls.length === 2);
    assert.ok(fetchCalls[1]?.url.includes(`/skipSegments/${hash2}`));

    fetchCalls[1]?.resolve(
      new Response(
        JSON.stringify([
          {
            videoID: 'shortVid2',
            segments: [{ UUID: 's3', category: 'sponsor', actionType: 'skip', segment: [10, 20] }],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await waitFor(() => appendedOverlays.length === 2);
    assert.equal(appendedOverlays[1]?.children.length, 1);

    // Re-emitting the same Shorts route does not re-fetch.
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls.length, 2);

    // Leaving Shorts aborts the active Shorts handler.
    fakeLocation.hash = '#/';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(fetchCalls.length, 2);

    // Uninstalling while a Shorts handler is active aborts it.
    fakeLocation.hash = '#/shorts/shortVid3';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    await waitFor(() => fetchCalls.length === 3);
    fetchCalls[2]?.resolve(new Response(JSON.stringify([]), { status: 200 }));
    uninstallSponsorBlock();
    assert.equal(fetchCalls.length, 3);
  });

  test('auto-skips sponsor/intro/outro/interaction/selfpromo on timeupdate, never skips POI', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const videoListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '', pathname: '/' };
    const fetchCalls: Array<{ url: string; resolve: (resp: Response) => void }> = [];
    let currentTime = 0;

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    const toastCommands: unknown[] = [];
    globals['window'] = {
      location: fakeLocation,
      _yttv: {
        router: {
          instance: {
            resolveCommand: (command: unknown) => toastCommands.push(command),
          },
        },
      },
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
    };
    const trackEl = {
      classList: { contains: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() },
      getBoundingClientRect: () => ({ left: 10, top: 5, width: 800, height: 8 }),
    };
    const appendedOverlays: Array<{ children: unknown[] }> = [];
    const hostEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 20 }),
      appendChild: (el: { children: unknown[] }) => appendedOverlays.push(el),
    };
    const barEl = {
      isConnected: true,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    const videoEl = {
      duration: 60,
      get currentTime() {
        return currentTime;
      },
      set currentTime(v: number) {
        currentTime = v;
      },
      addEventListener: (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) return;
        const set = videoListeners.get(type) ?? new Set();
        set.add(fn);
        videoListeners.set(type, set);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      createElement: () => {
        const children: unknown[] = [];
        return {
          classList: { add: () => {} },
          style: { display: '', setProperty: () => {} },
          children,
          append: (...els: unknown[]) => children.push(...els),
          replaceChildren: (...els: unknown[]) => {
            children.length = 0;
            children.push(...els);
          },
          remove: () => {},
        };
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel.includes('slider')) return trackEl;
        if (sel === 'ytlr-redux-connect-ytlr-progress-bar') return hostEl;
        if (sel === 'ytlr-progress-bar') return barEl;
        return null;
      },
    };
    globals['fetch'] = ((url: unknown) =>
      new Promise<Response>((resolve) => {
        fetchCalls.push({ url: String(url), resolve });
      })) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);

    fakeLocation.hash = '#/shorts/autoSkip1';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    await waitFor(() => fetchCalls.length === 1);
    fetchCalls[0]?.resolve(
      new Response(
        JSON.stringify([
          {
            videoID: 'autoSkip1',
            segments: [
              { UUID: 'k1', category: 'sponsor', actionType: 'skip', segment: [5, 15] },
              { UUID: 'k2', category: 'interaction', actionType: 'skip', segment: [30, 40] },
              { UUID: 'k3', category: 'poi_highlight', actionType: 'poi', segment: [50, 50] },
              { UUID: 'k4', category: 'outro', actionType: 'skip', segment: [55, 58] },
              { UUID: 'k5', category: 'preview', actionType: 'skip', segment: [20, 25] },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    // Bars mounting proves the video is bound and the timeupdate watcher is registered.
    await waitFor(() => appendedOverlays.length === 1);
    const fireTimeupdate = (): void => {
      for (const fn of videoListeners.get('timeupdate') ?? []) fn();
    };

    currentTime = 10;
    fireTimeupdate();
    assert.equal(currentTime, 15, 'sponsor auto-skips to its end');
    assert.equal(toastCommands.length, 1, 'auto-skip shows a toast');
    assert.match(JSON.stringify(toastCommands[0]), /Skipped sponsored segment/);

    // Rewinding into the already-skipped segment must not skip it again.
    currentTime = 10;
    fireTimeupdate();
    assert.equal(currentTime, 10, 'rewound into a skipped segment, no re-skip');
    assert.equal(toastCommands.length, 1, 'no toast without a skip');

    currentTime = 35;
    fireTimeupdate();
    assert.equal(currentTime, 40, 'interaction auto-skips to its end');
    assert.match(JSON.stringify(toastCommands[1]), /Skipped interaction reminder/);

    currentTime = 2;
    fireTimeupdate();
    assert.equal(currentTime, 2, 'no segment, no skip');

    currentTime = 22;
    fireTimeupdate();
    assert.equal(currentTime, 22, 'preview is not an auto-skip category');

    currentTime = 15;
    fireTimeupdate();
    assert.equal(currentTime, 15, 'already at the segment end, no re-skip');

    currentTime = 50;
    fireTimeupdate();
    assert.equal(currentTime, 50, 'POI is a marker, not a range to skip');

    currentTime = 56;
    fireTimeupdate();
    assert.equal(currentTime, 58, 'outro auto-skips to its end');
    assert.match(JSON.stringify(toastCommands[2]), /Skipped outro/);

    currentTime = Number.NaN;
    fireTimeupdate();
    assert.ok(Number.isNaN(currentTime), 'non-finite time never seeks');
  });

  test('handles A->B /next-before-hashchange race, durationchange bar rescaling, host re-attach, waitingForTrack, and errors', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const videoListeners = new Map<string, Set<() => void>>();
    const observers: Array<{ target: unknown; cb: (m: unknown[]) => void }> = [];
    const fakeLocation = { hash: '#/', search: '' };
    const appendedOverlays: Array<{
      isConnected: boolean;
      children: Array<{ style: { cssText: string } }>;
      style: Record<string, string> & { setProperty: (k: string, v: string) => void };
    }> = [];

    let mountTrack = false;
    let barVisible = 'true';
    let trackRect: { left: number; top: number; width: number; height: number } | undefined = {
      left: 10,
      top: 5,
      width: 800,
      height: 8,
    };
    let hostRect: { left: number; top: number; width: number; height: number } | undefined = {
      left: 0,
      top: 0,
      width: 1000,
      height: 20,
    };
    const trackEl = {
      classList: { contains: () => false, [Symbol.iterator]: () => ['customTrack'][Symbol.iterator]() },
      getBoundingClientRect: () => trackRect,
    };
    const hostEl = {
      getBoundingClientRect: () => hostRect,
      appendChild: (el: (typeof appendedOverlays)[number]) => appendedOverlays.push(el),
    };
    const hostEl2 = {
      getBoundingClientRect: () => hostRect,
      appendChild: (el: (typeof appendedOverlays)[number]) => appendedOverlays.push(el),
    };
    let activeHostEl = hostEl;
    const barEl = {
      isConnected: true,
      getAttribute: () => barVisible,
      classList: { contains: () => false },
    };
    const videoEl = {
      duration: 100,
      addEventListener: (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) return;
        const set = videoListeners.get(type) ?? new Set();
        set.add(fn);
        videoListeners.set(type, set);
        opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
      },
    };

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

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
      createElement: () => {
        const children: Array<{ style: { cssText: string } }> = [];
        const styleObj: Record<string, unknown> = {
          display: '',
          setProperty: (k: string, v: string) => {
            styleObj[k] = v;
          },
        };
        return {
          isConnected: true,
          classList: { add: () => {} },
          style: styleObj,
          children,
          append: (...els: Array<{ style: { cssText: string } }>) => children.push(...els),
          replaceChildren: (...els: Array<{ style: { cssText: string } }>) => {
            children.length = 0;
            children.push(...els);
          },
          remove: () => {},
        };
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (mountTrack && sel.includes('slider')) return trackEl;
        if (mountTrack && sel === 'ytlr-redux-connect-ytlr-progress-bar') return activeHostEl;
        if (sel === 'ytlr-progress-bar') return barEl;
        return null;
      },
    };

    const resolvers = new Map<string, (resp: Response) => void>();
    let rejectNext = false;
    let abortMidDigest = false;
    globals['fetch'] = ((url: unknown, init?: { signal?: AbortSignal }) => {
      if (rejectNext) {
        rejectNext = false;
        return Promise.reject(new Error('network down'));
      }
      const key = String(url);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        resolvers.set(key, resolve);
      });
    }) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);

    // 1. Start Watch on vidA.
    fakeLocation.hash = '#/watch?v=raceVidA';
    for (const fn of winListeners.get('hashchange') ?? []) fn();

    // 2. /next for raceVidB arrives BEFORE hashchange to raceVidB.
    // The stale listener sits in its own bucket and is dropped when raceVidB's session starts, so it must never fire.
    onSponsorBlockSegmentsReady('staleOldVid', () => {
      assert.fail('stale queued listener must never fire');
    });
    let bNotified = 0;
    onSponsorBlockSegmentsReady('raceVidB', () => {
      bNotified++;
    });
    // Also verify stale listener replacement when an even newer video queues.
    onSponsorBlockSegmentsReady('raceVidB', () => {
      bNotified++;
    });

    // Switch to raceVidB with body=null to cover document.documentElement observer fallback.
    (globals['document'] as { body: unknown }).body = null;
    fakeLocation.hash = '#/watch?v=raceVidB';
    for (const fn of winListeners.get('hashchange') ?? []) fn();

    const hashB = await computeSha256HexPrefix('raceVidB', 4);
    await waitFor(() => [...resolvers.keys()].some((u) => u.includes(hashB)));
    const entryB = [...resolvers.entries()].find(([u]) => u.includes(hashB));
    entryB?.[1](
      new Response(
        JSON.stringify([{ videoID: 'raceVidB', segments: [{ UUID: 'b1', category: 'sponsor', segment: [10, 30] }] }]),
        { status: 200 }
      )
    );
    await waitFor(() => bNotified === 2);
    assert.equal(bNotified, 2);

    // Immediate hit path for already-loaded active video.
    let immediateHit = 0;
    onSponsorBlockSegmentsReady('raceVidB', (segs) => {
      immediateHit = segs.length;
    });
    assert.equal(immediateHit, 1);

    // durationchange with 0 duration before overlay mounts exercises !video.duration and !segmentsOverlay guards.
    videoEl.duration = 0;
    for (const fn of videoListeners.get('durationchange') ?? []) fn();
    videoEl.duration = 100;
    for (const fn of videoListeners.get('durationchange') ?? []) fn();

    // waitingForTrack observer mounts overlay once track appears; host observer re-attaches removed overlay.
    mountTrack = true;
    for (const obs of observers.filter(
      (o) =>
        o.target === globals['document'] ||
        o.target === (globals['document'] as { documentElement: unknown }).documentElement
    )) {
      obs.cb([]);
    }
    (globals['document'] as { body: unknown }).body = {};
    assert.equal(appendedOverlays.length, 1);
    const overlay = appendedOverlays[0];
    assert.ok(overlay);
    assert.match(overlay.children[0]?.style.cssText ?? '', /width:\s*20%/);

    // durationchange rescales bars from 100s -> 200s (width halves to 10%), then same-duration triggers buildOverlay early return.
    videoEl.duration = 200;
    for (const fn of videoListeners.get('durationchange') ?? []) fn();
    assert.match(overlay.children[0]?.style.cssText ?? '', /width:\s*10%/);
    for (const fn of videoListeners.get('durationchange') ?? []) fn();

    // Host observer re-appends overlay when removed, handles visibility toggles + zero host/track geometry + missing track/host.
    const hostObs = observers.find((o) => o.target === hostEl);
    assert.ok(hostObs);
    hostObs.cb([{ removedNodes: [overlay] }]);
    assert.equal(appendedOverlays.length, 2);
    hostRect = { left: 0, top: 0, width: 0, height: 0 };
    hostObs.cb([{ removedNodes: [] }]);
    trackRect = { left: 0, top: 0, width: 0, height: 0 };
    hostObs.cb([{ removedNodes: [] }]);
    mountTrack = false;
    hostObs.cb([{ removedNodes: [] }]);
    barVisible = 'false';
    hostObs.cb([{ removedNodes: [] }]);
    hostObs.cb([{ removedNodes: [] }]);
    assert.equal(overlay.style['display'], 'none');
    mountTrack = true;
    trackRect = { left: 10, top: 5, width: 800, height: 8 };
    hostRect = { left: 0, top: 0, width: 1000, height: 20 };
    barVisible = 'true';

    // Detached overlay (when progress host is replaced mid-Watch) remounts on durationchange and player-bar updates.
    activeHostEl = hostEl2;
    overlay.isConnected = false;
    for (const fn of videoListeners.get('durationchange') ?? []) fn();
    assert.equal(appendedOverlays.length, 3);
    const overlay2 = appendedOverlays[2];
    assert.ok(overlay2);
    const barObs = observers.findLast((o) => o.target === barEl);
    assert.ok(barObs);
    // Connected overlay: a player-bar update only resyncs visibility/layout, never remounts.
    barObs.cb([]);
    assert.equal(appendedOverlays.length, 3);
    overlay2.isConnected = false;
    barObs.cb([]);
    assert.equal(appendedOverlays.length, 4);

    // AbortError in init returns [] silently without console.warn; non-array JSON also returns [].
    const origWarn = console.warn;
    let warnCount = 0;
    console.warn = () => {
      warnCount++;
    };
    try {
      rejectNext = true;
      fakeLocation.hash = '#/watch?v=errVid1';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      await waitFor(() => warnCount === 1);
      assert.equal(warnCount, 1);

      let abortDispatched = false;
      globals['fetch'] = (async () => {
        abortDispatched = true;
        throw new DOMException('aborted', 'AbortError');
      }) as typeof fetch;
      fakeLocation.hash = '#/watch?v=abortErrVid';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      await waitFor(() => abortDispatched);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(warnCount, 1);

      globals['fetch'] = (async () => new Response('null', { status: 200 })) as typeof fetch;
      assert.deepEqual(await fetchSponsorBlockSegments('nonArrayVid'), []);
      globals['fetch'] = (async () =>
        new Response(JSON.stringify([{ videoID: 'noSegs' }]), { status: 200 })) as typeof fetch;
      assert.deepEqual(await fetchSponsorBlockSegments('noSegs'), []);

      // Trigger hostObs after Watch session aborted + repeat installSponsorBlock() NOOP.
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
      hostObs.cb([{ removedNodes: [overlay] }]);
      installSponsorBlock()();

      const abCtrl = new AbortController();
      abortMidDigest = true;
      const pDigest = fetchSponsorBlockSegments('digestVid');
      const pAbort = fetchSponsorBlockSegments('digestVid', abCtrl.signal);
      abCtrl.abort();
      assert.deepEqual(await pAbort, []);
      void pDigest;
      void abortMidDigest;
    } finally {
      console.warn = origWarn;
      fakeLocation.hash = '#/';
      for (const fn of winListeners.get('hashchange') ?? []) fn();
    }
  });

  test("A resolving first must not swallow B's queued listener (per-videoId buckets)", async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const videoEl = {
      duration: 200,
      addEventListener: () => {},
    };

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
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
      createElement: () => ({
        classList: { add: () => {} },
        style: { display: '', setProperty: () => {} },
        children: [],
        append: () => {},
        replaceChildren: () => {},
        remove: () => {},
      }),
      querySelector: (sel: string) => (sel === 'video' ? videoEl : null),
    };

    const resolvers = new Map<string, (resp: Response) => void>();
    globals['fetch'] = ((url: unknown) => {
      const key = String(url);
      return new Promise<Response>((resolve) => {
        resolvers.set(key, resolve);
      });
    }) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);

    // 1. Start Watch on raceVidA; A's fetch stays pending.
    fakeLocation.hash = '#/watch?v=raceVidA';
    for (const fn of winListeners.get('hashchange') ?? []) fn();

    // 2. /next for A queues A's listener; /next for B arrives BEFORE hashchange to B.
    let aNotified = 0;
    let aSegments: readonly SponsorBlockSegment[] = [];
    onSponsorBlockSegmentsReady('raceVidA', (segs) => {
      aNotified++;
      aSegments = segs;
    });
    let bNotified = 0;
    let bSegments: readonly SponsorBlockSegment[] = [];
    onSponsorBlockSegmentsReady('raceVidB', (segs) => {
      bNotified++;
      bSegments = segs;
    });

    // 3. A's fetch resolves FIRST, while B's listener is already queued.
    const hashA = await computeSha256HexPrefix('raceVidA', 4);
    await waitFor(() => [...resolvers.keys()].some((u) => u.includes(hashA)));
    const entryA = [...resolvers.entries()].find(([u]) => u.includes(hashA));
    entryA?.[1](
      new Response(
        JSON.stringify([{ videoID: 'raceVidA', segments: [{ UUID: 'a1', category: 'sponsor', segment: [10, 30] }] }]),
        { status: 200 }
      )
    );
    await waitFor(() => aNotified === 1);
    assert.equal(aNotified, 1);
    assert.deepEqual(
      aSegments.map((s) => s.UUID),
      ['a1']
    );
    // B's listener must survive A's completion untouched.
    assert.equal(bNotified, 0);

    // 4. Now navigate to B; B's fetch resolves and B's listener fires with B's segments.
    fakeLocation.hash = '#/watch?v=raceVidB';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    const hashB = await computeSha256HexPrefix('raceVidB', 4);
    await waitFor(() => [...resolvers.keys()].some((u) => u.includes(hashB)));
    const entryB = [...resolvers.entries()].find(([u]) => u.includes(hashB));
    entryB?.[1](
      new Response(
        JSON.stringify([{ videoID: 'raceVidB', segments: [{ UUID: 'b1', category: 'sponsor', segment: [5, 15] }] }]),
        { status: 200 }
      )
    );
    await waitFor(() => bNotified === 1);
    assert.equal(bNotified, 1);
    assert.deepEqual(
      bSegments.map((s) => s.UUID),
      ['b1']
    );

    fakeLocation.hash = '#/';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
  });

  test('[M2] getActiveSponsorBlockSegments(null) returns [], late SponsorBlock resolution dispatches live update after /next consumption, and progress-bar childList rebuild resyncs layout', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const observers: Array<{
      target: unknown;
      options?: MutationObserverInit | undefined;
      cb: (m: unknown[]) => void;
      disconnected: boolean;
    }> = [];
    const dispatched: unknown[] = [];
    const fakeLocation = { hash: '#/', search: '' };

    const trackEl = {
      classList: { contains: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() },
      getBoundingClientRect: () => ({ left: 10, top: 5, width: 800, height: 8 }),
    };
    const hostEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 20 }),
      appendChild: () => {},
    };
    const barEl = {
      isConnected: true,
      getAttribute: () => 'true',
      classList: { contains: () => false },
    };
    const videoEl = {
      duration: 200,
      addEventListener: () => {},
    };

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      private readonly rec: {
        target: unknown;
        options?: MutationObserverInit | undefined;
        cb: (m: unknown[]) => void;
        disconnected: boolean;
      };
      constructor(cb: (m: unknown[]) => void) {
        this.rec = { target: null, cb, disconnected: false };
      }
      observe(target: unknown, options?: MutationObserverInit): void {
        this.rec.target = target;
        this.rec.options = options;
        this.rec.disconnected = false;
        observers.push(this.rec);
      }
      disconnect(): void {
        this.rec.disconnected = true;
      }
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
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      createElement: () => {
        const children: unknown[] = [];
        return {
          classList: { add: () => {} },
          style: { display: '', setProperty: () => {} },
          children,
          append: (...els: unknown[]) => children.push(...els),
          replaceChildren: (...els: unknown[]) => {
            children.length = 0;
            children.push(...els);
          },
          remove: () => {},
        };
      },
      querySelector: (sel: string) => {
        if (sel === 'video') return videoEl;
        if (sel.includes('slider')) return trackEl;
        if (sel === 'ytlr-redux-connect-ytlr-progress-bar') return hostEl;
        if (sel === 'ytlr-progress-bar') return barEl;
        return null;
      },
    };

    let resolveFetch: ((resp: Response) => void) | undefined;
    globals['fetch'] = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const uninstallSponsorBlock = installSponsorBlock();
    t.after(uninstallSponsorBlock);

    fakeLocation.hash = '#/watch?v=lateVidM2';
    for (const fn of winListeners.get('hashchange') ?? []) fn();

    // /next arrives & is consumed before SponsorBlock resolves
    const nextPayload: Record<string, unknown> = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'lateVidM2' } },
      playerOverlays: { playerOverlayRenderer: { timelyActionRenderers: [] } },
      transportControls: { transportControlsRenderer: { promotedActions: [] } },
    };
    transformPlayerOverlays(nextPayload);
    transformTransportControls(nextPayload);
    dispatched.length = 0;

    await waitFor(() => typeof resolveFetch === 'function');
    resolveFetch?.(
      new Response(
        JSON.stringify([
          {
            videoID: 'lateVidM2',
            segments: [
              { UUID: 'skipLate1', category: 'sponsor', actionType: 'skip', segment: [10, 25] },
              { UUID: 'poiLate1', category: 'poi_highlight', actionType: 'poi', segment: [40, 40] },
            ],
          },
        ]),
        { status: 200 }
      )
    );
    await waitFor(() => dispatched.length >= 1 && getActiveSponsorBlockSegments('lateVidM2').length === 2);

    // 1. Null videoId must never return loaded segments from the active Watch video.
    assert.deepEqual(getActiveSponsorBlockSegments(null), []);
    onSponsorBlockSegmentsReady(null, () => assert.fail('null videoId should not register listener'));

    // 2. Cold late SponsorBlock resolution must dispatch a live update command after /next already returned.
    assert.ok(dispatched.length >= 1, 'Expected live command dispatch on late SponsorBlock resolution');

    // 3. ytlr-progress-bar observation must include childList: true so inner geometry rebuilds resync layout.
    const barObserver = observers.find((o) => o.target === barEl && !o.disconnected);
    assert.equal(barObserver?.options?.childList, true);
  });
});

describe('property: SponsorBlock per-videoId buckets', () => {
  type SbVideo = 'vidA' | 'vidB' | 'vidC';
  type SbOp =
    | { kind: 'queue'; video: SbVideo }
    | { kind: 'resolve'; video: SbVideo }
    | { kind: 'navigate'; video: SbVideo | null };

  const sbVideoArb: fc.Arbitrary<SbVideo> = fc.constantFrom('vidA', 'vidB', 'vidC');
  const sbOpArb: fc.Arbitrary<SbOp> = fc.oneof(
    fc.record({ kind: fc.constant('queue'), video: sbVideoArb }),
    fc.record({ kind: fc.constant('resolve'), video: sbVideoArb }),
    fc.record({
      kind: fc.constant('navigate'),
      video: fc.oneof(sbVideoArb, fc.constant(null)),
    })
  );

  interface SbFiring {
    segs: SponsorBlockSegment[];
    expected: SponsorBlockSegment[] | undefined;
    whileCurrent: boolean;
  }
  interface SbRegistration {
    id: number;
    video: SbVideo;
    firings: SbFiring[];
  }

  async function runSponsorBlockSequence(ops: SbOp[]): Promise<void> {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const videoEl = {
      duration: 200,
      addEventListener: () => {},
    };

    const resolvers = new Map<string, (resp: Response) => void>();
    let fetchCalls = 0;

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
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
      createElement: () => ({
        classList: { add: () => {} },
        style: { display: '', setProperty: () => {} },
        children: [],
        append: () => {},
        replaceChildren: () => {},
        remove: () => {},
      }),
      querySelector: (sel: string) => (sel === 'video' ? videoEl : null),
    };
    globals['fetch'] = ((url: unknown, init?: { signal?: AbortSignal }) => {
      fetchCalls++;
      const key = String(url);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        resolvers.set(key, resolve);
      });
    }) as typeof fetch;

    // Model state: mirrors what the bucketed implementation promises.
    let current: SbVideo | null = null;
    let expectedFetchCalls = 0;
    let resolveCount = 0;
    const pendingFetch = new Map<SbVideo, (resp: Response) => void>();
    const lastResolved = new Map<SbVideo, SponsorBlockSegment[]>();
    let loaded: { video: SbVideo; segments: SponsorBlockSegment[] } | null = null;
    const live = new Set<number>();
    let nextRegId = 0;
    const regs: SbRegistration[] = [];

    const flushAsync = async (): Promise<void> => {
      await new Promise<void>((r) => setTimeout(r, 0));
      await new Promise<void>((r) => setTimeout(r, 0));
    };
    const fireHashchange = (): void => {
      for (const fn of [...(winListeners.get('hashchange') ?? [])]) fn();
    };
    const snapshotFirings = (): Map<number, number> => new Map(regs.map((r) => [r.id, r.firings.length]));
    const assertFiringsDelta = (before: Map<number, number>, allowed: Set<number>): void => {
      for (const reg of regs) {
        const delta = reg.firings.length - (before.get(reg.id) ?? 0);
        assert.ok(delta >= 0, `listener ${reg.id} lost firings`);
        assert.ok(delta <= 1, `listener ${reg.id} for ${reg.video} fired more than once in one op`);
        if (delta > 0) {
          assert.ok(allowed.has(reg.id), `listener ${reg.id} for ${reg.video} fired unexpectedly`);
        }
      }
    };
    const checkInvariants = (): void => {
      for (const reg of regs) {
        assert.ok(reg.firings.length <= 1, `listener ${reg.id} for ${reg.video} fired ${reg.firings.length} times`);
        for (const firing of reg.firings) {
          assert.equal(firing.whileCurrent, true, `listener for ${reg.video} fired while another video was active`);
          assert.deepEqual(firing.segs, firing.expected, `listener for ${reg.video} got the wrong segments`);
          for (const seg of firing.segs) {
            assert.ok(
              seg.UUID.startsWith(`seg-${reg.video}-`),
              `listener for ${reg.video} got foreign segment ${seg.UUID}`
            );
          }
        }
      }
    };

    const uninstallSponsorBlock = installSponsorBlock();
    try {
      for (const op of ops) {
        const before = snapshotFirings();
        if (op.kind === 'queue') {
          const id = nextRegId++;
          const reg: SbRegistration = { id, video: op.video, firings: [] };
          regs.push(reg);
          const callback = (segs: readonly SponsorBlockSegment[]): void => {
            reg.firings.push({
              segs: [...segs],
              expected: lastResolved.get(op.video),
              whileCurrent: current === op.video,
            });
          };
          if (loaded?.video === op.video) {
            // Immediate-hit path: fires synchronously, never enters a bucket.
            onSponsorBlockSegmentsReady(op.video, callback);
          } else {
            onSponsorBlockSegmentsReady(op.video, callback);
            live.add(id);
          }
          assertFiringsDelta(before, new Set([id]));
        } else if (op.kind === 'resolve') {
          // Capture the video up front: TS 7 narrows the loop variable `op` to
          // `never` after the await below, so later uses must go through this alias.
          const video = op.video;
          const resolve = pendingFetch.get(video);
          if (resolve && current === video) {
            pendingFetch.delete(video);
            const segments: SponsorBlockSegment[] = [
              // actionType is set explicitly: fetchSponsorBlockSegments re-derives it,
              // so the delivered segments must deep-equal this exact shape.
              { UUID: `seg-${video}-${resolveCount++}`, category: 'sponsor', actionType: 'skip', segment: [10, 30] },
            ];
            lastResolved.set(video, segments);
            loaded = { video, segments };
            const liveForVideo: SbRegistration[] = regs.filter((r) => live.has(r.id) && r.video === video);
            resolve(
              new Response(JSON.stringify([{ videoID: video, segments }]), {
                status: 200,
              })
            );
            await flushAsync();
            // Every live listener for this video must fire exactly once, now.
            for (const reg of liveForVideo) {
              assert.equal(reg.firings.length, 1, `live listener ${reg.id} for ${video} must fire on resolve`);
              live.delete(reg.id);
            }
            assertFiringsDelta(before, new Set(liveForVideo.map((r) => r.id)));
          }
          // No pending fetch, or video not current: resolving is a no-op.
        } else {
          // navigate
          if (op.video === current) {
            fakeLocation.hash = op.video ? `#/watch?v=${op.video}` : '#/';
            fireHashchange();
            // Same video (or still off Watch): no new session, no new fetch.
          } else if (op.video === null) {
            const leaving = current;
            fakeLocation.hash = '#/';
            fireHashchange();
            current = null;
            loaded = null;
            pendingFetch.clear();
            // Only the session being left drops its bucket; other videos' buckets survive.
            for (const id of [...live]) {
              if (regs.find((r) => r.id === id)?.video === leaving) live.delete(id);
            }
          } else {
            current = op.video;
            loaded = null;
            pendingFetch.clear();
            // A new session drops every other video's bucket; this video's survives.
            for (const id of [...live]) {
              if (regs.find((r) => r.id === id)?.video !== op.video) live.delete(id);
            }
            fakeLocation.hash = `#/watch?v=${op.video}`;
            fireHashchange();
            expectedFetchCalls++;
            await waitFor(() => fetchCalls === expectedFetchCalls);
            const prefix = await computeSha256HexPrefix(op.video, 4);
            const entry = [...resolvers.entries()].find(([u]) => u.includes(prefix));
            assert.ok(entry, `fetch for ${op.video} must be issued`);
            pendingFetch.set(op.video, entry[1]);
          }
          assertFiringsDelta(before, new Set());
        }
        checkInvariants();
      }
    } finally {
      // Drain pending onVideo flushes while this run's fake document is still installed.
      await flushAsync();
      uninstallSponsorBlock();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    }
  }

  test('random queue/resolve/navigate interleavings never cross-deliver segments', async () => {
    await fc.assert(fc.asyncProperty(fc.array(sbOpArb, { minLength: 3, maxLength: 12 }), runSponsorBlockSequence), {
      seed: 20261203,
      numRuns: 50,
    });
  });
});
