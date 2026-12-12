import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { diagReport } from '../../mods/core/diag-report.ts';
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
