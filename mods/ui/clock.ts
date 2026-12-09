/**
 * Always-on overlay clock (24h `HH:MM`, top-right) with a projected
 * `→ HH:MM` line while a VOD plays. The clock re-renders on video events
 * and on each minute boundary, and pauses its timer while the tab is hidden
 * so it costs nothing when YouTube isn't visible.
 */
import { NOOP, onAbort, onWatchSession, scheduleAbortableTimeout } from '../core/lifecycle.ts';
import { onVideo, PLAYER_SELECTOR } from '../core/player-observer.ts';
import { injectCss } from '../core/styles.ts';
import type { YtPlayerElement } from '../types/yttv.ts';

const CLOCK_ID = 'custom-clock';
// Streams longer than a week report absurd durations (or Infinity for live);
// treat those as "no end time" rather than projecting a nonsense date.
const MAX_VOD_DURATION_SEC = 86400 * 7;
// U+2192 is the arrow Roboto itself draws, so the end line stays in the
// digits' font at their weight, colour and baseline. The hourglass (U+231B)
// has no glyph in Roboto: the TV falls back to another font for it, which
// left one thin, foreign mark in front of the time.
const END_TIME_ICON = '\u2192';

let tickAbort: AbortController | null = null;
let stylesInstalled = false;

/**
 * Formats a `Date` into 24-hour `HH:MM`.
 */
export function formatClockTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Computes the projected end-time label (`→ HH:MM`) for the active VOD, or `''` for live/invalid streams.
 */
export function computeEndTimeLabel(
  now: Date,
  durationSec: number,
  currentTimeSec: number,
  playbackRate: number,
  isLive = false
): string {
  if (isLive || !Number.isFinite(durationSec) || durationSec <= 0 || durationSec >= MAX_VOD_DURATION_SEC) return '';
  const rate = playbackRate > 0 ? playbackRate : 1;
  const secondsLeft = Math.max(0, durationSec - currentTimeSec);
  const end = new Date(now.getTime() + Math.round(secondsLeft / rate) * 1000);
  return `${END_TIME_ICON} ${formatClockTime(end)}`;
}

/**
 * Computes milliseconds until the next exact minute boundary.
 * The 50 ms floor keeps a just-missed boundary from scheduling a zero-delay
 * (effectively immediate) re-render loop.
 */
export function getNextClockDelayMs(now: Date): number {
  return Math.max(50, (60 - now.getSeconds()) * 1000 - now.getMilliseconds());
}

// Max int32 z-index keeps the clock above every YouTube overlay, and
// pointer-events: none means it can never steal remote focus or clicks.
function installClockStyles(): void {
  if (stylesInstalled || typeof document === 'undefined') return;
  stylesInstalled = true;
  injectCss(`
      #${CLOCK_ID} {
        position: fixed;
        z-index: 2147483647;
        pointer-events: none;
        top: max(2%, env(safe-area-inset-top, 0px));
        right: max(4%, env(safe-area-inset-right, 0px));
        font-family: inherit;
        /* YouTube TV's own text is rgb(170, 170, 170) at weight 400, which
         * is not readable over video: the clock is white at a heavier weight,
         * and one scale factor grows every size below it in step, so the
         * typography keeps its proportions. */
        --tt-clock-scale: 1.125;
        color: #fff;
      }
      #${CLOCK_ID} .tt-clock-inner {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        text-align: right;
        font-size: calc(1rem * var(--tt-clock-scale));
        line-height: 1.375;
        font-variant-numeric: tabular-nums;
        font-weight: 500;
        /* em, not rem: the shadow grows with the glyphs it sits behind. */
        text-shadow: 0 0.0625em 0.25em rgba(0, 0, 0, 0.8);
      }
      #${CLOCK_ID} .tt-clock-end {
        font-size: calc(0.875rem * var(--tt-clock-scale));
        line-height: calc(1.25rem * var(--tt-clock-scale));
        font-weight: 500;
        font-variant-emoji: text;
        white-space: nowrap;
        display: none;
      }
    `);
}

// Video events that can change the projected end time: play/pause/seek/rate
// shifts, plus metadata/duration changes when the video (or its stream) swaps.
const VIDEO_SYNC_EVENTS = [
  'loadedmetadata',
  'play',
  'playing',
  'pause',
  'waiting',
  'seeked',
  'ratechange',
  'durationchange',
  'ended',
] as const;

function clearScheduledTick(): void {
  tickAbort?.abort();
  tickAbort = null;
}

let clockInitialized = false;

/** Initializes the always-on 24h overlay clock and Watch end-time projection via `onWatchSession`. */
export function initClock(): () => void {
  if (clockInitialized || typeof document === 'undefined' || document.getElementById(CLOCK_ID)) return NOOP;
  const targetDoc = document;
  const host = targetDoc.body ?? targetDoc.documentElement;
  if (!host) return NOOP;
  clockInitialized = true;

  installClockStyles();

  const clock = targetDoc.createElement('div');
  clock.id = CLOCK_ID;

  const inner = targetDoc.createElement('div');
  inner.className = 'tt-clock-inner';

  const clockTimeEl = targetDoc.createElement('div');
  const endTimeEl = targetDoc.createElement('div');
  endTimeEl.className = 'tt-clock-end';

  inner.appendChild(clockTimeEl);
  inner.appendChild(endTimeEl);
  clock.appendChild(inner);
  host.appendChild(clock);

  let activeVideo: HTMLVideoElement | null = null;
  let inWatchSession = false;

  const isLiveStreamActive = (): boolean => {
    const player = targetDoc.querySelector?.<YtPlayerElement>(PLAYER_SELECTOR);
    return Boolean(player?.getVideoData?.()?.isLive);
  };

  const renderAndSchedule = (): void => {
    clearScheduledTick();
    if (!clock.isConnected) return;

    const now = new Date();
    const nextClock = formatClockTime(now);
    if (clockTimeEl.textContent !== nextClock) clockTimeEl.textContent = nextClock;

    // End-time line only while a watch session is active and the video hasn't
    // ended; live streams are excluded inside computeEndTimeLabel.
    const nextEnd =
      inWatchSession && activeVideo && !activeVideo.ended
        ? computeEndTimeLabel(
            now,
            activeVideo.duration,
            activeVideo.currentTime,
            activeVideo.playbackRate,
            isLiveStreamActive()
          )
        : '';

    const nextEndDisplay = nextEnd ? 'block' : 'none';
    if (endTimeEl.style.display !== nextEndDisplay) endTimeEl.style.display = nextEndDisplay;
    if (endTimeEl.textContent !== nextEnd) endTimeEl.textContent = nextEnd;

    // No timer while hidden: the visibilitychange listener re-renders (and
    // re-arms the timer) when the tab comes back, so nothing drifts.
    if (!targetDoc.hidden) {
      tickAbort = new AbortController();
      scheduleAbortableTimeout(renderAndSchedule, getNextClockDelayMs(now), tickAbort.signal);
    }
  };

  const installAbort = new AbortController();
  targetDoc.addEventListener('visibilitychange', renderAndSchedule, { signal: installAbort.signal });
  const unsub = onWatchSession((_videoId, signal) => {
    inWatchSession = true;
    onVideo((video) => {
      activeVideo = video;
      for (const evt of VIDEO_SYNC_EVENTS) {
        video.addEventListener(evt, renderAndSchedule, { signal });
      }
      renderAndSchedule();
    }, signal);
    onAbort(signal, () => {
      inWatchSession = false;
      activeVideo = null;
      renderAndSchedule();
    });
  });

  renderAndSchedule();

  // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
  // so uninstall still clears the pending tick and drops the visibilitychange
  // listener (via the install signal) before leaving the Watch session and
  // removing the clock element, and keeps running every teardown even if one
  // throws. The visibilitychange listener is owned by the install
  // AbortController, not by a bare add/removeEventListener pair — a bare
  // remove is skipped if uninstall throws midway, leaking the listener.
  const stack = new DisposableStack();
  stack.defer(() => {
    clockInitialized = false;
  });
  stack.defer(() => clock.remove?.());
  stack.defer(unsub);
  stack.defer(() => installAbort.abort());
  stack.defer(() => clearScheduledTick());

  return () => stack.dispose();
}
