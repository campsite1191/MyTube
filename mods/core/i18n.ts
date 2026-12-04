/**
 * Minimal i18n: the English string table for MyTube's UI copy, plus a
 * `{{variable}}` interpolator. English is the only locale (keys are the
 * source of truth; an unknown key renders as itself, so UI never blanks).
 */

// `{{name}}` placeholders; global so a template with several variables
// interpolates in a single replace pass.
const INTERPOLATION_PATTERN = /\{\{(\w+)\}\}/g;

/**
 * The English string table. Keys are namespaced by feature (`player.*`,
 * `sponsorblock.*`, `videoMenu.*`); `as const` keeps them literal so
 * `TranslationKey` is the exact key union.
 */
export const EN_TRANSLATIONS = {
  'common.back': 'Back',
  'player.chapters.enterNudge': 'To view chapters, press the up arrow button',
  'player.chapters.navNudge': 'Navigate between chapters',
  'player.chapters.navNudgeA11y': 'Press the left or right arrow button to navigate between chapters',
  'player.chapters.title': 'Chapters',
  'player.playbackSpeed.normal': 'Normal',
  'player.playbackSpeed.title': 'Playback speed',
  'sponsorblock.segments.filler': 'tangents',
  'sponsorblock.segments.interaction': 'interaction reminder',
  'sponsorblock.segments.intro': 'intro',
  'sponsorblock.segments.music_offtopic': 'non-music part',
  'sponsorblock.segments.outro': 'outro',
  'sponsorblock.segments.poi_highlight': 'highlight',
  'sponsorblock.segments.preview': 'recap or preview',
  'sponsorblock.segments.selfpromo': 'self-promotion',
  'sponsorblock.segments.sponsor': 'sponsored segment',
  'sponsorblock.toasts.skip': 'Skip {{segment}}',
  'sponsorblock.toasts.skipToHighlight': 'Skip to highlight',
  'toasts.feedbackSent': 'Feedback sent.',
  'videoMenu.dontRecommendChannel': "Don't recommend channel",
  'videoMenu.goToChannel': 'Go to channel',
  'videoMenu.notInterested': 'Not interested',
  'videoMenu.play': 'Play',
  'videoMenu.removeFromWatchLater': 'Remove from Watch later',
  'videoMenu.saveToWatchLater': 'Save to Watch later',
  'videoMenu.videoOptions': 'Video options',
} as const;

export type TranslationKey = keyof typeof EN_TRANSLATIONS;
/** Values accepted for `{{placeholders}}` in a translation template. */
export type TranslationVariables = Readonly<Record<string, string | number>>;

export function t(key: TranslationKey, variables?: TranslationVariables): string;
export function t(key: string, variables?: TranslationVariables): string;
/**
 * Looks up `key` and interpolates `{{variables}}` into it. An unknown key
 * renders as itself (never blank), and a placeholder with no matching
 * variable is left verbatim so a missing value is visible, not silent.
 *
 * @param key - Translation key, or any string (falls back to the key itself).
 * @param variables - Values for `{{placeholders}}` in the template.
 * @returns The translated string.
 */
export function t(key: string, variables?: TranslationVariables): string {
  if (!Object.hasOwn(EN_TRANSLATIONS, key)) return key;
  const template = EN_TRANSLATIONS[key as TranslationKey];
  if (!variables) return template;

  return template.replace(INTERPOLATION_PATTERN, (fullMatch, variableName: string) => {
    const value = Object.hasOwn(variables, variableName) ? variables[variableName] : undefined;
    return value !== undefined ? String(value) : fullMatch;
  });
}
