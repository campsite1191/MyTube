/**
 * AbortSignal-scoped lifecycle helpers so DOM observers, timers, and custom
 * cleanup hooks share one cancellation token without manual teardown bookkeeping.
 *
 * Also owns the SPA navigation router: YouTube TV navigates via hash,
 * `history.pushState`/`replaceState`, and `popstate`, so a single shared
 * router (not per-module listeners) drives both `onNavigation` callbacks
 * and per-video Watch sessions (`onWatchSession`).
 */

/** Shared no-op teardown callback returned by guarded `install*` entrypoints. */
export const NOOP: () => void = () => {};

/**
 * Runs `cleanup` when `signal` aborts — immediately if it already aborted.
 * No-op without a signal. The listener is `{ once: true }`, so cleanup
 * fires at most once per registration.
 */
export function onAbort(signal: AbortSignal | undefined, cleanup: () => void): void {
  if (!signal) return;
  if (signal.aborted) {
    cleanup();
    return;
  }
  signal.addEventListener('abort', cleanup, { once: true });
}

/**
 * Wraps a teardown callback as a `Disposable` so plain cleanup functions can
 * join a `DisposableStack` (via `stack.use(...)`) or a lexical `using`
 * declaration. Disposing is idempotent: the callback runs at most once, even
 * if the disposable is disposed directly and again via a stack.
 */
export function asDisposable(teardown: () => void): Disposable {
  let disposed = false;
  return {
    [Symbol.dispose](): void {
      if (disposed) return;
      disposed = true;
      teardown();
    },
  };
}

/**
 * Observes `target` and disconnects on `signal` abort. Returns `null` with
 * no target, no `MutationObserver` (non-DOM env), or an already-aborted
 * signal — callers must handle the null case.
 */
export function observeDom(
  target: Node | null | undefined,
  callback: MutationCallback,
  options: MutationObserverInit,
  signal?: AbortSignal
): MutationObserver | null {
  if (!target || typeof MutationObserver === 'undefined' || signal?.aborted) return null;
  const observer = new MutationObserver(callback);
  observer.observe(target, options);
  onAbort(signal, () => observer.disconnect());
  return observer;
}

/**
 * Like `setTimeout`, but aborting `signal` clears the pending timer.
 * Returns `null` (and never schedules) when the signal is already aborted.
 *
 * @returns The timeout id, or `null` if not scheduled.
 */
export function scheduleAbortableTimeout(
  callback: () => void,
  delayMs: number,
  signal?: AbortSignal
): ReturnType<typeof setTimeout> | null {
  if (signal?.aborted) return null;
  const id = setTimeout(() => {
    signal?.removeEventListener('abort', cancel);
    callback();
  }, delayMs);
  const cancel = () => clearTimeout(id);
  signal?.addEventListener('abort', cancel, { once: true });
  return id;
}

/**
 * Extracts the `v` query param from a hash or search string
 * (e.g. `#/watch?v=abc` or `?v=abc`). Returns `null` for anything else.
 */
export function extractWatchVideoId(route: string | null | undefined): string | null {
  const query = typeof route === 'string' ? route.split('?')[1] : undefined;
  return query ? new URLSearchParams(query).get('v')?.trim() || null : null;
}

/**
 * The video id of the currently active Watch page, or `null` when not on
 * one. YouTube TV routes Watch pages through the hash (`#/watch?v=...`),
 * falling back to the real query string when the hash is empty; any other
 * hash (e.g. `#/shorts/...`) means no Watch video is active.
 */
export function getActiveWatchVideoId(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location?.hash;
  const hashVideoId = extractWatchVideoId(hash);
  if (hashVideoId) return hashVideoId;
  if (!hash || hash === '#') {
    return extractWatchVideoId(window.location?.search);
  }
  return null;
}

/**
 * Extracts the Shorts video id from a route such as `#/shorts/abc123` or
 * `/shorts/abc123` (query strings ignored). Returns null when the route is
 * not a Shorts route. Shorts carry no `v` query param, so the Watch session
 * tracker never fires for them — this is the Shorts equivalent of
 * `extractWatchVideoId`.
 */
export function extractShortsVideoIdFromRoute(route: string | null | undefined): string | null {
  if (!route || typeof route !== 'string') return null;
  const queryIndex = route.indexOf('?');
  const path = queryIndex === -1 ? route : route.slice(0, queryIndex);
  const segments = path.split('/').filter((segment) => segment.length > 0);
  const shortsIndex = segments.indexOf('shorts');
  if (shortsIndex === -1) return null;
  const id = segments[shortsIndex + 1]?.trim();
  return id ? id : null;
}

/**
 * Reads the active Shorts video id from the URL: the hash route (`#/shorts/<id>`) first,
 * then the pathname (`/shorts/<id>`) when there is no hash. Returns null outside Shorts.
 */
export function getActiveShortsVideoId(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location?.hash;
  const hashVideoId = extractShortsVideoIdFromRoute(hash);
  if (hashVideoId) return hashVideoId;
  if (!hash || hash === '#') {
    return extractShortsVideoIdFromRoute(window.location?.pathname);
  }
  return null;
}

// Shorts has no video id in the URL, so it is detected by the page-type
// class YouTube TV puts on <body> instead.
function isShortsPageActive(): boolean {
  return Boolean(typeof document !== 'undefined' && document.body?.classList?.contains('WEB_PAGE_TYPE_SHORTS'));
}

/** True when a Watch page or a Shorts page is currently active. */
export function isPlaybackPageActive(): boolean {
  if (typeof window !== 'undefined') {
    const hash = String(window.location?.hash || '');
    if (hash.includes('/watch') || getActiveWatchVideoId()) return true;
  }
  return isShortsPageActive();
}

/**
 * Calls `callback` whenever Shorts becomes active/inactive, tracking the
 * `WEB_PAGE_TYPE_SHORTS` class on `<body>`. The callback fires only on
 * change, not on subscribe. Returns a cleanup function; also cleaned up
 * automatically on `signal` abort.
 *
 * @param callback - Invoked with the new Shorts-active state.
 * @param signal - Optional signal whose abort stops observing.
 * @returns Cleanup function (idempotent).
 */
export function observeShortsPage(callback: (isShortsActive: boolean) => void, signal?: AbortSignal): () => void {
  if (signal?.aborted || typeof document === 'undefined') return NOOP;

  const doc = document;
  let lastActive = Boolean(doc.body?.classList?.contains('WEB_PAGE_TYPE_SHORTS'));
  let observer: MutationObserver | null = null;
  let cleanedUp = false;

  const sync = (): void => {
    const nextActive = Boolean(doc.body?.classList?.contains('WEB_PAGE_TYPE_SHORTS'));
    if (nextActive === lastActive) return;
    lastActive = nextActive;
    callback(nextActive);
  };

  const attach = (): void => {
    if (cleanedUp || !doc.body) return;
    sync();
    observer = observeDom(doc.body, sync, { attributes: true, attributeFilter: ['class'] });
  };

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    observer?.disconnect();
    observer = null;
    doc.removeEventListener?.('DOMContentLoaded', attach);
  };

  if (signal) {
    onAbort(signal, cleanup);
  }

  if (doc.body) {
    attach();
  } else {
    doc.addEventListener?.('DOMContentLoaded', attach, { once: true });
  }

  return cleanup;
}

type WatchSessionHandler = (videoId: string, signal: AbortSignal) => void;
const watchSessionHandlers = new Set<HandlerEntry<WatchSessionHandler>>();
let activeWatchVideoId: string | null = null;
let activeWatchAbort: AbortController | null = null;
type ShortsSessionHandler = (videoId: string, signal: AbortSignal) => void;
const shortsSessionHandlers = new Set<HandlerEntry<ShortsSessionHandler>>();
let activeShortsVideoId: string | null = null;
let activeShortsAbort: AbortController | null = null;
let restoreNavigationRouter: (() => void) | null = null;

type NavigationHandler = () => void;
/**
 * One registration. The entry object (not the bare handler) is the Set key,
 * so a stale unsubscribe closure can never delete a newer registration of
 * the same handler function, and `disposed` lets notify loops skip handlers
 * unsubscribed mid-loop.
 */
interface HandlerEntry<T> {
  handler: T;
  disposed: boolean;
}
const navigationHandlers = new Set<HandlerEntry<NavigationHandler>>();

/** Invokes every navigation handler, isolating failures so one cannot break the router or the others. */
function notifyNavigationHandlers(): void {
  for (const entry of [...navigationHandlers]) {
    if (entry.disposed) continue;
    try {
      entry.handler();
    } catch (error) {
      console.error('[Lifecycle] Navigation handler failed:', error);
    }
  }
}

function handleRouteChange(): void {
  // A navigation happened (hashchange, popstate, pushState, or replaceState):
  // cancel stale work first, then sync the Watch and Shorts sessions.
  notifyNavigationHandlers();
  handleShortsRouteChange();
  const nextVideoId = getActiveWatchVideoId();
  if (!nextVideoId) {
    activeWatchAbort?.abort();
    activeWatchAbort = null;
    activeWatchVideoId = null;
    return;
  }
  // Same video, live session: a hash-only navigation (e.g. timestamp change)
  // must not restart per-video work.
  if (nextVideoId === activeWatchVideoId && activeWatchAbort && !activeWatchAbort.signal.aborted) return;

  activeWatchAbort?.abort();
  activeWatchVideoId = nextVideoId;
  activeWatchAbort = new AbortController();
  const { signal } = activeWatchAbort;
  for (const entry of [...watchSessionHandlers]) {
    if (signal.aborted) break;
    if (entry.disposed) continue;
    try {
      entry.handler(nextVideoId, signal);
    } catch (error) {
      console.error('[Lifecycle] Watch session handler failed:', error);
    }
  }
}

function handleShortsRouteChange(): void {
  const nextVideoId = getActiveShortsVideoId();
  if (!nextVideoId) {
    activeShortsAbort?.abort();
    activeShortsAbort = null;
    activeShortsVideoId = null;
    return;
  }
  // Same short, live session: a hash-only navigation must not restart
  // per-short work.
  if (nextVideoId === activeShortsVideoId && activeShortsAbort && !activeShortsAbort.signal.aborted) return;

  activeShortsAbort?.abort();
  activeShortsVideoId = nextVideoId;
  activeShortsAbort = new AbortController();
  const { signal } = activeShortsAbort;
  for (const entry of [...shortsSessionHandlers]) {
    if (signal.aborted) break;
    if (entry.disposed) continue;
    try {
      entry.handler(nextVideoId, signal);
    } catch (error) {
      console.error('[Lifecycle] Shorts session handler failed:', error);
    }
  }
}

/**
 * Installs the single shared navigation router (hashchange + popstate, plus
 * wrapped `history.pushState`/`replaceState`, which fire no browser event).
 * One-shot; the router is restored once the last navigation, Watch-session,
 * or Shorts-session subscriber leaves, so the patched `history` methods
 * never outlive their users.
 */
function installNavigationRouter(): void {
  if (typeof window === 'undefined' || restoreNavigationRouter) return;
  const targetWindow = window;
  targetWindow.addEventListener?.('hashchange', handleRouteChange);
  targetWindow.addEventListener?.('popstate', handleRouteChange);

  const hist = targetWindow.history;
  const origPushState = typeof hist?.pushState === 'function' ? hist.pushState : null;
  const origReplaceState = typeof hist?.replaceState === 'function' ? hist.replaceState : null;
  const wrappedPushState: History['pushState'] | null = origPushState
    ? function (this: History, ...args: Parameters<History['pushState']>): void {
        origPushState.apply(this, args);
        handleRouteChange();
      }
    : null;
  const wrappedReplaceState: History['replaceState'] | null = origReplaceState
    ? function (this: History, ...args: Parameters<History['replaceState']>): void {
        origReplaceState.apply(this, args);
        handleRouteChange();
      }
    : null;
  if (hist && wrappedPushState) hist.pushState = wrappedPushState;
  if (hist && wrappedReplaceState) hist.replaceState = wrappedReplaceState;

  restoreNavigationRouter = () => {
    targetWindow.removeEventListener?.('hashchange', handleRouteChange);
    targetWindow.removeEventListener?.('popstate', handleRouteChange);
    // Only undo wrappers this install still owns: a foreign patch layered
    // on top of ours must keep running untouched (interceptor pattern).
    if (hist && origPushState && wrappedPushState && hist.pushState === wrappedPushState) {
      hist.pushState = origPushState;
    }
    if (hist && origReplaceState && wrappedReplaceState && hist.replaceState === wrappedReplaceState) {
      hist.replaceState = origReplaceState;
    }
    restoreNavigationRouter = null;
  };
}

/**
 * Registers a callback invoked on every navigation (hashchange, popstate,
 * pushState, or replaceState). Use this instead of owning a `hashchange`
 * listener: SPA navigations via `history.pushState` fire no `hashchange`,
 * so per-module hashchange hooks silently miss them. Returns an unsubscribe
 * function; the router is restored once the last navigation, Watch-session,
 * or Shorts-session subscriber leaves.
 */
export function onNavigation(handler: NavigationHandler): () => void {
  const entry: HandlerEntry<NavigationHandler> = { handler, disposed: false };
  navigationHandlers.add(entry);
  installNavigationRouter();
  return () => {
    if (entry.disposed) return;
    entry.disposed = true;
    navigationHandlers.delete(entry);
    if (navigationHandlers.size === 0 && watchSessionHandlers.size === 0 && shortsSessionHandlers.size === 0) {
      restoreNavigationRouter?.();
    }
  };
}

/**
 * Registers a callback invoked whenever a Watch video session becomes active.
 * Its `AbortSignal` aborts automatically on navigating away or switching videos.
 * If a session is already active, the handler runs immediately with the
 * current video id and signal. Returns an unsubscribe function; the last
 * subscriber leaving aborts the session and restores the router.
 */
export function onWatchSession(handler: WatchSessionHandler): () => void {
  const entry: HandlerEntry<WatchSessionHandler> = { handler, disposed: false };
  watchSessionHandlers.add(entry);
  installNavigationRouter();
  if (activeWatchAbort && activeWatchVideoId && !activeWatchAbort.signal.aborted) {
    try {
      handler(activeWatchVideoId, activeWatchAbort.signal);
    } catch (error) {
      console.error('[Lifecycle] onWatchSession handler error:', error);
    }
  } else {
    handleRouteChange();
  }
  return () => {
    if (entry.disposed) return;
    entry.disposed = true;
    watchSessionHandlers.delete(entry);
    if (watchSessionHandlers.size === 0) {
      activeWatchAbort?.abort();
      activeWatchAbort = null;
      activeWatchVideoId = null;
      if (navigationHandlers.size === 0 && shortsSessionHandlers.size === 0) {
        restoreNavigationRouter?.();
      }
    }
  };
}

/**
 * Registers a callback invoked whenever a Shorts session becomes active.
 * Shorts have no Watch session (no `v` param, no Watch route), so features
 * that need per-short work — quality locks, segment handlers — track Shorts
 * through this instead of hand-rolling route sync + abort bookkeeping per
 * feature. Semantics mirror {@link onWatchSession}: the handler runs
 * immediately with the current short if one is already active, the signal
 * aborts on navigating away or swiping to another short, and the last
 * subscriber leaving aborts the session and restores the router.
 */
export function onShortsSession(handler: ShortsSessionHandler): () => void {
  const entry: HandlerEntry<ShortsSessionHandler> = { handler, disposed: false };
  shortsSessionHandlers.add(entry);
  installNavigationRouter();
  if (activeShortsAbort && activeShortsVideoId && !activeShortsAbort.signal.aborted) {
    try {
      handler(activeShortsVideoId, activeShortsAbort.signal);
    } catch (error) {
      console.error('[Lifecycle] onShortsSession handler error:', error);
    }
  } else {
    handleShortsRouteChange();
  }
  return () => {
    if (entry.disposed) return;
    entry.disposed = true;
    shortsSessionHandlers.delete(entry);
    if (shortsSessionHandlers.size === 0) {
      activeShortsAbort?.abort();
      activeShortsAbort = null;
      activeShortsVideoId = null;
      if (navigationHandlers.size === 0 && watchSessionHandlers.size === 0) {
        restoreNavigationRouter?.();
      }
    }
  };
}
