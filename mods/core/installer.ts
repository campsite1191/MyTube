/**
 * The ceremony every feature's `install*` entrypoint repeats: skip a second
 * call, skip when the page lacks the DOM the feature needs, mark the feature
 * installed, and hand back an uninstall that runs the feature's teardown
 * exactly once and clears the flag so a later install works again.
 *
 * Only the ceremony lives here. Each feature keeps its own guard conditions,
 * teardown statements and teardown order — those are the parts that differ and
 * the parts worth reading at the call site.
 */
import { NOOP } from './lifecycle.ts';

/** The uninstall an `install*` entrypoint returns. Idempotent. */
export type Uninstall = () => void;

/**
 * Builds one feature's `install*` entrypoint from the shared ceremony.
 *
 * `setup` runs once per install and returns the feature's teardown (or
 * nothing, for a feature that only injects a stylesheet). The teardown runs at
 * most once, and the installed flag clears only after it has run — so a
 * teardown that throws still leaves the feature installable again, and a
 * second uninstall cannot run it twice.
 *
 * @param setup - The install body; returns its teardown, or nothing.
 * @param canInstall - Extra precondition (usually a DOM check); when it
 *   returns false the install is skipped and returns `NOOP`.
 * @returns The `install*` function: idempotent, returning `NOOP` while already
 *   installed or when `canInstall` says no.
 */
export function createInstaller(
  // `| void` is the point, not a slip: a feature that only installs (a
  // stylesheet, a one-shot seed) returns nothing, and `() => void` is not
  // assignable to `() => Uninstall | undefined`.
  // biome-ignore lint/suspicious/noConfusingVoidType: an optional teardown is a void return
  setup: () => Uninstall | void,
  canInstall: () => boolean = () => true
): () => Uninstall {
  let installed = false;

  return () => {
    if (installed || !canInstall()) return NOOP;
    installed = true;

    let teardown: Uninstall | undefined;
    try {
      const result = setup();
      teardown = typeof result === 'function' ? result : undefined;
    } catch (error) {
      // A half-finished install must not leave the feature marked installed,
      // or it could never be installed again in this session.
      installed = false;
      throw error;
    }

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      try {
        teardown?.();
      } finally {
        installed = false;
      }
    };
  };
}
