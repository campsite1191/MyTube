import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NOOP } from '../../mods/core/lifecycle.ts';
import {
  clearStaleVoteFocus,
  installVoteFocusGuard,
  keepShortsSelectionOffVotes,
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

function makeDocument(options: { host?: FakeHost | null; roots?: FakeElement[]; shortsPage?: boolean } = {}): {
  doc: Document;
  listeners: Map<string, Set<EventListener>>;
  removeCalls: string[];
} {
  const listeners = new Map<string, Set<EventListener>>();
  const removeCalls: string[] = [];
  const doc = {
    ...(options.shortsPage
      ? {
          body: {
            classList: {
              contains: (name: string): boolean => name === 'WEB_PAGE_TYPE_SHORTS',
            },
          },
        }
      : {}),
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

describe('vote-focus-guard mounted bars', () => {
  test('corrects a bar that mounts with Like selected, without a key press', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame']);

    const buttons = [
      makeShortsButton('like'),
      makeShortsButton('dislike'),
      makeShortsButton('action'),
      makeShortsButton('action'),
    ];
    const bar = {
      __instance: {
        state: { MS: 0 } as Record<string, unknown>,
        K: (patch: Record<string, number>) => {
          Object.assign(bar.__instance.state, patch);
        },
      },
      classList: { remove: () => {} },
      querySelectorAll: () => buttons,
    };
    const watched: boolean[] = [];
    const frames: Array<() => void> = [];
    globals['requestAnimationFrame'] = (cb: () => void) => frames.push(cb);
    let onMutation: () => void = () => {};
    let disconnects = 0;
    globals['MutationObserver'] = class {
      constructor(cb: () => void) {
        onMutation = cb;
      }
      observe(target: unknown, options: { childList: boolean; subtree: boolean }): void {
        watched.push(Boolean(target) && options.subtree);
      }
      disconnect(): void {
        disconnects += 1;
      }
    };
    const documentMock = makeDocument({ roots: [bar] as unknown as FakeElement[] });
    const isShortsPage = (name: string): boolean => name === 'WEB_PAGE_TYPE_SHORTS';
    const body = { classList: { contains: isShortsPage } };
    (documentMock.doc as unknown as Record<string, unknown>)['body'] = body;
    globals['document'] = documentMock.doc;

    const uninstall = installVoteFocusGuard();
    assert.deepEqual(watched, [true]);

    // A page that is not Shorts never schedules a correction.
    body.classList = { contains: () => false };
    onMutation();
    assert.equal(frames.length, 0);
    assert.equal(bar.__instance.state['MS'], 0);
    body.classList = { contains: isShortsPage };

    // The bar mounts with Like selected: one correction runs on the next frame.
    onMutation();
    onMutation();
    assert.equal(frames.length, 1);
    frames.shift()?.();
    assert.equal(bar.__instance.state['MS'], 2);

    // Without requestAnimationFrame the correction runs synchronously.
    delete globals['requestAnimationFrame'];
    bar.__instance.state['MS'] = 0;
    onMutation();
    assert.equal(bar.__instance.state['MS'], 2);

    uninstall();
    assert.equal(disconnects, 1);

    // With no body the document element is watched instead.
    const secondDoc = makeDocument({ roots: [] as unknown as FakeElement[] });
    (secondDoc.doc as unknown as Record<string, unknown>)['documentElement'] = {};
    globals['document'] = secondDoc.doc;
    globals['MutationObserver'] = class {
      observe(target: unknown): void {
        watched.push(target !== undefined);
      }
      disconnect(): void {}
    };
    const secondUninstall = installVoteFocusGuard();
    assert.deepEqual(watched, [true, true]);
    secondUninstall();
  });
});

describe('vote-focus-guard on Shorts', () => {
  interface FakeShortsBar {
    __instance: {
      state: Record<string, unknown>;
      K: (patch: Record<string, number>) => void;
    };
    classList: { remove: () => void };
    querySelectorAll: () => FakeShortsButton[];
  }

  /** A bar whose selection lives in its own state, as the live shell has it. */
  function makeBar(buttons: FakeShortsButton[], state: Record<string, unknown>): FakeShortsBar {
    return {
      __instance: {
        state,
        K: (patch) => {
          Object.assign(state, patch);
        },
      },
      classList: { remove: () => {} },
      querySelectorAll: () => buttons,
    };
  }

  function installBars(t: { after: (fn: () => void) => void }, bars: FakeShortsBar[]): ReturnType<typeof makeDocument> {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);
    const documentMock = makeDocument({ roots: bars as unknown as FakeElement[], shortsPage: true });
    globals['document'] = documentMock.doc;
    return documentMock;
  }

  function makeShortsButtons(): FakeShortsButton[] {
    return [
      makeShortsButton('like'),
      makeShortsButton('dislike'),
      makeShortsButton('action'),
      makeShortsButton('action'),
    ];
  }

  test('tolerates a document or a bar without a query', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document']);

    // No querySelectorAll at all: both guards return before touching anything.
    globals['document'] = {} as unknown as Document;
    assert.doesNotThrow(() => keepShortsSelectionOffVotes());
    assert.doesNotThrow(() => clearStaleVoteFocus());

    // querySelectorAll returns nothing: no bars, no vote containers.
    globals['document'] = { querySelectorAll: () => undefined } as unknown as Document;
    assert.doesNotThrow(() => keepShortsSelectionOffVotes());
    assert.doesNotThrow(() => clearStaleVoteFocus());

    // A vote container without its own querySelectorAll loses the class only.
    const removed: string[] = [];
    const root = { classList: { remove: (name: string) => removed.push(name) } };
    globals['document'] = { querySelectorAll: () => [root] } as unknown as Document;
    clearStaleVoteFocus();
    assert.deepEqual(removed, ['zylon-focus']);

    // A bar without its own querySelectorAll contributes no buttons.
    const bar = { __instance: { state: { MS: 0 }, K: () => {} } };
    globals['document'] = { querySelectorAll: () => [bar] } as unknown as Document;
    assert.doesNotThrow(() => keepShortsSelectionOffVotes());
    assert.equal((bar.__instance.state as Record<string, unknown>)['MS'], 0);
  });

  test('moves the bar selection off Like onto the first usable button', (t) => {
    const buttons = makeShortsButtons();
    const bar = makeBar(buttons, { MS: 0 });
    installBars(t, [bar]);

    keepShortsSelectionOffVotes();

    // The bar's state is patched (not `tabindex`, which its key handling
    // never reads): the selection lands on Comments, skipping both votes.
    assert.equal(bar.__instance.state['MS'], 2);
  });

  test('remaps a vote write before the bar applies it, so Like is never the selection', (t) => {
    const buttons = makeShortsButtons();
    const bar = makeBar(buttons, { MS: 3 });
    installBars(t, [bar]);
    keepShortsSelectionOffVotes();

    // The bar's own key handler writes the vote index: the wrapper remaps it
    // synchronously, so no frame renders with Like or Dislike selected.
    bar.__instance.K({ MS: 0 });
    assert.equal(bar.__instance.state['MS'], 2);
    bar.__instance.K({ MS: 1 });
    assert.equal(bar.__instance.state['MS'], 2);

    // A usable selection and a patch that is not a selection pass through.
    bar.__instance.K({ MS: 3 });
    assert.equal(bar.__instance.state['MS'], 3);
    bar.__instance.K({});
    assert.equal(bar.__instance.state['MS'], 3);
  });

  test('wraps the bar once and leaves a bar without a button query alone', (t) => {
    const buttons = makeShortsButtons();
    const bar = makeBar(buttons, { MS: 3 });
    const noQuery = makeBar(makeShortsButtons(), { MS: 3 });
    delete (noQuery as { querySelectorAll?: unknown }).querySelectorAll;
    // A bar whose state has not been created yet has no selection to read.
    const noState = makeBar(makeShortsButtons(), { MS: 3 });
    delete (noState.__instance as { state?: unknown }).state;
    installBars(t, [bar, noQuery, noState]);

    keepShortsSelectionOffVotes();
    const wrapped = bar.__instance.K;
    keepShortsSelectionOffVotes();
    assert.equal(bar.__instance.K, wrapped);

    // Without its own query the vote index cannot be recognised, so the write stands.
    noQuery.__instance.K({ MS: 0 });
    assert.equal(noQuery.__instance.state['MS'], 0);
  });

  test('learns the bar selection key from a patch, so a second numeric field never disables it', (t) => {
    const buttons = makeShortsButtons();
    // Two numeric fields: which one is the selection is unknowable until a
    // press writes one of them.
    const bar = makeBar(buttons, { MS: 3, other: 1 });
    installBars(t, [bar]);

    keepShortsSelectionOffVotes();
    assert.equal(bar.__instance.state['MS'], 3);

    // The press writes only the selection: the wrapper learns its key and
    // remaps the vote index before the bar applies it.
    bar.__instance.K({ MS: 1 });
    assert.equal(bar.__instance.state['MS'], 2);
    assert.equal(bar.__instance.state['other'], 1);

    // The bar gains a second numeric field, and the learned key still reads it
    // (a sole-numeric-field read would call it ambiguous and do nothing).
    bar.__instance.state['MS'] = 0;
    bar.__instance.state['extra'] = 1;
    keepShortsSelectionOffVotes();
    assert.equal(bar.__instance.state['MS'], 2);

    // Once the learned field is gone, the bar has no selection to read.
    bar.__instance.state['MS'] = 'gone';
    keepShortsSelectionOffVotes();
    assert.equal(bar.__instance.state['MS'], 'gone');
  });

  test('skips backwards onto a usable button to the left', async (t) => {
    // Comments before the vote button: travelling left from a vote button
    // lands on Comments instead of clearing the selection.
    const comment = makeShortsButton('action');
    const vote = makeShortsButton('like');
    const bar = makeBar([comment, vote], { MS: 1 });
    const { listeners } = installBars(t, [bar]);
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);

    for (const fn of [...(listeners.get('keydown') ?? [])]) fn({ key: 'ArrowLeft' } as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(bar.__instance.state['MS'], 0);
  });

  test('leaves a usable selection, an ambiguous state, and a missing bar alone', (t) => {
    const usable = makeShortsButtons();
    const usableBar = makeBar(usable, { MS: 3 });
    // Two numeric fields: which one is the selection is unknowable.
    const ambiguous = makeShortsButtons();
    const ambiguousBar = makeBar(ambiguous, { MS: 0, other: 1 });
    // No numeric field at all.
    const empty = makeShortsButtons();
    const emptyBar = makeBar(empty, { MS: 'nope' });
    // An index past the end of the bar.
    const past = makeShortsButtons();
    const pastBar = makeBar(past, { MS: 9 });
    // No state patch entry point.
    const noPatch = makeShortsButtons();
    const noPatchBar = makeBar(noPatch, { MS: 0 });
    delete (noPatchBar.__instance as { K?: unknown }).K;
    installBars(t, [usableBar, ambiguousBar, emptyBar, pastBar, noPatchBar]);

    assert.doesNotThrow(() => keepShortsSelectionOffVotes());
    assert.equal(usableBar.__instance.state['MS'], 3);
    assert.equal(ambiguousBar.__instance.state['MS'], 0);
    assert.equal(emptyBar.__instance.state['MS'], 'nope');
    assert.equal(pastBar.__instance.state['MS'], 9);
    assert.equal(noPatchBar.__instance.state['MS'], 0);
  });

  test('clears the selection when no usable button lies in the direction of travel', async (t) => {
    const buttons = makeShortsButtons();
    const bar = makeBar(buttons, { MS: 1 });
    const { listeners } = installBars(t, [bar]);
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);

    // Press left: the correction runs after the bar's own handler.
    for (const fn of [...(listeners.get('keydown') ?? [])]) fn({ key: 'ArrowLeft' } as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Nothing usable lies to the left of Dislike, so the selection is
    // cleared, which releases the bar for native navigation.
    assert.equal(bar.__instance.state['MS'], -1);
  });

  test('restores the original Shorts bar setter on uninstall and leaves foreign replacements', (t) => {
    const bar1 = makeBar(makeShortsButtons(), { MS: 0 });
    const bar2 = makeBar(makeShortsButtons(), { MS: 0 });
    installBars(t, [bar1, bar2]);
    const originalK1 = bar1.__instance.K;
    const originalK2 = bar2.__instance.K;
    keepShortsSelectionOffVotes();
    assert.notEqual(bar1.__instance.K, originalK1);
    assert.notEqual(bar2.__instance.K, originalK2);

    const foreignK = (): void => {};
    bar2.__instance.K = foreignK;
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);
    uninstall();
    assert.equal(bar1.__instance.K, originalK1);
    assert.equal(bar2.__instance.K, foreignK);
  });

  test('corrects the selection on focus and after a right press', async (t) => {
    const buttons = makeShortsButtons();
    const bar = makeBar(buttons, { MS: 0 });
    const { listeners } = installBars(t, [bar]);
    const uninstall = installVoteFocusGuard();
    t.after(uninstall);

    for (const fn of [...(listeners.get('focusin') ?? [])]) fn({ target: {} } as unknown as Event);
    assert.equal(bar.__instance.state['MS'], 2);

    // A right press re-selects Like first; the scheduled fix moves it on.
    bar.__instance.state['MS'] = 0;
    for (const fn of [...(listeners.get('keydown') ?? [])]) fn({ key: 'ArrowRight' } as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(bar.__instance.state['MS'], 2);
  });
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
