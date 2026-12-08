/**
 * Keeps the Watch transport controls off the display-only vote renderer.
 *
 * YouTube's transport-controls component selects items by index. Its initial or
 * restored selection can point at the like/dislike renderer; re-rendering that
 * item as focused clears our inert/tabindex lock and paints a white focus pill
 * over a button that cannot be activated. This guard remaps such a selection to
 * the nearest usable neighbour and strips stale `zylon-focus` classes from the
 * vote subtree.
 */
import { NOOP } from '../core/lifecycle.ts';

const TRANSPORT_CONTROLS_DOM_SELECTOR =
  'ytlr-watch-default [idomkey="transport-controls"], ytlr-watch-default ytlr-player-actions-container';
const VOTE_RENDERER_SELECTOR =
  'ytlr-like-button-renderer, [idomkey="like-dislike-container"], [idomkey="like-button"], [idomkey="dislike-button"]';
const VOTE_CONTAINER_SELECTOR =
  'ytlr-watch-default ytlr-like-button-renderer, ytlr-watch-default [idomkey="like-dislike-container"]';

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
  }
  if (typeof node.querySelector !== 'function') return false;
  return node.querySelector('[idomkey="like-button"], [idomkey="dislike-button"]') !== null;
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
  const onFocusIn = (): void => {
    keepTransportSelectionOffVotes();
    clearStaleVoteFocus();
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
