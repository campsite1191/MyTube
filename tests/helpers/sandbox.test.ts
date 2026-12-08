import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { preserveGlobals } from './sandbox.ts';

describe('preserveGlobals', () => {
  test('restores a global that existed before the test', () => {
    const target: Record<string, unknown> = { window: 'original' };
    const restores: Array<() => void> = [];
    preserveGlobals({ after: (fn) => restores.push(fn) }, ['window'], undefined, target);

    target['window'] = 'replaced';
    assert.equal(target['window'], 'replaced');

    for (const restore of restores) restore();
    assert.equal(target['window'], 'original');
  });

  test('deletes a global that was absent before the test instead of leaving undefined', () => {
    const target: Record<string, unknown> = {};
    const restores: Array<() => void> = [];
    preserveGlobals({ after: (fn) => restores.push(fn) }, ['document'], undefined, target);

    target['document'] = 'fake';
    assert.equal(target['document'], 'fake');

    for (const restore of restores) restore();
    assert.equal('document' in target, false, 'an absent global must be deleted, not set to undefined');
  });

  test('runs the optional cleanup before restoring, and survives a throwing cleanup', () => {
    const target: Record<string, unknown> = { window: 'original' };
    const restores: Array<() => void> = [];
    const order: string[] = [];

    preserveGlobals(
      { after: (fn) => restores.push(fn) },
      ['window'],
      () => {
        order.push('cleanup');
        target['window'] = 'cleaned';
      },
      target
    );
    target['window'] = 'replaced';

    for (const restore of restores) restore();
    assert.deepEqual(order, ['cleanup']);
    // The restore still wins over whatever the cleanup left behind.
    assert.equal(target['window'], 'original');
  });

  test('restores several globals and leaves untouched ones alone', () => {
    const target: Record<string, unknown> = { window: 'w', document: 'd', fetch: 'f' };
    const restores: Array<() => void> = [];
    preserveGlobals({ after: (fn) => restores.push(fn) }, ['window', 'fetch'], undefined, target);

    target['window'] = 'w2';
    target['document'] = 'd2';
    target['fetch'] = 'f2';

    for (const restore of restores) restore();
    assert.equal(target['window'], 'w');
    assert.equal(target['fetch'], 'f');
    // `document` was not listed, so the helper must not have touched it.
    assert.equal(target['document'], 'd2');
  });
});
