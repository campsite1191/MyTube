/**
 * Keeps D-pad focus off the display-only vote buttons, on Watch and Shorts.
 *
 * On Watch, YouTube's transport-controls component selects items by index. Its
 * initial or restored selection can point at the like/dislike renderer;
 * re-rendering that item as focused clears our inert/tabindex lock and paints a
 * white focus pill over a button that cannot be activated. This guard remaps
 * such a selection to the nearest usable neighbour and strips stale
 * `zylon-focus` classes from the vote subtree.
 *
 * On Shorts the action bar does not skip a button whose focus attributes were
 * cleared: clearing them there stops the bar's own traversal, which is why only
 * the like button stayed reachable. The Shorts vote buttons therefore keep
 * their native focus state, and this guard moves focus off them onto the next
 * action-bar button the moment it lands on one.
 */
import { NOOP, observeDom } from '../core/lifecycle.ts';

export const TRANSPORT_CONTROLS_DOM_SELECTOR =
  'ytlr-watch-default [idomkey="transport-controls"], ytlr-watch-default ytlr-player-actions-container';
const VOTE_RENDERER_SELECTOR =
  'ytlr-like-button-renderer, [idomkey="like-dislike-container"], [idomkey="like-button"], [idomkey="dislike-button"]';
export const VOTE_CONTAINER_SELECTOR =
  'ytlr-watch-default ytlr-like-button-renderer, ytlr-watch-default [idomkey="like-dislike-container"]';
/** The Shorts action bar and its buttons; the vote ones are display-only. */
const SHORTS_ACTION_BAR_SELECTOR = 'ytlr-reel-action-bar-view-model';
const SHORTS_BAR_BUTTON_SELECTOR = 'ytlr-reel-action-bar-view-model ytlr-reel-action-bar-button-view-model';
export const SHORTS_LIKE_SELECTOR =
  'ytlr-reel-action-bar-view-model ytlr-reel-action-bar-button-view-model:has(ytlr-toggle-button-view-model)';
export const SHORTS_DISLIKE_SELECTOR =
  'ytlr-reel-action-bar-view-model ytlr-reel-action-bar-button-view-model:has(yt-button-container[aria-label="Dislike"])';
const SHORTS_VOTE_SELECTOR = `${SHORTS_LIKE_SELECTOR}, ${SHORTS_DISLIKE_SELECTOR}`;

interface TransportControlsInstance {
  state?: { selectedIndex?: number };
  buttons?: ArrayLike<Element | undefined>;
  K?: (patch: { selectedIndex: number }) => void;
}
type TransportControlsHost = Element & { __instance?: TransportControlsInstance };

interface SelectionMemory {
  lastSafeIndex: number;
}
const selectionMemory = new WeakMap<object, SelectionMemory>();
let lastDirection = 1;
let activeUninstall: (() => void) | null = null;

/** D-pad horizontal direction of the most recent key; defaults right. */
function directionFromKey(key: string): number | null {
  if (key === 'ArrowRight') return 1;
  if (key === 'ArrowLeft') return -1;
  return null;
}

function isVoteTransportElement(node: Element | undefined): boolean {
  if (!node) return false;
  if (typeof node.matches === 'function') {
    if (node.matches(VOTE_RENDERER_SELECTOR)) return true;
    if (node.matches(SHORTS_VOTE_SELECTOR)) return true;
  }
  if (typeof node.querySelector !== 'function') return false;
  return (
    node.querySelector('[idomkey="like-button"], [idomkey="dislike-button"]') !== null ||
    node.querySelector(SHORTS_VOTE_SELECTOR) !== null
  );
}

interface ShortsBarState {
  [key: string]: unknown;
}
interface ShortsBarInstance {
  state?: ShortsBarState;
  K?: (patch: Record<string, number>) => void;
}
type ShortsBarHost = Element & { __instance?: ShortsBarInstance };

/**
 * The bar's own selection key. The shell is minified, so the key's name is not
 * stable across builds; the selection is the state's only numeric field.
 */
function readShortsSelection(state: ShortsBarState | undefined): { key: string; index: number } | null {
  if (!state) return null;
  const numeric = Object.entries(state).filter(([, value]) => typeof value === 'number');
  if (numeric.length !== 1) return null;
  // A cast, not a check: the length above guarantees the entry exists.
  const [key, index] = numeric[0] as [string, number];
  return { key, index };
}

/**
 * Nearest usable button from `from` in the direction of the last key, or -1
 * when there is none, which clears the bar's selection instead.
 */
function findShortsSafeIndex(buttons: Element[], from: number): number {
  const step = lastDirection > 0 ? 1 : -1;
  for (let candidate = from + step; candidate >= 0 && candidate < buttons.length; candidate += step) {
    // In range by the loop bound, so the cast cannot hide a hole.
    if (!isVoteTransportElement(buttons[candidate] as Element)) return candidate;
  }
  return -1;
}

/** Bars whose selection setter has been wrapped, with the original kept for uninstall restore. */
const patchedShortsBars = new WeakMap<
  ShortsBarInstance,
  { original: NonNullable<ShortsBarInstance['K']>; wrapped: NonNullable<ShortsBarInstance['K']> }
>();
/** The selection key each bar was first seen with, so a later field is never taken for it. */
const shortsSelectionKeys = new WeakMap<object, string>();

/**
 * The bar's selection, read through the key it was first seen with. A bar that
 * gains a second numeric field would otherwise read as ambiguous forever and
 * silently disable the guard.
 */
function readShortsSelectionKey(instance: ShortsBarInstance): { key: string; index: number } | null {
  const known = shortsSelectionKeys.get(instance);
  if (known !== undefined) {
    const value = instance.state?.[known];
    if (typeof value === 'number') return { key: known, index: value };
    // The learned field is gone: a mislearn must not pin the bar forever.
    shortsSelectionKeys.delete(instance);
  }
  const selection = readShortsSelection(instance.state);
  if (selection) shortsSelectionKeys.set(instance, selection.key);
  return selection;
}

/**
 * Wraps the bar's own selection setter so a write that lands on a vote button
 * is remapped before the bar applies it. The 0 ms timer below alone corrected
 * the selection one frame after the press, which is the flicker seen on Like.
 */
function patchShortsBarSelection(host: ShortsBarHost, instance: ShortsBarInstance): void {
  const setSelection = instance.K;
  if (!setSelection || patchedShortsBars.has(instance)) return;
  const wrapped = (patch: Record<string, number>): void => {
    const next: Record<string, number> = { ...patch };
    const known = shortsSelectionKeys.get(instance);
    const knownIndex = known !== undefined ? next[known] : undefined;
    const selection =
      known !== undefined && typeof knownIndex === 'number'
        ? { key: known, index: knownIndex }
        : readShortsSelection(next);
    if (known === undefined && selection) shortsSelectionKeys.set(instance, selection.key);
    if (selection) {
      const found =
        typeof host.querySelectorAll === 'function' ? host.querySelectorAll<Element>(SHORTS_BAR_BUTTON_SELECTOR) : null;
      const buttons = found ? Array.from(found) : [];
      const current = buttons[selection.index];
      if (current && isVoteTransportElement(current)) {
        next[selection.key] = findShortsSafeIndex(buttons, selection.index);
      }
    }
    setSelection.call(instance, next);
  };
  patchedShortsBars.set(instance, { original: setSelection, wrapped });
  instance.K = wrapped;
}

/**
 * Moves the Shorts action bar's own selection off the display-only vote
 * buttons.
 *
 * The bar keeps its selection in its own state - not in the DOM, and not in
 * `tabindex`/`hybridnavfocusable`, which is why clearing those left the
 * selection sitting on Like with the rest unreachable. Patching the state is
 * what its key handling reads, so the next press moves on from the skipped
 * button. When no usable button is left in the direction of travel, the
 * selection is cleared (`-1`), which releases the bar and lets native
 * navigation move out of it.
 */
export function keepShortsSelectionOffVotes(): void {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const bars = document.querySelectorAll<ShortsBarHost>(SHORTS_ACTION_BAR_SELECTOR);
  if (!bars) return;
  for (const bar of Array.from(bars)) {
    const instance = bar.__instance;
    if (!instance || typeof instance.K !== 'function') continue;
    patchShortsBarSelection(bar, instance);
    const selection = readShortsSelectionKey(instance);
    if (!selection) continue;

    const found =
      typeof bar.querySelectorAll === 'function' ? bar.querySelectorAll<Element>(SHORTS_BAR_BUTTON_SELECTOR) : null;
    const buttons = found ? Array.from(found) : [];
    const { key, index } = selection;
    const current = buttons[index];
    if (!current || !isVoteTransportElement(current)) continue;

    instance.K({ [key]: findShortsSafeIndex(buttons, index) });
  }
}

/**
 * Runs the Shorts correction after the bar's own key handler has set its
 * selection: a 0 ms timer, not a synchronous call, so the patch is applied to
 * the selection the press produced instead of the one it replaced.
 */
function scheduleShortsSelectionFix(): void {
  setTimeout(keepShortsSelectionOffVotes, 0);
}

/** One Shorts correction per animation frame: the page mutates constantly. */
let shortsCorrectionScheduled = false;

/**
 * Corrects the Shorts selection on the next frame, once: a bar mounts with
 * Like already selected (its state is created without the setter the wrapper
 * patches), and the ring sits on Like until the first key press without this.
 */
function scheduleShortsCorrection(): void {
  // The page mutates continuously everywhere; only a Shorts page can hold the
  // action bar, so a feed render never pays for a correction.
  if (typeof document === 'undefined' || !document.body?.classList?.contains('WEB_PAGE_TYPE_SHORTS')) return;
  if (shortsCorrectionScheduled) return;
  shortsCorrectionScheduled = true;
  if (typeof requestAnimationFrame !== 'function') {
    shortsCorrectionScheduled = false;
    keepShortsSelectionOffVotes();
    return;
  }
  requestAnimationFrame(() => {
    shortsCorrectionScheduled = false;
    keepShortsSelectionOffVotes();
  });
}

function isUsableTransportButton(node: Element | undefined): boolean {
  if (!node || isVoteTransportElement(node)) return false;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findSafeTransportIndex(buttons: ArrayLike<Element | undefined>, from: number, step: number): number {
  for (let index = from + step; index >= 0 && index < buttons.length; index += step) {
    if (isUsableTransportButton(buttons[index])) return index;
  }
  return -1;
}

/** Removes focus styling left on the vote subtree after the transport moves on. */
export function clearStaleVoteFocus(): void {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const roots = document.querySelectorAll<HTMLElement>(VOTE_CONTAINER_SELECTOR);
  if (!roots) return;
  for (const root of Array.from(roots)) {
    root.classList?.remove('zylon-focus');
    for (const el of root.querySelectorAll?.<HTMLElement>('.zylon-focus') ?? []) {
      el.classList?.remove('zylon-focus');
    }
  }
}

/**
 * If a selection host currently selects a vote button, moves its selection to the
 * next/previous usable item (using the last safe index for direction) so native
 * navigation and the focus ring never stop on the display-only controls.
 *
 * The selection belongs to the host's own model, not to the DOM: clearing a
 * button's focus attributes is not enough on its own, and calling `focus()` on a
 * neighbour does not move the engine's selection. `K` is the host's own patch
 * entry point, exactly as the Watch transport uses it.
 */
function remapSelection(host: TransportControlsHost): void {
  const instance = host.__instance;
  const index = instance?.state?.selectedIndex;
  const buttons = instance?.buttons;
  if (!instance || typeof index !== 'number' || !buttons || typeof instance.K !== 'function') return;

  const memory = selectionMemory.get(host) ?? { lastSafeIndex: -1 };
  selectionMemory.set(host, memory);

  if (index < 0) {
    memory.lastSafeIndex = -1;
    return;
  }
  if (index >= buttons.length) return;

  if (!isVoteTransportElement(buttons[index])) {
    memory.lastSafeIndex = index;
    return;
  }

  const lastSafe = memory.lastSafeIndex;
  const step = lastSafe >= 0 && lastSafe !== index ? (lastSafe < index ? 1 : -1) : lastDirection;
  let safe = findSafeTransportIndex(buttons, index, step);
  if (safe < 0) safe = findSafeTransportIndex(buttons, index, -step);
  if (safe < 0) return;
  instance.K({ selectedIndex: safe });
  memory.lastSafeIndex = safe;
}

/** Moves the Watch transport selection off the display-only vote renderer. */
export function keepTransportSelectionOffVotes(): void {
  if (typeof document === 'undefined') return;
  const host = document.querySelector<TransportControlsHost>(TRANSPORT_CONTROLS_DOM_SELECTOR);
  if (host) remapSelection(host);
}

/** Installs the focus-in guard once; returns an idempotent teardown. */
export function installVoteFocusGuard(): () => void {
  if (activeUninstall) return activeUninstall;
  if (typeof document === 'undefined') return NOOP;

  const doc = document;
  lastDirection = 1;
  const onFocusIn = (): void => {
    keepTransportSelectionOffVotes();
    // The Shorts bar only exists on Shorts pages; scanning for it on every
    // D-pad move elsewhere (home, watch) is wasted document work.
    if (doc.body?.classList?.contains('WEB_PAGE_TYPE_SHORTS')) {
      keepShortsSelectionOffVotes();
    }
    clearStaleVoteFocus();
  };
  const onKeyDown = (event: Event): void => {
    const direction = directionFromKey((event as KeyboardEvent).key);
    if (direction === null) return;
    lastDirection = direction;
    scheduleShortsSelectionFix();
  };
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKeyDown, true);
  // A bar mounts with Like selected, so the bar is corrected as it appears,
  // before the first key finds it there.
  const mountedBars = observeDom(doc.body ?? doc.documentElement, scheduleShortsCorrection, {
    childList: true,
    subtree: true,
  });

  const uninstall = (): void => {
    if (activeUninstall !== uninstall) return;
    activeUninstall = null;
    lastDirection = 1;
    // Restore live bars' original setters; detached bars are GC'd with
    // their WeakMap entries, and a foreign replacement is left untouched.
    if (typeof doc.querySelectorAll === 'function') {
      for (const el of Array.from(doc.querySelectorAll(SHORTS_ACTION_BAR_SELECTOR))) {
        const instance = (el as ShortsBarHost).__instance;
        const record = instance ? patchedShortsBars.get(instance) : undefined;
        if (instance && record && instance.K === record.wrapped) {
          instance.K = record.original;
        }
      }
    }
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    mountedBars?.disconnect();
    shortsCorrectionScheduled = false;
  };
  activeUninstall = uninstall;
  return uninstall;
}
