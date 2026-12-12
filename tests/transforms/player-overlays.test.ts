import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { getActiveSponsorBlockSegments, installSponsorBlock } from '../../mods/features/sponsorblock.ts';
import {
  injectChapters,
  recordTransportLikeCount,
  transformPlayerOverlays,
  transformTransportControls,
} from '../../mods/transforms/player-overlays.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('player-overlays transforms', () => {
  test('injectChapters inserts synthetic macroMarkersListEntity and defers loadMarkersCommand', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);
    const dispatched: unknown[] = [];

    globals['window'] = {
      _yttv: {
        router: {
          instance: {
            resolveCommand: (cmd: unknown) => {
              dispatched.push(cmd);
              return true;
            },
          },
        },
      },
    };

    // No chapters -> no-op.
    const noChapters: Record<string, unknown> = { videoDetails: { videoId: 'v0', shortDescription: 'plain text' } };
    injectChapters(noChapters);
    assert.equal('frameworkUpdates' in noChapters, false);

    // Valid description chapters -> injects mutation and schedules loadMarkersCommand via microtask.
    const withChapters: Record<string, unknown> = {
      videoDetails: {
        videoId: 'chapVid1',
        lengthSeconds: '180',
        shortDescription: '0:00 Intro\n1:00 Main\n2:00 Outro',
      },
    };
    injectChapters(withChapters);
    const mutations = (
      withChapters['frameworkUpdates'] as { entityBatchUpdate: { mutations: Array<{ entityKey: string }> } }
    ).entityBatchUpdate.mutations;
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0]?.entityKey, 'chapVid1-key');
    // Deferred via microtask so payload returns before loadMarkersCommand executes.
    assert.equal(dispatched.length, 0);

    await Promise.resolve();
    assert.deepEqual(dispatched, [
      {
        clickTrackingParams: null,
        loadMarkersCommand: {
          visibleOnLoadKeys: ['chapVid1-key'],
          entityKeys: ['chapVid1-key'],
        },
      },
    ]);
  });

  test('transformPlayerOverlays strips shopping/watermark items and initializes missing timelyActionRenderers', () => {
    const missingList: Record<string, unknown> = {
      playerOverlays: { playerOverlayRenderer: {} },
    };
    transformPlayerOverlays(missingList);
    assert.deepEqual(
      (missingList['playerOverlays'] as { playerOverlayRenderer: { timelyActionRenderers: unknown[] } })
        .playerOverlayRenderer.timelyActionRenderers,
      []
    );

    const withAds: Record<string, unknown> = {
      playerOverlays: {
        playerOverlayRenderer: {
          timelyActionRenderers: [
            { timelyActionRenderer: { type: 'TIMELY_ACTION_TYPE_SHOPPING' } },
            { timelyActionRenderer: { type: 'TIMELY_ACTION_TYPE_NFL_WATERMARK' } },
            { timelyActionRenderer: { type: 'TIMELY_ACTION_TYPE_INFO' } },
          ],
        },
      },
    };
    transformPlayerOverlays(withAds);
    const kept = (withAds['playerOverlays'] as { playerOverlayRenderer: { timelyActionRenderers: unknown[] } })
      .playerOverlayRenderer.timelyActionRenderers;
    assert.equal(kept.length, 1);
  });

  test('recordTransportLikeCount extracts likes across direct and nested renderers and skips missing fields', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);
    globals['window'] = { location: { hash: '#/', search: '' } };

    // Missing tc or videoId -> no-op.
    assert.doesNotThrow(() => recordTransportLikeCount({}));
    assert.doesNotThrow(() =>
      recordTransportLikeCount({ transportControls: { transportControlsRenderer: { actions: [] } } })
    );

    // Direct likeButtonRenderer and alternate likeCountWithLikeText / likeCountWithUnlikeText fields.
    assert.doesNotThrow(() =>
      recordTransportLikeCount({
        playerResponse: { videoDetails: { videoId: 'likeVid1' } },
        transportControls: {
          transportControlsRenderer: {
            promotedActions: [null, { button: { buttonRenderer: {} } }],
            actions: [{ likeButtonRenderer: { likeCountWithLikeText: { simpleText: '4.2K' } } }],
          },
        },
      })
    );
    assert.doesNotThrow(() =>
      recordTransportLikeCount({
        videoDetails: { videoId: 'likeVid2' },
        transportControls: {
          transportControlsRenderer: {
            buttons: [{ likeButtonRenderer: { likeCountWithUnlikeText: { simpleText: '900' } } }],
          },
        },
      })
    );
    // Non-numeric / hidden-like strings (e.g. "Like" fallback) are ignored cleanly.
    assert.doesNotThrow(() =>
      recordTransportLikeCount({
        videoDetails: { videoId: 'hiddenLikeVid' },
        transportControls: {
          transportControlsRenderer: {
            actions: [{ likeButtonRenderer: { likeCountText: { simpleText: 'Like' } } }],
          },
        },
      })
    );
  });

  test('transformTransportControls strips subscribe and report/feedback buttons across variants', () => {
    const payload: Record<string, unknown> = {
      playerOverlays: {
        playerOverlayRenderer: {
          transportControls: {
            transportControlsRenderer: {
              promotedActions: [
                null,
                { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SUBSCRIBE' },
                { subscribeButton: {} },
                { subscribeButtonRenderer: {} },
                { button: { subscribeButtonRenderer: {} } },
                { previousButtonRenderer: {} },
                { button: { nextButtonRenderer: {} } },
                { button: { buttonRenderer: { navigationEndpoint: { subscribeEndpoint: {} } } } },
                { button: { buttonRenderer: { command: { unsubscribeEndpoint: {} } } } },
                { button: { buttonRenderer: { navigationEndpoint: { subscribeCommand: {} } } } },
                { button: { buttonRenderer: { icon: { iconType: 'SUBSCRIBE' } } } },
                {
                  button: {
                    buttonRenderer: { navigationEndpoint: { signalAction: { signal: 'PLAYER_PLAY_PREVIOUS' } } },
                  },
                },
                { button: { buttonRenderer: { icon: { iconType: 'SKIP_NEXT' } } } },
                { type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_REPORT' },
                { button: { buttonRenderer: { icon: { iconType: 'FLAG' } } } },
                { buttonRenderer: { text: { simpleText: 'Report video' } } },
                { button: { buttonRenderer: { navigationEndpoint: { sendFeedbackEndpoint: {} } } } },
                { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } },
              ],
            },
          },
        },
      },
    };

    transformTransportControls(payload);
    const kept = (
      payload['playerOverlays'] as {
        playerOverlayRenderer: { transportControls: { transportControlsRenderer: { promotedActions: unknown[] } } };
      }
    ).playerOverlayRenderer.transportControls.transportControlsRenderer.promotedActions;
    assert.deepEqual(kept, [
      null,
      { previousButtonRenderer: {} },
      { button: { nextButtonRenderer: {} } },
      {
        button: {
          buttonRenderer: { navigationEndpoint: { signalAction: { signal: 'PLAYER_PLAY_PREVIOUS' } } },
        },
      },
      { button: { buttonRenderer: { icon: { iconType: 'SKIP_NEXT' } } } },
      { button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } },
    ]);
  });

  test('reuses existing frameworkUpdates, handles missing promotedActions/like text, and skips duplicate or missing POI highlight', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'MutationObserver', 'CSSStyleSheet'], () => {
      uninstall();
    });

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/watch?v=poEdgeVid', search: '' };
    const existingMutations: unknown[] = [{ existing: true }];
    const existingFwPayload: Record<string, unknown> = {
      videoDetails: {
        videoId: 'poEdgeVid',
        lengthSeconds: '120',
        shortDescription: '0:00 Start\n1:00 End',
      },
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: existingMutations,
        },
      },
    };
    injectChapters(existingFwPayload);
    assert.equal(existingMutations.length, 2);

    // recordTransportLikeCount traverses empty buttons and returns cleanly when no text exists.
    recordTransportLikeCount({
      currentVideoEndpoint: { watchEndpoint: { videoId: 'poEdgeVid' } },
      transportControls: {
        transportControlsRenderer: {
          actions: [{ button: { likeButtonRenderer: {} } }],
        },
      },
    });

    // transformTransportControls returns early when promotedActions is absent.
    transformTransportControls({
      transportControls: {
        transportControlsRenderer: {
          actions: [{ button: { buttonRenderer: { icon: { iconType: 'CAPTIONS' } } } }],
        },
      },
    });

    // SponsorBlock skip-only segments cover duplicate highlight short-circuit and missing POI fallback.
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: () => null,
    };
    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify([
          {
            videoID: 'poEdgeVid',
            segments: [{ UUID: 'skip1', category: 'sponsor', actionType: 'skip', segment: [5, 15] }],
          },
        ]),
        { status: 200 }
      )) as typeof fetch;

    const uninstall = installSponsorBlock();

    const deadline = Date.now() + 2000;
    while (getActiveSponsorBlockSegments('poEdgeVid').length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(getActiveSponsorBlockSegments('poEdgeVid').length, 1);
    const dupHighlightPayload: Record<string, unknown> = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'poEdgeVid' } },
      transportControls: {
        transportControlsRenderer: {
          promotedActions: [{ type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT' }],
        },
      },
    };
    transformTransportControls(dupHighlightPayload);

    const noHighlightPayload: Record<string, unknown> = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'poEdgeVid' } },
      transportControls: {
        transportControlsRenderer: {
          promotedActions: [null, { type: 'OTHER_BUTTON' }],
        },
      },
    };
    transformTransportControls(noHighlightPayload);
    assert.equal(
      (
        noHighlightPayload['transportControls'] as {
          transportControlsRenderer: { promotedActions: unknown[] };
        }
      ).transportControlsRenderer.promotedActions.length,
      2
    );
  });

  test('transformPlayerOverlays appends the intro prompt synchronously when segments are already cached', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'fetch', 'MutationObserver', 'CSSStyleSheet'], () => {
      uninstall();
    });

    const winListeners = new Map<string, Set<() => void>>();
    globals['CSSStyleSheet'] = class {
      replaceSync(): void {}
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['window'] = {
      location: { hash: '#/watch?v=introVid1', search: '' },
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      querySelector: () => null,
    };
    globals['fetch'] = (async () =>
      new Response(
        JSON.stringify([
          {
            videoID: 'introVid1',
            segments: [{ UUID: 'intro1', category: 'intro', actionType: 'skip', segment: [0, 3] }],
          },
        ]),
        { status: 200 }
      )) as typeof fetch;

    const uninstall = installSponsorBlock();
    const deadline = Date.now() + 2000;
    while (getActiveSponsorBlockSegments('introVid1').length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(getActiveSponsorBlockSegments('introVid1').length, 1);

    // Segments are cached before this payload arrives, so the ready callback
    // fires synchronously (no late update dispatch) and the prompt lands in
    // the payload pre-render.
    const payload: Record<string, unknown> = {
      currentVideoEndpoint: { watchEndpoint: { videoId: 'introVid1' } },
      playerOverlays: { playerOverlayRenderer: { timelyActionRenderers: [] } },
    };
    transformPlayerOverlays(payload);
    const timely = (payload['playerOverlays'] as { playerOverlayRenderer: { timelyActionRenderers: unknown[] } })
      .playerOverlayRenderer.timelyActionRenderers;
    assert.equal(timely.length, 1);
    assert.match(JSON.stringify(timely[0]), /Skip intro/);
  });
  test('preserves captured real timely actions (tv-timely-actions.json)', () => {
    // Real timelyActionRenderers captured on-device via a temporary diag
    // build: an UP_NEXT end-card entry. The transform strips only
    // SHOPPING/NFL_WATERMARK types, so the captured entry survives intact.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixture = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-timely-actions.json'), 'utf8')
    ) as unknown[];
    const payload = {
      playerOverlays: {
        playerOverlayRenderer: {
          timelyActionRenderers: JSON.parse(JSON.stringify(fixture)) as unknown[],
        },
      },
    };
    transformPlayerOverlays(payload);
    const entries = payload.playerOverlays.playerOverlayRenderer.timelyActionRenderers;
    assert.equal(entries.length, 1);
    const inner = (entries[0] as { timelyActionRenderer: { type: string } }).timelyActionRenderer;
    assert.equal(inner.type, 'TIMELY_ACTION_TYPE_UP_NEXT');
  });
});
