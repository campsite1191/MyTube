/**
 * Return YouTube Dislike for TV: live like + RYD dislike counts as display-only
 * labels, rendered via `data-tt-count` + CSS (`::after`); on Watch the vote
 * buttons are inert and non-focusable, so D-pad navigation skips them instead
 * of landing on a dead button. On Shorts they only get counts: that action bar
 * keeps its selection in its own state and ignores focus attributes, so the
 * vote focus guard moves the selection off them instead. `inert` is applied
 * ONLY to the leaf Watch vote buttons —
 * never to an ancestor container (e.g. `ytlr-like-button-renderer` or
 * `[idomkey="like-dislike-container"]`): making an ancestor inert kills focus for
 * the whole Watch transport row, so D-pad skips Description/Comments/Settings and
 * jumps straight to the related-videos grid. On Shorts the count renders below the
 * icon, so it adds no width to the right-edge action bar and cannot push the ⋮
 * button off-screen.
 */
import { createInstaller } from '../core/installer.ts';
import {
  getActiveWatchVideoId,
  observeDom,
  observeShortsPage,
  onAbort,
  onNavigation,
  onWatchSession,
  scheduleAbortableTimeout,
} from '../core/lifecycle.ts';
import { onVideo } from '../core/player-observer.ts';
import { withRequestTimeout } from '../core/request-timeout.ts';
import { injectCss } from '../core/styles.ts';
import { formatCompactCount } from '../utils/feed-helpers.ts';
import { readFormattedText } from '../utils/innertube-ast.ts';
import { readRecordPath } from '../utils/type-guards.ts';
import {
  keepShortsSelectionOffVotes,
  keepTransportSelectionOffVotes,
  SHORTS_DISLIKE_SELECTOR,
  SHORTS_LIKE_SELECTOR,
} from './vote-focus-guard.ts';

const LIKE_BUTTON_SELECTOR =
  'ytlr-watch-default yt-button-container[idomkey="like-button"], ytlr-watch-default [idomkey="like-button"]';
const DISLIKE_BUTTON_SELECTOR =
  'ytlr-watch-default yt-button-container[idomkey="dislike-button"], ytlr-watch-default [idomkey="dislike-button"]';
const VOTE_CONTAINER_SELECTOR =
  'ytlr-watch-default ytlr-like-button-renderer, ytlr-watch-default [idomkey="like-dislike-container"]';
const FOCUSABLE_CHILD_SELECTOR =
  '[hybridnavfocusable]:not([hybridnavfocusable="false"]), [tabindex]:not([tabindex="-1"])';
const TRANSPORT_CONTROLS_DOM_SELECTOR =
  'ytlr-watch-default [idomkey="transport-controls"], ytlr-watch-default ytlr-player-actions-container';
const LIKE_RENDERER_SELECTOR = 'ytlr-watch-default ytlr-like-button-renderer';

type LikeRendererHost = Element & { __instance?: { props?: unknown } };
type VideoVoteCount = { videoId: string; count: string };
type ShortsOverlayCounts = { videoId: string; likeCount: string | null; dislikeCount: string | null };
let currentLike: VideoVoteCount | null = null;
let currentDislike: VideoVoteCount | null = null;
let currentShorts: ShortsOverlayCounts | null = null;
let activeShortsAbort: AbortController | null = null;
let stylesInstalled = false;

const VOTE_TARGET =
  ':is(ytlr-like-button-renderer, [idomkey="like-dislike-container"], [idomkey="like-button"], [idomkey="dislike-button"])';
const SHORTS_COUNT_TARGET = 'ytlr-reel-action-bar-button-view-model[data-tt-count]';
const VOTE_COUNT_RE = /^(\d[\d,]*(?:\.\d+)?)\s*([KMBT])?$/i;

/** Normalizes a formatted/raw vote count (e.g. `"12.5 K"`, `"1,250"`) to a compact label (`"12.5K"`, `"1.3K"`), or null for zero/non-numeric labels. */
export function normalizeVoteCount(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(VOTE_COUNT_RE) as [string, string, string | undefined] | null;
  if (!match) return null;
  const digits = match[1].replace(/,/g, '');
  const suffix = match[2];
  if (suffix) {
    return `${digits}${suffix.toUpperCase()}`;
  }
  const numericValue = Number(digits);
  return numericValue > 0 ? formatCompactCount(numericValue) : null;
}

/**
 * Reads the like count YouTube already rendered for `videoId`.
 *
 * The `/next` interceptor only sees fresh network responses. Navigating from a
 * cached preview (and some restored sessions) reuses renderer data without a
 * request, so the label would stay empty even though the native renderer holds
 * the count. Reading the renderer's own target id keeps a stale renderer from
 * labelling a different video during a transition.
 */
export function readRenderedLikeCount(videoId: string): string | null {
  if (typeof document === 'undefined') return null;
  for (const host of queryElements(LIKE_RENDERER_SELECTOR) as LikeRendererHost[]) {
    const data = readRecordPath(host.__instance?.props, 'data');
    if (!data) continue;
    if (readRecordPath(data, 'target')?.['videoId'] !== videoId) continue;
    const count = normalizeVoteCount(
      readFormattedText(data['likeCountText'] ?? data['likeCountWithLikeText'] ?? data['likeCountWithUnlikeText'])
    );
    if (count) return count;
  }
  return null;
}

function installVoteLabelStyles(): void {
  if (stylesInstalled || typeof document === 'undefined') return;
  stylesInstalled = true;
  injectCss(`
      ytlr-watch-default ${VOTE_TARGET} {
        pointer-events: none !important;
      }
      /* The transport can still render a vote item as focused before the
       * selection guard moves off it. Flatten that focus treatment so the
       * display-only buttons never show a white pill or dark icon. */
      ytlr-watch-default :is(ytlr-like-button-renderer, [idomkey="like-dislike-container"])
        :is(yt-button-container, yt-icon-button) {
        background-color: transparent !important;
        color: #f1f1f1 !important;
        box-shadow: none !important;
        outline: none !important;
      }
      ytlr-watch-default ${VOTE_TARGET}:has([data-tt-count]),
      ytlr-watch-default ${VOTE_TARGET}[data-tt-count] {
        width: auto !important;
        min-width: fit-content !important;
        max-width: none !important;
        vertical-align: top !important;
        overflow: visible !important;
      }
      /* The Shorts count target sits in the right-edge action bar, so its
       * count renders BELOW the icon (column) instead of beside it: a row
       * count widens the button and pushes the ⋮ button off-screen. The
       * button stays icon-wide, so the bar layout is unchanged. */
      ${SHORTS_COUNT_TARGET} {
        width: auto !important;
        min-width: fit-content !important;
        max-width: none !important;
        vertical-align: top !important;
      }
      ytlr-watch-default ${VOTE_TARGET}[data-tt-count],
      ${SHORTS_COUNT_TARGET} {
        display: inline-flex !important;
        flex-direction: row !important;
        align-items: center !important;
        gap: 0;
        vertical-align: top !important;
      }
      /* Column wins over the shared row direction above: the count stacks
       * under the icon, the native Shorts layout, so the button adds no
       * horizontal width to the bar. */
      ${SHORTS_COUNT_TARGET} {
        flex-direction: column !important;
        gap: 0.375rem;
      }
      ${SHORTS_COUNT_TARGET} yt-formatted-string {
        display: none !important;
      }
      ytlr-watch-default ${VOTE_TARGET}[data-tt-count]::after,
      ${SHORTS_COUNT_TARGET}::after {
        content: attr(data-tt-count);
        flex-shrink: 0;
        padding-right: 0.25rem;
        font-family: inherit;
        font-size: 1rem;
        font-weight: 400;
        font-variant-numeric: tabular-nums;
        line-height: 1.375;
        letter-spacing: normal;
        /* inherit, not a grey: the count sits next to a 241/241/241 icon,
         * so it has to read at the icon's brightness, and keep matching
         * it if YouTube restyles the button. */
        color: inherit;
        white-space: nowrap;
        pointer-events: none;
      }
      /* In the column layout the count sits under the icon, so it needs no
       * right padding to clear the icon. */
      ${SHORTS_COUNT_TARGET}::after {
        padding-right: 0;
      }
      ytlr-watch-default [idomkey="like-button"][data-tt-count]::after {
        padding-right: 0.75rem;
      }
      ytlr-watch-default [idomkey="dislike-button"][data-tt-count]::after {
        padding-right: 1rem;
      }
    `);
}

function queryElements(selector: string): HTMLElement[] {
  if (typeof document.querySelectorAll === 'function') {
    return Array.from(document.querySelectorAll<HTMLElement>(selector));
  }
  const single = document.querySelector<HTMLElement>(selector);
  return single ? [single] : [];
}

function disableFocus(node: HTMLElement): void {
  // Focus attributes only: `inert` belongs on leaf vote buttons (see
  // `applyButtonLabels`). An inert ANCESTOR makes YouTube's whole Watch
  // transport row unfocusable, skipping Description/Comments/Settings.
  if (node.getAttribute?.('hybridnavfocusable') !== 'false') {
    node.setAttribute?.('hybridnavfocusable', 'false');
  }
  if (node.getAttribute?.('tabindex') !== '-1') {
    node.setAttribute?.('tabindex', '-1');
  }
  for (const child of node.querySelectorAll?.(FOCUSABLE_CHILD_SELECTOR) ?? []) {
    if (child.hasAttribute?.('hybridnavfocusable') && child.getAttribute('hybridnavfocusable') !== 'false') {
      child.setAttribute('hybridnavfocusable', 'false');
    }
    if (child.hasAttribute?.('tabindex') && child.getAttribute('tabindex') !== '-1') {
      child.setAttribute('tabindex', '-1');
    }
  }
}

function applyButtonLabels(selector: string, count: string | null, lockFocus = true): HTMLElement[] {
  const matches = queryElements(selector);
  // A match that contains another match must not carry the count (the leaf
  // does). Compute that containing set in O(matches × depth) by walking each
  // match's ancestors once, instead of an O(matches²) contains() scan.
  const matchSet: ReadonlySet<Element> = new Set(matches);
  const containing = new Set<Element>();
  for (const el of matches) {
    let ancestor = el.parentElement;
    while (ancestor) {
      if (matchSet.has(ancestor)) containing.add(ancestor);
      ancestor = ancestor.parentElement;
    }
  }
  for (const el of matches) {
    if (lockFocus) {
      disableFocus(el);
      // Inert only the leaves. Watch's transport row contains like/dislike inside
      // ancestor containers; inerting those containers skips the entire row.
      if (!el.inert) el.inert = true;
    }

    if (!containing.has(el) && count) {
      if (el.dataset['ttCount'] !== count) el.dataset['ttCount'] = count;
    } else if ('ttCount' in el.dataset) {
      delete el.dataset['ttCount'];
    }
  }
  return matches;
}

function findObserverTarget(
  likeEls: HTMLElement[],
  dislikeEls: HTMLElement[],
  watchHost: Element | null
): Element | null {
  const firstLike = likeEls[0];
  const firstDislike = dislikeEls[0];
  if (firstLike && firstDislike) {
    let ancestor: Element | null = firstLike.parentElement;
    while (ancestor) {
      const sharesAncestor =
        typeof ancestor.contains === 'function'
          ? ancestor.contains(firstDislike)
          : ancestor === firstDislike.parentElement;
      if (sharesAncestor) return ancestor;
      if (ancestor === watchHost) break;
      ancestor = ancestor.parentElement;
    }
  }
  return (
    document.querySelector(TRANSPORT_CONTROLS_DOM_SELECTOR) ?? watchHost ?? document.body ?? document.documentElement
  );
}

/** Records the live formatted like count from YouTube's InnerTube `/next` response. */
export function setWatchLikeCount(videoId: string | null, count: string | null): void {
  const compact = normalizeVoteCount(count);
  if (!videoId || !compact) return;
  currentLike = { videoId, count: compact };
  if (videoId === getActiveWatchVideoId() && typeof document !== 'undefined') {
    for (const container of queryElements(VOTE_CONTAINER_SELECTOR)) disableFocus(container);
    applyButtonLabels(LIKE_BUTTON_SELECTOR, compact);
  }
}

function clearShortsOverlayState(): void {
  activeShortsAbort?.abort();
  activeShortsAbort = null;
  currentShorts = null;
}

function applyShortsOverlayLabels(shorts: ShortsOverlayCounts): void {
  if (typeof document === 'undefined') return;
  // The Shorts vote buttons show counts but are not selectable. Their focus
  // attributes are not touched: this bar keeps its selection in its own state
  // and never reads `tabindex`/`hybridnavfocusable`, so the guard moves that
  // selection off them instead (see vote-focus-guard.ts).
  applyButtonLabels(SHORTS_LIKE_SELECTOR, shorts.likeCount, false);
  applyButtonLabels(SHORTS_DISLIKE_SELECTOR, shorts.dislikeCount, false);
  keepShortsSelectionOffVotes();
}

/** Displays like counts from `reel_item_watch` and RYD dislike counts on the Shorts action bar. */
export function setShortsOverlayStats(videoId: string | null, likeCount: string | null): void {
  if (!videoId) return;
  const compactLikes = normalizeVoteCount(likeCount);

  if (currentShorts?.videoId === videoId) {
    if (compactLikes) currentShorts.likeCount = compactLikes;
    applyShortsOverlayLabels(currentShorts);
    return;
  }

  activeShortsAbort?.abort();
  const controller = new AbortController();
  activeShortsAbort = controller;
  const shorts = { videoId, likeCount: compactLikes, dislikeCount: null };
  currentShorts = shorts;

  if (typeof document === 'undefined') return;
  installVoteLabelStyles();

  const sync = (): void => {
    if (!controller.signal.aborted && currentShorts?.videoId === videoId) {
      applyShortsOverlayLabels(shorts);
    }
  };

  const attachOverlayObserver = (): void => {
    if (controller.signal.aborted || currentShorts?.videoId !== videoId) return;
    sync();
    // The overlay renderer may not be mounted yet; watch the document until it appears, then observe it directly. The wait observer aborts as soon as the overlay mounts (or the Short changes).
    const overlayTarget = document.querySelector('ytlr-reel-player-overlay-renderer');
    if (overlayTarget) {
      observeDom(overlayTarget, sync, { childList: true, subtree: true }, controller.signal);
      return;
    }
    const root = document.body ?? document.documentElement;
    if (!root) return;
    const waitAbort = new AbortController();
    onAbort(controller.signal, () => waitAbort.abort());
    observeDom(
      root,
      () => {
        if (controller.signal.aborted || currentShorts?.videoId !== videoId) {
          waitAbort.abort();
          return;
        }
        const mounted = document.querySelector('ytlr-reel-player-overlay-renderer');
        if (mounted) {
          waitAbort.abort();
          sync();
          observeDom(mounted, sync, { childList: true, subtree: true }, controller.signal);
        }
      },
      { childList: true, subtree: true },
      waitAbort.signal
    );
  };

  const scheduleFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => cb();
  scheduleFrame(attachOverlayObserver);

  void fetchDislikeCount(videoId, controller.signal).then((dislikes) => {
    if (!dislikes || controller.signal.aborted || currentShorts?.videoId !== videoId) return;
    currentShorts.dislikeCount = dislikes;
    sync();
  });
}

/**
 * Fetches the crowdsourced dislike count for `videoId` from the Return YouTube Dislike API, formatted compactly (`"12.5K"`). Returns null for zero/unknown counts, aborted requests, and any network or parse failure.
 */
export async function fetchDislikeCount(videoId: string, signal?: AbortSignal): Promise<string | null> {
  if (!videoId || signal?.aborted || typeof fetch !== 'function') return null;
  try {
    const resp = await fetch(`https://returnyoutubedislikeapi.com/Votes?videoId=${encodeURIComponent(videoId)}`, {
      signal: withRequestTimeout(signal),
    });
    if (!resp.ok || signal?.aborted) return null;
    const data = (await resp.json()) as { dislikes?: unknown } | null;
    return typeof data?.dislikes === 'number' && data.dislikes > 0 ? formatCompactCount(data.dislikes) : null;
  } catch {
    return null;
  }
}

/** Displays live YouTube like counts from `/next` alongside uncached RYD dislike counts as non-interactive labels. */
export const installReturnYouTubeDislike = createInstaller(
  () => {
    installVoteLabelStyles();

    const targetWindow = window;
    const onNavigate = (): void => {
      if (!targetWindow.location.hash.includes('shorts')) {
        clearShortsOverlayState();
      }
    };
    const stopNavigation = onNavigation(onNavigate);
    const unobserveShorts = observeShortsPage((active) => {
      if (!active) clearShortsOverlayState();
    });

    const unsub = onWatchSession((videoId, signal) => {
      clearShortsOverlayState();
      if (currentLike?.videoId !== videoId) currentLike = null;
      currentDislike = null;

      onAbort(signal, () => {
        if (currentLike?.videoId === videoId) currentLike = null;
        if (currentDislike?.videoId === videoId) currentDislike = null;
      });

      const applyForSession = (): { likeEls: HTMLElement[]; dislikeEls: HTMLElement[] } => {
        for (const container of queryElements(VOTE_CONTAINER_SELECTOR)) disableFocus(container);
        // The rendered renderer outranks the intercepted `/next` count: it is
        // present for cached preview navigations and reflects the active video,
        // while `currentLike` can be overwritten by a background preview payload.
        const likeEls = applyButtonLabels(
          LIKE_BUTTON_SELECTOR,
          readRenderedLikeCount(videoId) ?? (currentLike?.videoId === videoId ? currentLike.count : null)
        );
        const dislikeEls = applyButtonLabels(
          DISLIKE_BUTTON_SELECTOR,
          currentDislike?.videoId === videoId ? currentDislike.count : null
        );
        keepTransportSelectionOffVotes();
        return { likeEls, dislikeEls };
      };

      void fetchDislikeCount(videoId, signal).then((dislikes) => {
        if (!dislikes || signal.aborted) return;
        currentDislike = { videoId, count: dislikes };
        applyForSession();
      });

      onVideo(() => {
        let observedTarget: Element | null = null;
        let hostAbort: AbortController | null = null;
        onAbort(signal, () => {
          hostAbort?.abort();
          hostAbort = null;
        });

        const syncTargetObserverAndLabels = (): void => {
          if (signal.aborted) return;
          const { likeEls, dislikeEls } = applyForSession();
          const watchHost = document.querySelector('ytlr-watch-default');
          const desiredTarget = findObserverTarget(likeEls, dislikeEls, watchHost);
          if (!desiredTarget || (desiredTarget === observedTarget && observedTarget.isConnected !== false)) return;

          hostAbort?.abort();
          observedTarget = desiredTarget;
          hostAbort = new AbortController();
          observeDom(
            desiredTarget,
            syncTargetObserverAndLabels,
            {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['class', 'hybridnavfocusable', 'tabindex', 'inert'],
            },
            hostAbort.signal
          );
        };

        // YouTube replaces the whole vote container when it rebuilds the Watch
        // transport (preview -> watch, ad -> content, video change). That
        // disconnects the inner observer without firing it, so watch the page
        // root as a stable mount signal and re-resolve the vote target there.
        // `observeDom` no-ops until the root exists; the session then re-runs on
        // the next navigation. Timer coalescing keeps page-wide childList churn
        // (previews, progress text) from running a sync per mutation.
        let queuedSync = false;
        const scheduleMountedSync = (): void => {
          if (queuedSync) return;
          queuedSync = true;
          scheduleAbortableTimeout(
            () => {
              queuedSync = false;
              syncTargetObserverAndLabels();
            },
            0,
            signal
          );
        };
        observeDom(
          document.querySelector('ytlr-watch-default'),
          scheduleMountedSync,
          { childList: true, subtree: true },
          signal
        );

        syncTargetObserverAndLabels();
      }, signal);
    });

    // Teardowns run in reverse order (dispose() is LIFO), so uninstall unsubscribes, stops the Shorts observer, and leaves the Watch session before clearing overlay state and counts.
    const stack = new DisposableStack();
    stack.defer(() => {
      currentLike = null;
      currentDislike = null;
    });
    stack.defer(clearShortsOverlayState);
    stack.defer(unsub);
    stack.defer(unobserveShorts);
    stack.defer(stopNavigation);

    return () => stack.dispose();
  },
  () => typeof window !== 'undefined' && typeof document !== 'undefined'
);
