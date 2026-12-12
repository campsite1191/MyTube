import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  abortPendingTileDomLabels,
  getTileStyleText,
  SHORT_CARD_SELECTOR,
  updateMountedTileDom,
} from '../../mods/features/shorts-tile-dom.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('shorts-tile-dom', () => {
  test('getTileStyleText prefers the parsed background-image, then the raw style attribute', () => {
    assert.equal(
      getTileStyleText({
        style: { backgroundImage: 'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")' },
      } as unknown as HTMLElement),
      'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")'
    );
    assert.equal(
      getTileStyleText({
        style: { backgroundImage: '' },
        getAttribute: () => 'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")',
      } as unknown as HTMLElement),
      'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")'
    );
    assert.equal(getTileStyleText({ style: {} } as unknown as HTMLElement), '');
    assert.equal(getTileStyleText({} as unknown as HTMLElement), '');
  });

  test('updateMountedTileDom batches labels into one requestAnimationFrame and writes them into the tiles', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame'], () => {
      abortPendingTileDomLabels();
    });

    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      capturedFlushes.push(cb);
      return rafCalls;
    };

    const lineA = { textContent: '' };
    const lineB = { textContent: '' };
    const tileA = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? lineA : null),
    };
    const tileB = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? lineB : null),
    };
    const thumbA = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")' },
      closest: (sel: string) => (sel === SHORT_CARD_SELECTOR ? tileA : null),
    };
    const thumbB = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/tileDomB001/oar2.jpg")' },
      closest: (sel: string) => (sel === SHORT_CARD_SELECTOR ? tileB : null),
    };
    let scanCount = 0;
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        scanCount++;
        const found: unknown[] = [];
        if (sel.includes('/tileDomA001/')) found.push(thumbA);
        if (sel.includes('/tileDomB001/')) found.push(thumbB);
        return found;
      },
    };

    updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago');
    updateMountedTileDom('tileDomB001', '3.4M views • 2 days ago');
    assert.equal(rafCalls, 1, 'one flush for the whole batch');
    assert.equal(lineA.textContent, '');
    capturedFlushes[0]?.();
    assert.equal(scanCount, 1);
    assert.equal(lineA.textContent, '1.2M views • 1 day ago');
    assert.equal(lineB.textContent, '3.4M views • 2 days ago');

    // Re-queueing a label that is already showing rewrites nothing and
    // schedules no retry.
    updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago');
    assert.equal(rafCalls, 2);
    capturedFlushes[1]?.();
    assert.equal(scanCount, 2);
    assert.equal(lineA.textContent, '1.2M views • 1 day ago');
  });

  test('evicts oldest pending labels automatically beyond the cap', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame'], () => {
      abortPendingTileDomLabels();
    });

    const flushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      flushes.push(cb);
      return flushes.length;
    };
    let scannedSelector = '';
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        scannedSelector = sel;
        return [];
      },
    };

    const id = (n: number): string => `cap${String(n).padStart(8, '0')}`;
    for (let n = 1; n <= 65; n++) updateMountedTileDom(id(n), `label ${n}`);
    // Refreshing the first id makes it newest, so the next eviction takes id 2.
    updateMountedTileDom(id(1), 'label 1 again');

    flushes.shift()?.();
    assert.ok(!scannedSelector.includes(`/${id(2)}/`), 'oldest unrefreshed label evicted');
    assert.ok(scannedSelector.includes(`/${id(1)}/`), 'refreshed label retained');
    assert.ok(scannedSelector.includes(`/${id(65)}/`), 'newest label retained');
  });

  test('keeps watching thumbnail styles so a label lands when its tile mounts later', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame', 'MutationObserver'], () => {
      abortPendingTileDomLabels();
    });

    const flushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      flushes.push(cb);
      return flushes.length;
    };
    let observed: { attributes: boolean; attributeFilter: string[]; subtree: boolean } | null = null;
    let onMutation: (records: Array<{ target: unknown }>) => void = () => {};
    let disconnects = 0;
    let observerCount = 0;
    globals['MutationObserver'] = class {
      constructor(cb: (records: Array<{ target: unknown }>) => void) {
        onMutation = cb;
        observerCount += 1;
      }
      observe(_root: unknown, options: { attributes: boolean; attributeFilter: string[]; subtree: boolean }): void {
        observed = options;
      }
      disconnect(): void {
        disconnects++;
      }
    };
    const line = { textContent: '' };
    const tile = { querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? line : null) };
    const thumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/lateDom0001/oar2.jpg")' },
      closest: (sel: string) => (sel === SHORT_CARD_SELECTOR ? tile : null),
    };
    let mounted = false;
    // A document without a root element watches nothing.
    globals['document'] = {};
    updateMountedTileDom('lateDom0001', '2.1M views • 3 days ago');
    assert.equal(observerCount, 0);

    globals['document'] = {
      documentElement: {},
      querySelectorAll: (sel: string) => (mounted && sel.includes('/lateDom0001/') ? [thumb] : []),
    };

    // The tile is not mounted yet: the label stays pending and the styles are watched.
    updateMountedTileDom('lateDom0001', '2.1M views • 3 days ago');
    assert.deepEqual(observed, { attributes: true, attributeFilter: ['style'], subtree: true });
    flushes.shift()?.();
    assert.equal(line.textContent, '');

    // A thumbnail style change flushes again; the tile is mounted by then.
    mounted = true;
    onMutation([{ target: thumb }]);
    assert.equal(flushes.length, 1);
    flushes.shift()?.();
    assert.equal(line.textContent, '2.1M views • 3 days ago');

    // A style change with nothing pending schedules nothing.
    onMutation([{ target: thumb }]);
    assert.equal(flushes.length, 0);

    // Navigation stops the watch.
    abortPendingTileDomLabels();
    assert.equal(disconnects, 1);
    assert.equal(observerCount, 1);

    // Without documentElement the body is watched instead; without either, nothing.
    const fakeDoc = globals['document'] as Record<string, unknown>;
    delete fakeDoc['documentElement'];
    fakeDoc['body'] = {};
    updateMountedTileDom('lateDom0001', '2.1M views • 3 days ago');
    assert.equal(observerCount, 2);
    delete fakeDoc['body'];
    updateMountedTileDom('lateDom0001', '2.1M views • 3 days ago');
    assert.equal(observerCount, 2);
  });

  test('abortPendingTileDomLabels drops queued labels and lets later flushes schedule again', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame'], () => {
      abortPendingTileDomLabels();
    });

    let rafCalls = 0;
    const capturedFlushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => {
      rafCalls++;
      capturedFlushes.push(cb);
      return rafCalls;
    };

    const lineA = { textContent: '' };
    const tileA = {
      querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? lineA : null),
    };
    const thumbA = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/tileDomA001/oar2.jpg")' },
      closest: (sel: string) => (sel === SHORT_CARD_SELECTOR ? tileA : null),
    };
    let scanCount = 0;
    globals['document'] = {
      querySelectorAll: (sel: string) => {
        scanCount++;
        return sel.includes('/tileDomA001/') ? [thumbA] : [];
      },
    };

    updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago');
    assert.equal(rafCalls, 1);
    abortPendingTileDomLabels();
    capturedFlushes[0]?.();
    assert.equal(lineA.textContent, '', 'aborted label never lands');
    assert.equal(scanCount, 0, 'aborted flush scans nothing');

    // A later label schedules a fresh flush: the abort reset the flag.
    updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago');
    assert.equal(rafCalls, 2, 'flush schedules again after abort');
    capturedFlushes[1]?.();
    assert.equal(lineA.textContent, '1.2M views • 1 day ago');
  });

  test('keeps a missed label queued after the retry budget and lands it on a later style change', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame', 'MutationObserver', 'setTimeout'], () => {
      abortPendingTileDomLabels();
    });

    const flushes: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => flushes.push(cb);
    const timers: Array<() => void> = [];
    globals['setTimeout'] = ((cb: () => void) => {
      timers.push(cb);
      return timers.length;
    }) as unknown as typeof setTimeout;
    let onMutation: (records: Array<{ target: unknown }>) => void = () => {};
    globals['MutationObserver'] = class {
      constructor(cb: (records: Array<{ target: unknown }>) => void) {
        onMutation = cb;
      }
      observe(): void {}
      disconnect(): void {}
    };
    const line = { textContent: '' };
    const tile = { querySelector: (sel: string) => (sel.includes('yt-formatted-string') ? line : null) };
    const thumb = {
      style: { backgroundImage: 'url("https://i.ytimg.com/vi/retryDom001/oar2.jpg")' },
      closest: (sel: string) => (sel === SHORT_CARD_SELECTOR ? tile : null),
    };
    let mounted = false;
    globals['document'] = {
      documentElement: {},
      querySelectorAll: (sel: string) => (mounted && sel.includes('/retryDom001/') ? [thumb] : []),
    };

    updateMountedTileDom('retryDom001', '3.3M views • 6 days ago');
    flushes.shift()?.();
    // The tile is not mounted for the whole retry budget: the label stays.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      timers.shift()?.();
    }
    assert.equal(timers.length, 0);
    assert.equal(line.textContent, '');

    // The thumbnail loads later: the watched style change flushes the label.
    mounted = true;
    onMutation([{ target: thumb }]);
    flushes.shift()?.();
    assert.equal(line.textContent, '3.3M views • 6 days ago');

    // A label that lands resets the budget: the next miss starts retrying again.
    mounted = false;
    updateMountedTileDom('retryDom002', '4.4M views • 7 days ago');
    flushes.shift()?.();
    assert.equal(timers.length, 1);
  });

  test('a flush with no document or no querySelectorAll drops labels without throwing', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'requestAnimationFrame'], () => {
      abortPendingTileDomLabels();
    });

    // No requestAnimationFrame: the flush runs synchronously.
    delete globals['requestAnimationFrame'];
    delete globals['document'];
    assert.doesNotThrow(() => updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago'));

    globals['document'] = {};
    assert.doesNotThrow(() => updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago'));
  });
});
