/** Options for {@link waitFor}. */
export interface WaitForOptions {
  /** Wall-clock budget before the wait fails. */
  timeoutMs?: number;
  /** Delay between predicate checks. */
  intervalMs?: number;
  /** Human-readable condition included in the timeout error. */
  message?: string;
}

/**
 * Polls `predicate` until it is truthy. Unlike ad-hoc sleeps in tests, a
 * timeout always fails with the condition that never became true.
 *
 * Uses real timers; do not call it while `t.mock.timers` is enabled.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: WaitForOptions = {}
): Promise<void> {
  const { timeoutMs = 5000, intervalMs = 10, message = 'condition' } = options;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
