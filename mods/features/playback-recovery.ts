/**
 * Playback recovery: SmartTube's ErrorFixerController policy, in the webview's terms.
 *
 * The TV app owns the media pipeline, so nothing here can reload a stream. What it can do
 * is bounded and boring: a stall gets one small forward seek (a demuxer stuck on a segment
 * boundary resumes at the next one), a fatal media error gets one quality drop (a new
 * quality makes YouTube rebuild its MSE pipeline at a tier the decoder can take), and a
 * second failure of the same video is left alone so a genuinely broken video can never
 * become a restart loop.
 *
 * The guards are SmartTube's, and they matter more than the steps: a video that played
 * less than a minute is not "stuck mid-playback", a stall in the last seconds is the tail
 * YouTube never delivers (not a fault), and nothing is attempted while the viewer has it
 * paused. Watch sessions only — a preview or a stuck Short is not worth a seek.
 */
import { createInstaller } from '../core/installer.ts';
import { onAbort, onWatchSession, scheduleAbortableTimeout } from '../core/lifecycle.ts';
import { observeVideo, PLAYER_SELECTOR } from '../core/player-observer.ts';
import type { YtPlayerElement, YtQualityData } from '../types/yttv.ts';
import { parseResolutionHeight } from './preferred-video-quality.ts';

/** Below a minute of playback a fault is a broken video, not a stall worth fixing. */
const MIN_PLAYED_BEFORE_RECOVERY_SEC = 60;
/** A stall this close to the end is the tail YouTube never delivers, not a fault. */
const NEAR_END_TOLERANCE_SEC = 3;
/** How far to seek past a stuck segment: one keyframe, small enough to be invisible. */
const NUDGE_SECONDS = 0.5;
/** How long a buffering video may sit without progress before it counts as stalled. */
const STALL_TIMEOUT_MS = 20_000;
/** Events that mean playback moved on, so a pending stall watchdog can be dropped. */
const PROGRESS_EVENTS = ['playing', 'pause', 'ended', 'seeking'] as const;

/** What went wrong: a fatal media error, or playback that stopped making progress. */
export type PlaybackFault = 'error' | 'stall';

/** One rung of the recovery ladder; `none` means the video has had its two attempts. */
export type RecoveryAction = 'nudge' | 'drop-quality' | 'none';

/** A rung that actually does something. */
type RecoveryStep = Exclude<RecoveryAction, 'none'>;

/** Which rungs of the ladder this video has already used. */
export interface RecoveryState {
  nudgeApplied: boolean;
  qualityDropped: boolean;
}

/** The video fields the guards read; structural so tests can pass plain objects. */
export interface RecoverableVideo {
  paused?: boolean;
  ended?: boolean;
  currentTime?: number;
  duration?: number;
}

interface ResolutionCandidate {
  quality: string;
  height: number;
}

/**
 * Whether a fault is worth acting on at all: the viewer is watching (not paused, not
 * ended), playback got past the first minute, and — for a video with an end — the stall is
 * not the tail. A live stream reports no finite duration, so it has no tail to protect.
 */
export function shouldAttemptRecovery(video: RecoverableVideo | null | undefined): boolean {
  if (!video || video.paused || video.ended) return false;

  const currentTime = Number(video.currentTime);
  if (!Number.isFinite(currentTime) || currentTime < MIN_PLAYED_BEFORE_RECOVERY_SEC) return false;

  const duration = Number(video.duration);
  if (!Number.isFinite(duration) || duration <= 0) return true;

  return duration - currentTime > NEAR_END_TOLERANCE_SEC;
}

/**
 * The next rung for `fault`. A stall starts with the seek, which costs nothing and fixes
 * the common stuck-segment case; a fatal error starts with the quality drop, because a
 * seek cannot rescue a stream the decoder rejected. Either way a video gets at most one of
 * each, and `none` ends the ladder.
 */
export function selectRecoveryAction(fault: PlaybackFault, state: RecoveryState): RecoveryAction {
  if (fault === 'stall' && !state.nudgeApplied) return 'nudge';
  if (!state.qualityDropped) return 'drop-quality';
  return 'none';
}

/**
 * The highest offered quality strictly below the current one — one tier down, not the
 * lowest: the point is to get playback moving again, not to make it look bad. Without a
 * reported current quality the highest offered tier is taken as the reference, since that
 * is what the quality lock would have pinned. Null when nothing lower is offered.
 */
export function selectLowerQuality(
  availableQualities: readonly YtQualityData[] | null | undefined,
  currentQuality?: string | null
): string | null {
  const candidates: ResolutionCandidate[] = [];
  for (const entry of availableQualities ?? []) {
    if (!entry?.quality) continue;
    const height = parseResolutionHeight(entry.qualityLabel);
    if (height > 0) candidates.push({ quality: entry.quality, height });
  }
  if (candidates.length === 0) return null;

  const current = currentQuality ? candidates.find((candidate) => candidate.quality === currentQuality) : undefined;
  let referenceHeight = current?.height ?? 0;
  if (!current) {
    for (const candidate of candidates) {
      if (candidate.height > referenceHeight) referenceHeight = candidate.height;
    }
  }

  let lower: ResolutionCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.height >= referenceHeight) continue;
    if (!lower || candidate.height > lower.height) lower = candidate;
  }

  return lower?.quality ?? null;
}

/**
 * Runs one recovery step. A step that cannot run — no player element, nothing lower on
 * offer, a player that throws — does nothing: recovery is best-effort, never a retry loop.
 */
function runRecoveryAction(action: RecoveryStep, video: HTMLVideoElement): void {
  if (action === 'nudge') {
    video.currentTime = video.currentTime + NUDGE_SECONDS;
    return;
  }

  const player = document.querySelector<YtPlayerElement>(PLAYER_SELECTOR);
  if (!player?.setPlaybackQualityRange) return;

  const lowerQuality = selectLowerQuality(player.getAvailableQualityData?.(), player.getPlaybackQuality?.());
  if (!lowerQuality) return;

  try {
    player.setPlaybackQualityRange(lowerQuality, lowerQuality);
  } catch (error) {
    console.warn('[PlaybackRecovery] Failed to drop quality:', error);
  }
}

/**
 * Installs the recovery ladder for every Watch session. The ladder is per video — a new
 * session starts with both rungs available — and both steps are scoped to the session
 * signal, so navigating away cancels a pending stall watchdog.
 *
 * @returns An uninstall function (idempotent).
 */
export const installPlaybackRecovery = createInstaller(
  () => {
    const unsub = onWatchSession((_videoId, signal) => {
      // observeVideo rebinds when YouTube swaps the <video> element for the
      // content source, so the watchdog lands on the element that actually
      // plays instead of the detached teaser it first appeared on. The ladder
      // restarts per bind: a stall in the content gets its own two attempts.
      observeVideo((video, bindSignal) => {
        const state: RecoveryState = { nudgeApplied: false, qualityDropped: false };
        let stallTimer: ReturnType<typeof setTimeout> | null = null;

        const clearStallTimer = (): void => {
          if (stallTimer === null) return;
          clearTimeout(stallTimer);
          stallTimer = null;
        };
        onAbort(bindSignal, clearStallTimer);

        const recover = (fault: PlaybackFault): void => {
          clearStallTimer();
          if (!shouldAttemptRecovery(video)) return;

          const action = selectRecoveryAction(fault, state);
          if (action === 'none') return;

          // A rung is spent when it is tried, not when it succeeds: a step that cannot run
          // (no player element, nothing lower offered) must not repeat on every later stall.
          if (action === 'nudge') state.nudgeApplied = true;
          else state.qualityDropped = true;
          runRecoveryAction(action, video);
        };

        const armStallTimer = (): void => {
          if (stallTimer !== null) return;
          stallTimer = scheduleAbortableTimeout(
            () => {
              stallTimer = null;
              recover('stall');
            },
            STALL_TIMEOUT_MS,
            bindSignal
          );
        };

        video.addEventListener('error', () => recover('error'), { signal: bindSignal });
        video.addEventListener('stalled', armStallTimer, { signal: bindSignal });
        video.addEventListener('waiting', armStallTimer, { signal: bindSignal });
        for (const eventName of PROGRESS_EVENTS) {
          video.addEventListener(eventName, clearStallTimer, { signal: bindSignal });
        }
      }, signal);
    });

    return () => {
      unsub();
    };
  },
  () => typeof document !== 'undefined' && typeof window !== 'undefined'
);
