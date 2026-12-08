import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  API_REQUEST_TIMEOUT_MS,
  LIST_REQUEST_TIMEOUT_MS,
  withRequestTimeout,
} from '../../mods/core/request-timeout.ts';

/** The reason a signal aborts with, whether it already aborted or aborts later. */
function abortReason(signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return Promise.resolve(signal.reason);
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(signal.reason), { once: true });
  });
}

describe('withRequestTimeout', () => {
  test('bounds a request with a deadline when the caller has no signal', async () => {
    const signal = withRequestTimeout(undefined, 5);
    assert.equal(signal.aborted, false);
    const reason = await abortReason(signal);
    assert.equal((reason as DOMException).name, 'TimeoutError');
  });

  test('keeps the navigation reason when the caller aborts before the deadline', async () => {
    const navigation = new AbortController();
    const signal = withRequestTimeout(navigation.signal);
    const pending = abortReason(signal);
    navigation.abort(new DOMException('The operation was aborted.', 'AbortError'));
    const reason = await pending;
    assert.equal((reason as DOMException).name, 'AbortError');
  });

  test('uses a short deadline for the addon APIs and a longer one for the list downloads', () => {
    assert.equal(API_REQUEST_TIMEOUT_MS, 10_000);
    assert.equal(LIST_REQUEST_TIMEOUT_MS, 30_000);
    assert.ok(LIST_REQUEST_TIMEOUT_MS > API_REQUEST_TIMEOUT_MS);
  });
});
