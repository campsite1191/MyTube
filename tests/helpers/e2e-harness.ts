/**
 * The fake YouTube TV environment the e2e suite runs the real userscript
 * bundle inside: a hand-written DOM (elements, events, MutationObserver), a
 * recording `fetch`/`XMLHttpRequest`, and a `_yttv` runtime with a command
 * host. Extracted from `tests/integration/e2e.test.ts` so the harness reads on
 * its own and can be reused by any test that needs the real bundle rather than
 * module mocks.
 */
import path from 'node:path';
import type { TestContext } from 'node:test';
import vm from 'node:vm';
import { readBundleSource } from './bundle.ts';
import { waitFor } from './wait.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');

interface MockMutationRecord {
  type: 'attributes' | 'childList';
  target: MockElement;
  attributeName: string | null;
  addedNodes: MockElement[];
  removedNodes: MockElement[];
}

type MockMutateHook = (record: MockMutationRecord) => void;

export interface MockElement {
  tagName: string;
  nodeName: string;
  nodeType: number;
  id: string;
  className: string;
  classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    toggle: (cls: string, force?: boolean) => boolean;
    contains: (cls: string) => boolean;
    [Symbol.iterator]: () => IterableIterator<string>;
  };
  style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  children: MockElement[];
  childNodes: MockElement[];
  parentElement: MockElement | null;
  parentNode: MockElement | null;
  textContent: string;
  nodeValue?: string;
  nonce?: string;
  rel?: string;
  href?: string;
  crossOrigin?: string;
  isConnected: boolean;
  addEventListener: (
    type: string,
    fn: (ev?: unknown) => void,
    options?: boolean | { once?: boolean; signal?: AbortSignal }
  ) => void;
  removeEventListener: (type: string, fn: (ev?: unknown) => void) => void;
  dispatchEvent: (ev: { type: string; target?: unknown }) => boolean;
  appendChild: (child: MockElement) => MockElement;
  replaceChildren: (...children: MockElement[]) => void;
  querySelector: (selector: string) => MockElement | null;
  querySelectorAll: (selector: string) => MockElement[];
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getBoundingClientRect: () => { top: number; bottom: number; height: number };
  closest: (selector: string) => MockElement | null;
  remove: () => void;
  duration?: number;
  currentTime?: number;
  playbackRate?: number;
  videoWidth?: number;
  videoHeight?: number;
  paused?: boolean;
  ended?: boolean;
  readyState?: number;
  currentSrc?: string;
  src?: string;
}

function createEventRegistry(getTarget?: () => unknown) {
  const listeners = new Map<string, Set<(ev?: unknown) => void>>();
  return {
    addEventListener(
      type: string,
      fn: (ev?: unknown) => void,
      options?: boolean | { once?: boolean; signal?: AbortSignal }
    ): void {
      const opts = typeof options === 'object' ? options : undefined;
      if (opts?.signal?.aborted) return;
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      const wrapped = opts?.once
        ? (ev?: unknown) => {
            set?.delete(wrapped);
            fn(ev);
          }
        : fn;
      set.add(wrapped);
      opts?.signal?.addEventListener('abort', () => set.delete(wrapped), { once: true });
    },
    removeEventListener(type: string, fn: (ev?: unknown) => void): void {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string; target?: unknown }): boolean {
      const target = getTarget?.();
      const payload = target !== undefined ? { ...ev, target: ev.target ?? target } : ev;
      for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(payload);
      return true;
    },
  };
}

function createMockElement(
  tagName: string,
  docRef: { root: MockElement | null },
  onMutate?: MockMutateHook
): MockElement {
  const classes = new Set<string>();
  const events = createEventRegistry(() => el);
  const attrs: Record<string, string> = {};
  const styleObj: Record<string, unknown> = {
    setProperty: (k: string, v: string) => {
      styleObj[k] = v;
    },
  };

  const matchesSimple = (node: MockElement, sel: string): boolean => {
    const s = sel.trim();
    if (!s) return false;
    if (s === 'div') return node.tagName === 'DIV';
    if (s === 'video') return node.tagName === 'VIDEO';
    if (s === 'div[idomkey="slider"]') return node.tagName === 'DIV' && node.attributes['idomkey'] === 'slider';
    if (s === 'ytlr-progress-bar') return node.tagName === 'YTLR-PROGRESS-BAR';
    if (s === 'ytlr-watch-default') return node.tagName === 'YTLR-WATCH-DEFAULT';
    if (s === 'ytlr-redux-connect-ytlr-progress-bar') {
      return node.tagName === 'YTLR-REDUX-CONNECT-YTLR-PROGRESS-BAR';
    }
    if (s === 'ytlr-reel-player-overlay-renderer') return node.tagName === 'YTLR-REEL-PLAYER-OVERLAY-RENDERER';
    if (s === 'ytlr-toggle-button-view-model') return node.tagName === 'YTLR-TOGGLE-BUTTON-VIEW-MODEL';
    if (s === 'ytlr-tile-renderer') return node.tagName === 'YTLR-TILE-RENDERER';
    if (s === 'ytlr-thumbnail-details') return node.tagName === 'YTLR-THUMBNAIL-DETAILS';
    if (s === 'ytlr-tile-metadata-renderer') return node.tagName === 'YTLR-TILE-METADATA-RENDERER';
    if (s.includes('[aria-label="Dislike"]')) return node.attributes['aria-label'] === 'Dislike';
    if (s.includes('[idomkey="title"]')) return node.attributes['idomkey'] === 'title';
    if (s.includes('[idomkey="elapsedTime"]')) return node.attributes['idomkey'] === 'elapsedTime';
    if (s.includes('[idomkey="duration"]')) return node.attributes['idomkey'] === 'duration';
    if (s.includes('[idomkey="dislike-button"]')) return node.attributes['idomkey'] === 'dislike-button';
    if (s.includes('[idomkey="like-button"]')) return node.attributes['idomkey'] === 'like-button';
    if (s.startsWith('link[rel="preconnect"]')) {
      return node.tagName === 'LINK' && s.includes(`href="${node.href}"`);
    }
    return false;
  };

  const matchesSelector = (node: MockElement, sel: string): boolean => {
    const parts = sel.trim().split(/\s+/);
    const leaf = parts.at(-1);
    if (!leaf || !matchesSimple(node, leaf)) return false;
    let cur = node.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      const ancestorSel = parts[i] ?? '';
      while (cur && !matchesSimple(cur, ancestorSel)) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const setConnectedRecursive = (node: MockElement, connected: boolean): void => {
    node.isConnected = connected;
    for (const c of node.children) setConnectedRecursive(c, connected);
  };

  const emitAttr = (attributeName: string): void => {
    onMutate?.({ type: 'attributes', target: el, attributeName, addedNodes: [], removedNodes: [] });
  };

  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toUpperCase(),
    nodeType: 1,
    id: '',
    get className() {
      return [...classes].join(' ');
    },
    set className(val: string) {
      classes.clear();
      for (const c of val.split(/\s+/).filter(Boolean)) classes.add(c);
      emitAttr('class');
    },
    classList: {
      add: (...cls: string[]) => {
        for (const c of cls) classes.add(c);
        emitAttr('class');
      },
      remove: (...cls: string[]) => {
        for (const c of cls) classes.delete(c);
        emitAttr('class');
      },
      toggle: (cls: string, force?: boolean) => {
        const shouldAdd = force ?? !classes.has(cls);
        if (shouldAdd) classes.add(cls);
        else classes.delete(cls);
        emitAttr('class');
        return shouldAdd;
      },
      contains: (cls: string) => classes.has(cls),
      [Symbol.iterator]: () => classes.values(),
    },
    style: styleObj as MockElement['style'],
    dataset: {},
    attributes: attrs,
    children: [],
    childNodes: [],
    parentElement: null,
    parentNode: null,
    textContent: '',
    isConnected: true,
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener,
    dispatchEvent: events.dispatchEvent,
    appendChild: (child: MockElement) => {
      child.parentElement = el;
      child.parentNode = el;
      setConnectedRecursive(child, el.isConnected);
      el.children.push(child);
      el.childNodes.push(child);
      onMutate?.({ type: 'childList', target: el, attributeName: null, addedNodes: [child], removedNodes: [] });
      return child;
    },
    replaceChildren: (...children: MockElement[]) => {
      const removedNodes = [...el.children];
      for (const oldChild of removedNodes) {
        oldChild.parentElement = null;
        oldChild.parentNode = null;
        setConnectedRecursive(oldChild, false);
      }
      el.children.length = 0;
      el.childNodes.length = 0;
      for (const child of children) {
        child.parentElement = el;
        child.parentNode = el;
        setConnectedRecursive(child, el.isConnected);
        el.children.push(child);
        el.childNodes.push(child);
      }
      onMutate?.({ type: 'childList', target: el, attributeName: null, addedNodes: children, removedNodes });
    },
    querySelector: (selector: string) => el.querySelectorAll(selector)[0] ?? null,
    querySelectorAll: (selector: string) => {
      const results: MockElement[] = [];
      const selectors = selector.split(',').map((s) => s.trim());
      const walk = (node: MockElement): void => {
        for (const s of selectors) {
          if (matchesSelector(node, s)) {
            results.push(node);
            break;
          }
        }
        for (const child of node.children) walk(child);
      };
      const start = el === docRef.root ? el : el;
      walk(start);
      return results;
    },
    getAttribute: (name: string) => (name === 'class' ? el.className : (attrs[name] ?? null)),
    setAttribute: (name: string, value: string) => {
      if (name === 'class') {
        el.className = value;
        return;
      }
      attrs[name] = value;
      emitAttr(name);
    },
    removeAttribute: (name: string) => {
      delete attrs[name];
      emitAttr(name);
    },
    getBoundingClientRect: () => ({ top: 10, bottom: 20, height: 10 }),
    closest: (selector: string) => {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    remove: () => {
      const parent = el.parentElement;
      if (parent) {
        const idx = parent.children.indexOf(el);
        if (idx !== -1) parent.children.splice(idx, 1);
        const cIdx = parent.childNodes.indexOf(el);
        if (cIdx !== -1) parent.childNodes.splice(cIdx, 1);
      }
      el.parentElement = null;
      el.parentNode = null;
      setConnectedRecursive(el, false);
      if (parent) {
        onMutate?.({ type: 'childList', target: parent, attributeName: null, addedNodes: [], removedNodes: [el] });
      }
    },
  };
  return el;
}

interface TrackedObserver {
  target: unknown;
  options?: MutationObserverInit | undefined;
  cb: (mutations: MockMutationRecord[], observer: unknown) => void;
  disconnected: boolean;
}

export function createE2EHarness(t: TestContext) {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  t.after(() => {
    for (const id of activeTimers) clearTimeout(id);
  });
  // Fails here, with the fix in the message, rather than deep inside a test
  // that only reads the bundle once it is already running.
  const bundleSource = readBundleSource(ROOT_DIR);

  const windowEvents = createEventRegistry();
  const docEvents = createEventRegistry();
  const observers: TrackedObserver[] = [];
  const fetchCalls: Array<{ url: string; body?: string | undefined }> = [];
  const xhrCalls: Array<{ body: unknown }> = [];
  const resolvedCommands: unknown[] = [];
  const executedActions: string[] = [];
  const localStorageMap = new Map<string, string>([
    [
      'yt.leanback.default::recurring_actions',
      JSON.stringify({
        data: {
          data: {
            'startup-screen-account-selector-with-guest': { lastFired: 0 },
            whos_watching_fullscreen_zero_accounts: { lastFired: 0 },
            'startup-screen-signed-out-welcome-back': { lastFired: 0 },
          },
        },
      }),
    ],
  ]);

  const docRef: { root: MockElement | null } = { root: null };

  const isDescendant = (node: MockElement, ancestor: unknown): boolean => {
    let cur: MockElement | null = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const matchesObserver = (obs: TrackedObserver, rec: MockMutationRecord): boolean => {
    if (obs.disconnected) return false;
    const targetMatch =
      obs.target === rec.target || Boolean(obs.options?.subtree && isDescendant(rec.target, obs.target));
    if (!targetMatch) return false;
    if (rec.type === 'childList') {
      return obs.options?.childList !== false;
    }
    if (obs.options?.attributes === false) return false;
    const filter = obs.options?.attributeFilter;
    return !filter || (rec.attributeName !== null && filter.includes(rec.attributeName));
  };

  const pendingRecords: MockMutationRecord[] = [];
  let flushQueued = false;
  const flushMutations = (): void => {
    flushQueued = false;
    const batch = pendingRecords.splice(0);
    if (batch.length === 0) return;
    for (const obs of [...observers]) {
      const matched = batch.filter((rec) => matchesObserver(obs, rec));
      if (matched.length > 0) {
        obs.cb(matched, obs);
      }
    }
  };
  const onMutate: MockMutateHook = (record) => {
    pendingRecords.push(record);
    if (!flushQueued) {
      flushQueued = true;
      queueMicrotask(flushMutations);
    }
  };

  const createEl = (tag: string): MockElement => createMockElement(tag, docRef, onMutate);

  const fakeDocument: Record<string, unknown> = {
    readyState: 'loading',
    hidden: false,
    body: null,
    head: null,
    documentElement: null,
    adoptedStyleSheets: [],
    createElement: createEl,
    querySelector: (sel: string) => {
      if (!docRef.root) return null;
      if (sel.startsWith('#')) {
        const targetId = sel.slice(1);
        const findById = (n: MockElement): MockElement | null => {
          if (n.id === targetId) return n;
          for (const c of n.children) {
            const hit = findById(c);
            if (hit) return hit;
          }
          return null;
        };
        return findById(docRef.root);
      }
      return docRef.root.querySelector(sel);
    },
    querySelectorAll: (sel: string) => (docRef.root ? docRef.root.querySelectorAll(sel) : []),
    getElementById: (id: string) => {
      if (!docRef.root) return null;
      const walk = (n: MockElement): MockElement | null => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(docRef.root);
    },
    addEventListener: docEvents.addEventListener,
    removeEventListener: docEvents.removeEventListener,
    dispatchEvent: docEvents.dispatchEvent,
  };

  class MockResponse {
    readonly status: number;
    readonly ok: boolean;
    readonly url: string;
    private readonly rawBody: string;
    constructor(body: string | null, init?: { status?: number; url?: string }) {
      this.rawBody = body ?? '';
      this.status = init?.status ?? 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.url = init?.url ?? '';
    }
    async text(): Promise<string> {
      return this.rawBody;
    }
    async json(): Promise<unknown> {
      return JSON.parse(this.rawBody);
    }
    clone(): MockResponse {
      return new MockResponse(this.rawBody, { status: this.status, url: this.url });
    }
  }

  const mockFetch = async (resource: unknown, init?: { body?: string }) => {
    const url = typeof resource === 'string' ? resource : String(resource);
    fetchCalls.push({ url, body: init?.body });
    if (url.includes('returnyoutubedislikeapi.com')) {
      return new MockResponse(JSON.stringify({ likes: 5000, dislikes: 120 }), { status: 200, url });
    }
    if (url.includes('sponsor.ajay.app/api/skipSegments')) {
      return new MockResponse(
        JSON.stringify([
          {
            videoID: 'e2eVid123',
            segments: [{ UUID: 'seg1', category: 'sponsor', segment: [10, 25] }],
          },
        ]),
        { status: 200, url }
      );
    }
    if (url.includes('/youtubei/v1/browse')) {
      return new MockResponse(
        JSON.stringify({
          contents: {
            tvBrowseRenderer: {
              content: {
                tvSurfaceContentRenderer: {
                  content: {
                    sectionListRenderer: {
                      contents: [
                        { feedNudgeRenderer: {} },
                        {
                          shelfRenderer: {
                            content: {
                              horizontalListRenderer: {
                                items: [
                                  { adSlotRenderer: {} },
                                  {
                                    tileRenderer: {
                                      contentId: 'homeVid1',
                                      style: 'TILE_STYLE_YTLR_DEFAULT',
                                      onSelectCommand: { watchEndpoint: { videoId: 'homeVid1' } },
                                      header: {
                                        tileHeaderRenderer: {
                                          thumbnail: {
                                            thumbnails: [
                                              { url: 'https://i.ytimg.com/vi/homeVid1/hqdefault.jpg', width: 480 },
                                            ],
                                          },
                                        },
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        }),
        { status: 200, url }
      );
    }
    return new MockResponse(null, { status: 204, url });
  };

  class MockXMLHttpRequest {
    send(body?: unknown): void {
      xhrCalls.push({ body });
    }
  }

  const fakeLocation = { hash: '#/', href: 'https://www.youtube.com/tv#/' };
  const fakeLocalStorage = {
    getItem: (k: string) => localStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => localStorageMap.set(k, v),
  };

  const fakeWindow: Record<string, unknown> = {
    location: fakeLocation,
    localStorage: fakeLocalStorage,
    fetch: mockFetch,
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    requestIdleCallback: (cb: () => void) => {
      cb();
      return 1;
    },
    addEventListener: windowEvents.addEventListener,
    removeEventListener: windowEvents.removeEventListener,
    dispatchEvent: windowEvents.dispatchEvent,
  };
  fakeWindow['top'] = fakeWindow;

  class MockCSSStyleSheet {
    cssText = '';
    replaceSync(text: string): void {
      this.cssText = text;
    }
  }

  class MockMutationObserver {
    private readonly entry: TrackedObserver;
    constructor(cb: (mutations: MockMutationRecord[], observer: unknown) => void) {
      this.entry = { target: null, cb, disconnected: false };
    }
    observe(target: unknown, options?: MutationObserverInit): void {
      this.entry.target = target;
      this.entry.options = options;
      this.entry.disconnected = false;
      if (!observers.includes(this.entry)) {
        observers.push(this.entry);
      }
    }
    disconnect(): void {
      this.entry.disconnected = true;
    }
  }

  function MockDocument(): void {}
  MockDocument.prototype.createElement = fakeDocument['createElement'];
  delete fakeDocument['createElement'];
  Object.setPrototypeOf(fakeDocument, MockDocument.prototype);

  const sandbox: Record<string, unknown> = {
    window: fakeWindow,
    document: fakeDocument,
    Document: MockDocument,
    queueMicrotask,
    location: fakeLocation,
    localStorage: fakeLocalStorage,
    fetch: mockFetch,
    Response: MockResponse,
    Map: globalThis.Map,
    Set: globalThis.Set,
    WeakSet: globalThis.WeakSet,
    XMLHttpRequest: MockXMLHttpRequest,
    CSSStyleSheet: MockCSSStyleSheet,
    MutationObserver: MockMutationObserver,
    CustomEvent: globalThis.CustomEvent,
    EventTarget,
    KeyboardEvent: class {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    },
    getComputedStyle: () => ({ fontFamily: 'Roboto', color: '#ffffff' }),
    requestAnimationFrame: fakeWindow['requestAnimationFrame'],
    requestIdleCallback: fakeWindow['requestIdleCallback'],
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    console,
    setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn(...args);
      }, ms);
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id);
      clearTimeout(id);
    },
    setInterval: () => 1,
    clearInterval,
    URL,
    URLSearchParams,
    TextEncoder,
    AbortController,
    // The addon requests bound themselves with AbortSignal.timeout/any, so the
    // sandbox needs the constructor as well as the controller.
    AbortSignal,
    DOMException,
    crypto: globalThis.crypto,
  };
  fakeWindow['document'] = fakeDocument;
  sandbox['self'] = sandbox;
  sandbox['globalThis'] = sandbox;
  const context = vm.createContext(sandbox);

  return {
    bundleSource,
    sandbox,
    context,
    fakeWindow,
    fakeDocument,
    fakeLocation,
    localStorageMap,
    docRef,
    observers,
    fetchCalls,
    xhrCalls,
    resolvedCommands,
    executedActions,
    createEl,
    flushMutations,
    MockXMLHttpRequest,
  };
}

export type E2EHarness = ReturnType<typeof createE2EHarness>;

export interface BootstrappedHome {
  clockEl: MockElement;
  headEl: MockElement;
  bodyEl: MockElement;
  flagsMap: Map<string, unknown>;
  resolveHost: { instance: { resolveCommand: (cmd: unknown) => unknown } };
}

/**
 * Runs the bundle at document-start and brings the fake app to a ready Home
 * page. Bootstrap and Watch scenarios share it so each test starts from the
 * same lifecycle state without repeating the setup.
 */
export async function bootHome(harness: E2EHarness): Promise<BootstrappedHome> {
  const { bundleSource, context, fakeWindow, fakeDocument, docRef, createEl, resolvedCommands } = harness;

  vm.runInContext(bundleSource, context);

  // YouTube inline shell config scripts run after document-start and must receive HD storyboard flags.
  vm.runInContext(
    `
    window.environment = { enable_animation: false, enable_memory_saving_mode: true };
    window.ytcfg = {
      data_: {},
      d: function() { return this.data_; },
      set: function(obj) { Object.assign(this.data_, obj); }
    };
    window.ytcfg.set({ EXPERIMENT_FLAGS: { web_l3_storyboard: false, force_memory_saving_mode: true } });
    window.tectonicConfig = { featureSwitches: { enableHdStoryboardThumbnails: false } };
    `,
    context
  );

  // Mount DOM + fire DOMContentLoaded.
  const htmlEl = createEl('html');
  const headEl = createEl('head');
  const bodyEl = createEl('body');
  htmlEl.appendChild(headEl);
  htmlEl.appendChild(bodyEl);
  docRef.root = htmlEl;
  fakeDocument['documentElement'] = htmlEl;
  fakeDocument['head'] = headEl;
  fakeDocument['body'] = bodyEl;
  fakeDocument['readyState'] = 'complete';
  (fakeDocument['dispatchEvent'] as (e: { type: string }) => void)({ type: 'DOMContentLoaded' });

  await waitFor(
    () =>
      Boolean((fakeDocument['getElementById'] as (id: string) => MockElement | null)('custom-clock')) &&
      headEl.children.filter((c) => c.tagName === 'LINK' && c.rel === 'preconnect').length >= 2,
    { message: 'clock and preconnect hints after DOMContentLoaded' }
  );

  const clockEl = (fakeDocument['getElementById'] as (id: string) => MockElement | null)('custom-clock');
  if (!clockEl) throw new Error('Clock element did not mount after DOMContentLoaded');

  // Initialize mock window._yttv and wait for the bootstrap flag sync.
  const flagsMap = new Map<string, unknown>([['ENABLE_PREVIEWS_WITH_SOUND', false]]);
  const resolveHost: BootstrappedHome['resolveHost'] = {
    instance: {
      resolveCommand: (cmd: unknown) => {
        resolvedCommands.push(cmd);
        return true;
      },
    },
  };
  fakeWindow['_yttv'] = {
    flagsMap,
    resolveHost,
    yttvMod: { JSON: { parse: (s: string) => JSON.parse(s), stringify: JSON.stringify } },
  };
  await waitFor(() => flagsMap.get('ENABLE_PREVIEWS_WITH_SOUND') === true, {
    message: 'bootstrap to sync feature flags',
  });

  // Re-patch the resolve host now that `_yttv` exists. The Settings scenario
  // also asserts late-host patching; this keeps the Watch scenario independent.
  (fakeDocument['dispatchEvent'] as (e: { type: string; key?: string; keyCode?: number }) => void)({
    type: 'keydown',
    key: 'Enter',
    keyCode: 13,
  });

  return { clockEl, headEl, bodyEl, flagsMap, resolveHost };
}
