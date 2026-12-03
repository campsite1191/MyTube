import { NOOP, onNavigation } from '../core/lifecycle.ts';
import { registerCommandDispatcher, whenYttvReady } from '../core/yttv-bridge.ts';
import resolveCommand, { patchResolveCommand } from './resolve-command.ts';

let uiHooksInstalled = false;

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
