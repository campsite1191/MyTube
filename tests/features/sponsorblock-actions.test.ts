import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SponsorBlockSegment } from '../../mods/features/sponsorblock.ts';
import {
  appendSponsorBlockTimelyActions,
  handleSponsorBlockSkipAction,
} from '../../mods/features/sponsorblock-actions.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('appendSponsorBlockTimelyActions', () => {
  test('prompts manual-skip categories and leaves auto-skip categories silent', () => {
    const target: unknown[] = [];
    const segments: SponsorBlockSegment[] = [
      { UUID: 'a1', category: 'sponsor', actionType: 'skip', segment: [10, 20] },
      { UUID: 'a2', category: 'intro', actionType: 'skip', segment: [0, 3] },
      { UUID: 'a3', category: 'outro', actionType: 'skip', segment: [90, 100] },
      { UUID: 'a4', category: 'interaction', actionType: 'skip', segment: [30, 35] },
      { UUID: 'a5', category: 'selfpromo', actionType: 'skip', segment: [40, 50] },
      { UUID: 'a6', category: 'poi_highlight', actionType: 'poi', segment: [60, 60] },
    ];
    appendSponsorBlockTimelyActions(target, segments);
    // Intro is the only enabled range category outside the auto-skip set, so
    // it is the only prompt; the auto-skip categories are already gone and POI
    // gets the highlight button instead.
    assert.equal(target.length, 1);
    assert.match(JSON.stringify(target[0]), /Skip intro/);

    // Any other skip category outside the auto-skip set also gets its prompt.
    const nonAuto: unknown[] = [];
    appendSponsorBlockTimelyActions(nonAuto, [
      { UUID: 'b1', category: 'preview', actionType: 'skip', segment: [5, 12] },
    ]);
    assert.equal(nonAuto.length, 1);
    assert.match(JSON.stringify(nonAuto[0]), /Skip recap or preview/);

    // The prompt button carries our SKIP custom action under
    // showEngagementPanelEndpoint (the shape Kabuki renders for timely
    // actions, as in TizenTube), and trigger/timeout are whole milliseconds
    // even for fractional segments.
    const fractional: unknown[] = [];
    appendSponsorBlockTimelyActions(fractional, [
      { UUID: 'c1', category: 'intro', actionType: 'skip', segment: [0.4, 4.234312] },
    ]);
    const prompt = fractional[0] as {
      timelyActionRenderer: {
        triggerTimeMs: number;
        timeoutMs: number;
        actionButtons: Array<{
          buttonRenderer: {
            command: {
              showEngagementPanelEndpoint: { customAction: { action: string; parameters: { time: number } } };
            };
          };
        }>;
      };
    };
    assert.equal(prompt.timelyActionRenderer.triggerTimeMs, 400);
    assert.equal(prompt.timelyActionRenderer.timeoutMs, 3834);
    const promptCommand =
      prompt.timelyActionRenderer.actionButtons[0]?.buttonRenderer.command.showEngagementPanelEndpoint;
    assert.equal(promptCommand?.customAction.action, 'SKIP');
    assert.equal(promptCommand?.customAction.parameters.time, 4.234312);
  });
});

describe('handleSponsorBlockSkipAction', () => {
  test('seeks only to finite times and never throws on malformed params', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['document', 'KeyboardEvent']);

    let currentTimeValue = 10;
    let writes = 0;
    const dispatched: unknown[] = [];
    const videoEl = {
      get currentTime() {
        return currentTimeValue;
      },
      set currentTime(v: number) {
        // A real video element throws on a non-finite assignment.
        if (!Number.isFinite(v)) throw new TypeError('non-finite currentTime');
        writes++;
        currentTimeValue = v;
      },
    };
    globals['document'] = {
      dispatchEvent: (ev: unknown) => {
        dispatched.push(ev);
      },
      querySelector: (sel: string) => (sel === 'video' ? videoEl : null),
    };
    globals['KeyboardEvent'] = class KeyboardEvent {
      type: string;
      key: string;
      constructor(type: string, init?: { key?: string }) {
        this.type = type;
        this.key = init?.key ?? '';
      }
    };

    // A valid seek applies and dismisses any open overlay first.
    handleSponsorBlockSkipAction({ time: 120 });
    assert.equal(currentTimeValue, 120);
    assert.equal(writes, 1);
    assert.equal(dispatched.length, 1);

    // Malformed times are ignored, never assigned.
    assert.doesNotThrow(() => handleSponsorBlockSkipAction({ time: Number.NaN }));
    assert.doesNotThrow(() => handleSponsorBlockSkipAction({ time: Number.POSITIVE_INFINITY }));
    assert.doesNotThrow(() => handleSponsorBlockSkipAction({ time: '120' }));
    assert.doesNotThrow(() => handleSponsorBlockSkipAction(undefined));
    assert.equal(currentTimeValue, 120);
    assert.equal(writes, 1);
  });
});
