import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  preconnectOrigins,
  scheduleIdleWork,
  schedulePostFirstPaint,
  waitForDomReady,
} from '../../mods/core/idle-scheduler.ts';

describe('schedulePostFirstPaint', () => {
  test('runs synchronously when window is unavailable (SSR / Node)', () => {
    let called = false;
    schedulePostFirstPaint(() => {
      called = true;
    });
    assert.equal(called, true);
  });

  test('uses requestIdleCallback when provided on window', (t) => {
    let idleTimeout: number | undefined;
    let called = false;
    (globalThis as Record<string, unknown>)['window'] = {
      requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => {
        idleTimeout = opts?.timeout;
        cb();
        return 1;
      },
    };
    t.after(() => {
      delete (globalThis as Record<string, unknown>)['window'];
    });

    schedulePostFirstPaint(() => {
      called = true;
    });
    assert.equal(called, true);
    assert.equal(idleTimeout, 1000);
  });

  test('falls back to setTimeout when requestIdleCallback is absent', async () => {
    const prevWindow = (globalThis as Record<string, unknown>)['window'];
    (globalThis as Record<string, unknown>)['window'] = {};
    let called = false;

    try {
      await new Promise<void>((resolve) => {
        schedulePostFirstPaint(() => {
          called = true;
          resolve();
        });
        assert.equal(called, false);
      });
      assert.equal(called, true);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>)['window'];
      } else {
        (globalThis as Record<string, unknown>)['window'] = prevWindow;
      }
    }
  });
});

describe('preconnectOrigins', () => {
  test('appends unique preconnect link tags with matching CORS vs no-cors credential mode and ignores missing DOM', () => {
    assert.doesNotThrow(() => preconnectOrigins(['https://sponsor.ajay.app'], true, undefined));

    const appended: Array<{ rel?: string; href?: string; crossOrigin?: string }> = [];
    const fakeDoc = {
      head: {
        appendChild: (node: { rel?: string; href?: string; crossOrigin?: string }) => {
          appended.push(node);
          return node;
        },
      },
      querySelector: (selector: string) =>
        appended.find((item) => {
          const mode = item.crossOrigin === 'anonymous' ? '[crossorigin="anonymous"]' : ':not([crossorigin])';
          return selector === `link[rel="preconnect"][href="${item.href}"]${mode}`;
        }) ?? null,
      createElement: () => ({}),
    } as unknown as Document;

    preconnectOrigins(
      ['https://sponsor.ajay.app', 'https://returnyoutubedislikeapi.com', 'https://sponsor.ajay.app'],
      true,
      fakeDoc
    );
    preconnectOrigins(['https://dearrow-thumb.ajay.app', 'https://dearrow-thumb.ajay.app'], false, fakeDoc);
    assert.equal(appended.length, 3);
    assert.deepEqual(appended[0], {
      rel: 'preconnect',
      href: 'https://sponsor.ajay.app',
      crossOrigin: 'anonymous',
    });
    assert.deepEqual(appended[1], {
      rel: 'preconnect',
      href: 'https://returnyoutubedislikeapi.com',
      crossOrigin: 'anonymous',
    });
    assert.deepEqual(appended[2], {
      rel: 'preconnect',
      href: 'https://dearrow-thumb.ajay.app',
    });

    // Empty origins are skipped, querySelector-less DOMs append safely, and global document is used by default.
    const noQueryAppended: unknown[] = [];
    const noQueryDoc = {
      head: { appendChild: (n: unknown) => noQueryAppended.push(n) },
      createElement: () => ({}),
    } as unknown as Document;
    preconnectOrigins(['', 'https://fonts.gstatic.com'], true, noQueryDoc);
    assert.equal(noQueryAppended.length, 1);

    const prevDocument = (globalThis as Record<string, unknown>)['document'];
    try {
      (globalThis as Record<string, unknown>)['document'] = noQueryDoc;
      preconnectOrigins(['https://www.youtube.com']);
      assert.equal(noQueryAppended.length, 2);
      delete (globalThis as Record<string, unknown>)['document'];
      assert.doesNotThrow(() => preconnectOrigins(['https://www.youtube.com']));
    } finally {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>)['document'];
      else (globalThis as Record<string, unknown>)['document'] = prevDocument;
    }
  });
});

describe('waitForDomReady', () => {
  test('resolves immediately when document is missing or not loading', async (t) => {
    const prevDocument = (globalThis as Record<string, unknown>)['document'];
    t.after(() => {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>)['document'];
      } else {
        (globalThis as Record<string, unknown>)['document'] = prevDocument;
      }
    });

    await waitForDomReady();

    (globalThis as Record<string, unknown>)['document'] = { readyState: 'interactive' };
    await waitForDomReady();

    (globalThis as Record<string, unknown>)['document'] = { readyState: 'complete' };
    await waitForDomReady();
  });

  test('waits for DOMContentLoaded when document.readyState is loading', async (t) => {
    const prevDocument = (globalThis as Record<string, unknown>)['document'];
    t.after(() => {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>)['document'];
      } else {
        (globalThis as Record<string, unknown>)['document'] = prevDocument;
      }
    });

    let listener: (() => void) | undefined;
    let capturedOptions: { once?: boolean } | undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      readyState: 'loading',
      addEventListener: (event: string, cb: () => void, opts?: { once?: boolean }) => {
        if (event === 'DOMContentLoaded') {
          listener = cb;
          capturedOptions = opts;
        }
      },
    };

    let settled = false;
    const readyPromise = waitForDomReady().then(() => {
      settled = true;
    });

    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(typeof listener, 'function');
    assert.deepEqual(capturedOptions, { once: true });

    listener?.();
    await readyPromise;
    assert.equal(settled, true);
  });
});

describe('scheduleIdleWork', () => {
  test('runs synchronously when window is unavailable and supports idempotent cancel', () => {
    let called = false;
    const cancel = scheduleIdleWork(() => {
      called = true;
    });
    assert.equal(called, true);
    cancel();
    cancel();
  });

  test('does nothing when the signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const cancel = scheduleIdleWork(() => {
      called = true;
    }, controller.signal);
    assert.equal(called, false);
    cancel();
    assert.equal(called, false);
  });

  test('uses requestIdleCallback when provided on window and honors cancelIdleCallback', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    let captured: (() => void) | undefined;
    let idleTimeout: number | undefined;
    let cancelledHandle: number | undefined;
    globals['window'] = {
      requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => {
        captured = cb;
        idleTimeout = opts?.timeout;
        return 1;
      },
    };
    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    });

    let called = false;
    const activeCtrl = new AbortController();
    scheduleIdleWork(() => {
      called = true;
    }, activeCtrl.signal);
    assert.equal(called, false);
    assert.equal(idleTimeout, 1000);
    assert.equal(typeof captured, 'function');
    captured?.();
    assert.equal(called, true);

    // Cancel invokes cancelIdleCallback when available and prevents a late callback from running.
    let called2 = false;
    let captured2: (() => void) | undefined;
    globals['window'] = {
      requestIdleCallback: (cb: () => void) => {
        captured2 = cb;
        return 2;
      },
      cancelIdleCallback: (handle: number) => {
        cancelledHandle = handle;
      },
    };
    const cancel2 = scheduleIdleWork(() => {
      called2 = true;
    });
    cancel2();
    captured2?.();
    assert.equal(cancelledHandle, 2);
    assert.equal(called2, false);
  });

  test('falls back to setTimeout when requestIdleCallback is absent and skips on abort', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    globals['window'] = {};
    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
    });

    const controller = new AbortController();
    let called = false;
    scheduleIdleWork(() => {
      called = true;
    }, controller.signal);
    controller.abort();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(called, false);

    // Without abort, the setTimeout fallback runs the task.
    let called2 = false;
    scheduleIdleWork(() => {
      called2 = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(called2, true);
  });
});
