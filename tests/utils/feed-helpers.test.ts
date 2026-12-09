import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FeedItem, TileRenderer } from '../../mods/types/innertube.ts';
import {
  buildLongPressPayload,
  classifyFeedItem,
  compactInPlace,
  formatCompactCount,
  isDirectMediaCard,
  unwrapFeedItem,
} from '../../mods/utils/feed-helpers.ts';

describe('unwrapFeedItem', () => {
  test('unwraps richItemRenderer.content and handles plain or invalid items', () => {
    const inner: FeedItem = { tileRenderer: { contentId: 'v1' } };
    assert.equal(unwrapFeedItem({ richItemRenderer: { content: inner } }), inner);
    assert.equal(unwrapFeedItem(inner), inner);
    assert.equal(unwrapFeedItem(null), null);
    assert.equal(unwrapFeedItem('invalid' as unknown as FeedItem), null);
  });
});

describe('isDirectMediaCard', () => {
  test('accepts media cards and rejects shelves, headers, and empty records', () => {
    assert.equal(isDirectMediaCard({ tileRenderer: {} }), true);
    assert.equal(isDirectMediaCard({ lockupViewModel: {} }), true);
    assert.equal(isDirectMediaCard({ shortsLockupViewModel: {} }), true);

    assert.equal(isDirectMediaCard({}), false);
    assert.equal(isDirectMediaCard({ tileRenderer: {}, shelfRenderer: {} }), false);
    assert.equal(isDirectMediaCard({ lockupViewModel: {}, itemSectionRenderer: {} }), false);
    assert.equal(isDirectMediaCard({ tileRenderer: {}, gridRenderer: {} }), false);
    assert.equal(isDirectMediaCard({ tileRenderer: {}, sectionHeaderViewModel: {} }), false);
  });
});

describe('compactInPlace', () => {
  test('restores the list when the predicate throws', (t) => {
    const originalError = console.error;
    t.after(() => {
      console.error = originalError;
    });
    console.error = () => {};

    const items = ['keep', 'throw', 'keep-2'];
    assert.equal(
      compactInPlace(items, (item) => {
        if (item === 'throw') throw new Error('boom');
        return item.startsWith('remove');
      }),
      items
    );
    assert.deepEqual(items, ['keep', 'throw', 'keep-2']);
  });

  test('removes matching entries in place and preserves survivor order', () => {
    const items = ['keep', 'remove', 'keep-2', 'remove-2'];
    assert.equal(
      compactInPlace(items, (item) => item.startsWith('remove')),
      items
    );
    assert.deepEqual(items, ['keep', 'keep-2']);
  });

  test('handles invalid, empty, all-kept, and all-removed inputs', () => {
    assert.equal(
      compactInPlace(null as unknown as string[], () => false),
      null
    );
    assert.equal(
      compactInPlace('not an array' as unknown as string[], () => false),
      'not an array'
    );
    assert.deepEqual(
      compactInPlace([], () => true),
      []
    );
    assert.deepEqual(
      compactInPlace([1, 2], () => false),
      [1, 2]
    );
    assert.deepEqual(
      compactInPlace([1, 2], () => true),
      []
    );
  });
});

describe('buildLongPressPayload', () => {
  test('builds a minimal tile payload readable by GO_TO_CHANNEL', () => {
    const tile: TileRenderer = {
      contentId: 'tile-id',
      unused: Array.from({ length: 100 }, (_, index) => index),
    };
    const item: FeedItem = { tileRenderer: tile };
    const payload = buildLongPressPayload(item, 'tile-id', { videoId: 'tile-id', params: 'P1' });

    assert.equal(payload.tileRenderer?.contentId, 'tile-id');
    assert.equal(payload.tileRenderer?.onSelectCommand?.watchEndpoint?.params, 'P1');
    assert.equal(payload.tileRenderer?.['unused'], undefined);
  });

  test('builds a minimal lockup payload readable by GO_TO_CHANNEL', () => {
    const payload = buildLongPressPayload({ lockupViewModel: { contentId: 'lockup-id' } }, 'lockup-id', {
      params: 'P2',
    });
    assert.equal(payload.lockupViewModel?.contentId, 'lockup-id');
    assert.equal(
      payload.lockupViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.params,
      'P2'
    );
  });

  test('stays acyclic even when the renderer references the command', () => {
    const tile: TileRenderer = { contentId: 'x' };
    const item: FeedItem = { tileRenderer: tile };
    const payload = buildLongPressPayload(item, 'x', { params: 'P' });
    tile.onLongPressCommand = { item: payload };
    assert.doesNotThrow(() => JSON.stringify(tile));
  });
});

describe('formatCompactCount', () => {
  test('formats values at unit boundaries and rounds small counts', () => {
    const cases: Array<[number, string]> = [
      [0, '0'],
      [999, '999'],
      [12.6, '13'],
      [1000, '1K'],
      [1200, '1.2K'],
      [10000, '10K'],
      [1500000, '1.5M'],
      [10000000, '10M'],
      [1234567890, '1.2B'],
      [10000000000, '10B'],
    ];
    for (const [value, expected] of cases) {
      assert.equal(formatCompactCount(value), expected);
    }
  });

  test('accepts numeric strings and rejects invalid, blank, non-primitive, or negative values', () => {
    assert.equal(formatCompactCount('12'), '12');
    for (const value of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      'not a count',
      '',
      '   ',
      null,
      undefined,
      false,
      [],
    ]) {
      assert.equal(formatCompactCount(value), '');
    }
  });
});

describe('classifyFeedItem', () => {
  test('reports which renderer an item carries, unwrapping richItemRenderer first', () => {
    const tile: FeedItem = { tileRenderer: { contentId: 'tile1' } };
    const lockup: FeedItem = { lockupViewModel: { contentId: 'lockup1' } };
    const shorts: FeedItem = { shortsLockupViewModel: { contentId: 'short1' } };

    const tileShape = classifyFeedItem(tile);
    assert.equal(tileShape.kind, 'tile');
    assert.equal(tileShape.kind === 'tile' ? tileShape.renderer.contentId : null, 'tile1');

    const lockupShape = classifyFeedItem(lockup);
    assert.equal(lockupShape.kind, 'lockup');
    assert.equal(lockupShape.kind === 'lockup' ? lockupShape.renderer.contentId : null, 'lockup1');

    assert.equal(classifyFeedItem(shorts).kind, 'shortsLockup');
    assert.equal(classifyFeedItem({ richItemRenderer: { content: tile } }).kind, 'tile');
  });

  test('prefers tileRenderer, then lockupViewModel, matching the call sites it replaces', () => {
    // A payload carrying two renderers is ambiguous; the precedence is fixed
    // so every consumer agrees on which one it is looking at.
    assert.equal(classifyFeedItem({ tileRenderer: {}, lockupViewModel: {} }).kind, 'tile');
    assert.equal(classifyFeedItem({ lockupViewModel: {}, shortsLockupViewModel: {} }).kind, 'lockup');
  });

  test('reports other for containers, empty items, and non-records', () => {
    assert.equal(classifyFeedItem({}).kind, 'other');
    assert.equal(classifyFeedItem({ shelfRenderer: {} }).kind, 'other');
    assert.equal(classifyFeedItem(null).kind, 'other');
    assert.equal(classifyFeedItem(undefined).kind, 'other');
    // A shelf that also carries a tile is still a tile by renderer, which is
    // what the previous `if (item.tileRenderer)` call sites decided.
    assert.equal(classifyFeedItem({ shelfRenderer: {}, tileRenderer: {} }).kind, 'tile');
  });
});
