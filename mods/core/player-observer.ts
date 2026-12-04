/**
 * Waits for the YouTube TV player element (`ytlr-player`) and the `<video>`
 * element to appear, then hands them to registered callbacks. One shared
 * `MutationObserver` serves all waiters; callbacks already satisfied run
 * synchronously, and waiters are aborted via `AbortSignal`.
 */
import type { YtPlayerElement } from '../types/yttv.ts';
import { PLAYER_SELECTOR } from '../utils/innertube-ast.ts';
import { onAbort } from './lifecycle.ts';

type PlayerWaiter = (player: YtPlayerElement) => void;
type VideoWaiter = (video: HTMLVideoElement) => void;

interface WaiterEntry<T> {
  callback: (target: T) => void;
  cleanup?: () => void;
}

const playerWaiters: Array<WaiterEntry<YtPlayerElement>> = [];
const videoWaiters: Array<WaiterEntry<HTMLVideoElement>> = [];
let domObserver: MutationObserver | null = null;
let domReadyListenerAttached = false;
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
    if (domReadyListenerAttached) return;
    domReadyListenerAttached = true;
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        domReadyListenerAttached = false;
        flushWaiters();
        ensureObserving();
      },
      { once: true }
    );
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
