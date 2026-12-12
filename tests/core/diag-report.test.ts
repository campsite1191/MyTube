import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { diagCapture, diagCapturePayloads, diagReport } from '../../mods/core/diag-report.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('diagReport', () => {
  test('posts JSON fire-and-forget and swallows sync/async failures', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['fetch']);

    const calls: Array<{ url: string; init: { method: string; body: string } }> = [];
    globals['fetch'] = async (url: string, init: { method: string; body: string }) => {
      calls.push({ url, init });
      return new Response('ok');
    };
    diagReport('kind1', { a: 1 });
    assert.equal(calls.length, 1);
    assert.match(calls[0]?.url ?? '', /:8797\/diag$/);
    assert.equal(calls[0]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0]?.init.body ?? '{}'), { kind: 'kind1', data: { a: 1 } });

    // Async rejection is caught (no unhandled rejection).
    globals['fetch'] = async () => {
      throw new Error('down');
    };
    diagReport('kind2', null);
    await Promise.resolve();

    // Synchronous throw (fetch unavailable) is caught too.
    globals['fetch'] = () => {
      throw new Error('no fetch');
    };
    assert.doesNotThrow(() => diagReport('kind3', null));

    // Undefined data stringifies to the literal fallback label.
    globals['fetch'] = async () => new Response('ok');
    diagReport('undef', undefined);
  });

  test('renders reports into a capped on-screen overlay and survives circular data', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['fetch', 'document']);
    globals['fetch'] = async () => new Response('ok');

    const el = { id: '', style: { cssText: '' }, textContent: '' };
    globals['document'] = {
      getElementById: (id: string) => (el.id === id ? el : null),
      createElement: () => el,
      documentElement: {
        appendChild: (child: { id: string }) => {
          el.id = child.id;
        },
      },
    };

    diagReport('first', { a: 1 });
    assert.equal(el.id, 'tt-diag');
    assert.match(el.textContent, /first: \{"a":1\}/);

    for (let i = 0; i < 7; i++) diagReport(`k${i}`, i);
    const lines = el.textContent.split('\n');
    assert.equal(lines.length, 6);
    assert.match(lines[5] ?? '', /k6: 6/);

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    assert.doesNotThrow(() => diagReport('circ', circular));
    assert.match(el.textContent, /circ: \(unserializable\)/);

    // A document whose accessors throw must not propagate into callers.
    globals['document'] = {
      getElementById: () => {
        throw new Error('nope');
      },
      createElement: () => el,
      documentElement: { appendChild: () => {} },
    };
    assert.doesNotThrow(() => diagReport('boom', { x: 1 }));
  });
});

describe('diagCapture chunked overlay rotation', () => {
  const installCaptureFakes = (t: { after: (fn: () => void) => void }) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'setInterval', 'clearInterval', 'fetch', 'WebSocket']);
    const el = { id: '', style: { cssText: '' }, textContent: '' };
    globals['document'] = {
      getElementById: (id: string) => (el.id === id ? el : null),
      createElement: () => el,
      documentElement: {
        appendChild: (child: { id: string }) => {
          el.id = child.id;
        },
      },
    };
    globals['fetch'] = async () => new Response('ok');
    globals['WebSocket'] = class {
      readyState = 0;
      send(): void {}
    };
    const intervalCbs: Array<() => void> = [];
    globals['setInterval'] = ((cb: () => void) => {
      intervalCbs.push(cb);
      return intervalCbs.length;
    }) as unknown as typeof setInterval;
    globals['clearInterval'] = (() => {}) as unknown as typeof clearInterval;
    const step = (): void => {
      for (const cb of [...intervalCbs]) cb();
    };
    const collect = (): string[] => {
      const seen: string[] = [el.textContent];
      for (let i = 0; i < 60 && !el.textContent.startsWith('CAPDONE'); i++) {
        step();
        seen.push(el.textContent);
      }
      return seen;
    };
    return { el, intervalCbs, step, collect };
  };

  const reassemble = (seen: string[]): Array<{ kind: string; text: string; sum: number }> => {
    const byKind = new Map<string, { sum: number; parts: Map<number, string> }>();
    for (const entry of seen) {
      const [head, ...body] = entry.split('\n');
      const match = /^CAP (\S+) (\d+)\/(\d+) sum=(\d+)$/.exec(head ?? '');
      if (!match) continue;
      const kind = match[1] as string;
      const index = Number(match[2]);
      const record = byKind.get(kind) ?? { sum: Number(match[4]), parts: new Map<number, string>() };
      record.parts.set(index, body.join(''));
      byKind.set(kind, record);
    }
    return [...byKind.entries()].map(([kind, record]) => ({
      kind,
      sum: record.sum,
      text: [...record.parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, value]) => value)
        .join(''),
    }));
  };

  const checksumOf = (text: string): number => {
    let sum = 0;
    for (let i = 0; i < text.length; i++) sum = (sum + text.charCodeAt(i) * (i + 1)) % 997;
    return sum;
  };

  test('websocket capture channel opens once, sends when open, and resets on error', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'setInterval', 'clearInterval', 'fetch', 'WebSocket']);
    const el = { id: '', style: { cssText: '' }, textContent: '' };
    globals['document'] = {
      getElementById: (id: string) => (el.id === id ? el : null),
      createElement: () => el,
      documentElement: {
        appendChild: (child: { id: string }) => {
          el.id = child.id;
        },
      },
    };
    globals['fetch'] = async () => new Response('ok');
    const intervalCbs: Array<() => void> = [];
    globals['setInterval'] = ((cb: () => void) => {
      intervalCbs.push(cb);
      return intervalCbs.length;
    }) as unknown as typeof setInterval;
    globals['clearInterval'] = (() => {}) as unknown as typeof clearInterval;

    class FakeWs {
      static instances: FakeWs[] = [];
      static failConstructor = false;
      readyState = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        if (FakeWs.failConstructor) throw new Error('ws blocked');
        FakeWs.instances.push(this);
      }
      send(data: string): void {
        this.sent.push(data);
      }
    }
    globals['WebSocket'] = FakeWs;

    diagCapture('ws1', 'hello');
    assert.equal(FakeWs.instances.length, 1);
    const ws = FakeWs.instances[0] as FakeWs;
    // Still connecting on the next capture: no send attempted.
    diagCapture('ws2', 'queued-behind');
    assert.equal(ws.sent.length, 0);
    // Open flushes the first capture; the queued rotation drains normally.
    ws.readyState = 1;
    ws.onopen?.();
    assert.equal(ws.sent.length, 1);
    assert.match(ws.sent[0] ?? '', /"kind":"ws1"/);
    diagCapture('ws3', 'after-open');
    assert.equal(ws.sent.length, 2);
    // Error resets the channel; the next capture dials a fresh socket.
    ws.onerror?.();
    diagCapture('ws4', 'redial');
    assert.equal(FakeWs.instances.length, 2);
    // A stale onopen after error must not throw (optional-send guard).
    assert.doesNotThrow(() => ws.onopen?.());
    // Constructor failure is swallowed.
    const ws2 = FakeWs.instances[1] as FakeWs;
    ws2.onerror?.();
    FakeWs.failConstructor = true;
    assert.doesNotThrow(() => diagCapture('ws5', 'boom'));
    FakeWs.failConstructor = false;
    // Drain the rotation queue so later tests start clean.
    for (let i = 0; i < 30 && !el.textContent.startsWith('CAPDONE'); i++) {
      for (const cb of [...intervalCbs]) cb();
    }
  });

  test('rotates chunks, queues a second capture, and stops cleanly', (t) => {
    const { el, intervalCbs, step } = installCaptureFakes(t);
    diagCapture('alpha', 'x'.repeat(2000));
    assert.match(el.textContent, /^CAP alpha 1\/2 sum=\d+/);
    diagCapture('beta', 'short-b');
    step();
    assert.match(el.textContent, /^CAP alpha 2\/2 sum=\d+/);
    step();
    assert.match(el.textContent, /^CAP beta 1\/1 sum=\d+/);
    step();
    assert.match(el.textContent, /^CAPDONE beta chunks=1/);
    // Timer callback after completion is a harmless no-op.
    const doneText = el.textContent;
    step();
    assert.equal(el.textContent, doneText);
    assert.equal(intervalCbs.length, 1);
  });

  test('empty capture completes immediately without starting a timer', (t) => {
    const { el, intervalCbs } = installCaptureFakes(t);
    diagCapture('empty', '');
    assert.match(el.textContent, /^CAPDONE empty chunks=0/);
    assert.equal(intervalCbs.length, 0);
  });

  test('survives a missing document', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'setInterval', 'clearInterval', 'fetch']);
    globals['fetch'] = async () => new Response('ok');
    const intervalCbs: Array<() => void> = [];
    globals['setInterval'] = ((cb: () => void) => {
      intervalCbs.push(cb);
      return intervalCbs.length;
    }) as unknown as typeof setInterval;
    globals['clearInterval'] = (() => {}) as unknown as typeof clearInterval;
    delete globals['document'];
    assert.doesNotThrow(() => diagCapture('nodoc', 'hello'));
    for (const cb of intervalCbs) cb();
    assert.doesNotThrow(() => diagCapturePayloads({}));
  });

  test('captures reduced streaming formats from a player payload', (t) => {
    const { collect } = installCaptureFakes(t);
    diagCapturePayloads({
      streamingData: {
        adaptiveFormats: [
          { itag: 137, mimeType: 'video/mp4', url: 'https://x?sig=1', fps: 30, foo: 'drop' },
          { itag: 140, mimeType: 'audio/mp4', audioTrack: { id: 'en.4' } },
          'junk-entry',
          null,
        ],
      },
    });
    const captured = reassemble(collect());
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.kind, 'formats');
    assert.equal(captured[0]?.sum, checksumOf(captured[0]?.text ?? ''));
    assert.deepEqual(JSON.parse(captured[0]?.text ?? '{}'), {
      adaptiveFormats: [
        { itag: 137, mimeType: 'video/mp4', fps: 30 },
        { itag: 140, mimeType: 'audio/mp4', audioTrack: { id: 'en.4' } },
        {},
        {},
      ],
    });
  });

  test('captures formats nested under playerResponse', (t) => {
    const { collect } = installCaptureFakes(t);
    diagCapturePayloads({
      playerResponse: { streamingData: { adaptiveFormats: [{ itag: 248, mimeType: 'video/webm' }] } },
    });
    const captured = reassemble(collect());
    assert.equal(captured[0]?.kind, 'formats');
  });

  test('captures a sanitized reel overlay and timely actions', (t) => {
    const { collect } = installCaptureFakes(t);
    diagCapturePayloads({
      overlay: {
        reelPlayerOverlayRenderer: {
          buttonBar: { list: [1, 'two'] },
          trackingParams: 'drop-me',
          deep: { url: 'https://i/y.jpg?sqp=1', clickTrackingParams: 'drop-me-too' },
        },
      },
    });
    const reel = reassemble(collect());
    assert.equal(reel[0]?.kind, 'reel');
    assert.deepEqual(JSON.parse(reel[0]?.text ?? '{}'), {
      buttonBar: { list: [1, 'two'] },
      deep: { url: 'https://i/y.jpg' },
    });

    diagCapturePayloads({
      playerOverlays: {
        playerOverlayRenderer: {
          timelyActionRenderers: [{ timelyActionRenderer: { title: { simpleText: 'Skip intro' } } }],
        },
      },
    });
    const timely = reassemble(collect());
    assert.equal(timely[0]?.kind, 'timely');
    assert.match(timely[0]?.text ?? '', /Skip intro/);
  });

  test('ignores plain payloads, overly deep overlays, and circular formats', (t) => {
    const { el, intervalCbs, collect } = installCaptureFakes(t);
    diagCapturePayloads({ plain: true });
    assert.equal(el.textContent, '');
    assert.equal(intervalCbs.length, 0);

    let deep: Record<string, unknown> = { reelPlayerOverlayRenderer: { buttonBar: {} } };
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    diagCapturePayloads(deep);
    assert.equal(el.textContent, '');
    assert.equal(intervalCbs.length, 0);

    const circular: Record<string, unknown> = { itag: 999 };
    circular['audioTrack'] = circular;
    assert.doesNotThrow(() => diagCapturePayloads({ streamingData: { adaptiveFormats: [circular] } }));
    collect();
    assert.equal(el.textContent, '');
  });
});
