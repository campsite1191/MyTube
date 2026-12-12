/**
 * Waits for the YouTube TV player element (`ytlr-player`) and the `<video>`
 * element to appear, then hands them to registered callbacks. One shared
 * `MutationObserver` serves all waiters; callbacks already satisfied run
 * synchronously, and waiters are aborted via `AbortSignal`.
 */
import type { YtPlayerElement } from '../types/yttv.ts';
import { observeDom, onAbort } from './lifecycle.ts';

/** The player element; features query this rather than a bare `video` tag. */
export const PLAYER_SELECTOR = '.html5-video-player';

type PlayerWaiter = (player: YtPlayerElement) => void;
type VideoWaiter = (video: HTMLVideoElement) => void;

interface WaiterEntry<T> {
  callback: (target: T) => void;
  cleanup?: () => void;
}

const playerWaiters: Array<WaiterEntry<YtPlayerElement>> = [];
const videoWaiters: Array<WaiterEntry<HTMLVideoElement>> = [];
let domObserver: MutationObserver | null = null;
let domReadyWakeupAttached = false;

/**
 * One DOMContentLoaded listener wakes BOTH pre-body subsystems. Sharing a
 * single flag between ensureObserving and ensureSharedBodyObserver (the old
 * shape) let whichever registered first suppress the other's listener, so
 * the losing subsystem never started after the DOM appeared.
 */
function ensureDomReadyWakeup(): void {
  if (domReadyWakeupAttached || typeof document === 'undefined') return;
  domReadyWakeupAttached = true;
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      domReadyWakeupAttached = false;
      flushWaiters();
      ensureObserving();
      ensureSharedBodyObserver();
    },
    { once: true }
  );
}
let pendingFlush = false;

/** Disconnects the shared DOM observer once no waiter is left. */
function disconnectIfEmpty(): void {
  if (playerWaiters.length === 0 && videoWaiters.length === 0 && domObserver) {
    domObserver.disconnect();
    domObserver = null;
  }
}

/**
 * Runs every queued waiter for `target`, draining the list first so a
 * callback that re-registers does not run in the same flush. A failing
 * waiter is logged and does not block the others.
 */
function drainWaiters<T>(waiters: Array<WaiterEntry<T>>, target: T): void {
  for (const entry of waiters.splice(0)) {
    entry.cleanup?.();
    try {
      entry.callback(target);
    } catch (error) {
      console.error('[PlayerObserver] Waiter failed:', error);
    }
  }
}

/**
 * Coalesces flushes into one animation frame: a burst of DOM mutations
 * triggers a single player/video lookup instead of one per mutation.
 * The `pendingFlush` guard is what makes the observer callback cheap.
 */
function flushWaiters(): void {
  if (pendingFlush) return;
  pendingFlush = true;
  const schedule =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0);
  schedule(() => {
    pendingFlush = false;
    if (playerWaiters.length > 0) {
      const player = document.querySelector<YtPlayerElement>(PLAYER_SELECTOR);
      if (player) drainWaiters(playerWaiters, player);
    }

    if (videoWaiters.length > 0) {
      const video = document.querySelector<HTMLVideoElement>('video');
      if (video) drainWaiters(videoWaiters, video);
    }

    disconnectIfEmpty();
  });
}

/** Starts the shared observer when waiters exist; no-op otherwise. */
function ensureObserving(): void {
  if (
    (playerWaiters.length === 0 && videoWaiters.length === 0) ||
    domObserver ||
    typeof MutationObserver === 'undefined' ||
    typeof document === 'undefined'
  ) {
    return;
  }
  // No body yet (script ran before the DOM was built): wait for
  // DOMContentLoaded once, then flush and observe from the new root.
  const target = document.body ?? document.documentElement;
  if (!target) {
    ensureDomReadyWakeup();
    return;
  }
  domObserver = new MutationObserver(flushWaiters);
  domObserver.observe(target, { childList: true, subtree: true });
}

/**
 * Queues `callback` until its target appears. Aborting `signal` removes
 * the waiter (and disconnects the observer if it was the last one).
 */
function enqueueWaiter<T>(waiters: Array<WaiterEntry<T>>, callback: (target: T) => void, signal?: AbortSignal): void {
  const entry: WaiterEntry<T> = { callback };
  if (signal) {
    const removeWaiter = () => {
      const idx = waiters.indexOf(entry);
      if (idx >= 0) waiters.splice(idx, 1);
      disconnectIfEmpty();
    };
    entry.cleanup = () => signal.removeEventListener('abort', removeWaiter);
    onAbort(signal, removeWaiter);
  }
  waiters.push(entry);
  ensureObserving();
}

/**
 * Calls `callback` with the player element as soon as it exists — immediately
 * if already in the DOM, otherwise once it appears. No-op when `signal` is
 * already aborted.
 */
export function onPlayer(callback: PlayerWaiter, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  const player = document.querySelector<YtPlayerElement>(PLAYER_SELECTOR);
  if (player) {
    callback(player);
    return;
  }
  enqueueWaiter(playerWaiters, callback, signal);
}

/**
 * Calls `callback` with the `<video>` element as soon as it exists —
 * immediately if already in the DOM, otherwise once it appears. No-op when
 * `signal` is already aborted.
 */
export function onVideo(callback: VideoWaiter, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  const video = document.querySelector<HTMLVideoElement>('video');
  if (video) {
    callback(video);
    return;
  }
  enqueueWaiter(videoWaiters, callback, signal);
}

/**
 * Shared body-mutation subscription: one `MutationObserver` on <body> serves
 * every subscriber (`observeVideo` syncs, the clock's removal watch) instead
 * of one observer per feature each re-scanning the DOM per mutation batch.
 * Disconnects when the last subscriber leaves; recreated on the next
 * subscribe, or once the DOM appears if subscribing happened before <body>.
 */
const bodyMutationSubscribers = new Set<MutationCallback>();
let sharedBodyObserver: MutationObserver | null = null;
let sharedBodyTarget: Node | null = null;

function ensureSharedBodyObserver(): void {
  if (bodyMutationSubscribers.size === 0) return;
  if (sharedBodyObserver && sharedBodyTarget?.isConnected !== false) return;
  if (sharedBodyObserver) {
    sharedBodyObserver.disconnect();
    sharedBodyObserver = null;
    sharedBodyTarget = null;
  }
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
  const target = document.body ?? document.documentElement;
  if (!target) {
    ensureDomReadyWakeup();
    return;
  }
  sharedBodyTarget = target;
  const observer = new MutationObserver((mutations) => {
    for (const subscriber of [...bodyMutationSubscribers]) subscriber(mutations, observer);
  });
  sharedBodyObserver = observer;
  observer.observe(target, { childList: true, subtree: true });
}

/**
 * Subscribes to childList mutations anywhere under <body> (or the document
 * element if there is no body yet), sharing one observer with every other
 * subscriber. Aborting `signal` unsubscribes; the shared observer
 * disconnects when the last subscriber leaves.
 */
export function observeBodyMutations(callback: MutationCallback, signal?: AbortSignal): void {
  bodyMutationSubscribers.add(callback);
  ensureSharedBodyObserver();
  onAbort(signal, () => {
    bodyMutationSubscribers.delete(callback);
    if (bodyMutationSubscribers.size === 0 && sharedBodyObserver) {
      sharedBodyObserver.disconnect();
      sharedBodyObserver = null;
      sharedBodyTarget = null;
    }
  });
}

/** A bind of {@link observeVideo}: the current `<video>` plus its lifetime signal. */
export type VideoBindCallback = (video: HTMLVideoElement, signal: AbortSignal) => void;

/**
 * Calls `callback` with the current `<video>` element, and again whenever
 * YouTube replaces it. Source changes (startup teaser, ad, then content)
 * swap in a fresh element rather than reusing the old one, so binding once
 * via {@link onVideo} leaves listeners stranded on a detached element that
 * never fires again. The bind signal aborts when the element is replaced or
 * the outer `signal` aborts, so listeners registered with it detach
 * automatically. Observation stops entirely on `signal` abort.
 */
export function observeVideo(callback: VideoBindCallback, signal?: AbortSignal): void {
  if (signal?.aborted || typeof document === 'undefined') return;

  let boundVideo: HTMLVideoElement | null = null;
  let boundAbort: AbortController | null = null;

  const unbind = (): void => {
    boundAbort?.abort();
    boundAbort = null;
    boundVideo = null;
  };

  const bind = (video: HTMLVideoElement): void => {
    if (video === boundVideo) return;
    unbind();
    boundVideo = video;
    boundAbort = new AbortController();
    try {
      callback(video, boundAbort.signal);
    } catch (error) {
      console.error('[PlayerObserver] Video bind failed:', error);
    }
  };

  const sync = (): void => {
    const current = document.querySelector<HTMLVideoElement>('video');
    if (current) bind(current);
    else if (boundVideo && !boundVideo.isConnected) unbind();
  };

  onAbort(signal, unbind);
  sync();
  if (!boundVideo) onVideo(sync, signal);
  observeBodyMutations(sync, signal);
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
            bind();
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
