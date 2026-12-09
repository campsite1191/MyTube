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
import { NOOP } from '../core/lifecycle.ts';

const TRANSPORT_CONTROLS_DOM_SELECTOR =
  'ytlr-watch-default [idomkey="transport-controls"], ytlr-watch-default ytlr-player-actions-container';
const VOTE_RENDERER_SELECTOR =
  'ytlr-like-button-renderer, [idomkey="like-dislike-container"], [idomkey="like-button"], [idomkey="dislike-button"]';
const VOTE_CONTAINER_SELECTOR =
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

let lastSafeIndex = -1;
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

/**
 * Moves focus off a display-only Shorts vote button onto the nearest
 * action-bar button after it (or before it, at the end of the bar).
 *
 * The buttons keep their native focus state so the bar's own traversal still
 * works; this runs when focus lands on a vote button and looks like a skipped
 * item to the viewer. `zylon-focus` is cleared from the vote subtree so the
 * engine's focus pill never stays painted there.
 */
export function escapeShortsVoteFocus(vote: Element): void {
  if (typeof vote.matches === 'function' && vote.classList?.remove && vote.matches(SHORTS_VOTE_SELECTOR)) {
    vote.classList.remove('zylon-focus');
    for (const focused of vote.querySelectorAll?.('.zylon-focus') ?? []) {
      focused.classList?.remove('zylon-focus');
    }
  }
  const bar =
    typeof vote.closest === 'function'
      ? (vote.closest(SHORTS_ACTION_BAR_SELECTOR) ?? vote.parentElement)
      : vote.parentElement;
  if (!bar || typeof bar.querySelectorAll !== 'function') return;

  const buttons = Array.from(bar.querySelectorAll<HTMLElement>(SHORTS_BAR_BUTTON_SELECTOR));
  const index = buttons.indexOf(vote as HTMLElement);
  const following = index >= 0 ? buttons.slice(index + 1) : buttons;
  const preceding = index >= 0 ? buttons.slice(0, index).reverse() : [];
  for (const candidate of [...following, ...preceding]) {
    if (isVoteTransportElement(candidate)) continue;
    if (typeof candidate.focus !== 'function') continue;
    candidate.focus();
    return;
  }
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
  if (typeof document === 'undefined') return;
  for (const root of document.querySelectorAll<HTMLElement>(VOTE_CONTAINER_SELECTOR)) {
    root.classList.remove('zylon-focus');
    for (const el of root.querySelectorAll<HTMLElement>('.zylon-focus')) {
      el.classList.remove('zylon-focus');
    }
  }
}

/**
 * If the transport currently selects a vote button, moves the selection to the
 * next/previous usable item (using the last safe index for direction) so native
 * navigation and the focus ring never stop on the display-only controls.
 */
export function keepTransportSelectionOffVotes(): void {
  if (typeof document === 'undefined') return;
  const host = document.querySelector<TransportControlsHost>(TRANSPORT_CONTROLS_DOM_SELECTOR);
  const instance = host?.__instance;
  const index = instance?.state?.selectedIndex;
  const buttons = instance?.buttons;
  if (!instance || typeof index !== 'number' || !buttons || typeof instance.K !== 'function') return;

  if (index < 0) {
    lastSafeIndex = -1;
    return;
  }
  if (index >= buttons.length) return;

  if (!isVoteTransportElement(buttons[index])) {
    lastSafeIndex = index;
    return;
  }

  const step = lastSafeIndex >= 0 && lastSafeIndex !== index ? (lastSafeIndex < index ? 1 : -1) : lastDirection;
  let safe = findSafeTransportIndex(buttons, index, step);
  if (safe < 0) safe = findSafeTransportIndex(buttons, index, -step);
  if (safe < 0) return;
  instance.K({ selectedIndex: safe });
  lastSafeIndex = safe;
}

/** Installs the focus-in guard once; returns an idempotent teardown. */
export function installVoteFocusGuard(): () => void {
  if (activeUninstall) return activeUninstall;
  if (typeof document === 'undefined') return NOOP;

  const doc = document;
  lastSafeIndex = -1;
  lastDirection = 1;
  const onFocusIn = (event: Event): void => {
    keepTransportSelectionOffVotes();
    clearStaleVoteFocus();
    const target = event.target;
    if (target && typeof (target as Element).closest === 'function') {
      const shortVote = (target as Element).closest(SHORTS_VOTE_SELECTOR);
      if (shortVote) escapeShortsVoteFocus(shortVote);
    }
  };
  const onKeyDown = (event: Event): void => {
    const direction = directionFromKey((event as KeyboardEvent).key);
    if (direction !== null) lastDirection = direction;
  };
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKeyDown, true);

  const uninstall = (): void => {
    if (activeUninstall !== uninstall) return;
    activeUninstall = null;
    lastSafeIndex = -1;
    lastDirection = 1;
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKeyDown, true);
  };
  activeUninstall = uninstall;
  return uninstall;
}
