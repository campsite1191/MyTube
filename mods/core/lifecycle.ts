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
export function disposable(teardown: () => void): Disposable {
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
const watchSessionHandlers = new Set<WatchSessionHandler>();
let activeWatchVideoId: string | null = null;
let activeWatchAbort: AbortController | null = null;
let restoreWatchRouter: (() => void) | null = null;

type NavigationHandler = () => void;
const navigationHandlers = new Set<NavigationHandler>();

/** Invokes every navigation handler, isolating failures so one cannot break the router or the others. */
function notifyNavigationHandlers(): void {
  for (const handler of navigationHandlers) {
    try {
      handler();
    } catch (error) {
      console.error('[Lifecycle] Navigation handler failed:', error);
    }
  }
}

function syncWatchSession(): void {
  // A navigation happened (hashchange, popstate, pushState, or replaceState):
  // cancel stale work first, then sync the Watch session.
  notifyNavigationHandlers();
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
  for (const handler of watchSessionHandlers) {
    if (signal.aborted) break;
    try {
      handler(nextVideoId, signal);
    } catch (error) {
      console.error('[Lifecycle] Watch session handler failed:', error);
    }
  }
}

/**
 * Installs the single shared navigation router (hashchange + popstate, plus
 * wrapped `history.pushState`/`replaceState`, which fire no browser event).
 * One-shot; the router is restored once the last navigation and Watch-session
 * subscriber leaves, so the patched `history` methods never outlive their users.
 */
function installWatchRouter(): void {
  if (typeof window === 'undefined' || restoreWatchRouter) return;
  const targetWindow = window;
  targetWindow.addEventListener?.('hashchange', syncWatchSession);
  targetWindow.addEventListener?.('popstate', syncWatchSession);

  const hist = targetWindow.history;
  const origPushState = typeof hist?.pushState === 'function' ? hist.pushState : null;
  const origReplaceState = typeof hist?.replaceState === 'function' ? hist.replaceState : null;
  if (hist && origPushState) {
    hist.pushState = function (this: History, ...args: Parameters<History['pushState']>): void {
      origPushState.apply(this, args);
      syncWatchSession();
    };
  }
  if (hist && origReplaceState) {
    hist.replaceState = function (this: History, ...args: Parameters<History['replaceState']>): void {
      origReplaceState.apply(this, args);
      syncWatchSession();
    };
  }

  restoreWatchRouter = () => {
    targetWindow.removeEventListener?.('hashchange', syncWatchSession);
    targetWindow.removeEventListener?.('popstate', syncWatchSession);
    if (hist && origPushState) hist.pushState = origPushState;
    if (hist && origReplaceState) hist.replaceState = origReplaceState;
    restoreWatchRouter = null;
  };
}

/** Selector for the Watch player progress bar element. */
export const PLAYER_BAR_SELECTOR = 'ytlr-progress-bar';

/**
 * Whether the player bar is actually visible: YouTube TV marks a hidden
 * bar with `hybridnavfocusable="false"` or the `zylon-hidden` class rather
 * than removing it from the DOM.
 */
export function isPlayerBarVisible(bar: Element | null | undefined): boolean {
  return Boolean(
    bar && bar.getAttribute?.('hybridnavfocusable') !== 'false' && !bar.classList?.contains('zylon-hidden')
  );
}

/**
 * Observes the Watch player bar (`ytlr-progress-bar`) for the lifetime of `signal`,
 * re-binding automatically if YouTube TV swaps or remounts the player bar element.
 *
 * @param signal - Lifetime of the observation; aborting stops all observers.
 * @param onBar - Called with the bar on bind and on every observed change.
 * @param options - MutationObserver options for the bar itself (defaults watch
 *   `hybridnavfocusable` and `class`, the two visibility signals).
 * @returns A getter for the currently bound bar (`null` while it is absent);
 *   re-binds on demand if the bar was removed since the last call.
 */
export function observePlayerBar(
  signal: AbortSignal,
  onBar: (bar: Element) => void,
  options: MutationObserverInit = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hybridnavfocusable', 'class'],
  }
): () => Element | null {
  let observedBar: Element | null = null;
  let barAbort: AbortController | null = null;
  let waitAbort: AbortController | null = null;

  onAbort(signal, () => {
    observedBar = null;
    barAbort?.abort();
    barAbort = null;
    waitAbort?.abort();
    waitAbort = null;
  });

  const bind = (): Element | null => {
    if (signal.aborted || typeof document === 'undefined') return null;

    const bar = document.querySelector(PLAYER_BAR_SELECTOR);
    if (!bar) {
      barAbort?.abort();
      barAbort = null;
      observedBar = null;
      // Bar not in the DOM yet: wait for any subtree change, then retry the
      // bind. One waiter only — `bind()` is re-entered from the observer.
      if (!waitAbort) {
        waitAbort = new AbortController();
        observeDom(
          document.body ?? document.documentElement,
          () => {
            if (document.querySelector(PLAYER_BAR_SELECTOR)) {
              bind();
            }
          },
          { childList: true, subtree: true },
          waitAbort.signal
        );
      }
      return null;
    }

    waitAbort?.abort();
    waitAbort = null;
    barAbort?.abort();
    observedBar = bar;
    barAbort = new AbortController();
    observeDom(
      bar,
      () => {
        if (!bar.isConnected) {
          bind();
          return;
        }
        onBar(bar);
      },
      options,
      barAbort.signal
    );
    // Watch the parent too: observing the bar alone cannot notice its own
    // removal, so the parent observer re-binds when the bar is detached.
    if (bar.parentNode) {
      observeDom(
        bar.parentNode,
        () => {
          if (!bar.isConnected) {
            bind();
          }
        },
        { childList: true },
        barAbort.signal
      );
    }
    onBar(bar);
    return bar;
  };

  bind();
  return () => {
    if (observedBar?.isConnected) return observedBar;
    return bind();
  };
}

/**
 * Registers a callback invoked on every navigation (hashchange, popstate,
 * pushState, or replaceState). Use this instead of owning a `hashchange`
 * listener: SPA navigations via `history.pushState` fire no `hashchange`,
 * so per-module hashchange hooks silently miss them. Returns an unsubscribe
 * function; the router is restored once the last navigation and Watch-session
 * subscriber leaves.
 */
export function onNavigation(handler: NavigationHandler): () => void {
  navigationHandlers.add(handler);
  installWatchRouter();
  return () => {
    navigationHandlers.delete(handler);
    if (navigationHandlers.size === 0 && watchSessionHandlers.size === 0) {
      restoreWatchRouter?.();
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
  watchSessionHandlers.add(handler);
  installWatchRouter();
  if (activeWatchAbort && activeWatchVideoId && !activeWatchAbort.signal.aborted) {
    try {
      handler(activeWatchVideoId, activeWatchAbort.signal);
    } catch (error) {
      console.error('[Lifecycle] onWatchSession handler error:', error);
    }
  } else {
    syncWatchSession();
  }
  return () => {
    watchSessionHandlers.delete(handler);
    if (watchSessionHandlers.size === 0) {
      activeWatchAbort?.abort();
      activeWatchAbort = null;
      activeWatchVideoId = null;
      if (navigationHandlers.size === 0) {
        restoreWatchRouter?.();
      }
    }
  };
}
