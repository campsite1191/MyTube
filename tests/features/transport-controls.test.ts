import assert from 'node:assert/strict';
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

    installTransportControlsStyles();
    installTransportControlsStyles();

    assert.equal(fakeDoc.adoptedStyleSheets.length, 1);
    const css = fakeDoc.adoptedStyleSheets[0]?.cssText ?? '';
    assert.match(css, /\[idomkey="skipPrevious"\]/);
    assert.match(css, /\[idomkey="skipNext"\]/);
    assert.doesNotMatch(css, /WEB_PAGE_TYPE_SHORTS/);
    assert.match(css, /display:\s*none\s*!important/);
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

  test('reports queue context and rendered skip elements as temporary diagnostics', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'fetch', 'getComputedStyle']);

    const bodies: string[] = [];
    globals['fetch'] = async (_url: unknown, init?: { body?: string }) => {
      bodies.push(init?.body ?? '');
      return new Response('ok');
    };
    globals['getComputedStyle'] = () => ({ display: 'block' });
    const skipEl = {
      tagName: 'DIV',
      getAttribute: (k: string) => (k === 'idomkey' ? 'skipNext' : null),
      textContent: ' Next ',
      parentElement: null,
    };
    const otherEl = {
      tagName: 'SPAN',
      getAttribute: (k: string) => (k === 'idomkey' ? 'skipPrevious' : null),
      textContent: null,
      parentElement: { getAttribute: () => 'transport-controls' },
    };
    const nextEl = {
      tagName: 'BUTTON',
      getAttribute: (k: string) => (k === 'class' ? 'btn' : null),
      textContent: 'Next',
      parentElement: { getAttribute: () => 'transport-controls' },
    };
    const nullKeyEl = {
      tagName: 'DIV',
      getAttribute: () => null,
      textContent: '',
      parentElement: null,
    };
    globals['document'] = {
      querySelectorAll: (sel: string) => (sel.includes('aria-label') ? [skipEl, nextEl] : [skipEl, otherEl, nullKeyEl]),
      querySelector: () => ({
        children: [
          {
            tagName: 'BUTTON',
            getAttribute: (k: string) => (k === 'class' ? 'kidcls' : null),
            innerHTML: '<svg>SKIP_NEXT icon</svg>',
          },
          {
            tagName: 'DIV',
            getAttribute: () => null,
            innerHTML: undefined,
          },
        ],
      }),
    };

    transformTransportControls({
      queueContextParams: { playlistId: 'PL123' },
      transportControls: {
        transportControlsRenderer: {
          skipNextButton: { buttonRenderer: {} },
          promotedActions: [],
        },
      },
    });

    // The DOM scan is deferred 600ms; give it time to fire.
    const deadline = Date.now() + 3000;
    while (!bodies.some((b) => b.includes('"transport-dom"')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const kinds = bodies.map((b) => (JSON.parse(b) as { kind: string }).kind);
    assert.ok(kinds.includes('transport'));
    assert.ok(kinds.includes('transport-renderer'));
    assert.ok(kinds.includes('transport-queue'));
    assert.ok(kinds.includes('transport-dom'));
    const queueBody = bodies.find((b) => b.includes('"transport-queue"')) ?? '';
    assert.match(queueBody, /PL123/);
    const domBody = bodies.find((b) => b.includes('"transport-dom"')) ?? '';
    assert.match(domBody, /skipNext/);
    assert.match(domBody, /SKIP_NEXT icon/);

    // Without a transport container in the DOM, the report carries null.
    const before = bodies.length;
    (globals['document'] as { querySelector: () => null }).querySelector = () => null;
    transformTransportControls({
      transportControls: { transportControlsRenderer: { promotedActions: [] } },
    });
    const deadline2 = Date.now() + 3000;
    while (!bodies.slice(before).some((b) => b.includes('"transport-dom"')) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const laterDom = bodies.slice(before).find((b) => b.includes('"transport-dom"')) ?? '';
    assert.match(laterDom, /"containerKids":null/);
  });
});
