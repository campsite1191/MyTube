/**
 * Suppresses YouTube TV's "Who's watching?" startup screen.
 *
 * YouTube decides whether to show the account picker from `lastFired` timestamps in the
 * `yt.leanback.default::recurring_actions` localStorage entry. This module pushes those
 * timestamps 7 days into the future at startup — before YouTube's scripts boot and read
 * them — so the picker never triggers. It must run synchronously at install time; a
 * deferred write would race the app's own read.
 */
import { createInstaller } from '../core/installer.ts';
import { getLocalStorage } from '../utils/storage.ts';
import { isRecord } from '../utils/type-guards.ts';

const RECURRING_ACTIONS_KEY = 'yt.leanback.default::recurring_actions';
/** Known recurring-action keys that gate startup screens; the prefix scan below catches future ones. */
const ACTION_KEYS = [
  'startup-screen-account-selector-with-guest',
  'whos_watching_fullscreen_zero_accounts',
  'startup-screen-signed-out-welcome-back',
] as const;
/** How far ahead `lastFired` is pushed: long enough that the picker never fires between boots. */
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
/** Expiry for a freshly created recurring-actions entry, so it survives until the next boot rewrites it. */
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** Returns the inner `data` map of a recurring-actions entry, creating the nested shape when absent. */
function getOrCreateInnerData(recurringActions: Record<string, unknown>): Record<string, unknown> {
  let outerData = isRecord(recurringActions['data']) ? recurringActions['data'] : undefined;
  if (!outerData) {
    outerData = { data: {} };
    recurringActions['data'] = outerData;
  }
  let innerData = isRecord(outerData['data']) ? outerData['data'] : undefined;
  if (!innerData) {
    innerData = {};
    outerData['data'] = innerData;
  }
  return innerData;
}

/**
 * Collects the action keys to suppress: the known list plus any stored key matching the
 * startup-screen / who's-watching prefixes, so a renamed or added YouTube action is
 * suppressed too instead of silently re-enabling the picker.
 */
function collectTargetActionKeys(innerData: Record<string, unknown>): string[] {
  const keys = new Set<string>(ACTION_KEYS);
  for (const key of Object.keys(innerData)) {
    if (key.startsWith('startup-screen-') || key.startsWith('whos_watching')) {
      keys.add(key);
    }
  }
  return [...keys];
}

/**
 * Pushes every startup-screen recurring action's `lastFired` 7 days ahead in localStorage.
 * Builds the nested `{ data: { data: {...} } }` entry from scratch when absent, and
 * preserves any existing entry's shape (only `lastFired` is touched). Silently no-ops on
 * unreadable storage or malformed JSON — a corrupt entry must not break startup.
 */
export function suppressWhosWatching(): void {
  const storage = getLocalStorage();
  if (!storage) return;

  let recurringActions: Record<string, unknown> | null = null;
  try {
    const raw = storage.getItem(RECURRING_ACTIONS_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) recurringActions = parsed;
    }
  } catch {
    // Corrupt entry: fall through and reseed a fresh one below instead of
    // leaving the unreadable value in place forever.
  }

  const now = Date.now();
  if (!recurringActions) {
    recurringActions = { data: { data: {} }, creation: now, expiration: now + ONE_YEAR_MS };
  } else {
    // Renew an expired/missing envelope expiry (only lastFired was pushed
    // before, so an aged entry could be discarded by YouTube's reader).
    const expiration = recurringActions['expiration'];
    if (typeof expiration !== 'number' || expiration <= now) {
      recurringActions['expiration'] = now + ONE_YEAR_MS;
    }
  }

  const innerData = getOrCreateInnerData(recurringActions);

  // Push recurring timestamps 7 days ahead before YouTube scripts boot and read localStorage.
  const targetTimestamp = now + SEVEN_DAYS_MS;
  for (const key of collectTargetActionKeys(innerData)) {
    const entry = innerData[key];
    if (isRecord(entry)) {
      entry['lastFired'] = targetTimestamp;
    } else {
      innerData[key] = { lastFired: targetTimestamp };
    }
  }

  try {
    storage.setItem(RECURRING_ACTIONS_KEY, JSON.stringify(recurringActions));
  } catch {
    // Ignore storage quota / security errors.
  }
}

/**
 * Installs "Who's watching?" startup suppression synchronously before YouTube reads `localStorage`.
 *
 * Install-once only: the write is a one-shot seed, so there is nothing to undo
 * and the uninstall the installer returns does nothing but allow a re-install.
 */
export const installDisableWhosWatching = createInstaller(suppressWhosWatching, () => typeof window !== 'undefined');
