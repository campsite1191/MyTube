import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NOOP } from '../../mods/core/lifecycle.ts';
import {
  clearStaleVoteFocus,
  escapeShortsVoteFocus,
  installVoteFocusGuard,
  keepTransportSelectionOffVotes,
} from '../../mods/features/vote-focus-guard.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

interface FakeElement {
  matches?: (selector: string) => boolean;
  querySelector?: (selector: string) => FakeElement | null;
  querySelectorAll?: (selector: string) => FakeElement[];
  getBoundingClientRect?: () => DOMRect;
  classList?: { remove: (name: string) => void };
}

interface FakeTransportInstance {
  state?: { selectedIndex?: number };
  buttons?: ArrayLike<FakeElement | undefined>;
  K?: (patch: { selectedIndex: number }) => void;
}

interface FakeHost {
  __instance?: FakeTransportInstance;
}

/** Builds a fake DOM node; omitted fields exercise the guard's duck-typing fallbacks. */
function makeElement(options: { matches?: boolean; width?: number; height?: number } = {}): FakeElement & {
  removed: string[];
} {
  const removed: string[] = [];
  const element: FakeElement & { removed: string[] } = {
    removed,
    getBoundingClientRect: () => ({ width: options.width ?? 100, height: options.height ?? 100 }) as DOMRect,
    classList: { remove: (name: string) => removed.push(name) },
  };
  if (options.matches !== undefined) element.matches = () => options.matches === true;
  return element;
}

function makeDocument(options: { host?: FakeHost | null; roots?: FakeElement[] } = {}): {
  doc: Document;
  listeners: Map<string, Set<EventListener>>;
  removeCalls: string[];
} {
  const listeners = new Map<string, Set<EventListener>>();
  const removeCalls: string[] = [];
  const doc = {
    querySelector: () => options.host ?? null,
    querySelectorAll: () => (options.roots ?? []) as unknown as NodeListOf<HTMLElement>,
    addEventListener: (type: string, fn: EventListener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string) => {
      removeCalls.push(type);
      listeners.get(type)?.clear();
    },
  } as unknown as Document;
  return { doc, listeners, removeCalls };
}

function makeButtons(count: number): {
  instance: FakeTransportInstance;
  calls: number[];
} {
  const calls: number[] = [];
  const instance: FakeTransportInstance = {
    state: { selectedIndex: -1 },
    buttons: Array.from({ length: count }, () => makeElement({ matches: false })),
  };
  instance.K = (patch) => {
    calls.push(patch.selectedIndex);
    if (instance.state) instance.state.selectedIndex = patch.selectedIndex;
  };
  return { instance, calls };
}

interface FakeShortsButton {
  kind: 'like' | 'dislike' | 'action';
  removed: string[];
  focused: string[];
  matches: (selector: string) => boolean;
  querySelector: () => null;
  querySelectorAll: () => never[];
  classList: { remove: (name: string) => void };
  focus: () => void;
  closest: (selector: string) => unknown;
  parentElement: unknown;
}

/** One button of a Shorts action bar; `kind` decides how it matches. */
function makeShortsButton(kind: FakeShortsButton['kind']): FakeShortsButton {
  const button: FakeShortsButton = {
    kind,
    removed: [],
    focused: [],
    matches: (selector) =>
      (kind === 'like' && selector.includes('ytlr-toggle-button-view-model')) ||
      (kind === 'dislike' && selector.includes('aria-label="Dislike"')),
    querySelector: () => null,
    querySelectorAll: () => [],
    classList: { remove: (name: string) => button.removed.push(name) },
    focus: () => button.focused.push(kind),
    closest: () => null,
    parentElement: null,
  };
  return button;
}

describe('vote-focus-guard on Shorts', () => {
  test('moves focus off a vote button onto the next action-bar button', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    const like = makeShortsButton('like');
    const dislike = makeShortsButton('dislike');
    const comment = makeShortsButton('action');
    const share = makeShortsButton('action');
    const bar = {
      querySelectorAll: () => [like, dislike, comment, share],
    };
    // Every button resolves the bar from itself, and the vote buttons resolve
    // themselves as the vote selector.
    for (const button of [like, dislike, comment, share]) {
      button.parentElement = bar;
      button.closest = (selector: string) =>
        selector === 'ytlr-reel-action-bar-view-model'
          ? bar
          : button.kind === 'like' || button.kind === 'dislike'
            ? button
            : null;
    }

    const { doc, listeners } = makeDocument();
    globals['document'] = doc;
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);

    const focusIn = [...(listeners.get('focusin') ?? [])];
    assert.ok(focusIn.length >= 1, 'the guard must listen for focus');
    for (const fn of focusIn) fn({ target: dislike } as unknown as Event);

    // Focus lands on Comments, never stays on the display-only button, and the
    // stale focus pill is cleared from the vote subtree.
    assert.deepEqual(comment.focused, ['action']);
    assert.deepEqual(share.focused, []);
    assert.deepEqual(like.focused, []);
    assert.deepEqual(dislike.removed, ['zylon-focus']);

    // A real action-bar button keeps focus: nothing is moved off it.
    for (const fn of focusIn) fn({ target: comment } as unknown as Event);
    assert.deepEqual(comment.focused, ['action']);
    assert.deepEqual(share.focused, []);
  });

  test('moves focus backwards at the end of the bar and tolerates missing buttons', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    const like = makeShortsButton('like');
    const dislike = makeShortsButton('dislike');
    const comment = makeShortsButton('action');
    const bar = { querySelectorAll: () => [comment, like, dislike] };
    for (const button of [comment, like, dislike]) {
      button.parentElement = bar;
      button.closest = (selector: string) =>
        selector === 'ytlr-reel-action-bar-view-model'
          ? bar
          : button.kind === 'like' || button.kind === 'dislike'
            ? button
            : null;
    }

    const { doc, listeners } = makeDocument();
    globals['document'] = doc;
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);

    for (const fn of [...(listeners.get('focusin') ?? [])]) fn({ target: dislike } as unknown as Event);
    // Nothing follows the vote buttons, so focus wraps to the first usable one.
    assert.deepEqual(comment.focused, ['action']);

    // A vote button with no bar and no focusable neighbour moves nothing.
    const orphan = makeShortsButton('like');
    for (const fn of [...(listeners.get('focusin') ?? [])]) fn({ target: orphan } as unknown as Event);
    assert.deepEqual(comment.focused, ['action']);
  });
});

test('covers the focus-pill cleanup, an unlisted vote button, and unusable neighbours', (t) => {
  const globals = globalThis as Record<string, unknown>;
  preserveGlobals(t, ['document']);
  globals['document'] = { querySelectorAll: () => [], querySelector: () => null } as unknown as Document;

  const pillRemovals: string[] = [];
  const pill = { classList: { remove: (name: string) => pillRemovals.push(name) } };
  const voteOnlyBar = { querySelectorAll: () => [makeShortsButton('like')] };

  const voteWithPill = {
    matches: () => true,
    classList: { remove: () => {} },
    querySelectorAll: () => [pill],
    closest: () => voteOnlyBar,
  } as unknown as Element;
  escapeShortsVoteFocus(voteWithPill);
  // The stale pill inside the vote subtree is cleared with the button.
  assert.deepEqual(pillRemovals, ['zylon-focus']);

  // Without `querySelectorAll` there is no pill to clear.
  const strippedVote = {
    matches: () => true,
    classList: { remove: () => {} },
    closest: () => voteOnlyBar,
  } as unknown as Element;
  assert.doesNotThrow(() => escapeShortsVoteFocus(strippedVote));

  // A bar with nothing but vote buttons cannot move focus anywhere.
  const voteInList = makeShortsButton('dislike');
  const voteBar = { querySelectorAll: () => [voteInList] };
  (voteInList as unknown as { closest: unknown }).closest = () => voteBar;
  assert.doesNotThrow(() => escapeShortsVoteFocus(voteInList as unknown as Element));

  // A neighbour without `focus()` is skipped; the next one takes focus.
  const noFocus = { querySelector: () => null };
  const share = { focused: [] as string[], focus: () => share.focused.push('share') };
  const bar = { querySelectorAll: () => [noFocus, share] };
  const unlistedVote = {
    matches: () => true,
    classList: { remove: () => {} },
    querySelectorAll: () => [],
    closest: () => bar,
  } as unknown as Element;
  escapeShortsVoteFocus(unlistedVote);
  assert.deepEqual(share.focused, ['share']);
});

describe('vote-focus-guard', () => {
  test('remaps vote selections in both directions, falls back, and skips unusable slots', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    const promo = makeElement();
    const description = makeElement();
    const skipPrev = makeElement({ width: 0, height: 0 });
    const pause = makeElement();
    const skipNext = makeElement({ width: 0, height: 0 });
    const vote = makeElement({ matches: true });
    const comments = makeElement();
    const save = makeElement();
    const captions = makeElement();
    const settings = makeElement();
    const buttons = [promo, description, skipPrev, pause, skipNext, vote, comments, save, captions, settings];

    const calls: number[] = [];
    const host: FakeHost = {
      __instance: {
        state: { selectedIndex: 5 },
        buttons: buttons as unknown as ArrayLike<FakeElement>,
        K: (patch) => {
          calls.push(patch.selectedIndex);
          if (host.__instance?.state) host.__instance.state.selectedIndex = patch.selectedIndex;
        },
      },
    };
    globals['document'] = makeDocument({ host }).doc;

    // Initial restore points at Like with no known safe slot: the default
    // direction is forward, so it lands on Comments.
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6]);
    // Selecting Pause records it as the last safe slot.
    if (host.__instance?.state) host.__instance.state.selectedIndex = 3;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6]);
    // D-pad right from Pause remaps forward to Comments.
    if (host.__instance?.state) host.__instance.state.selectedIndex = 5;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6]);
    // D-pad left from Comments remaps backward to Pause.
    if (host.__instance?.state) host.__instance.state.selectedIndex = 5;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3]);

    // Preferred direction has no usable slot, so the opposite direction wins.
    const safeStart = makeElement();
    const voteThenHidden = [
      safeStart,
      makeElement({ matches: true }),
      makeElement({ width: 0, height: 0 }),
      makeElement({ matches: true }),
    ];
    if (host.__instance) {
      host.__instance.buttons = voteThenHidden;
      host.__instance.state = { selectedIndex: 0 };
    }
    keepTransportSelectionOffVotes(); // lastSafeIndex becomes 0
    if (host.__instance?.state) host.__instance.state.selectedIndex = 3;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0]);

    // No usable slot in either direction: leave the selection alone.
    if (host.__instance) {
      host.__instance.buttons = [
        makeElement({ matches: true }),
        makeElement({ width: 0, height: 0 }),
        undefined,
        makeElement({ matches: true }),
      ];
      host.__instance.state = { selectedIndex: 0 };
    }
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0]);

    // A non-vote node without matches falls through to the nested querySelector check.
    const nestedVote: FakeElement = {
      matches: () => false,
      querySelector: () => makeElement(),
      getBoundingClientRect: () => ({ width: 1, height: 1 }) as DOMRect,
    };
    const nested: FakeHost = {
      __instance: {
        state: { selectedIndex: 1 },
        buttons: [makeElement(), nestedVote],
        K: (patch) => calls.push(patch.selectedIndex),
      },
    };
    globals['document'] = makeDocument({ host: nested }).doc;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0, 0]);

    // A plain node (no matches, no querySelector) is not a vote.
    const plain: FakeElement = { getBoundingClientRect: () => ({ width: 1, height: 1 }) as DOMRect };
    const plainTransport: FakeHost = {
      __instance: {
        state: { selectedIndex: 0 },
        buttons: [plain],
        K: (patch) => calls.push(patch.selectedIndex),
      },
    };
    globals['document'] = makeDocument({ host: plainTransport }).doc;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0, 0]);

    // A zero-height candidate is unusable, and a non-vote whose querySelector
    // returns null is usable: the fallback direction lands on it.
    const nullLookup: FakeElement = {
      matches: () => false,
      querySelector: () => null,
      getBoundingClientRect: () => ({ width: 100, height: 100 }) as DOMRect,
    };
    const extras: FakeHost = {
      __instance: {
        state: { selectedIndex: 0 },
        buttons: [nullLookup, makeElement({ width: 100, height: 0 }), makeElement({ matches: true })],
        K: (patch) => calls.push(patch.selectedIndex),
      },
    };
    globals['document'] = makeDocument({ host: extras }).doc;
    keepTransportSelectionOffVotes();
    if (extras.__instance?.state) extras.__instance.state.selectedIndex = 2;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0, 0, 0]);

    // A sparse selected slot is treated as a non-vote placeholder.
    const sparse: FakeHost = {
      __instance: {
        state: { selectedIndex: 1 },
        buttons: [makeElement(), undefined],
        K: (patch) => calls.push(patch.selectedIndex),
      },
    };
    globals['document'] = makeDocument({ host: sparse }).doc;
    keepTransportSelectionOffVotes();
    assert.deepEqual(calls, [6, 6, 3, 0, 0, 0]);

    // Missing state, buttons, K, and out-of-range or negative indices are no-ops.
    for (const instance of [
      {},
      { state: {} },
      { state: { selectedIndex: 0 } },
      { state: { selectedIndex: 0 }, buttons: [] },
      { state: { selectedIndex: -1 }, buttons: [], K: () => {} },
      { state: { selectedIndex: 5 }, buttons: [makeElement()], K: () => {} },
    ] as FakeTransportInstance[]) {
      globals['document'] = makeDocument({ host: { __instance: instance } }).doc;
      assert.doesNotThrow(() => keepTransportSelectionOffVotes());
    }
    globals['document'] = makeDocument({ host: null }).doc;
    keepTransportSelectionOffVotes();

    // A selected vote with K removed still cleans without throwing.
    const noK: FakeHost = {
      __instance: { state: { selectedIndex: 1 }, buttons: [makeElement(), makeElement({ matches: true })] },
    };
    globals['document'] = makeDocument({ host: noK }).doc;
    keepTransportSelectionOffVotes();

    delete globals['document'];
    assert.doesNotThrow(() => keepTransportSelectionOffVotes());
  });

  test('clears stale zylon-focus classes from every vote container', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    delete globals['document'];
    assert.doesNotThrow(() => clearStaleVoteFocus());

    const child = makeElement();
    const root = makeElement();
    root.querySelectorAll = () => [child];
    globals['document'] = makeDocument({ roots: [root] }).doc;
    clearStaleVoteFocus();
    assert.deepEqual(root.removed, ['zylon-focus']);
    assert.deepEqual(child.removed, ['zylon-focus']);
  });

  test('installs once, handles focus-in, and tears down idempotently', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document'], () => {
      uninstall?.();
    });
    let uninstall: (() => void) | undefined;

    delete globals['document'];
    assert.equal(installVoteFocusGuard(), NOOP);

    const { instance } = makeButtons(2);
    if (instance.state) instance.state.selectedIndex = 1;
    if (instance.buttons) {
      const buttons = Array.from(instance.buttons);
      buttons[0] = makeElement();
      buttons[1] = makeElement({ matches: true });
      instance.buttons = buttons;
    }
    const root = makeElement();
    root.querySelectorAll = () => [makeElement()];
    const { doc, listeners, removeCalls } = makeDocument({ host: { __instance: instance }, roots: [root] });
    globals['document'] = doc;

    uninstall = installVoteFocusGuard();
    assert.equal(installVoteFocusGuard(), uninstall);
    assert.equal(listeners.get('focusin')?.size, 1);
    assert.equal(listeners.get('keydown')?.size, 1);

    const fire = (type: string, event: Event): void => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };
    const press = (key: string): void => fire('keydown', { key } as KeyboardEvent);
    const resetSafe = (): void => {
      if (instance.state) instance.state.selectedIndex = -1;
      fire('focusin', {} as Event);
    };

    fire('focusin', {} as Event);
    assert.equal(instance.state?.selectedIndex, 0);
    assert.deepEqual(root.removed, ['zylon-focus']);

    // ArrowLeft picks the previous safe slot when no safe slot is known.
    resetSafe();
    press('ArrowLeft');
    if (instance.state) instance.state.selectedIndex = 1;
    fire('focusin', {} as Event);
    assert.equal(instance.state?.selectedIndex, 0);

    // ArrowRight is remembered too and wins over the forward fallback.
    resetSafe();
    press('ArrowRight');
    if (instance.buttons) {
      const buttons = Array.from(instance.buttons);
      buttons[0] = makeElement({ matches: true });
      buttons[1] = makeElement();
      instance.buttons = buttons;
    }
    if (instance.state) instance.state.selectedIndex = 0;
    fire('focusin', {} as Event);
    assert.equal(instance.state?.selectedIndex, 1);

    // Non-horizontal keys leave the last direction untouched.
    resetSafe();
    press('Enter');
    if (instance.state) instance.state.selectedIndex = 0;
    fire('focusin', {} as Event);
    assert.equal(instance.state?.selectedIndex, 1);

    uninstall();
    assert.deepEqual(removeCalls, ['focusin', 'keydown']);
    assert.equal(listeners.get('focusin')?.size, 0);
    assert.equal(listeners.get('keydown')?.size, 0);
    assert.doesNotThrow(() => uninstall?.());

    const fresh = installVoteFocusGuard();
    assert.notEqual(fresh, uninstall);
    uninstall = fresh;
  });
});
