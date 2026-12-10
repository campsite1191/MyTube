/**
 * Preferred video quality: locks the topmost tier up to 4K, once per video.
 *
 * Seeds YouTube's `yt-player-quality` storage to 2160p (and Stable Volume / DRC to OFF) so
 * playback starts at 4K natively, then locks `setPlaybackQualityRange` to
 * min=max=<the highest offered tier at or below 4K> once per Watch session and once per
 * Short. 4K is the ceiling because the TV is: an 8K tier would be decoded and then thrown
 * away by the panel. At most one lock per session: re-applying the range triggers an MSE
 * reload that seeks back to 0. Shorts have no Watch session, so they are tracked separately
 * via route navigation; home inline previews are deliberately untouched (a full-size decode
 * for a thumbnail-sized preview is pure cost).
 */
import { NOOP, onAbort, onNavigation, onWatchSession } from '../core/lifecycle.ts';
import { onPlayer } from '../core/player-observer.ts';
import type { YtPlayerState, YtQualityData } from '../types/yttv.ts';
import { getLocalStorage } from '../utils/storage.ts';
import { isRecord } from '../utils/type-guards.ts';

const PLAYER_STATE_CHANGE_EVENT = 'onStateChange';
const PLAYER_QUALITY_STORAGE_KEY = 'yt-player-quality';
const PLAYER_DRC_STORAGE_KEY = 'yt-player-drc-pref';
// YouTube TV's storage reader rejects entries older than 30 days and writes 360-day expiry.
const PLAYER_QUALITY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PLAYER_QUALITY_EXPIRY_MS = 360 * 24 * 60 * 60 * 1000;
const PLAYER_DRC_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;
/** The TV's own ceiling: 4K. Nothing above it is requested. */
const TARGET_VIDEO_HEIGHT = 2160;
/** Quality id to lock when the player has not reported its formats yet (the caller retries). */
const FALLBACK_QUALITY_ID = 'hd2160';

/** Minimal player surface the quality controller needs; structural so tests can pass fakes. */
export interface QualityControllablePlayer {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  getPlayerStateObject?: () => YtPlayerState | null | undefined;
  getVideoData?: (() => { video_id?: string | undefined }) | null | undefined;
  getPlaybackQuality?: () => string | null | undefined;
  getAvailableQualityData?: () => readonly YtQualityData[] | null | undefined;
  setPlaybackQualityRange?: (minQuality: string, maxQuality: string) => void;
}

/** Handle returned by `attachPreferredQualityController`: drive it from state changes, or dispose it early. */
interface PreferredQualityController {
  handleStateChange: () => void;
  applyQuality: () => boolean;
  dispose: () => void;
}

interface ResolutionCandidate {
  quality: string;
  height: number;
}

interface StoredEntry {
  data: unknown;
  expiration: number;
  creation: number;
}

/** Parses the `{ data, expiration, creation }` storage envelope, or null when missing/expired/malformed. */
function parseStoredEntry(raw: string | null, now: number): StoredEntry | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed['expiration'] !== 'number' || parsed['expiration'] <= now) return null;
    if (typeof parsed['creation'] !== 'number') return null;
    return { data: parsed['data'], expiration: parsed['expiration'], creation: parsed['creation'] };
  } catch {
    return null;
  }
}

/** Unwraps a stored entry's payload, which may itself be a JSON string. */
function parseStoredPayload(entry: StoredEntry): unknown {
  try {
    return typeof entry.data === 'string' ? JSON.parse(entry.data) : entry.data;
  } catch {
    return null;
  }
}

/** Writes a `{ data, expiration, creation }` entry for `key`. */
function seedStoredEntry(storage: Storage, key: string, data: string, expiryMs: number, now: number): void {
  storage.setItem(key, JSON.stringify({ data, expiration: now + expiryMs, creation: now }));
}

function readStoredQualityHeight(raw: string | null, now: number): number | null {
  const entry = parseStoredEntry(raw, now);
  if (!entry || entry.creation <= now - PLAYER_QUALITY_MAX_AGE_MS) return null;
  const payload = parseStoredPayload(entry);
  if (!isRecord(payload)) return null;
  return typeof payload['quality'] === 'number' ? payload['quality'] : null;
}

function readStoredDrcPref(raw: string | null, now: number): number | null {
  const entry = parseStoredEntry(raw, now);
  if (!entry || entry.creation > now) return null;
  const payload = parseStoredPayload(entry);
  return payload === 0 || payload === 1 ? payload : null;
}

/**
 * Seeds YouTube's `yt-player-quality` storage preference to 2160p unless a valid entry at or
 * above 2160p is already stored, so Watch playback initializes at 4K natively.
 */
export function seedPreferredQualityStorage(): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;

  const now = Date.now();
  try {
    const existingQuality = readStoredQualityHeight(storage.getItem(PLAYER_QUALITY_STORAGE_KEY), now);
    if (existingQuality !== null && existingQuality >= TARGET_VIDEO_HEIGHT) {
      return false;
    }

    seedStoredEntry(
      storage,
      PLAYER_QUALITY_STORAGE_KEY,
      JSON.stringify({ quality: TARGET_VIDEO_HEIGHT, previousQuality: TARGET_VIDEO_HEIGHT }),
      PLAYER_QUALITY_EXPIRY_MS,
      now
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Seeds YouTube's `yt-player-drc-pref` storage preference to off (`0`) unless a valid explicit
 * Stable Volume preference is already stored, preventing default DRC loudness compression.
 */
export function seedPreferredAudioStorage(): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;

  const now = Date.now();
  try {
    if (readStoredDrcPref(storage.getItem(PLAYER_DRC_STORAGE_KEY), now) !== null) {
      return false;
    }

    seedStoredEntry(storage, PLAYER_DRC_STORAGE_KEY, '0', PLAYER_DRC_EXPIRY_MS, now);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses the height (e.g. `2160`) out of a quality label such as `"2160p"` or `"2160p60"`.
 * Returns 0 for unparseable labels (`"Auto"`, empty) so callers can treat them as "no concrete resolution".
 */
export function parseResolutionHeight(label: string | null | undefined): number {
  if (!label || typeof label !== 'string') return 0;
  const parsedHeight = Number.parseInt(label, 10);
  return Number.isFinite(parsedHeight) && parsedHeight > 0 ? parsedHeight : 0;
}

/**
 * Picks the quality id to lock: the topmost resolution the video offers at or below 4K, so a
 * 2160p stream wins over the 4320p one the TV could not show. When every offered tier is
 * above 4K the lowest of them is taken, because a stream is better than none. Falls back to
 * the 2160p id when the player reports no concrete resolutions yet — the caller retries once
 * real data arrives.
 */
export function selectPlaybackQuality(availableQualities: readonly YtQualityData[] | null | undefined): string {
  if (!availableQualities || availableQualities.length === 0) return FALLBACK_QUALITY_ID;

  let highestBelowTarget: ResolutionCandidate | null = null;
  let lowestAboveTarget: ResolutionCandidate | null = null;

  for (const qualityEntry of availableQualities) {
    if (!qualityEntry?.quality) continue;
    const height = parseResolutionHeight(qualityEntry.qualityLabel);
    if (height <= 0) continue;

    if (height <= TARGET_VIDEO_HEIGHT) {
      if (!highestBelowTarget || height > highestBelowTarget.height) {
        highestBelowTarget = { quality: qualityEntry.quality, height };
      }
    } else if (!lowestAboveTarget || height < lowestAboveTarget.height) {
      lowestAboveTarget = { quality: qualityEntry.quality, height };
    }
  }

  return (highestBelowTarget ?? lowestAboveTarget)?.quality ?? FALLBACK_QUALITY_ID;
}

/**
 * Locks the player to the selected quality via `setPlaybackQualityRange(min, max)` with
 * min == max. Returns false when the player can't be ranged or the call throws; true
 * also when the target is already active (skipping the call avoids YouTube's unconditional
 * MSE reload on a redundant range set).
 */
export function applyPreferredQualityToPlayer(
  player: QualityControllablePlayer,
  availableQualities?: readonly YtQualityData[] | null
): boolean {
  if (!player.setPlaybackQualityRange) return false;

  try {
    const targetQuality = selectPlaybackQuality(availableQualities ?? player.getAvailableQualityData?.());
    // Skipping setPlaybackQualityRange when already active avoids YouTube's unconditional MSE reload.
    if (player.getPlaybackQuality?.() === targetQuality) {
      return true;
    }
    player.setPlaybackQualityRange(targetQuality, targetQuality);
    return true;
  } catch (error) {
    console.warn('[PreferredQuality] Failed to apply quality:', error);
    return false;
  }
}

/**
 * Attaches a one-shot quality lock to `player`: on the first state change where the
 * player is (or will be) playing with concrete resolutions available, applies the lock
 * and disposes itself. When `expectedVideoId` is given, state changes for a different
 * video are ignored — `getVideoData()` can briefly return the previous Short's id on a
 * swipe, so the controller stays armed and retries on the next state change instead of
 * locking the wrong video. Disposes on `signal` abort.
 */
export function attachPreferredQualityController(
  player: QualityControllablePlayer,
  signal?: AbortSignal,
  expectedVideoId?: string
): PreferredQualityController {
  const controllerAbort = new AbortController();
  let locked = false;

  const dispose = (): void => {
    if (controllerAbort.signal.aborted) return;
    controllerAbort.abort();
    player.removeEventListener?.(PLAYER_STATE_CHANGE_EVENT, handleStateChange);
  };

  const applyQuality = (availableQualities?: readonly YtQualityData[] | null): boolean => {
    if (controllerAbort.signal.aborted) return false;
    return applyPreferredQualityToPlayer(player, availableQualities);
  };

  const handleStateChange = (): void => {
    if (controllerAbort.signal.aborted || locked) return;
    const state = player.getPlayerStateObject?.();
    if (!state?.isOrWillBePlaying && !state?.isPlaying) return;

    if (expectedVideoId) {
      const activeVideoId = player.getVideoData?.()?.video_id;
      if (activeVideoId && activeVideoId !== expectedVideoId) {
        return;
      }
    }

    let availableQualities: readonly YtQualityData[] | null | undefined;
    if (player.getAvailableQualityData) {
      availableQualities = player.getAvailableQualityData();
      const concreteQualities = (availableQualities ?? []).filter(
        (entry) => Boolean(entry?.quality) && parseResolutionHeight(entry.qualityLabel) > 0
      );
      if (concreteQualities.length === 0) {
        return;
      }
      // A lone concrete tier matching the current quality may be a partial
      // list (the player reporting only the tier auto-start picked, e.g.
      // 720p) rather than the video's whole ladder. Locking it would pin
      // that tier for the session and dispose the controller before the
      // full list arrives, so stay armed until more tiers are reported.
      if (
        concreteQualities.length === 1 &&
        player.getPlaybackQuality?.() === selectPlaybackQuality(concreteQualities)
      ) {
        return;
      }
    }

    // Lock at most once per Watch session so mid-playback MSE loadstart events cannot re-trigger a seek to 0.
    if (applyQuality(availableQualities)) {
      locked = true;
      dispose();
    }
  };

  onAbort(signal, dispose);
  if (!signal?.aborted) {
    handleStateChange();
    if (!controllerAbort.signal.aborted) {
      player.addEventListener(PLAYER_STATE_CHANGE_EVENT, handleStateChange, { signal: controllerAbort.signal });
    }
  }

  return {
    handleStateChange,
    applyQuality,
    dispose,
  };
}

let preferredQualityInstalled = false;

/**
 * Extracts the Shorts video id from a route such as `#/shorts/abc123` or
 * `/shorts/abc123` (query strings ignored). Returns null when the route is
 * not a Shorts route. Shorts carry no `v` query param, so the Watch session
 * tracker never fires for them — this is the Shorts equivalent of
 * `extractWatchVideoId`.
 */
export function extractShortsVideoIdFromRoute(route: string | null | undefined): string | null {
  if (!route || typeof route !== 'string') return null;
  const queryIndex = route.indexOf('?');
  const path = queryIndex === -1 ? route : route.slice(0, queryIndex);
  const segments = path.split('/').filter((segment) => segment.length > 0);
  const shortsIndex = segments.indexOf('shorts');
  if (shortsIndex === -1) return null;
  const id = segments[shortsIndex + 1]?.trim();
  return id ? id : null;
}

/**
 * Reads the active Shorts video id from the URL: the hash route (`#/shorts/<id>`) first,
 * then the pathname (`/shorts/<id>`) when there is no hash. Returns null outside Shorts.
 */
export function getActiveShortsVideoId(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location?.hash;
  const hashVideoId = extractShortsVideoIdFromRoute(hash);
  if (hashVideoId) return hashVideoId;
  if (!hash || hash === '#') {
    return extractShortsVideoIdFromRoute(window.location?.pathname);
  }
  return null;
}

/**
 * Seeds persistent quality preferences and locks Watch sessions and Shorts to the topmost
 * offered tier on initial startup without interrupting Home inline previews.
 */
export function installPreferredVideoQuality(): () => void {
  if (preferredQualityInstalled || typeof document === 'undefined' || typeof window === 'undefined') return NOOP;
  preferredQualityInstalled = true;
  seedPreferredQualityStorage();
  seedPreferredAudioStorage();
  const unsub = onWatchSession((videoId, signal) => {
    onPlayer((player) => {
      attachPreferredQualityController(player, signal, videoId);
    }, signal);
  });

  // Shorts have no Watch session, so track them separately: each swipe
  // navigates to a new `/shorts/<id>` route, and the quality controller
  // locks once per short, just like once per Watch video. Home inline
  // previews stay untouched — they are thumbnail-sized, so a full-size
  // decode there would be invisible at full cost.
  let activeShortsVideoId: string | null = null;
  let activeShortsAbort: AbortController | null = null;
  const syncShortsSession = (): void => {
    const nextVideoId = getActiveShortsVideoId();
    if (!nextVideoId) {
      activeShortsAbort?.abort();
      activeShortsAbort = null;
      activeShortsVideoId = null;
      return;
    }
    if (nextVideoId === activeShortsVideoId && activeShortsAbort && !activeShortsAbort.signal.aborted) return;

    activeShortsAbort?.abort();
    activeShortsVideoId = nextVideoId;
    activeShortsAbort = new AbortController();
    const { signal } = activeShortsAbort;
    onPlayer((player) => {
      attachPreferredQualityController(player, signal, nextVideoId);
    }, signal);
  };
  const unsubNav = onNavigation(syncShortsSession);
  syncShortsSession();

  return () => {
    unsub();
    unsubNav();
    activeShortsAbort?.abort();
    activeShortsAbort = null;
    activeShortsVideoId = null;
    preferredQualityInstalled = false;
  };
}
