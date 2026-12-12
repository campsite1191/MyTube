import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { transformGuideResponse } from '../../mods/transforms/guide.ts';

describe('transformGuideResponse', () => {
  test('filters secondary guide sections, supports Shorts/icon fallbacks, and handles invalid payloads', () => {
    assert.equal(transformGuideResponse(null), null);
    assert.deepEqual(transformGuideResponse({ items: [] }), { items: [] });

    const payload = {
      items: [
        {
          guideSectionRenderer: {
            items: [
              null,
              { guideEntryRenderer: {} },
              { guideEntryRenderer: { icon: { iconType: 'TAB_SHORTS' } } },
              { guideEntryRenderer: { icon: { iconType: 'SHORTS' } } },
              { guideEntryRenderer: { icon: { iconType: 'SETTINGS' } } },
              { guideEntryRenderer: { icon: { iconType: 'UNKNOWN_ICON' } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics' } } } },
            ],
          },
        },
        null,
        {
          guideSectionRenderer: {
            items: [
              null,
              { guideEntryRenderer: { thumbnail: { thumbnails: [] }, icon: { iconType: 'SETTINGS' } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtrending' } } } },
            ],
          },
        },
        { unrelatedSection: {} },
        { guideSectionRenderer: { items: 'invalid' } },
      ],
    };

    const out = transformGuideResponse(payload) as {
      items: Array<{ guideSectionRenderer?: { items: unknown[]; originalItems?: unknown[] } }>;
    };

    assert.equal(out.items[0]?.guideSectionRenderer?.items.length, 2);
    assert.equal('originalItems' in (out.items[2]?.guideSectionRenderer ?? {}), false);
    assert.equal(out.items[2]?.guideSectionRenderer?.items.length, 1);
  });

  test('[M5] transformGuideResponse does not retain unfiltered originalItems references on guide sections', () => {
    const section = {
      items: [
        { guideEntryRenderer: { icon: { iconType: 'TAB_SHORTS' } } },
        { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics' } } } },
      ],
    };
    transformGuideResponse({
      items: [{ guideSectionRenderer: section }],
    });
    assert.equal('originalItems' in section, false);
  });

  test('keeps only Search, Home, Subscriptions, Library, News, Settings in exact order', () => {
    const payload = {
      items: [
        {
          guideSectionRenderer: {
            items: [
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics_music' } } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics_news' } } } },
              { guideEntryRenderer: { navigationEndpoint: { reelWatchEndpoint: {} } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FElibrary' } } } },
              { guideEntryRenderer: { navigationEndpoint: { applicationSettingsEndpoint: {} } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEsubscriptions' } } } },
              { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics' } } } },
              { guideEntryRenderer: { navigationEndpoint: { searchEndpoint: {} } } },
              {
                guideEntryRenderer: {
                  thumbnail: { thumbnails: [{ url: 'https://example.com/avatar.jpg' }] },
                  navigationEndpoint: { browseEndpoint: { browseId: 'UCchannel123' } },
                },
              },
            ],
          },
        },
      ],
    };

    const result = transformGuideResponse(payload) as typeof payload;
    const sectionItems = result.items[0]?.guideSectionRenderer.items ?? [];
    const ids = sectionItems.map((entry) => {
      const ep = entry.guideEntryRenderer?.navigationEndpoint as
        | {
            browseEndpoint?: { browseId?: string };
            searchEndpoint?: unknown;
            applicationSettingsEndpoint?: unknown;
          }
        | undefined;
      if (ep?.applicationSettingsEndpoint) return 'SETTINGS';
      return ep?.browseEndpoint?.browseId ?? (ep?.searchEndpoint ? 'search' : '');
    });

    assert.deepEqual(ids, ['search', 'FEtopics', 'FEsubscriptions', 'FElibrary', 'FEtopics_news', 'SETTINGS']);
  });
});

describe('transformGuideResponse captured fixture', () => {
  test('rebuilds a real captured guide payload (tv-guide.json)', () => {
    // Real /guide response captured from youtube.com/tv over CDP (guest
    // session; see tests/fixtures/README.md). Real shape notes the
    // hand-modeled payloads missed: Settings lives in the footer section
    // (not the first section), and Home carries browseId FEtopics.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixture = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-guide.json'), 'utf8')) as {
      items: Array<{ guideSectionRenderer: { items: Array<Record<string, unknown>> } }>;
      footer: { guideSectionRenderer: { items: Array<{ guideEntryRenderer: { icon?: { iconType?: string } } }> } };
    };
    const result = transformGuideResponse(JSON.parse(JSON.stringify(fixture))) as typeof fixture;
    const sectionItems = result.items[0]?.guideSectionRenderer.items ?? [];
    const ids = sectionItems.map((entry) => {
      const renderer = entry['guideEntryRenderer'] as
        | {
            navigationEndpoint?: {
              browseEndpoint?: { browseId?: string };
              searchEndpoint?: unknown;
              applicationSettingsEndpoint?: unknown;
              reelWatchEndpoint?: unknown;
            };
            icon?: { iconType?: string };
          }
        | undefined;
      const ep = renderer?.navigationEndpoint;
      if (ep?.applicationSettingsEndpoint || renderer?.icon?.iconType === 'SETTINGS') return 'SETTINGS';
      if (ep?.browseEndpoint?.browseId) return ep.browseEndpoint.browseId;
      if (ep?.searchEndpoint) return 'search';
      if (ep?.reelWatchEndpoint) return 'FEshorts';
      return renderer?.icon?.iconType ?? '';
    });
    assert.deepEqual(ids, ['search', 'FEtopics', 'FEsubscriptions', 'FElibrary', 'FEtopics_news']);
    // Footer (Settings) is outside r.items and survives untouched.
    assert.equal(result.footer.guideSectionRenderer.items[0]?.guideEntryRenderer?.icon?.iconType, 'SETTINGS');
  });
});

describe('transformGuideResponse guards', () => {
  test('keeps a first section without Settings and drops a secondary section the filter emptied', () => {
    const payload = {
      items: [
        {
          guideSectionRenderer: {
            items: [{ guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics' } } } }],
          },
        },
        {
          guideSectionRenderer: {
            items: [
              { guideEntryRenderer: { thumbnail: { thumbnails: [] }, icon: { iconType: 'SETTINGS' } } },
              { guideEntryRenderer: { icon: { iconType: 'UNKNOWN_ICON' } } },
            ],
          },
        },
        {
          guideSectionRenderer: {
            items: [{ guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FElibrary' } } } }],
          },
        },
      ],
    };

    const out = transformGuideResponse(payload) as {
      items: Array<{ guideSectionRenderer?: { items: unknown[] } }>;
    };

    // Nothing recognised in the first section: YouTube's own is kept as is.
    assert.equal(out.items[0]?.guideSectionRenderer?.items.length, 1);
    // The secondary section filtered to empty is dropped; the one with an
    // allowed entry stays.
    assert.equal(out.items.length, 2);
    assert.equal(out.items[1]?.guideSectionRenderer?.items.length, 1);
  });
});
