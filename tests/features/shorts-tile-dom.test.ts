import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  abortPendingTileDomLabels,
  getTileStyleText,
  SHORT_CARD_SELECTOR,
  updateMountedTileDom,
} from '../../mods/features/shorts-tile-dom.ts';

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
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    t.after(() => {
      abortPendingTileDomLabels();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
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

  test('abortPendingTileDomLabels drops queued labels and lets later flushes schedule again', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    t.after(() => {
      abortPendingTileDomLabels();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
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

  test('a flush with no document or no querySelectorAll drops labels without throwing', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevRaf = globals['requestAnimationFrame'];
    t.after(() => {
      abortPendingTileDomLabels();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevRaf === undefined) delete globals['requestAnimationFrame'];
      else globals['requestAnimationFrame'] = prevRaf;
    });

    // No requestAnimationFrame: the flush runs synchronously.
    delete globals['requestAnimationFrame'];
    delete globals['document'];
    assert.doesNotThrow(() => updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago'));

    globals['document'] = {};
    assert.doesNotThrow(() => updateMountedTileDom('tileDomA001', '1.2M views • 1 day ago'));
  });
});
