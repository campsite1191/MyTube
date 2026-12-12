import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  AI_SLOP_BLOCKLIST_URL,
  AI_SLOP_WARNLIST_URL,
  applyAiSlopBadge,
  applyAiSlopBadgesToItems,
  extractChannelIdentity,
  getAiSlopSeverity,
  normalizeChannelHandle,
  normalizeChannelId,
  parseAiSlopList,
  refreshAiSlopList,
  resetAiSlopListsForTests,
} from '../../mods/features/ai-slop.ts';
import type { FeedItem } from '../../mods/types/innertube.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';
import { waitFor } from '../helpers/wait.ts';

const CHANNEL_ID = 'UCabcdefghijklmnopqrstuv';
const EMPTY_IDENTITY = { handles: [], channelIds: [] };

/** Replaces global fetch with `handler`, recording the requested URLs. */
function installMockFetch(handler: (url: string) => Response | Promise<Response>): {
  urls: string[];
  restore: () => void;
} {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    urls.push(String(input));
    return handler(String(input));
  }) as typeof globalThis.fetch;
  return {
    urls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function makeResponse(options: { status?: number; body?: string; unreadable?: boolean } = {}): Response {
  const status = options.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => {
      if (options.unreadable) throw new Error('body stream failed');
      return options.body ?? '';
    },
  } as unknown as Response;
}

/**
 * Seeds the in-memory lists through the real download path, which is the only
 * way in: nothing is persisted. Both lists are always set, so one test cannot
 * inherit another's lists.
 */
async function seedLists(blockText: string, warnText = ''): Promise<void> {
  const mockFetch = installMockFetch((url) =>
    makeResponse({ body: url === AI_SLOP_BLOCKLIST_URL ? blockText : warnText })
  );
  try {
    await refreshAiSlopList();
  } finally {
    mockFetch.restore();
  }
}

function makeTile(extra: Record<string, unknown> = {}): FeedItem {
  return {
    tileRenderer: {
      contentId: 'vid000000001',
      ...extra,
    },
  };
}

describe('list parsing', () => {
  test('normalizes handles case-insensitively and validates channel ids', () => {
    assert.equal(normalizeChannelHandle('  @SomeHandle '), 'somehandle');
    assert.equal(normalizeChannelHandle('@'), null);
    assert.equal(normalizeChannelHandle('   '), null);
    assert.equal(normalizeChannelHandle(42), null);

    assert.equal(normalizeChannelId(` ${CHANNEL_ID} `), CHANNEL_ID);
    assert.equal(normalizeChannelId('ucabcdefghijklmnopqrstuv'), null);
    assert.equal(normalizeChannelId('UCtooShort'), null);
    assert.equal(normalizeChannelId(null), null);
  });

  test('parses handles and UC ids, skipping comments, blanks and junk', () => {
    const parsed = parseAiSlopList(`! header\n\n@SomeHandle\n  @Other  \n${CHANNEL_ID}\nnot-a-channel\n@\n`);
    assert.deepEqual([...parsed].sort(), [`c:${CHANNEL_ID}`, 'h:other', 'h:somehandle']);
    assert.equal(parseAiSlopList(null).size, 0);
    assert.equal(parseAiSlopList(undefined).size, 0);
  });
});

describe('channel identity extraction', () => {
  test('reads handles and ids from channel links and browse endpoints', () => {
    const item = makeTile({
      menu: {
        menuRenderer: {
          items: [
            {
              navigationEndpoint: {
                browseEndpoint: { browseId: CHANNEL_ID, canonicalBaseUrl: '/@SomeHandle' },
              },
            },
          ],
        },
      },
    });
    assert.deepEqual(extractChannelIdentity(item), {
      handles: ['somehandle'],
      channelIds: [CHANNEL_ID],
    });
  });

  test('reads handles and ids from webCommandMetadata urls', () => {
    const handleUrl = makeTile({
      commandMetadata: { webCommandMetadata: { url: 'https://www.youtube.com/@UrlHandle' } },
    });
    assert.deepEqual(extractChannelIdentity(handleUrl).handles, ['urlhandle']);

    const channelUrl = makeTile({
      commandMetadata: { webCommandMetadata: { url: `/channel/${CHANNEL_ID}/videos` } },
    });
    assert.deepEqual(extractChannelIdentity(channelUrl).channelIds, [CHANNEL_ID]);
  });

  test('unwraps rich items and walks arrays', () => {
    const wrapped: FeedItem = {
      richItemRenderer: {
        content: makeTile({ items: [{ canonicalBaseUrl: '/@InArray' }] }),
      },
    };
    assert.deepEqual(extractChannelIdentity(wrapped).handles, ['inarray']);
  });

  test('ignores non-identity strings, non-objects, and non-media entries', () => {
    const noisy = makeTile({
      title: { simpleText: '/@notAChannel' },
      viewCount: 5,
      maybeNull: null,
      canonicalBaseUrl: '/user/legacyName',
    });
    assert.deepEqual(extractChannelIdentity(noisy), EMPTY_IDENTITY);

    assert.deepEqual(extractChannelIdentity(null), EMPTY_IDENTITY);
    assert.deepEqual(
      extractChannelIdentity({ shelfRenderer: { content: { canonicalBaseUrl: '/@shelfChild' } } }),
      EMPTY_IDENTITY
    );
  });

  test('never reads getter-backed or noise subtrees', () => {
    let getterReads = 0;
    const tile = makeTile({
      thumbnail: { url: '/@thumbnailNoise' },
      trackingParams: 'tracking',
    });
    Object.defineProperty(tile.tileRenderer as Record<string, unknown>, 'badges', {
      enumerable: true,
      get() {
        getterReads++;
        return [{ metadataBadgeRenderer: { label: 'HD' } }];
      },
    });

    assert.deepEqual(extractChannelIdentity(tile), EMPTY_IDENTITY);
    assert.equal(getterReads, 0);
  });

  test('stops walking past the depth cap', () => {
    let deep: Record<string, unknown> = { canonicalBaseUrl: '/@deep' };
    for (let index = 0; index < 16; index++) {
      deep = { nested: deep };
    }
    assert.deepEqual(extractChannelIdentity(makeTile({ deep })), EMPTY_IDENTITY);
  });
});

describe('severity matching', () => {
  test('blocklist wins over warnlist; handles and channel ids both match', async () => {
    await seedLists(`@Blocked\n${CHANNEL_ID}\n@Both`, '@Warned\n@Both');

    assert.equal(getAiSlopSeverity({ handles: ['blocked'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [CHANNEL_ID] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['warned'], channelIds: [] }), 'warn');
    assert.equal(getAiSlopSeverity({ handles: ['both'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['unknown'], channelIds: [] }), null);
    assert.equal(getAiSlopSeverity(EMPTY_IDENTITY), null);
  });

  test('matches a tile that carries only the channel id through the pair learned elsewhere', async () => {
    await seedLists('@LearnedHandle\n', '@WarnLearned\n');

    const channelId = (name: string): string => `UC${name.padEnd(22, '0')}`;
    const blockId = channelId('learnedchannel');
    const pair = {
      menu: {
        menuRenderer: {
          items: [
            { navigationEndpoint: { browseEndpoint: { browseId: blockId, canonicalBaseUrl: '/@LearnedHandle' } } },
          ],
        },
      },
    };
    // The watch page's related shelf carries both; the same pair twice is recorded once.
    extractChannelIdentity(makeTile(pair));
    extractChannelIdentity(makeTile(pair));

    // A home tile carries only the id, and the learned pair matches it.
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [blockId] }), 'block');

    extractChannelIdentity(
      makeTile({ browseEndpoint: { browseId: channelId('warnlearned'), canonicalBaseUrl: '/@WarnLearned' } })
    );
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [channelId('warnlearned')] }), 'warn');

    // A learned pair whose handle is on neither list stays unlisted.
    extractChannelIdentity(
      makeTile({ browseEndpoint: { browseId: channelId('unlistedchannel'), canonicalBaseUrl: '/@UnlistedHandle' } })
    );
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [channelId('unlistedchannel')] }), null);

    // An id without a handle teaches nothing, and an unknown id still matches nothing.
    extractChannelIdentity(makeTile({ browseEndpoint: { browseId: channelId('idonlychannel') } }));
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [channelId('idonlychannel')] }), null);
  });

  test('learns channel id/handle pairs from channel lockups for later UC-only video tiles', async () => {
    await seedLists('@Blocked');
    const learnId = `UC${'channelpartner'.padEnd(22, '0')}`;

    // A channel lockup is a direct media card, so its identity is collected
    // (and the pair is learned for later UC-only tiles); it is never itself
    // badged here because it carries no thumbnail slot.
    const channelLockup = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_CHANNEL',
        contentId: learnId,
        rendererContext: {
          commandContext: {
            onTap: { innertubeCommand: { browseEndpoint: { browseId: learnId, canonicalBaseUrl: '/@Blocked' } } },
          },
        },
      },
    } as unknown as FeedItem;
    assert.deepEqual(extractChannelIdentity(channelLockup), { handles: ['blocked'], channelIds: [learnId] });
    assert.equal(applyAiSlopBadge(channelLockup), null);

    // A later video lockup carrying only the channel id now matches.
    const overlays: Array<Record<string, unknown>> = [];
    const videoLockup: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'vid000000006',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: learnId } } } },
        },
      },
    };
    assert.equal(applyAiSlopBadge(videoLockup), 'block');
    assert.equal(overlays.length, 1);
  });

  test('pairs channel lockup browse id with its @handle text run for later UC-only tiles', async () => {
    await seedLists('@Blocked');
    const pairId = `UC${'textpairchannel'.padEnd(22, '0')}`;

    // TV channel lockups put the browse id in the tap endpoint and the
    // "@handle" in a separate metadata text run — no shared node.
    const channelLockup = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_CHANNEL',
        contentId: pairId,
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: '@Blocked' } }] }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: pairId } } } },
        },
      },
    } as unknown as FeedItem;
    extractChannelIdentity(channelLockup);
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [pairId] }), 'block');

    // A SHORT lockup with the same shapes must NOT teach the pair (gate).
    const shortId = `UC${'shortpairchannel'.padEnd(22, '0')}`;
    const shortLockup = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
        contentId: 'vid000000007',
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: '@Blocked' } }] }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: shortId } } } },
        },
      },
    } as unknown as FeedItem;
    extractChannelIdentity(shortLockup);
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [shortId] }), null);
  });

  test('batch learning badges UC-only tiles that precede their channel lockup', async () => {
    await seedLists('@Blocked');
    const pairId = `UC${'reversepairchan'.padEnd(22, '0')}`;
    const overlays: Array<Record<string, unknown>> = [];
    const videoTile: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'vid000000008',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: pairId } } } },
        },
      },
    };
    const channelLockup = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_CHANNEL',
        contentId: pairId,
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: '@Blocked' } }] }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: pairId } } } },
        },
      },
    } as unknown as FeedItem;

    // Video tile first: the two-pass batch learner must still badge it.
    applyAiSlopBadgesToItems([videoTile, channelLockup]);
    assert.equal(overlays.length, 1);
    assert.deepEqual(overlays[0], {
      thumbnailBottomOverlayViewModel: {
        badges: [{ thumbnailBadgeViewModel: { text: 'AI', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } }],
      },
    });
  });

  test('a throwing getter on one item does not abort badging the rest of the batch', async () => {
    await seedLists(CHANNEL_ID);
    const overlays: Array<Record<string, unknown>> = [];
    const good: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000099',
        contentImage: { thumbnailViewModel: { overlays } },
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [{ metadataParts: [{ text: { content: 'channel' } }] }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;

    const poison = {
      lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_CHANNEL', contentId: 'poisonchan' },
    } as unknown as FeedItem;
    Object.defineProperty(poison, 'poison', {
      enumerable: true,
      get() {
        throw new Error('poison');
      },
    });

    assert.doesNotThrow(() => applyAiSlopBadgesToItems([poison, good]));
    assert.equal(overlays.length, 1);
  });

  test('badges lockups with the bottom-overlay pill only, leaving metadata untouched', async () => {
    const overlays: Array<Record<string, unknown>> = [];
    const parts: Array<Record<string, unknown>> = [{ text: { content: 'channel' } }];
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000012',
        contentImage: { thumbnailViewModel: { overlays } },
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [null, { metadataParts: 'not-an-array' }, { metadataParts: parts }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    await seedLists(CHANNEL_ID);
    assert.equal(applyAiSlopBadge(lockup), 'block');
    assert.equal(overlays.length, 1);
    // The pill is the only badge (verified on TV, r117); metadata text
    // parts are left exactly as delivered.
    assert.deepEqual(parts, [{ text: { content: 'channel' } }]);

    // No usable metadata rows: overlay badge alone still badges.
    const overlays2: Array<Record<string, unknown>> = [];
    const bareLockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000013',
        contentImage: { thumbnailViewModel: { overlays: overlays2 } },
        metadata: {
          lockupMetadataViewModel: {
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [null, { metadataParts: 'not-an-array' }],
              },
            },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(bareLockup), 'block');
    assert.equal(overlays2.length, 1);
  });

  test('inserts the pill badge first in an existing bottom overlay, ahead of duration', async () => {
    await seedLists(CHANNEL_ID);
    const duration = {
      thumbnailBadgeViewModel: { text: '8:00:00', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' },
    };
    const badges: unknown[] = [duration];
    const overlays: unknown[] = [null, 'not-a-record', { thumbnailBottomOverlayViewModel: { badges } }];
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000014',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(lockup), 'block');
    assert.deepEqual(badges, [
      { thumbnailBadgeViewModel: { text: 'AI', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } },
      duration,
    ]);

    // Bottom overlay without a badges array: one is created with the pill.
    const noBadges: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000015',
        contentImage: {
          thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: {} }] },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(noBadges), 'block');
    const createdOverlays = (
      noBadges as { lockupViewModel: { contentImage: { thumbnailViewModel: { overlays: unknown[] } } } }
    ).lockupViewModel.contentImage.thumbnailViewModel.overlays;
    assert.deepEqual(createdOverlays, [
      {
        thumbnailBottomOverlayViewModel: {
          badges: [{ thumbnailBadgeViewModel: { text: 'AI', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } }],
        },
      },
    ]);

    // Non-array badges: no usable pill slot, so the lockup stays unbadged
    // and its metadata is not modified either.
    const parts: Array<Record<string, unknown>> = [{ text: { content: 'channel' } }];
    const badBadges: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000016',
        contentImage: {
          thumbnailViewModel: {
            overlays: [{ thumbnailBottomOverlayViewModel: { badges: 'not-an-array' } }],
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: parts }] } },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(badBadges), null);
    assert.deepEqual(parts, [{ text: { content: 'channel' } }]);
  });

  test('bounds the learned channel-handle map by clearing it at the cap', async () => {
    await seedLists('@Cap0000\n', '');
    // Fixed-width indexes: zero-padding variable-length names would collide
    // (cap1/cap10/cap100 pad to the same channel id).
    const channelId = (index: number): string => `UC${`cap${String(index).padStart(4, '0')}`.padEnd(22, '0')}`;
    const learn = (index: number): void => {
      extractChannelIdentity(
        makeTile({
          browseEndpoint: { browseId: channelId(index), canonicalBaseUrl: `/@Cap${String(index).padStart(4, '0')}` },
        })
      );
    };
    learn(0);
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [channelId(0)] }), 'block');
    // The 1025th distinct pair crosses the 1024 cap and clears the cache, so
    // the first learned pair no longer resolves.
    for (let index = 1; index <= 1024; index++) learn(index);
    assert.equal(getAiSlopSeverity({ handles: [], channelIds: [channelId(0)] }), null);
  });
});

describe('refresh', () => {
  test('downloads both lists at every start and swaps them in', async (t) => {
    const mockFetch = installMockFetch((url) =>
      url === AI_SLOP_BLOCKLIST_URL ? makeResponse({ body: '@newBlock\n' }) : makeResponse({ body: '@newWarn\n' })
    );
    t.after(mockFetch.restore);

    await refreshAiSlopList();

    assert.deepEqual(mockFetch.urls, [AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL]);
    assert.equal(getAiSlopSeverity({ handles: ['newblock'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['newwarn'], channelIds: [] }), 'warn');
  });

  test('a list that changes between starts replaces the one in memory', async () => {
    await seedLists('@old', '@oldWarn');
    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), 'block');

    await seedLists('@newer', '@newerWarn');
    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), null);
    assert.equal(getAiSlopSeverity({ handles: ['newer'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['oldwarn'], channelIds: [] }), null);
    assert.equal(getAiSlopSeverity({ handles: ['newerwarn'], channelIds: [] }), 'warn');
  });

  test('a failed download keeps the list already in memory', async (t) => {
    await seedLists('@old', '@oldWarn');
    const mockFetch = installMockFetch((url) => {
      if (url === AI_SLOP_BLOCKLIST_URL) return makeResponse({ body: '@fresh' });
      throw new Error('offline');
    });
    t.after(mockFetch.restore);

    await refreshAiSlopList();

    assert.equal(getAiSlopSeverity({ handles: ['fresh'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), null);
    // The warnlist never answered, so the one in memory still applies.
    assert.equal(getAiSlopSeverity({ handles: ['oldwarn'], channelIds: [] }), 'warn');
  });

  test('both failed downloads leave the lists untouched', async (t) => {
    await seedLists('@old', '@oldWarn');
    const mockFetch = installMockFetch(() => {
      throw new Error('offline');
    });
    t.after(mockFetch.restore);

    await refreshAiSlopList();

    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['oldwarn'], channelIds: [] }), 'warn');
  });

  test('an HTTP error or an unreadable body keeps the list already in memory', async (t) => {
    await seedLists('@old', '@oldWarn');

    const failing = installMockFetch((url) =>
      url === AI_SLOP_BLOCKLIST_URL ? makeResponse({ status: 500 }) : makeResponse({ unreadable: true })
    );
    t.after(failing.restore);
    await refreshAiSlopList();

    assert.equal(getAiSlopSeverity({ handles: ['old'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['oldwarn'], channelIds: [] }), 'warn');
  });

  test('fetches lists sequentially and never retries on navigation', { timeout: 10_000 }, async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'location']);
    resetAiSlopListsForTests();

    const location = { hash: '#/', search: '' };
    const windowListeners = new Map<string, Set<() => void>>();
    globals['location'] = location;
    globals['window'] = {
      location,
      history: {},
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    const fireNavigation = (): void => {
      for (const cb of windowListeners.get('hashchange') ?? []) cb();
    };

    // Sequential: the warnlist is not requested until the blocklist settles.
    let resolveBlock: (response: Response) => void = () => {};
    const blockPromise = new Promise<Response>((resolve) => {
      resolveBlock = resolve;
    });
    const deferred = installMockFetch((url) =>
      url === AI_SLOP_BLOCKLIST_URL ? blockPromise : makeResponse({ body: '@seqwarn\n' })
    );
    t.after(deferred.restore);

    const pending = refreshAiSlopList();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(deferred.urls, [AI_SLOP_BLOCKLIST_URL]);

    resolveBlock(makeResponse({ body: '@seqblock\n' }));
    await pending;
    assert.deepEqual(deferred.urls, [AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL]);
    assert.equal(getAiSlopSeverity({ handles: ['seqblock'], channelIds: [] }), 'block');
    assert.equal(getAiSlopSeverity({ handles: ['seqwarn'], channelIds: [] }), 'warn');
    deferred.restore();

    // No retry by design: a failed refresh stays failed; navigations fetch nothing.
    resetAiSlopListsForTests();
    const failing = installMockFetch(() => {
      throw new Error('offline');
    });
    t.after(failing.restore);
    await refreshAiSlopList();
    assert.deepEqual(failing.urls, [AI_SLOP_BLOCKLIST_URL, AI_SLOP_WARNLIST_URL]);
    fireNavigation();
    await new Promise((r) => setTimeout(r, 10));
    fireNavigation();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(failing.urls.length, 2);
    assert.equal(getAiSlopSeverity({ handles: ['seqblock'], channelIds: [] }), null);
  });

  test('does nothing without fetch', async (t) => {
    await seedLists('@kept');
    const globals = globalThis as Record<string, unknown>;
    const originalFetch = globals['fetch'];
    globals['fetch'] = undefined;
    t.after(() => {
      globals['fetch'] = originalFetch;
    });

    await refreshAiSlopList();

    assert.equal(getAiSlopSeverity({ handles: ['kept'], channelIds: [] }), 'block');
  });
});

describe('badge injection', () => {
  test('adds a thumbnail-overlay badge to a listed tile and is idempotent', async () => {
    await seedLists('@Blocked');
    const overlays: Array<Record<string, unknown>> = [];
    const lineItems: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: overlays } },
      metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: lineItems } }] } },
      menu: { menuRenderer: { items: [{ browseEndpoint: { canonicalBaseUrl: '/@Blocked' } }] } },
    });

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.equal(overlays.length, 1);
    assert.deepEqual(overlays[0], {
      thumbnailOverlayBadgeRenderer: {
        badge: { metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_SIMPLE', label: 'AI' } },
      },
    });
    // Tiles also get the metadata-line badge: the legacy overlay shape is
    // unproven on Kabuki TV tiles, so the guaranteed-visible text badge is
    // placed first regardless of overlay outcome.
    assert.deepEqual(lineItems[0], {
      lineItemRenderer: { text: { simpleText: 'AI' } },
    });

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.equal(overlays.length, 1);
  });

  test('uses the warn label for warnlisted channels', async () => {
    await seedLists('', '@Warned');
    const overlays: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: overlays } },
      browseEndpoint: { canonicalBaseUrl: '/@Warned' },
    });

    assert.equal(applyAiSlopBadge(tile), 'warn');
    assert.match(JSON.stringify(overlays[0]), /"label":"AI\?"/);
  });

  test('falls back to a metadata-line badge and covers missing structures', async () => {
    await seedLists('@Blocked');
    const lineItems: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      metadata: {
        tileMetadataRenderer: {
          lines: [{}, { lineRenderer: { items: lineItems } }],
        },
      },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });

    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.deepEqual(lineItems[0], {
      lineItemRenderer: { text: { simpleText: 'AI' } },
    });

    // Listed tile with neither overlays nor a badgeable line: nothing to inject.
    assert.equal(
      applyAiSlopBadge(
        makeTile({
          metadata: { tileMetadataRenderer: { lines: [] } },
          browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
        })
      ),
      null
    );
    assert.equal(applyAiSlopBadge(makeTile({ browseEndpoint: { canonicalBaseUrl: '/@Blocked' } })), null);
  });

  test('warnlisted lockup gets the AI? pill', async () => {
    await seedLists('', CHANNEL_ID);
    const overlays: Array<Record<string, unknown>> = [];
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000017',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(lockup), 'warn');
    assert.deepEqual(overlays[0], {
      thumbnailBottomOverlayViewModel: {
        badges: [{ thumbnailBadgeViewModel: { text: 'AI?', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } }],
      },
    });
  });

  test('badges a listed lockup overlay and skips lockups without a thumbnail', async () => {
    await seedLists(CHANNEL_ID);
    const overlays: Array<Record<string, unknown>> = [];
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000002',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    };

    assert.equal(applyAiSlopBadge(lockup), 'block');
    assert.deepEqual(overlays[0], {
      thumbnailBottomOverlayViewModel: {
        badges: [{ thumbnailBadgeViewModel: { text: 'AI', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } }],
      },
    });

    const bareLockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000003',
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    };
    assert.equal(applyAiSlopBadge(bareLockup), null);
  });

  test('creates the overlay array on tiles and lockups that carry none', async () => {
    await seedLists('@Blocked');
    const tile = makeTile({
      header: { tileHeaderRenderer: {} },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    assert.equal(applyAiSlopBadge(tile), 'block');
    const tileHeader = (tile.tileRenderer as Record<string, unknown>)['header'] as Record<string, unknown>;
    const tileHeaderRenderer = tileHeader['tileHeaderRenderer'] as Record<string, unknown>;
    assert.deepEqual(tileHeaderRenderer['thumbnailOverlays'], [
      {
        thumbnailOverlayBadgeRenderer: {
          badge: { metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_SIMPLE', label: 'AI' } },
        },
      },
    ]);

    await seedLists(CHANNEL_ID);
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000004',
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: 'https://i.ytimg.com/vi/x/hq.jpg', width: 480, height: 360 }] },
          },
        },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    };
    assert.equal(applyAiSlopBadge(lockup), 'block');
    const lockupRecord = lockup['lockupViewModel'] as Record<string, unknown>;
    const contentImage = lockupRecord['contentImage'] as Record<string, unknown>;
    const thumbnailViewModel = contentImage['thumbnailViewModel'] as Record<string, unknown>;
    assert.deepEqual(thumbnailViewModel['overlays'], [
      {
        thumbnailBottomOverlayViewModel: {
          badges: [{ thumbnailBadgeViewModel: { text: 'AI', badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT' } }],
        },
      },
    ]);
  });

  test('leaves present-but-non-array overlay slots untouched', async () => {
    await seedLists('@Blocked');
    const lineItems: Array<Record<string, unknown>> = [];
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: { unexpected: 'shape' } } },
      metadata: { tileMetadataRenderer: { lines: [{ lineRenderer: { items: lineItems } }] } },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    // The overlay slot is not ours to overwrite, so the tile falls back to
    // the metadata-line badge and the foreign value survives intact.
    assert.equal(applyAiSlopBadge(tile), 'block');
    assert.deepEqual(lineItems[0], {
      lineItemRenderer: { text: { simpleText: 'AI' } },
    });
    const tileHeader = (tile.tileRenderer as Record<string, unknown>)['header'] as Record<string, unknown>;
    assert.deepEqual(tileHeader['tileHeaderRenderer'], { thumbnailOverlays: { unexpected: 'shape' } });

    await seedLists(CHANNEL_ID);
    const lockup: FeedItem = {
      lockupViewModel: {
        contentId: 'vid000000005',
        contentImage: { thumbnailViewModel: { overlays: 'not-an-array' } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(lockup), null);
  });

  test('ignores unlisted channels, unbadgeable shorts lockups, and non-items', async () => {
    await seedLists('@Blocked');

    assert.equal(applyAiSlopBadge(makeTile({ browseEndpoint: { canonicalBaseUrl: '/@Someone' } })), null);
    assert.equal(applyAiSlopBadge(null), null);
    assert.equal(applyAiSlopBadge('not-an-item' as unknown as FeedItem), null);
    assert.equal(
      applyAiSlopBadge({
        shortsLockupViewModel: {
          overlayMetadata: {},
          onTap: { innertubeCommand: { browseEndpoint: { canonicalBaseUrl: '/@Blocked' } } },
        },
      }),
      null
    );
    // Unlisted shorts lockup: no lockupViewModel type and no severity.
    assert.equal(
      applyAiSlopBadge({
        shortsLockupViewModel: {
          overlayMetadata: {},
          onTap: { innertubeCommand: { browseEndpoint: { canonicalBaseUrl: '/@Someone' } } },
        },
      }),
      null
    );
    // Unlisted SHORT lockupViewModel tile: string type without CHANNEL.
    assert.equal(
      applyAiSlopBadge({
        lockupViewModel: {
          contentType: 'LOCKUP_CONTENT_TYPE_SHORT',
          contentId: 'vid000000009',
          rendererContext: {
            commandContext: {
              onTap: { innertubeCommand: { browseEndpoint: { canonicalBaseUrl: '/@Someone' } } },
            },
          },
        },
      } as unknown as FeedItem),
      null
    );
  });

  test('keeps the first severity when the list changes later', async () => {
    await seedLists('@Blocked');
    const tile = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    assert.equal(applyAiSlopBadge(tile), 'block');

    await seedLists('', '@Blocked');
    assert.equal(applyAiSlopBadge(tile), 'block');
  });

  test('batch entrypoint applies to every item and tolerates non-arrays', async () => {
    await seedLists('@Blocked');
    const marked = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Blocked' },
    });
    const unmarked = makeTile({
      header: { tileHeaderRenderer: { thumbnailOverlays: [] } },
      browseEndpoint: { canonicalBaseUrl: '/@Other' },
    });

    applyAiSlopBadgesToItems([marked, unmarked]);
    assert.equal(((marked.tileRenderer?.header?.tileHeaderRenderer?.thumbnailOverlays ?? []) as unknown[]).length, 1);
    assert.equal(((unmarked.tileRenderer?.header?.tileHeaderRenderer?.thumbnailOverlays ?? []) as unknown[]).length, 0);
    assert.doesNotThrow(() => applyAiSlopBadgesToItems('nope' as unknown as FeedItem[]));
  });

  test('badges with captured TV fixtures: real channel lockup teaches the pair, real browse lockups yield ids', async () => {
    // Fixtures captured from youtube.com/tv over CDP (see
    // tests/fixtures/README.md). These are the exact lockup shapes the TV
    // delivers — identity extraction and pair learning must work on them,
    // not just on hand-modeled fixtures.
    await seedLists('@AiDreamMaker');
    const root = path.resolve(import.meta.dirname, '..', '..');
    const readFixture = (name: string): FeedItem[] => {
      // Fixtures store bare lockupViewModel objects; wrap for the APIs.
      const raw = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', name), 'utf8')) as Array<
        Record<string, unknown>
      >;
      return raw.map((lv) => ({ lockupViewModel: lv }) as unknown as FeedItem);
    };
    const searchLockups = readFixture('tv-search-lockups.json');
    const browseLockups = readFixture('tv-browse-lockups.json');

    // Before the channel lockup is processed, a UC-only tile for fantasyAi
    // cannot match yet (handle-only blocklist, nothing learned).
    const earlyOverlays: Array<Record<string, unknown>> = [];
    const earlyTile: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'vid000000011',
        contentImage: { thumbnailViewModel: { overlays: earlyOverlays } },
        rendererContext: {
          commandContext: {
            onTap: {
              innertubeCommand: { browseEndpoint: { browseId: 'UC1DbwWLN227jLinflItAusg' } },
            },
          },
        },
      },
    };
    assert.equal(applyAiSlopBadge(earlyTile), null);
    assert.equal(earlyOverlays.length, 0);

    const channelLockup = searchLockups.find((l) => l.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_CHANNEL');
    assert.ok(channelLockup, 'search fixture contains the fantasyAi channel lockup');
    const channelIdentity = extractChannelIdentity(channelLockup);
    assert.ok(
      channelIdentity.channelIds.includes('UC1DbwWLN227jLinflItAusg'),
      'channel id extracted from real channel lockup'
    );

    // A UC-only video tile for that channel badges via the learned pair,
    // even when it precedes the channel lockup in the batch.
    const overlays: Array<Record<string, unknown>> = [];
    const videoTile: FeedItem = {
      lockupViewModel: {
        contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
        contentId: 'vid000000010',
        contentImage: { thumbnailViewModel: { overlays } },
        rendererContext: {
          commandContext: {
            onTap: {
              innertubeCommand: { browseEndpoint: { browseId: 'UC1DbwWLN227jLinflItAusg' } },
            },
          },
        },
      },
    };
    assert.ok(channelLockup);
    applyAiSlopBadgesToItems([videoTile, channelLockup]);
    assert.equal(overlays.length, 1);
    assert.match(JSON.stringify(overlays[0]), /"text":"AI"/);

    // Real browse lockups (SHORT/VIDEO/MUSIC mix) mostly carry extractable ids.
    const withIds = browseLockups.filter((l) => extractChannelIdentity(l).channelIds.length > 0);
    assert.ok(withIds.length >= 10, `expected >=10 browse lockups with ids, got ${withIds.length}`);

    // Real browse-surface tile: badge shapes pinned against the captured
    // header/metadata structures. Fixture tiles carry no channel identity
    // (video tiles navigate to watch; the channel is plain simpleText), so
    // a browseId is seeded into the clone — identity is not what this pins.
    const surface = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-browse-surface.json'), 'utf8')
    ) as {
      content: {
        sectionListRenderer: {
          contents: Array<{
            shelfRenderer: {
              content: { horizontalListRenderer: { items: Array<{ tileRenderer: Record<string, unknown> }> } };
            };
          }>;
        };
      };
    };
    const realTile =
      surface.content.sectionListRenderer.contents[0]?.shelfRenderer.content.horizontalListRenderer.items[0]
        ?.tileRenderer;
    assert.ok(realTile, 'fixture browse surface exposes a tileRenderer');
    const tileClone = JSON.parse(JSON.stringify(realTile)) as Record<string, unknown>;
    await seedLists(CHANNEL_ID);
    tileClone['onSelectCommand'] = {
      innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } },
    };
    assert.equal(applyAiSlopBadge({ tileRenderer: tileClone } as FeedItem), 'block');
    const tileMeta = tileClone['metadata'] as {
      tileMetadataRenderer: { lines: Array<{ lineRenderer: { items: Array<Record<string, unknown>> } }> };
    };
    assert.deepEqual(tileMeta.tileMetadataRenderer.lines[0]?.lineRenderer.items[0], {
      lineItemRenderer: { text: { simpleText: 'AI' } },
    });
    const tileOverlays = (
      tileClone['header'] as { tileHeaderRenderer: { thumbnailOverlays: Array<Record<string, unknown>> } }
    ).tileHeaderRenderer.thumbnailOverlays;
    assert.ok(tileOverlays.some((o) => 'thumbnailOverlayBadgeRenderer' in o));
  });
});

describe('identity fetch for identity-less tiles', () => {
  const fakeYtcfgWindow = (): Record<string, unknown> => ({
    ytcfg: {
      data_: {
        INNERTUBE_CONTEXT: { client: {} },
        INNERTUBE_CONTEXT_CLIENT_NAME: 'TVHTML5',
        INNERTUBE_CONTEXT_CLIENT_VERSION: '1.0',
        VISITOR_DATA: 'visitor-token',
      },
    },
  });

  const makeLockup = (contentId: string, overlays: Array<Record<string, unknown>>): FeedItem =>
    ({
      lockupViewModel: {
        contentId,
        contentImage: { thumbnailViewModel: { overlays } },
      },
    }) as unknown as FeedItem;

  const playerBody = (channelId: string): string => JSON.stringify({ videoDetails: { channelId, author: 'Someone' } });

  test('fetches channel identity once and badges later sightings by video and channel id', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    await seedLists(CHANNEL_ID);
    globals['window'] = fakeYtcfgWindow();
    let playerFetches = 0;
    globals['fetch'] = async (input: unknown) => {
      if (String(input).includes('/youtubei/v1/player')) {
        playerFetches++;
        return new Response(playerBody(CHANNEL_ID), { status: 200 });
      }
      return new Response('', { status: 200 });
    };

    // First sighting: no identity in payload, nothing cached yet.
    const overlays1: Array<Record<string, unknown>> = [];
    assert.equal(applyAiSlopBadge(makeLockup('vid00000001', overlays1)), null);
    assert.equal(overlays1.length, 0);

    // Once the fetch lands, a fresh object for the same video badges from cache.
    const overlays2: Array<Record<string, unknown>> = [];
    await waitFor(() => applyAiSlopBadge(makeLockup('vid00000001', overlays2)) === 'block', {
      message: 'video-id cache badge',
    });
    assert.equal(overlays2.length, 1);
    assert.equal(playerFetches, 1);

    // A different video carrying the channel id badges directly, no fetch.
    const overlays3: Array<Record<string, unknown>> = [];
    const byChannel = {
      lockupViewModel: {
        contentId: 'vid00000002',
        contentImage: { thumbnailViewModel: { overlays: overlays3 } },
        rendererContext: {
          commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: CHANNEL_ID } } } },
        },
      },
    } as unknown as FeedItem;
    assert.equal(applyAiSlopBadge(byChannel), 'block');
    assert.equal(playerFetches, 1);
  });

  test('badges by fetched identity against lists loaded after the fetch', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    // Blocklist loaded, warnlist empty: the channel is unlisted for now.
    await seedLists('@nevermatches');
    globals['window'] = fakeYtcfgWindow();
    let playerFetches = 0;
    globals['fetch'] = async (input: unknown) => {
      if (String(input).includes('/youtubei/v1/player')) {
        playerFetches++;
        return new Response(playerBody(CHANNEL_ID), { status: 200 });
      }
      return new Response('', { status: 200 });
    };

    const overlays1: Array<Record<string, unknown>> = [];
    assert.equal(applyAiSlopBadge(makeLockup('vid00000004', overlays1)), null);

    // Once the identity fetch lands, the (still unlisted) verdict is recomputed live.
    await waitFor(() => playerFetches >= 1, { message: 'identity fetch attempted' });
    await new Promise((r) => setTimeout(r, 20));

    // The warnlist arrives later (next startup refresh lands it mid-session):
    // the cached identity now badges warn without any refetch.
    await seedLists('@nevermatches', CHANNEL_ID);
    const overlays2: Array<Record<string, unknown>> = [];
    assert.equal(applyAiSlopBadge(makeLockup('vid00000004', overlays2)), 'warn');
    assert.equal(overlays2.length, 1);
    assert.equal(playerFetches, 1);
  });

  test('does not refetch unlisted videos and retries after transient failures', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    await seedLists('@nevermatches');
    globals['window'] = fakeYtcfgWindow();
    let playerFetches = 0;
    let phase = 0;
    globals['fetch'] = async (input: unknown) => {
      if (String(input).includes('/youtubei/v1/player')) {
        playerFetches++;
        if (phase === 0) throw new Error('network down');
        if (phase === 1) return new Response('server error', { status: 500 });
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response('', { status: 200 });
    };

    const tile = (): FeedItem => makeLockup('vid00000003', []);
    assert.equal(applyAiSlopBadge(tile()), null);
    await waitFor(() => playerFetches >= 1, { message: 'first identity fetch attempted' });
    await new Promise((r) => setTimeout(r, 20));
    // Phase 0 threw: not attempted, so the next sighting retries (phase 1: HTTP 500).
    phase = 1;
    assert.equal(applyAiSlopBadge(tile()), null);
    await waitFor(() => playerFetches >= 2, { message: 'identity fetch retried after throw' });
    await new Promise((r) => setTimeout(r, 20));
    // Phase 1 was not ok: still unattempted, next sighting retries (phase 2: ok, no identity).
    phase = 2;
    assert.equal(applyAiSlopBadge(tile()), null);
    await waitFor(() => playerFetches >= 3, { message: 'identity fetch retried after 500' });
    await new Promise((r) => setTimeout(r, 20));
    // A completed (unlisted) resolution is attempted: no fourth fetch.
    assert.equal(applyAiSlopBadge(tile()), null);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(playerFetches, 3);
  });

  test('does not fetch without ytcfg context or global fetch', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    await seedLists('@nevermatches');
    let playerFetches = 0;
    globals['fetch'] = async (input: unknown) => {
      if (String(input).includes('/youtubei/v1/player')) playerFetches++;
      return new Response('', { status: 200 });
    };
    // No window.ytcfg: readYtcfgContext yields null and nothing is queued.
    globals['window'] = {};
    assert.equal(applyAiSlopBadge(makeLockup('vid00000004', [])), null);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(playerFetches, 0);

    // ytcfg present but fetch removed: queueing is a no-op, never a throw.
    globals['window'] = fakeYtcfgWindow();
    globals['fetch'] = undefined;
    assert.doesNotThrow(() => applyAiSlopBadge(makeLockup('vid00000005', [])));
  });

  test('discards a fetch that settles after a reset', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    await seedLists(CHANNEL_ID);
    globals['window'] = fakeYtcfgWindow();
    let playerFetches = 0;
    const firstFetch: { resolve: ((response: Response) => void) | null } = { resolve: null };
    globals['fetch'] = async (input: unknown) => {
      if (String(input).includes('/youtubei/v1/player')) {
        playerFetches++;
        if (playerFetches === 1) {
          return new Promise<Response>((resolve) => {
            firstFetch.resolve = resolve;
          });
        }
        return new Response(playerBody(CHANNEL_ID), { status: 200 });
      }
      return new Response('', { status: 200 });
    };

    assert.equal(applyAiSlopBadge(makeLockup('vid00000006', [])), null);
    await waitFor(() => playerFetches >= 1, { message: 'first identity fetch started' });
    // Reseed (same UC list) bumps the generation: the stale fetch must not cache.
    resetAiSlopListsForTests();
    await seedLists(CHANNEL_ID);
    firstFetch.resolve?.(new Response(playerBody(CHANNEL_ID), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));

    const overlays: Array<Record<string, unknown>> = [];
    assert.equal(applyAiSlopBadge(makeLockup('vid00000006', overlays)), null);
    await waitFor(() => applyAiSlopBadge(makeLockup('vid00000006', [])) === 'block', {
      message: 'post-reset refetch badges',
    });
    assert.equal(playerFetches, 2);
  });

  test('bounds fetched-identity caches and refetches after eviction', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'fetch'], () => resetAiSlopListsForTests());
    await seedLists('@nevermatches');
    globals['window'] = fakeYtcfgWindow();
    let playerFetches = 0;
    globals['fetch'] = async (input: unknown, init?: { body?: string }) => {
      if (String(input).includes('/youtubei/v1/player')) {
        playerFetches++;
        const body = JSON.parse(init?.body ?? '{}') as { videoId?: string };
        const suffix = String(body.videoId ?? '')
          .slice(1)
          .padStart(22, 'z');
        return new Response(playerBody(`UC${suffix.slice(0, 22)}`), { status: 200 });
      }
      return new Response('', { status: 200 });
    };

    const videoId = (i: number): string => `v${String(i).padStart(10, '0')}`;
    for (let i = 0; i < 1030; i++) {
      applyAiSlopBadge(makeLockup(videoId(i), []));
    }
    await waitFor(() => playerFetches >= 1030, { timeoutMs: 30000, message: 'all identity fetches settles' });
    // The cap cleared early entries: the first video is fetched again, not skipped.
    const before = playerFetches;
    assert.equal(applyAiSlopBadge(makeLockup(videoId(0), [])), null);
    await waitFor(() => playerFetches > before, { timeoutMs: 10000, message: 'evicted video refetched' });
  });
});
