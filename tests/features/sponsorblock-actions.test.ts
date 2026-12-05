import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SponsorBlockSegment } from '../../mods/features/sponsorblock.ts';
import {
  appendSponsorBlockTimelyActions,
  handleSponsorBlockSkipAction,
} from '../../mods/features/sponsorblock-actions.ts';

describe('appendSponsorBlockTimelyActions', () => {
  test('prompts only non-auto-skip segments; every enabled skip category auto-skips', () => {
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
    // All five skip categories auto-skip, and POI gets the highlight button
    // instead — so no prompt is appended for any enabled category.
    assert.equal(target.length, 0);

    // A skip segment outside the auto-skip set still gets its prompt.
    const nonAuto: unknown[] = [];
    appendSponsorBlockTimelyActions(nonAuto, [
      { UUID: 'b1', category: 'preview', actionType: 'skip', segment: [5, 12] },
    ]);
    assert.equal(nonAuto.length, 1);
  });
});

describe('handleSponsorBlockSkipAction', () => {
  test('seeks only to finite times and never throws on malformed params', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    const prevKeyboardEvent = globals['KeyboardEvent'];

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

    t.after(() => {
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      if (prevKeyboardEvent === undefined) delete globals['KeyboardEvent'];
      else globals['KeyboardEvent'] = prevKeyboardEvent;
    });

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
