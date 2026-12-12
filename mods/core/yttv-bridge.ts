/**
 * Bridge to YouTube TV's internal runtime (`window._yttv`): looks up the
 * Kabuki InnerTube client and identity service from its service map, finds
 * the command host, waits for the runtime to initialize, and dispatches
 * InnerTube commands / toasts through it. Every lookup is defensive —
 * `_yttv` is an unversioned internal object — so a missing service yields
 * `null`/`false`, never a throw.
 */
import type { CurrentIdentityService, KabukiInnerTubeClient, YttvResolveCommandHost } from '../types/yttv.ts';
import { isObjectLike } from '../utils/type-guards.ts';
import { NOOP, scheduleAbortableTimeout } from './lifecycle.ts';

/**
 * Returns the `_yttv` service map (the `mappings` Map of whichever entry
 * carries one), or `null` when `_yttv` is absent or has no such entry.
 */
function getYttvServicesMap(): Map<string, unknown> | null {
  const yttv = typeof window !== 'undefined' ? window._yttv : undefined;
  if (!yttv) return null;
  // No cache: the scan is over a handful of entries, and a cached Map goes
  // silently stale if YouTube replaces entry.mappings on the same _yttv.
  for (const entry of Object.values(yttv)) {
    if (isObjectLike(entry) && entry['mappings'] instanceof Map) {
      return entry['mappings'] as Map<string, unknown>;
    }
  }
  return null;
}

/**
 * Returns the Kabuki InnerTube client (for raw `/youtubei/v1/*` calls), or
 * `null` when the runtime or the service is unavailable.
 */
export function getKabukiInnerTubeClient(): KabukiInnerTubeClient | null {
  const client = getYttvServicesMap()?.get('KabukiInnerTubeClient');
  if (isObjectLike(client) && typeof client['fetch'] === 'function') {
    return client as unknown as KabukiInnerTubeClient;
  }
  return null;
}

/**
 * Returns the current identity service (for the signed-in account's
 * identity token), or `null` when the runtime or the service is unavailable.
 */
export function getCurrentIdentityService(): CurrentIdentityService | null {
  const service = getYttvServicesMap()?.get('CurrentIdentityService');
  if (isObjectLike(service) && typeof service['get'] === 'function') {
    return service as unknown as CurrentIdentityService;
  }
  return null;
}

/**
 * Returns the `_yttv` entry whose `instance` can resolve commands
 * (`resolveCommand`), or `null` when none exists yet.
 */
export function findResolveCommandHost(): YttvResolveCommandHost | null {
  const yttv = typeof window !== 'undefined' ? window._yttv : undefined;
  if (!yttv) return null;
  for (const entry of Object.values(yttv)) {
    if (
      isObjectLike(entry) &&
      isObjectLike(entry['instance']) &&
      typeof entry['instance']['resolveCommand'] === 'function'
    ) {
      return entry as unknown as YttvResolveCommandHost;
    }
  }
  return null;
}

const yttvReadyCallbacks = new Set<() => void>();
let yttvWatcherActive = false;
let yttvWatcherAbort: AbortController | null = null;

function isYttvPopulated(): boolean {
  return Boolean(findResolveCommandHost());
}

/** Aborts the shared watcher's event listeners and pending poll, marking it inactive. */
function stopYttvWatcher(): void {
  yttvWatcherAbort?.abort();
  yttvWatcherAbort = null;
  yttvWatcherActive = false;
  // A new watch cycle replaces any late-interaction re-check left over from
  // the previous one, so a stale one can never swallow the new waiters.
  lateYttvAbort?.abort();
  lateYttvAbort = null;
}

/**
 * Drops one waiter from the shared set and, when it was the last waiter,
 * stops the watcher — so an uninstall before `_yttv` initializes leaves no
 * poll or event listener behind. Safe to call more than once.
 */
function removeYttvReadyCallback(callback: () => void): void {
  yttvReadyCallbacks.delete(callback);
  if (yttvWatcherActive && yttvReadyCallbacks.size === 0) {
    stopYttvWatcher();
  }
}

/** Runs every waiter and clears the set; a failing waiter never blocks the rest. */
function flushYttvWaiters(): void {
  const callbacks = [...yttvReadyCallbacks];
  yttvReadyCallbacks.clear();
  for (const cb of callbacks) {
    try {
      cb();
    } catch (err) {
      console.error('[YttvBridge] Ready callback failed:', err);
    }
  }
}

let lateYttvAbort: AbortController | null = null;

/**
 * Re-checks `_yttv` on the next interaction after the fast poll gave up: a
 * waiter kept for a later try would otherwise never run if `_yttv` appears
 * between two registrations, with no watch left running.
 */
function watchForLateYttv(): void {
  // Only ever called after a give-up that already had a document to watch
  // (`whenYttvReady` needs one), and after `stopYttvWatcher` cleared the
  // previous re-check, so there is never a second one to guard against.
  const abort = new AbortController();
  lateYttvAbort = abort;
  const recheck = (): void => {
    if (!isYttvPopulated()) return;
    lateYttvAbort?.abort();
    lateYttvAbort = null;
    flushYttvWaiters();
  };
  document.addEventListener('click', recheck, { capture: true, signal: abort.signal });
  document.addEventListener('keydown', recheck, { capture: true, signal: abort.signal });
}

/**
 * Invokes `callback` once `window._yttv` and its command host finish initializing.
 * Calls back immediately when already ready; no-ops outside a DOM. Polls
 * every 200ms (also on `load`/`DOMContentLoaded`) for up to 150 attempts
 * (~30s); if `_yttv` exists but never gains a command host, callbacks still
 * fire (best effort) rather than being dropped silently, but if `_yttv`
 * never appears at all the callbacks are discarded. A failing callback is
 * logged and does not block the others.
 *
 * @returns Unsubscribe function removing `callback` from the pending waiters
 * (stopping the shared watcher when the last waiter leaves); `NOOP` when the
 * callback already ran or no DOM is available to watch.
 */
export function whenYttvReady(callback: () => void): () => void {
  if (isYttvPopulated()) {
    try {
      callback();
    } catch (err) {
      console.error('[YttvBridge] Ready callback failed:', err);
    }
    return NOOP;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return NOOP;

  yttvReadyCallbacks.add(callback);
  const unsubscribe = (): void => removeYttvReadyCallback(callback);
  if (yttvWatcherActive) return unsubscribe;
  yttvWatcherActive = true;

  let attempts = 0;
  const maxAttempts = 150;
  const readyAbort = new AbortController();
  yttvWatcherAbort = readyAbort;
  let pollId: ReturnType<typeof setTimeout> | null = null;

  const schedulePoll = (delayMs: number): void => {
    if (pollId !== null) clearTimeout(pollId);
    pollId = scheduleAbortableTimeout(check, delayMs, readyAbort.signal);
  };

  const flush = (): void => {
    stopYttvWatcher();
    flushYttvWaiters();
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
        // `_yttv` never appeared: keep the waiters, so a later
        // `whenYttvReady` call re-arms the watcher for them instead of
        // every menu and custom action dying silently for the session, and
        // flush them on the next interaction if it appears in between.
        console.warn('[YttvBridge] _yttv never appeared; keeping the waiters for a later try');
        stopYttvWatcher();
        watchForLateYttv();
      }
      return;
    }
    schedulePoll(200);
  };

  window.addEventListener('load', check, { once: true, signal: readyAbort.signal });
  document.addEventListener('DOMContentLoaded', check, { once: true, signal: readyAbort.signal });
  schedulePoll(50);
  return unsubscribe;
}

let commandDispatcher: ((command: unknown) => unknown) | null = null;

/**
 * Registers the primary command dispatcher so bridge helpers respect active instances and patching
 * without introducing circular imports back into `resolve-command.ts`.
 */
export function registerCommandDispatcher(dispatcher: (command: unknown) => unknown): void {
  commandDispatcher = dispatcher;
}

/**
 * Dispatches an InnerTube command through the registered dispatcher when
 * one exists, else directly via the `_yttv` command host. Returns `false`
 * when neither is available (command dropped).
 *
 * @param command - Raw InnerTube command object (e.g. navigation endpoint).
 * @returns Whether the command was handed to a dispatcher/host.
 */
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

/**
 * Dispatches a native YouTube TV toast with the supplied overlay renderer.
 *
 * @returns Whether the toast command was dispatched (see `dispatchYttvCommand`).
 */
function dispatchToast(renderer: Record<string, unknown>): boolean {
  return dispatchYttvCommand({
    openPopupAction: {
      popupType: 'TOAST',
      popup: {
        overlayToastRenderer: renderer,
      },
    },
  });
}

/**
 * Shows a YouTube TV toast popup with `title` and `subtitle`.
 *
 * @returns Whether the toast command was dispatched (see `dispatchYttvCommand`).
 */
export function showToast(title: string, subtitle: string): boolean {
  return dispatchToast({
    title: { simpleText: title },
    subtitle: { simpleText: subtitle },
  });
}

/**
 * Shows a YouTube TV toast with only a subtitle line. Omitting the title lets
 * the native toast render one line instead of the larger title + subtitle card,
 * which is a better fit for brief, low-priority notices such as SponsorBlock
 * auto-skips.
 *
 * @returns Whether the toast command was dispatched (see `dispatchYttvCommand`).
 */
export function showSubtitleToast(subtitle: string): boolean {
  return dispatchToast({
    subtitle: { simpleText: subtitle },
  });
}
