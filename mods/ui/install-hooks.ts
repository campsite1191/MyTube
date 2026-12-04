/**
 * UI hook installer: keeps YouTube TV's `resolveCommand` patched across the
 * app's lifetime. YouTube rebuilds its modules on navigation and lazily on
 * interaction, so a single patch at bootstrap would silently stop working —
 * this re-patches on navigation, on any click, and on remote-control action
 * keys, which are the moments a fresh resolver can appear.
 */
import { NOOP, onNavigation } from '../core/lifecycle.ts';
import { registerCommandDispatcher, whenYttvReady } from '../core/yttv-bridge.ts';
import resolveCommand, { patchResolveCommand } from './resolve-command.ts';

let uiHooksInstalled = false;

/**
 * Keydown handler that re-patches `resolveCommand` when the user presses an
 * action key. TV remotes report activation as Enter/Space, but the keyCode
 * variants matter: 23 is the Android TV "DPAD_CENTER" key, which some remotes
 * send instead of Enter (13).
 */
export function ensureResolveHooksOnActionKey(event: KeyboardEvent): void {
  if (
    event.key === 'Enter' ||
    event.key === ' ' ||
    event.keyCode === 13 ||
    event.keyCode === 23 ||
    event.keyCode === 32
  ) {
    patchResolveCommand();
  }
}

/**
 * Installs the UI hooks (idempotent — a second call is a no-op) and returns a
 * teardown that removes the listeners and navigation subscription. Capture
 * phase is deliberate: the patch must be in place before YouTube's own
 * handlers run the command for the click/keypress.
 */
export function installUiHooks(): () => void {
  if (uiHooksInstalled || typeof document === 'undefined') return NOOP;
  uiHooksInstalled = true;
  registerCommandDispatcher(resolveCommand);

  const targetDocument = document;
  const installAbort = new AbortController();

  whenYttvReady(patchResolveCommand);
  // Shared navigation signal (hashchange, popstate, pushState, replaceState):
  // SPA navigations via history.pushState fire no hashchange, so a direct
  // hashchange listener silently missed re-patching resolveCommand.
  targetDocument.addEventListener('keydown', ensureResolveHooksOnActionKey, {
    capture: true,
    signal: installAbort.signal,
  });
  targetDocument.addEventListener('click', patchResolveCommand, { capture: true, signal: installAbort.signal });

  // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
  // so uninstall still unsubscribes from navigation before aborting the
  // install signal, and keeps running every teardown even if one throws.
  const stack = new DisposableStack();
  stack.defer(() => {
    uiHooksInstalled = false;
  });
  stack.defer(() => installAbort.abort());
  stack.defer(onNavigation(patchResolveCommand));

  return () => stack.dispose();
}
