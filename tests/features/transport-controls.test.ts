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

  test('installTransportControlsStyles injects the static reel-header CSS once and no-ops without document', (t) => {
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
    assert.doesNotMatch(css, /WEB_PAGE_TYPE_SHORTS/);
    assert.doesNotMatch(css, /skipNext/);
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

  test('transformTransportControls keeps direct prev/next keys and skips non-array lists', () => {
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
        skipPreviousButton: { foo: 1 },
        skipNextButton: { foo: 2 },
        actions: [],
        buttons: 'not-an-array',
        engagementActions: null,
      }
    );
  });

  test('transformTransportControls keeps native prev/next buttons (user call, 2026-12-12)', () => {
    // Kabuki synthesizes these client-side from queue context; payload
    // deletion, CSS hides, and DOM removal all failed on TV, so native
    // Previous/Next ship as-is. Only subscribe/report/monetization strip.
    const entries: unknown[] = [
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
      { button: { buttonRenderer: { icon: { iconType: 'SKIP_NEXT' } } } },
      { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT' },
      { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } },
    ];
    const payload: Record<string, unknown> = {
      transportControls: {
        transportControlsRenderer: { promotedActions: [...entries] },
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(
      (payload['transportControls'] as { transportControlsRenderer: { promotedActions: unknown[] } })
        .transportControlsRenderer.promotedActions,
      entries
    );
  });

  test('transformTransportControls filters buttons in non-standard lists and direct renderer locations', () => {
    const kept = { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } };
    const nextEntry = { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT' };
    const skipEntry = {
      button: {
        buttonRenderer: {
          icon: { iconType: 'SKIP_NEXT' },
          navigationEndpoint: { customAction: { action: 'PLAYER_PLAY_NEXT' } },
        },
      },
    };
    const payload: Record<string, unknown> = {
      transportControlsRenderer: {
        headerActions: [nextEntry, skipEntry, kept],
        trackingParams: [{ note: 'not a button' }],
      },
    };
    transformTransportControls(payload);
    assert.deepEqual(payload['transportControlsRenderer'], {
      headerActions: [nextEntry, skipEntry, kept],
      trackingParams: [{ note: 'not a button' }],
    });
  });

  test('transformTransportControls keeps prev/next in every renderer copy while stripping unwanted', () => {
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
    assert.equal('skipNextButton' in top, true);
    assert.deepEqual(
      (top['promotedActions'] as Array<{ type: string }>).map((b) => b.type),
      ['TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT', 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON']
    );
    assert.equal('skipNextButton' in nested, true);
    assert.deepEqual(
      (nested['promotedActions'] as Array<{ type: string }>).map((b) => b.type),
      ['TRANSPORT_CONTROLS_BUTTON_TYPE_NEXT', 'TRANSPORT_CONTROLS_BUTTON_TYPE_LIKE_BUTTON']
    );

    // The same object reachable via two paths is cleaned once (dedupe).
    const shared = makeRenderer();
    const sharedPayload: Record<string, unknown> = {
      transportControls: { transportControlsRenderer: shared },
      transportControlsRenderer: shared,
    };
    transformTransportControls(sharedPayload);
    assert.equal('skipNextButton' in shared, true);

    // A renderer without a promotedActions array is skipped for highlight.
    const noActions: Record<string, unknown> = {
      transportControls: { transportControlsRenderer: makeRenderer() },
      playerOverlays: {
        playerOverlayRenderer: { transportControls: { transportControlsRenderer: { promotedActions: 'nope' } } },
      },
    };
    assert.doesNotThrow(() => transformTransportControls(noActions));
  });

  test('cleans a captured real-world transport renderer fixture', () => {
    // Real /next payload renderer captured from youtube.com/tv over CDP
    // (tests/fixtures/tv-transport-renderers.json): after the transform,
    // subscribe/report/feedback are gone from every list while native
    // Previous/Next survive (user call, 2026-12-12).
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixturePath = path.join(root, 'tests', 'fixtures', 'tv-transport-renderers.json');
    const renderers = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Array<Record<string, unknown>>;
    assert.ok(renderers.length >= 1);
    for (const renderer of renderers) {
      const cloned = JSON.parse(JSON.stringify(renderer)) as Record<string, unknown>;
      transformTransportControls({ transportControls: { transportControlsRenderer: cloned } });
      // Native Previous/Next are kept (user call); subscribe still strips.
      assert.equal('skipNextButton' in cloned, true);
      assert.equal('skipPreviousButton' in cloned, true);
      const serialized = JSON.stringify(cloned);
      assert.match(serialized, /PLAYER_PLAY_NEXT/);
      assert.doesNotMatch(serialized, /TRANSPORT_CONTROLS_BUTTON_TYPE_SUBSCRIBE/);
      // settingActions is filtered like every other list: the captured
      // REPORT_VIDEO/FEEDBACK entries must not survive the transform.
      const settingActions = cloned['settingActions'] as Array<{ type?: string }>;
      assert.ok(Array.isArray(settingActions));
      assert.equal(
        settingActions.some((e) => e.type === 'TRANSPORT_CONTROLS_BUTTON_TYPE_REPORT_VIDEO'),
        false
      );
      assert.equal(
        settingActions.some((e) => e.type === 'TRANSPORT_CONTROLS_BUTTON_TYPE_FEEDBACK'),
        false
      );
    }
  });
});
