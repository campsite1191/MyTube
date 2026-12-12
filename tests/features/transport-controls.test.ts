import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  extractPayloadVideoId,
  getTransportControlsRenderer,
  installTransportControlsStyles,
  TRANSPORT_BUTTON_LIST_KEYS,
  transformTransportControls,
} from '../../mods/features/transport-controls.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('transport-controls', () => {
  test('exposes the transport button list keys', () => {
    assert.deepEqual([...TRANSPORT_BUTTON_LIST_KEYS], ['promotedActions', 'actions', 'buttons', 'engagementActions']);
  });

  test('getTransportControlsRenderer resolves direct and nested renderers', () => {
    const direct = { promotedActions: [] };
    assert.equal(getTransportControlsRenderer({ transportControls: { transportControlsRenderer: direct } }), direct);

    const nested = { promotedActions: [] };
    assert.equal(
      getTransportControlsRenderer({
        playerOverlays: {
          playerOverlayRenderer: { transportControls: { transportControlsRenderer: nested } },
        },
      }),
      nested
    );

    assert.equal(getTransportControlsRenderer({}), undefined);
    assert.equal(getTransportControlsRenderer({ transportControls: {} }), undefined);
    assert.equal(getTransportControlsRenderer({ playerOverlays: { playerOverlayRenderer: {} } }), undefined);
  });

  test('extractPayloadVideoId prefers watch endpoint, then videoDetails, then playerResponse', () => {
    assert.equal(
      extractPayloadVideoId({
        currentVideoEndpoint: { watchEndpoint: { videoId: 'watchVid01' } },
        videoDetails: { videoId: 'detailsVid01' },
        playerResponse: { videoDetails: { videoId: 'playerVid01' } },
      }),
      'watchVid01'
    );
    assert.equal(
      extractPayloadVideoId({
        videoDetails: { videoId: 'detailsVid01' },
        playerResponse: { videoDetails: { videoId: 'playerVid01' } },
      }),
      'detailsVid01'
    );
    assert.equal(
      extractPayloadVideoId({ playerResponse: { videoDetails: { videoId: 'playerVid01' } } }),
      'playerVid01'
    );
    assert.equal(
      extractPayloadVideoId({
        currentVideoEndpoint: { watchEndpoint: { videoId: 123 } },
        videoDetails: { videoId: 'detailsVid01' },
      }),
      'detailsVid01'
    );
    assert.equal(
      extractPayloadVideoId({
        currentVideoEndpoint: { watchEndpoint: { videoId: '' } },
        videoDetails: { videoId: 'detailsVid01' },
      }),
      'detailsVid01'
    );
    assert.equal(extractPayloadVideoId({}), null);
  });

  test('extractPayloadVideoId falls back to the active watch video id', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    globals['window'] = { location: { hash: '#/watch?v=hashVid01', search: '' } };
    assert.equal(extractPayloadVideoId({}), 'hashVid01');
  });

  test('installTransportControlsStyles injects static display:none CSS once and no-ops without document', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'CSSStyleSheet']);

    delete globals['document'];
    installTransportControlsStyles();

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    const fakeDoc = { adoptedStyleSheets: [] as Array<{ cssText: string }> };
    globals['document'] = fakeDoc;

    const restoreStyles = installTransportControlsStyles();
    installTransportControlsStyles();

    assert.equal(fakeDoc.adoptedStyleSheets.length, 1);
    const css = fakeDoc.adoptedStyleSheets[0]?.cssText ?? '';
    assert.match(css, /\[idomkey="skipPrevious"\]/);
    assert.match(css, /\[idomkey="skipNext"\]/);
    assert.doesNotMatch(css, /WEB_PAGE_TYPE_SHORTS/);
    assert.match(css, /display:\s*none\s*!important/);
    restoreStyles();
  });

  test('transformTransportControls strips Thanks and Shop buttons by type, icon, and label', () => {
    const kept = { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' }, text: { simpleText: 'Captions' } } } };
    const payload: Record<string, unknown> = {
      transportControls: {
        transportControlsRenderer: {
          actions: [
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_THANKS' },
            { button: { buttonRenderer: { icon: { iconType: 'MONEY_HEART' } } } },
            { button: { buttonRenderer: { text: { simpleText: ' Thanks ' } } } },
            { button: { buttonRenderer: { text: { runs: [{ text: 'Super Thanks' }] } } } },
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SHOPPING' },
            { button: { buttonRenderer: { icon: { iconType: 'BAG' } } } },
            { button: { buttonRenderer: { text: { runs: [{ text: 'Shop' }] } } } },
            kept,
          ],
        },
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(
      (payload['transportControls'] as { transportControlsRenderer: { actions: unknown[] } }).transportControlsRenderer
        .actions,
      [kept]
    );
  });

  test('transformTransportControls returns early without a renderer', () => {
    const payload: Record<string, unknown> = { videoDetails: { videoId: 'noRenderer01' } };
    assert.doesNotThrow(() => transformTransportControls(payload));
    assert.deepEqual(payload, { videoDetails: { videoId: 'noRenderer01' } });
  });

  test('transformTransportControls deletes direct prev/next keys and skips non-array lists', () => {
    const payload: Record<string, unknown> = {
      transportControls: {
        transportControlsRenderer: {
          skipPreviousButton: { foo: 1 },
          skipNextButton: { foo: 2 },
          actions: [{ type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SUBSCRIBE' }],
          buttons: 'not-an-array',
          engagementActions: null,
        },
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(
      (payload['transportControls'] as { transportControlsRenderer: Record<string, unknown> })
        .transportControlsRenderer,
      {
        actions: [],
        buttons: 'not-an-array',
        engagementActions: null,
      }
    );
  });

  test('transformTransportControls strips prev/next types, play-next signals, and skip icons', () => {
    const keptHighlight = { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT' };
    // Ours: SKIP_NEXT icon whose custom action is the SponsorBlock 'SKIP'.
    const keptSkipNextCustom = {
      button: {
        buttonRenderer: {
          icon: { iconType: 'SKIP_NEXT' },
          navigationEndpoint: { customAction: { action: 'SKIP' } },
        },
      },
    };
    // Native Next now ships with its own customAction (or an empty one); both
    // must be stripped despite carrying a customAction field.
    const nativeNextCustomAction = {
      button: {
        buttonRenderer: {
          icon: { iconType: 'SKIP_NEXT' },
          navigationEndpoint: { customAction: { action: 'PLAYER_PLAY_NEXT' } },
        },
      },
    };
    const nativeNextEmptyCustom = {
      button: {
        buttonRenderer: { icon: { iconType: 'SKIP_NEXT' }, navigationEndpoint: { customAction: {} } },
      },
    };
    const keptCaptions = { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } };
    // Ours with BOTH keys present (empty navigationEndpoint, SKIP in command):
    // the guard must consult command too, not stop at navigationEndpoint.
    const keptSkipNextBothKeys = {
      button: {
        buttonRenderer: {
          icon: { iconType: 'SKIP_NEXT' },
          navigationEndpoint: {},
          command: { customAction: { action: 'SKIP' } },
        },
      },
    };
    const payload: Record<string, unknown> = {
      transportControls: {
        transportControlsRenderer: {
          promotedActions: [
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_PREVIOUS' },
            { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT' },
            {
              button: {
                buttonRenderer: {
                  navigationEndpoint: { signalAction: { signal: 'PLAYER_PLAY_NEXT' } },
                },
              },
            },
            { button: { buttonRenderer: { icon: { iconType: 'SKIP_PREVIOUS' } } } },
            nativeNextCustomAction,
            nativeNextEmptyCustom,
            keptSkipNextCustom,
            keptSkipNextBothKeys,
            keptHighlight,
            keptCaptions,
          ],
        },
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(
      (
        payload['transportControls'] as {
          transportControlsRenderer: { promotedActions: unknown[] };
        }
      ).transportControlsRenderer.promotedActions,
      [keptSkipNextCustom, keptSkipNextBothKeys, keptHighlight, keptCaptions]
    );
  });

  test('transformTransportControls filters buttons in non-standard lists and direct renderer locations', () => {
    const kept = { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } };
    const payload: Record<string, unknown> = {
      transportControlsRenderer: {
        headerActions: [
          { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT' },
          {
            button: {
              buttonRenderer: {
                icon: { iconType: 'SKIP_NEXT' },
                navigationEndpoint: { customAction: { action: 'PLAYER_PLAY_NEXT' } },
              },
            },
          },
          kept,
        ],
        trackingParams: [{ note: 'not a button' }],
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(payload['transportControlsRenderer'], {
      headerActions: [kept],
      trackingParams: [{ note: 'not a button' }],
    });
  });

  test('transformTransportControls cleans every renderer copy in the payload', () => {
    const makeRenderer = (): Record<string, unknown> => ({
      skipNextButton: { buttonRenderer: {} },
      promotedActions: [
        { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT' },
        { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON', button: { likeButtonRenderer: {} } },
      ],
    });
    const nested = makeRenderer();
    const payload: Record<string, unknown> = {
      transportControls: { transportControlsRenderer: makeRenderer() },
      playerOverlays: {
        playerOverlayRenderer: { transportControls: { transportControlsRenderer: nested } },
      },
    };
    transformTransportControls(payload);
    const top = (payload['transportControls'] as { transportControlsRenderer: Record<string, unknown> })
      .transportControlsRenderer;
    assert.equal('skipNextButton' in top, false);
    assert.deepEqual(
      (top['promotedActions'] as Array<{ type: string }>).map((b) => b.type),
      ['TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON']
    );
    assert.equal('skipNextButton' in nested, false);
    assert.deepEqual(
      (nested['promotedActions'] as Array<{ type: string }>).map((b) => b.type),
      ['TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON']
    );

    // The same object reachable via two paths is cleaned once (dedupe).
    const shared = makeRenderer();
    const sharedPayload: Record<string, unknown> = {
      transportControls: { transportControlsRenderer: shared },
      transportControlsRenderer: shared,
    };
    transformTransportControls(sharedPayload);
    assert.equal('skipNextButton' in shared, false);

    // A renderer without a promotedActions array is skipped for highlight.
    const noActions: Record<string, unknown> = {
      transportControls: { transportControlsRenderer: makeRenderer() },
      playerOverlays: {
        playerOverlayRenderer: { transportControls: { transportControlsRenderer: { promotedActions: 'nope' } } },
      },
    };
    assert.doesNotThrow(() => transformTransportControls(noActions));
  });

  test('installTransportControlsStyles removes rendered skip buttons via observer', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver', 'CSSStyleSheet', 'fetch', 'getComputedStyle']);
    const diagBodies: string[] = [];
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      diagBodies.push(init?.body ?? '');
      return new Response('ok');
    };
    globals['getComputedStyle'] = () => ({ display: 'block' });

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };

    interface FakeEl {
      idomkey: string | null;
      removed: boolean;
      nodeType: number;
      getAttribute: (k: string) => string | null;
      remove: () => void;
      querySelectorAll: (sel: string) => FakeEl[];
    }
    const makeEl = (idomkey: string | null, kids: FakeEl[] = []): FakeEl => {
      const el: FakeEl = {
        idomkey,
        removed: false,
        nodeType: 1,
        getAttribute: (k: string) => (k === 'idomkey' ? el.idomkey : null),
        remove: () => {
          el.removed = true;
        },
        querySelectorAll: () => kids,
      };
      return el;
    };

    const preExisting = makeEl('skipNext');
    const nestedSkip = makeEl('skipPrevious');
    const wrapper = makeEl(null, [nestedSkip]);
    wrapper.querySelectorAll = () => [nestedSkip];
    interface ObserverRecord {
      addedNodes: FakeEl[];
    }
    const observers: FakeObserver[] = [];
    let disconnected = false;
    class FakeObserver {
      private readonly cb: (records: ObserverRecord[]) => void;
      constructor(cb: (records: ObserverRecord[]) => void) {
        this.cb = cb;
        observers.push(this);
      }
      observe(): void {}
      disconnect(): void {
        disconnected = true;
      }
      fire(records: ObserverRecord[]): void {
        this.cb(records);
      }
    }
    globals['MutationObserver'] = FakeObserver;
    globals['document'] = {
      adoptedStyleSheets: [],
      documentElement: { tagName: 'HTML' },
      querySelectorAll: () => [
        preExisting,
        ...Array.from({ length: 4 }, () => ({
          tagName: 'YT-SHADOW-HOST',
          shadowRoot: { querySelector: () => ({}) },
          getAttribute: (k: string) => (k === 'idomkey' ? 'skipNext' : null),
          remove: () => {},
          textContent: '',
        })),
      ],
    };

    const restore = installTransportControlsStyles();
    assert.equal(preExisting.removed, true, 'initial sweep removes existing skip buttons');

    const addedSkip = makeEl('skipNext');
    const textNode = { nodeType: 3 } as FakeEl;
    observers[0]?.fire([{ addedNodes: [textNode, addedSkip, wrapper] }]);
    assert.equal(addedSkip.removed, true, 'directly added skip button removed');
    assert.equal(nestedSkip.removed, true, 'nested skip button in added subtree removed');
    assert.equal(wrapper.removed, false, 'wrapper itself stays');

    restore();
    assert.equal(disconnected, true, 'uninstall disconnects the observer');
  });

  test('installTransportControlsStyles tolerates a missing documentElement', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'MutationObserver', 'CSSStyleSheet']);
    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['document'] = { adoptedStyleSheets: [], documentElement: null, querySelectorAll: () => [] };
    const restore = installTransportControlsStyles();
    assert.doesNotThrow(() => restore());
  });

  test('cleans a captured real-world transport renderer fixture', () => {
    // Real /next payload renderer captured from youtube.com/tv over CDP
    // (tests/fixtures/tv-transport-renderers.json): after the transform, no
    // prev/next transport surface may remain anywhere in the renderer.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixturePath = path.join(root, 'tests', 'fixtures', 'tv-transport-renderers.json');
    const renderers = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Array<Record<string, unknown>>;
    assert.ok(renderers.length >= 1);
    for (const renderer of renderers) {
      const cloned = JSON.parse(JSON.stringify(renderer)) as Record<string, unknown>;
      transformTransportControls({ transportControls: { transportControlsRenderer: cloned } });
      assert.equal('skipNextButton' in cloned, false);
      assert.equal('skipPreviousButton' in cloned, false);
      const serialized = JSON.stringify(cloned);
      assert.doesNotMatch(serialized, /PLAYER_PLAY_NEXT|PLAYER_PLAY_PREVIOUS/);
      assert.doesNotMatch(serialized, /TRANSPORT_CONTROLS_BUTTON_TYPE_(NEXT|PREVIOUS|SUBSCRIBE)/);
      assert.doesNotMatch(serialized, /"SKIP_NEXT"|"SKIP_PREVIOUS"/);
    }
  });

  test('temporary skipdom probe reports container kids, labelled buttons, and shadow hosts', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'fetch', 'getComputedStyle']);
    const bodies: string[] = [];
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      bodies.push(init?.body ?? '');
      return new Response('ok');
    };
    globals['getComputedStyle'] = () => ({ display: 'inline-block' });
    const shadowHost = () => ({
      tagName: 'YT-SHADOW-HOST',
      shadowRoot: { querySelector: () => ({}) },
      getAttribute: () => null,
    });
    const kidEl = {
      tagName: 'DIV',
      getAttribute: (k: string) => (k === 'class' ? 'kidcls' : k === 'aria-label' ? 'Next' : null),
      innerHTML: '<svg>SKIP_NEXT icon</svg>',
    };
    const nextEl = {
      tagName: 'YT-BUTTON-CONTAINER',
      getAttribute: (k: string) => (k === 'aria-label' ? 'Next' : null),
      parentElement: { tagName: 'DIV', getAttribute: () => 'transport-controls' },
    };
    const container = {
      children: [
        kidEl,
        {
          tagName: 'DIV',
          getAttribute: () => null,
          innerHTML: undefined,
        },
      ],
      querySelectorAll: () => [shadowHost(), shadowHost(), shadowHost(), shadowHost(), { tagName: 'DIV' }],
    };
    globals['document'] = {
      querySelector: () => container,
      querySelectorAll: (sel: string) =>
        sel.includes('aria-label')
          ? [
              nextEl,
              { tagName: 'SPAN', getAttribute: () => null },
              {
                tagName: 'SPAN',
                getAttribute: () => null,
                parentElement: { tagName: 'DIV', getAttribute: () => null },
              },
            ]
          : [],
    };

    transformTransportControls({
      transportControls: { transportControlsRenderer: { promotedActions: [] } },
    });
    const deadline = Date.now() + 4000;
    while (!bodies.some((b) => b.includes('"skipdom2"')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const probeBody = bodies.find((b) => b.includes('"skipdom2"')) ?? '';
    assert.match(probeBody, /SKIP_NEXT icon/);
    assert.match(probeBody, /"aria":"Next"/);
    assert.match(probeBody, /"YT-SHADOW-HOST","YT-SHADOW-HOST","YT-SHADOW-HOST","YT-SHADOW-HOST"/);

    // A document whose querySelector throws must be swallowed by the probe.
    globals['document'] = {
      querySelector: () => {
        throw new Error('boom');
      },
      querySelectorAll: () => [],
    };
    transformTransportControls({
      transportControls: { transportControlsRenderer: { promotedActions: [] } },
    });
    await new Promise((r) => setTimeout(r, 2800));

    // No container: kids report null and the scan falls back to document.
    globals['document'] = {
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    transformTransportControls({
      transportControls: { transportControlsRenderer: { promotedActions: [] } },
    });
    const deadline2 = Date.now() + 4000;
    while (!bodies.some((b) => b.includes('"skipdom2"') && b.includes('"kids":null')) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(bodies.find((b) => b.includes('"kids":null')) ?? '', /"kids":null/);
  });
});
