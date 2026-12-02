import { NOOP } from '../core/lifecycle.ts';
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
  const targetWindow = typeof window !== 'undefined' ? window : undefined;

  whenYttvReady(patchResolveCommand);
  targetWindow?.addEventListener?.('hashchange', patchResolveCommand);
  targetDocument.addEventListener('keydown', ensureResolveHooksOnActionKey, true);
  targetDocument.addEventListener('click', patchResolveCommand, true);

  return () => {
    targetWindow?.removeEventListener?.('hashchange', patchResolveCommand);
    targetDocument.removeEventListener?.('keydown', ensureResolveHooksOnActionKey, true);
    targetDocument.removeEventListener?.('click', patchResolveCommand, true);
    uiHooksInstalled = false;
  };
}
