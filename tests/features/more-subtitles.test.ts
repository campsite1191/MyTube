import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ALLOWED_SUBTITLE_LANGUAGES,
  createAutoTranslateLanguageItem,
  filterAutoTranslateLanguages,
  patchAutoTranslateCommand,
} from '../../mods/features/more-subtitles.ts';

function readOptionCode(item: Record<string, unknown> | undefined): string | undefined {
  const renderer = item?.['compactLinkRenderer'] as Record<string, unknown> | undefined;
  const serviceEndpoint = renderer?.['serviceEndpoint'] as Record<string, unknown> | undefined;
  const executor = serviceEndpoint?.['commandExecutorCommand'] as
    | { commands?: Array<Record<string, unknown>> }
    | undefined;
  const selectCmd = executor?.commands?.find((command) => command['selectSubtitlesTrackCommand'] !== undefined)?.[
    'selectSubtitlesTrackCommand'
  ] as { translationLanguage?: { languageCode?: string } } | undefined;
  return selectCmd?.translationLanguage?.languageCode;
}

function createAutoTranslatePopup(items: Record<string, unknown>[]): Record<string, unknown> {
  return {
    openPopupAction: {
      uniqueId: 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE',
      popup: {
        overlaySectionRenderer: {
          overlay: {
            overlayTwoPanelRenderer: {
              actionPanel: {
                overlayPanelRenderer: {
                  content: {
                    overlayPanelItemListRenderer: {
                      items,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

describe('filterAutoTranslateLanguages', () => {
  test('filters auto-translate menu down to only English and Hindi, removing headers and other languages', () => {
    // A row whose commands carry no language command at all exercises the
    // scan-exhausted path in extractTranslationLanguage.
    const noLanguageRow = {
      compactLinkRenderer: {
        serviceEndpoint: {
          commandExecutorCommand: {
            commands: [{ openClientOverlayAction: { type: 'CLIENT_OVERLAY_TYPE_CAPTIONS_LANGUAGE' } }],
          },
        },
      },
    };
    const items: Record<string, unknown>[] = [
      { overlayMessageRenderer: { subtitle: { simpleText: 'Recommended languages' } } },
      noLanguageRow,
      createAutoTranslateLanguageItem('es', 'Spanish'),
      { overlayMessageRenderer: { subtitle: { simpleText: 'Other languages' } } },
      createAutoTranslateLanguageItem('fr', 'French'),
      createAutoTranslateLanguageItem('ja', 'Japanese'),
    ];

    assert.equal(filterAutoTranslateLanguages(items), true);
    assert.equal(items.length, 2);
    assert.equal(readOptionCode(items[0]), 'en');
    assert.equal(readOptionCode(items[1]), 'hi');
    assert.equal(filterAutoTranslateLanguages(items, ALLOWED_SUBTITLE_LANGUAGES), false);
  });

  test('reuses existing English/Hindi rows to preserve selected state while stripping all other languages', () => {
    const existingHindi = createAutoTranslateLanguageItem('hi', 'Hindi');
    (existingHindi['compactLinkRenderer'] as Record<string, unknown>)['secondaryIcon'] = {
      iconType: 'RADIO_BUTTON_CHECKED',
    };

    const items: Record<string, unknown>[] = [
      { overlayMessageRenderer: { subtitle: { simpleText: 'Recommended languages' } } },
      createAutoTranslateLanguageItem('de', 'German'),
      { overlayMessageRenderer: { subtitle: { simpleText: 'Other languages' } } },
      existingHindi,
      createAutoTranslateLanguageItem('zu', 'Zulu'),
    ];

    assert.equal(filterAutoTranslateLanguages(items), true);
    assert.equal(items.length, 2);
    assert.equal(readOptionCode(items[0]), 'en');
    assert.equal(items[1], existingHindi);
  });

  test('finds the language command even when it is not the first command in the row', () => {
    const existingHindi = createAutoTranslateLanguageItem('hi', 'Hindi');
    (existingHindi['compactLinkRenderer'] as Record<string, unknown>)['secondaryIcon'] = {
      iconType: 'RADIO_BUTTON_CHECKED',
    };
    // Simulate YouTube reordering the row's commands: language command last.
    const executor = (
      (existingHindi['compactLinkRenderer'] as Record<string, unknown>)['serviceEndpoint'] as Record<string, unknown>
    )['commandExecutorCommand'] as { commands: unknown[] };
    executor.commands = [executor.commands[1], executor.commands[2], executor.commands[0]];

    const items: Record<string, unknown>[] = [createAutoTranslateLanguageItem('de', 'German'), existingHindi];

    assert.equal(filterAutoTranslateLanguages(items), true);
    assert.equal(items.length, 2);
    assert.equal(readOptionCode(items[0]), 'en');
    assert.equal(items[1], existingHindi);
  });
});

describe('patchAutoTranslateCommand', () => {
  test('filters auto-translate overlay popups unconditionally to English and Hindi', () => {
    const items: Record<string, unknown>[] = [
      { overlayMessageRenderer: { subtitle: { simpleText: 'Recommended languages' } } },
      createAutoTranslateLanguageItem('es', 'Spanish'),
      createAutoTranslateLanguageItem('hi', 'Hindi'),
    ];
    const popupCommand = createAutoTranslatePopup(items);

    assert.equal(patchAutoTranslateCommand(popupCommand), true);
    assert.equal(items.length, 2);
    assert.equal(readOptionCode(items[0]), 'en');
    assert.equal(readOptionCode(items[1]), 'hi');

    // Aligns selectedIndex to the checked language item or clamps out-of-bounds indices
    const checkedHindi = createAutoTranslateLanguageItem('hi', 'Hindi');
    (checkedHindi['compactLinkRenderer'] as Record<string, unknown>)['secondaryIcon'] = {
      iconType: 'RADIO_BUTTON_CHECKED',
    };
    const indexedItems: Record<string, unknown>[] = [
      { overlayMessageRenderer: { subtitle: { simpleText: 'Recommended' } } },
      createAutoTranslateLanguageItem('es', 'Spanish'),
      createAutoTranslateLanguageItem('fr', 'French'),
      checkedHindi,
    ];
    const indexedPopup = createAutoTranslatePopup(indexedItems);
    const listRenderer = (
      indexedPopup['openPopupAction'] as {
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: { overlayPanelItemListRenderer: { items: unknown[]; selectedIndex?: number } };
                  };
                };
              };
            };
          };
        };
      }
    ).popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content
      .overlayPanelItemListRenderer;
    listRenderer.selectedIndex = 3;

    assert.equal(patchAutoTranslateCommand(indexedPopup), true);
    assert.equal(listRenderer.selectedIndex, 1);

    // Out-of-bounds selectedIndex with no checked item clamps to items.length - 1.
    const uncheckedPopup = createAutoTranslatePopup([
      createAutoTranslateLanguageItem('es', 'Spanish'),
      createAutoTranslateLanguageItem('hi', 'Hindi'),
    ]);
    const uncheckedList = (
      uncheckedPopup['openPopupAction'] as {
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: { overlayPanelItemListRenderer: { items: unknown[]; selectedIndex?: number } };
                  };
                };
              };
            };
          };
        };
      }
    ).popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content
      .overlayPanelItemListRenderer;
    uncheckedList.selectedIndex = 99;
    assert.equal(patchAutoTranslateCommand(uncheckedPopup), true);
    assert.equal(uncheckedList.selectedIndex, 1);

    const negIndexPopup = createAutoTranslatePopup([
      createAutoTranslateLanguageItem('es', 'Spanish'),
      createAutoTranslateLanguageItem('hi', 'Hindi'),
    ]);
    const negList = (
      negIndexPopup['openPopupAction'] as {
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: { overlayPanelItemListRenderer: { items: unknown[]; selectedIndex?: number } };
                  };
                };
              };
            };
          };
        };
      }
    ).popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content
      .overlayPanelItemListRenderer;
    negList.selectedIndex = -1;
    assert.equal(patchAutoTranslateCommand(negIndexPopup), true);
    assert.equal(negList.selectedIndex, 1);

    assert.equal(patchAutoTranslateCommand({ openPopupAction: { uniqueId: 'OTHER_POPUP' } }), false);
    assert.equal(patchAutoTranslateCommand(null), false);

    // Non-array items and partial translationLanguage descriptors (only code vs only name vs neither).
    assert.equal(
      patchAutoTranslateCommand({
        openPopupAction: {
          uniqueId: 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE',
          popup: {
            overlaySectionRenderer: {
              overlay: {
                overlayTwoPanelRenderer: {
                  actionPanel: { overlayPanelRenderer: { content: { overlayPanelItemListRenderer: {} } } },
                },
              },
            },
          },
        },
      }),
      false
    );

    const partialCode = {
      compactLinkRenderer: {
        serviceEndpoint: {
          commandExecutorCommand: {
            commands: [{ selectSubtitlesTrackCommand: { translationLanguage: { languageCode: 'en' } } }],
          },
        },
      },
    };
    const partialName = {
      compactLinkRenderer: {
        serviceEndpoint: {
          commandExecutorCommand: {
            commands: [{ selectSubtitlesTrackCommand: { translationLanguage: { languageName: 'Hindi' } } }],
          },
        },
      },
    };
    const nonStringLang = {
      compactLinkRenderer: {
        serviceEndpoint: {
          commandExecutorCommand: {
            commands: [
              { selectSubtitlesTrackCommand: { translationLanguage: { languageCode: 123, languageName: 456 } } },
            ],
          },
        },
      },
    };
    const partialList: Record<string, unknown>[] = [nonStringLang, partialCode, partialName];
    assert.equal(filterAutoTranslateLanguages(partialList), true);
    assert.deepEqual(partialList, [partialCode, partialName]);
  });
});
