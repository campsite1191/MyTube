import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isValidSegment } from '../../mods/features/sponsorblock-segments.ts';

describe('isValidSegment', () => {
  test('[M2] accepts well-formed segments and rejects every malformed shape from the API', () => {
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', actionType: 'skip', segment: [1, 2] }), true);
    assert.equal(isValidSegment({ UUID: 'u', category: 'poi_highlight', segment: [5, 5] }), true);
    assert.equal(isValidSegment({ UUID: 'u', category: 'intro', segment: [0, 0] }), true);

    // Not records at all (the `segments` array and `results` entries are untyped JSON).
    assert.equal(isValidSegment(null), false);
    assert.equal(isValidSegment(undefined), false);
    assert.equal(isValidSegment('segment'), false);
    assert.equal(isValidSegment([0, 1]), false);

    // Identity fields must be strings; actionType, when present, must be a string.
    assert.equal(isValidSegment({ UUID: 7, category: 'sponsor', segment: [0, 1] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 42, segment: [0, 1] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', actionType: 9, segment: [0, 1] }), false);

    // The range must be a two-element array of numbers.
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: 'nope' }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [0, 1, 2] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: ['0', 1] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [0, '1'] }), false);

    // Numbers must be finite and the range non-negative with end >= start.
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [Number.NaN, 1] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [0, Number.POSITIVE_INFINITY] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [-1, 5] }), false);
    assert.equal(isValidSegment({ UUID: 'u', category: 'sponsor', segment: [10, 5] }), false);
  });
});
