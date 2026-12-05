/**
 * Trims YouTube TV's auto-translate captions menu down to the languages the user reads.
 *
 * The stock menu lists every auto-translate target language; this module rewrites the
 * menu items in the InnerTube payload to only English and Hindi, reusing the existing
 * rows when present so the currently-checked language keeps its checked state.
 */
import { readRecordPath } from '../utils/type-guards.ts';

interface SubtitleLanguageDescriptor {
  code: string;
  name: string;
}

/** The auto-translate languages kept in the menu (English + Hindi); the default for `filterAutoTranslateLanguages`. */
export const ALLOWED_SUBTITLE_LANGUAGES: readonly SubtitleLanguageDescriptor[] = [
  { code: 'en', name: 'English' },
  { code: 'hi', name: 'Hindi' },
];

function extractTranslationLanguage(
  item: unknown
): { languageCode?: string | undefined; languageName?: string | undefined } | null {
  const exec = readRecordPath(item, 'compactLinkRenderer', 'serviceEndpoint', 'commandExecutorCommand');
  const commands = exec?.['commands'];
  if (!Array.isArray(commands)) return null;

  // Scan every command: the language command is first today, but nothing
  // guarantees its position if YouTube reorders the row's commands.
  for (const command of commands) {
    const translationLanguage = readRecordPath(command, 'selectSubtitlesTrackCommand', 'translationLanguage');
    if (!translationLanguage) continue;

    return {
      languageCode:
        typeof translationLanguage['languageCode'] === 'string' ? translationLanguage['languageCode'] : undefined,
      languageName:
        typeof translationLanguage['languageName'] === 'string' ? translationLanguage['languageName'] : undefined,
    };
  }
  return null;
}

/**
 * Finds the existing menu row for a language (matched by code or display name), if any.
 * Reusing the row — instead of always building a fresh one — preserves its checked
 * (`RADIO_BUTTON_CHECKED`) state when that language is currently active.
 */
function findExistingLanguageItem(
  items: readonly Record<string, unknown>[],
  languageCode: string,
  languageName: string
): Record<string, unknown> | undefined {
  return items.find((item) => {
    const lang = extractTranslationLanguage(item);
    return Boolean(lang && (lang.languageCode === languageCode || lang.languageName === languageName));
  });
}

/**
 * Builds a fresh auto-translate menu row for `languageCode`/`languageName`, shaped exactly
 * like YouTube's own rows: select the translation track, reopen the captions-language
 * overlay, then pop the popup. Starts unchecked; the caller reuses an existing row when
 * one is available so the checked state survives.
 */
export function createAutoTranslateLanguageItem(languageCode: string, languageName: string): Record<string, unknown> {
  return {
    compactLinkRenderer: {
      title: { simpleText: languageName },
      serviceEndpoint: {
        commandExecutorCommand: {
          commands: [
            {
              selectSubtitlesTrackCommand: {
                translationLanguage: {
                  languageCode,
                  languageName,
                },
              },
            },
            {
              openClientOverlayAction: {
                type: 'CLIENT_OVERLAY_TYPE_CAPTIONS_LANGUAGE',
                updateAction: true,
              },
            },
            {
              signalAction: { signal: 'POPUP_BACK' },
            },
          ],
        },
      },
      secondaryIcon: { iconType: 'RADIO_BUTTON_UNCHECKED' },
    },
  };
}

/**
 * Replaces YouTube TV's auto-translate subtitle menu items with only the allowed
 * target languages (default: English & Hindi), reusing existing rows to preserve active state.
 */
export function filterAutoTranslateLanguages(
  items: Record<string, unknown>[],
  languages: readonly SubtitleLanguageDescriptor[] = ALLOWED_SUBTITLE_LANGUAGES
): boolean {
  const nextItems = languages.map(
    ({ code, name }) => findExistingLanguageItem(items, code, name) ?? createAutoTranslateLanguageItem(code, name)
  );
  const unchanged = items.length === nextItems.length && items.every((item, idx) => item === nextItems[idx]);
  if (unchanged) return false;

  items.splice(0, items.length, ...nextItems);
  return true;
}

function isCheckedLanguageItem(item: Record<string, unknown> | undefined): boolean {
  return readRecordPath(item, 'compactLinkRenderer', 'secondaryIcon')?.['iconType'] === 'RADIO_BUTTON_CHECKED';
}

/**
 * Finds the auto-translate menu's item list inside an `openPopupAction` command, or null
 * when the command opens a different overlay. The list is nested deep in the overlay
 * renderer tree, hence the long path.
 */
function getAutoTranslateMenuListRenderer(command: unknown): Record<string, unknown> | null {
  const openPopup = readRecordPath(command, 'openPopupAction');
  if (openPopup?.['uniqueId'] !== 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE') return null;

  const list = readRecordPath(
    openPopup['popup'],
    'overlaySectionRenderer',
    'overlay',
    'overlayTwoPanelRenderer',
    'actionPanel',
    'overlayPanelRenderer',
    'content',
    'overlayPanelItemListRenderer'
  );
  return Array.isArray(list?.['items']) ? list : null;
}

/**
 * Rewrites the auto-translate menu inside `command` to the allowed languages, then repairs
 * `selectedIndex`: it must point at the checked row, and — since the list just shrank — it
 * is clamped back into range when it pointed past the end. Returns true when the menu changed.
 */
export function patchAutoTranslateCommand(command: unknown): boolean {
  const list = getAutoTranslateMenuListRenderer(command);
  if (!list) return false;

  const items = list['items'] as Record<string, unknown>[];
  const updated = filterAutoTranslateLanguages(items);
  if (typeof list['selectedIndex'] === 'number') {
    const checkedIndex = items.findIndex(isCheckedLanguageItem);
    if (checkedIndex >= 0) {
      list['selectedIndex'] = checkedIndex;
    } else if (list['selectedIndex'] >= items.length || list['selectedIndex'] < 0) {
      list['selectedIndex'] = Math.max(0, items.length - 1);
    }
  }
  return updated;
}
