/**
 * Global save/restore for tests that swap out `window`, `document`, `fetch`
 * and friends. A test names the globals it is about to touch; the sandbox
 * snapshots their current values and puts them back after the test, including
 * the distinction the hand-written blocks kept getting wrong: a global that was
 * absent is deleted again rather than set to `undefined`.
 *
 *   preserveGlobals(t, ['window', 'document']);
 *   globals['window'] = fakeWindow;      // ...the test's own setup
 *
 * Restoration runs through `t.after`, so it happens even when the test throws.
 * An optional `cleanup` runs before the restore, for tests that also have to
 * tear down something they installed.
 */

/** A test context that can register cleanup hooks, as `node:test` provides. */
export interface CleanupScope {
  after: (fn: () => void) => void;
}

/**
 * Snapshots `names` on `globalThis` and restores them after the test.
 *
 * @param t - The running test, which owns the restore hook.
 * @param names - Global names the test may assign or delete.
 * @param cleanup - Optional teardown to run before the globals are restored.
 * @param target - The object holding the globals; defaults to `globalThis`.
 */
export function preserveGlobals(
  t: CleanupScope,
  names: readonly string[],
  cleanup?: () => void,
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): void {
  const saved = names.map((name) => ({ name, present: name in target, value: target[name] }));

  t.after(() => {
    cleanup?.();
    for (const { name, present, value } of saved) {
      if (present) target[name] = value;
      else delete target[name];
    }
  });
}
