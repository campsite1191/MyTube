import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { waitFor } from './wait.ts';

describe('waitFor', () => {
  test('resolves once the predicate becomes truthy', async () => {
    let calls = 0;
    await waitFor(
      () => {
        calls++;
        return calls >= 2;
      },
      { intervalMs: 1 }
    );
    assert.equal(calls, 2);
  });

  test('fails with the awaited condition when the deadline expires', async () => {
    await assert.rejects(
      waitFor(() => false, { timeoutMs: 10, intervalMs: 2, message: 'the test condition' }),
      {
        message: 'Timed out after 10ms waiting for the test condition',
      }
    );
  });
});
