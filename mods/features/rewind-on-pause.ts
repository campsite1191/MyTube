/**
 * Rewind-on-pause: after a long pause, resume a few seconds earlier.
 *
 * Pausing for 30s or more usually means the viewer stepped away and lost the thread, so
 * pressing play rewinds 5 seconds for context. A manual seek while paused cancels the
 * pending rewind, and the post-play verify only re-applies the rewind when YouTube/Cobalt
 * snapped the playhead back to the resume point — a deliberate small seek after pressing
 * play is the user's choice and is respected.
 */
import { createInstaller } from '../core/installer.ts';
import { onAbort, onWatchSession } from '../core/lifecycle.ts';
import { observeVideo } from '../core/player-observer.ts';

/** A pause counts as "stepped away" at 30s; shorter pauses resume exactly where they left off. */
const LONG_PAUSE_MS = 30 * 1000;
/** How far back to rewind on resume after a long pause. */
const REWIND_SECONDS = 5;
/** A seek larger than this while paused (or while verifying) is treated as a deliberate manual seek. */
const MANUAL_SEEK_RESET_THRESHOLD_SEC = 5;
/** Tolerance for "the playhead snapped back to about the resume point" in the post-play verify. */
const PLAYING_VERIFY_TOLERANCE_SEC = 1.5;

/**
 * Computes the rewound playback time after a >= 30s pause, or null when no rewind should occur.
 */
export function computeRewindTime(pausedAt: number, now: number, duration: number, currentTime: number): number | null {
  if (!pausedAt || now - pausedAt < LONG_PAUSE_MS) return null;
  if (!Number.isFinite(duration) || duration <= 0 || currentTime <= 1) return null;
  return Math.max(0, currentTime - REWIND_SECONDS);
}

/**
 * Installs the rewind-on-pause behaviour for every Watch session. Per video, a `pause`
 * listener arms a one-shot `play` listener; both are scoped to the session signal so a
 * navigation cancels any pending rewind. No rewind when the video ended or is within
 * the first second (nothing meaningful to rewind into).
 */
export const installRewindOnPause = createInstaller(
  () => {
    const unsub = onWatchSession((_videoId, signal) => {
      // Rebinds on every <video> replacement (teaser -> content), so pauses on
      // the element that actually plays are the ones that rewind.
      observeVideo((video, bindSignal) => {
        let activeAbort: AbortController | null = null;
        const cancelPending = (): void => {
          activeAbort?.abort();
          activeAbort = null;
        };
        onAbort(bindSignal, cancelPending);

        video.addEventListener(
          'pause',
          () => {
            cancelPending();
            if (video.ended || !Number.isFinite(video.duration) || video.duration <= 0 || video.currentTime <= 1) {
              return;
            }

            const pausedAt = Date.now();
            const pausedPosition = video.currentTime;
            const pauseAbort = new AbortController();
            activeAbort = pauseAbort;

            video.addEventListener(
              'seeking',
              () => {
                if (video.paused && Math.abs(video.currentTime - pausedPosition) > MANUAL_SEEK_RESET_THRESHOLD_SEC) {
                  cancelPending();
                }
              },
              { signal: pauseAbort.signal }
            );

            video.addEventListener(
              'play',
              () => {
                const resumePosition = video.currentTime;
                const nextTime = computeRewindTime(pausedAt, Date.now(), video.duration, resumePosition);
                cancelPending();
                if (nextTime === null) return;

                video.currentTime = nextTime;

                const verifyAbort = new AbortController();
                activeAbort = verifyAbort;
                video.addEventListener(
                  'seeking',
                  () => {
                    if (Math.abs(video.currentTime - nextTime) > MANUAL_SEEK_RESET_THRESHOLD_SEC) {
                      cancelPending();
                    }
                  },
                  { signal: verifyAbort.signal }
                );
                video.addEventListener(
                  'playing',
                  () => {
                    cancelPending();
                    // Re-apply once playback starts if YouTube/Cobalt snapped currentTime back on play.
                    // Only when it snapped back to (about) the resume point: a deliberate small
                    // seek after pressing play is the user's choice, not a snap-back.
                    if (
                      !video.paused &&
                      video.currentTime > nextTime + PLAYING_VERIFY_TOLERANCE_SEC &&
                      resumePosition > nextTime &&
                      Math.abs(video.currentTime - resumePosition) <= PLAYING_VERIFY_TOLERANCE_SEC
                    ) {
                      video.currentTime = nextTime;
                    }
                  },
                  { once: true, signal: verifyAbort.signal }
                );
              },
              { once: true, signal: pauseAbort.signal }
            );
          },
          { signal: bindSignal }
        );
      }, signal);
    });

    return () => {
      unsub();
    };
  },
  () => typeof document !== 'undefined' && typeof window !== 'undefined'
);
