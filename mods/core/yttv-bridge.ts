import type { CurrentIdentityService, KabukiInnerTubeClient, YttvResolveCommandHost } from '../types/yttv.ts';
import { isObjectLike } from '../utils/type-guards.ts';
import { onAbort, scheduleAbortableTimeout } from './lifecycle.ts';

const cachedServicesMaps = new WeakMap<object, Map<string, unknown>>();

function getYttvServicesMap(): Map<string, unknown> | null {
  const yttv = typeof window !== 'undefined' ? window._yttv : undefined;
  if (!yttv) return null;
  const cached = cachedServicesMaps.get(yttv);
  if (cached) return cached;
  for (const entry of Object.values(yttv)) {
    if (isObjectLike(entry) && entry.mappings instanceof Map) {
      const map = entry.mappings as Map<string, unknown>;
      cachedServicesMaps.set(yttv, map);
      return map;
    }
  }
  return null;
}

export function getKabukiInnerTubeClient(): KabukiInnerTubeClient | null {
  const client = getYttvServicesMap()?.get('KabukiInnerTubeClient');
  if (isObjectLike(client) && typeof client.fetch === 'function') {
    return client as unknown as KabukiInnerTubeClient;
  }
  return null;
}

export function getCurrentIdentityService(): CurrentIdentityService | null {
  const service = getYttvServicesMap()?.get('CurrentIdentityService');
  if (isObjectLike(service) && typeof service.get === 'function') {
    return service as unknown as CurrentIdentityService;
  }
  return null;
}

export function findResolveCommandHost(): YttvResolveCommandHost | null {
  const yttv = typeof window !== 'undefined' ? window._yttv : undefined;
  if (!yttv) return null;
  for (const entry of Object.values(yttv)) {
    if (isObjectLike(entry) && isObjectLike(entry.instance) && typeof entry.instance.resolveCommand === 'function') {
      return entry as unknown as YttvResolveCommandHost;
    }
  }
  return null;
}

const yttvReadyCallbacks = new Set<() => void>();
let yttvWatcherActive = false;

function isYttvPopulated(): boolean {
  return Boolean(findResolveCommandHost());
}

/**
 * Invokes `callback` once `window._yttv` and its command host finish initializing.
 */
export function whenYttvReady(callback: () => void): void {
  if (isYttvPopulated()) {
    callback();
    return;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  yttvReadyCallbacks.add(callback);
  if (yttvWatcherActive) return;
  yttvWatcherActive = true;

  let attempts = 0;
  const maxAttempts = 150;
  const readyAbort = new AbortController();
  let pollAbort: AbortController | null = null;
  onAbort(readyAbort.signal, () => pollAbort?.abort());

  const cleanup = (): void => {
    readyAbort.abort();
  };

  const schedulePoll = (delayMs: number): void => {
    pollAbort?.abort();
    pollAbort = new AbortController();
    scheduleAbortableTimeout(check, delayMs, pollAbort.signal);
  };

  const flush = (): void => {
    cleanup();
    yttvWatcherActive = false;
    const callbacks = [...yttvReadyCallbacks];
    yttvReadyCallbacks.clear();
    for (const cb of callbacks) {
      try {
        cb();
      } catch (err) {
        console.error('[YttvBridge] Ready callback failed:', err);
      }
    }
  };

  const check = (): void => {
    if (isYttvPopulated()) {
      flush();
      return;
    }
    attempts++;
    if (attempts >= maxAttempts) {
      if (window._yttv && Object.keys(window._yttv).length > 0) {
        flush();
      } else {
        cleanup();
        yttvWatcherActive = false;
        yttvReadyCallbacks.clear();
      }
      return;
    }
    schedulePoll(200);
  };

  window.addEventListener('load', check, { once: true, signal: readyAbort.signal });
  document.addEventListener('DOMContentLoaded', check, { once: true, signal: readyAbort.signal });
  schedulePoll(50);
}

let commandDispatcher: ((command: unknown) => unknown) | null = null;

/**
 * Registers the primary command dispatcher so bridge helpers respect active instances and patching
 * without introducing circular imports back into `resolve-command.ts`.
 */
export function registerCommandDispatcher(dispatcher: (command: unknown) => unknown): void {
  commandDispatcher = dispatcher;
}

export function dispatchYttvCommand(command: unknown): boolean {
  if (commandDispatcher) {
    void commandDispatcher(command);
    return true;
  }
  const host = findResolveCommandHost();
  if (!host) return false;
  host.instance.resolveCommand(command as Record<string, unknown>);
  return true;
}

export function showToast(title: string, subtitle: string): boolean {
  return dispatchYttvCommand({
    openPopupAction: {
      popupType: 'TOAST',
      popup: {
        overlayToastRenderer: {
          title: { simpleText: title },
          subtitle: { simpleText: subtitle },
        },
      },
    },
  });
}
