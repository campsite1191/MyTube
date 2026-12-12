/**
 * Always-on overlay clock (24h `HH:MM`, top-right) with a projected
 * `→ HH:MM` line while a VOD plays. The clock re-renders on video events
 * and on each minute boundary, and pauses its timer while the tab is hidden
 * so it costs nothing when YouTube isn't visible.
 */
import { createInstaller } from '../core/installer.ts';
import { onAbort, onWatchSession, scheduleAbortableTimeout } from '../core/lifecycle.ts';
import { observeBodyMutations, PLAYER_SELECTOR } from '../core/player-observer.ts';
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
// While the end line is still coming — the player buffering, the metadata
// loading, the content not yet swapped in for the teaser — the clock reads
// again this often instead of waiting for the next minute boundary.
const END_TIME_RETRY_MS = 1000;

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
// They do not bubble, so they are captured on the document — which is what
// lets a replacement <video> re-render the clock without being subscribed.
const DOCUMENT_VIDEO_EVENTS = [
  'loadedmetadata',
  'play',
  'playing',
  'pause',
  'waiting',
  'seeked',
  'ratechange',
  'durationchange',
  'ended',
  'emptied',
] as const;

function clearScheduledTick(): void {
  tickAbort?.abort();
  tickAbort = null;
}

/** Initializes the always-on 24h overlay clock and Watch end-time projection via `onWatchSession`. */
export const initClock = createInstaller(
  () => {
    const targetDoc = document;
    const host = targetDoc.body ?? targetDoc.documentElement;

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

    let inWatchSession = false;
    // Set at teardown start (deferred last, so it runs first): a session-end
    // renderAndSchedule during unsubscribe must not arm a fresh tick.
    let tornDown = false;

    /**
     * The `<video>` YouTube is playing right now. The element is replaced on
     * every source change (the startup teaser, an ad, then the content), so the
     * clock reads it fresh instead of holding the first one it saw — a stale
     * reference leaves the end line hidden or frozen on the previous duration.
     */
    const currentVideo = (): HTMLVideoElement | null => targetDoc.querySelector?.<HTMLVideoElement>('video') ?? null;

    const isLiveStreamActive = (): boolean => {
      try {
        const player = targetDoc.querySelector?.<YtPlayerElement>(PLAYER_SELECTOR);
        return Boolean(player?.getVideoData?.()?.isLive);
      } catch {
        return false;
      }
    };

    const renderAndSchedule = (): void => {
      clearScheduledTick();
      if (tornDown || !clock.isConnected) return;

      const now = new Date();
      const nextClock = formatClockTime(now);
      if (clockTimeEl.textContent !== nextClock) clockTimeEl.textContent = nextClock;

      // End-time line only while a watch session is active and the video hasn't
      // ended; live streams are excluded inside computeEndTimeLabel.
      const video = currentVideo();
      const isLive = isLiveStreamActive();
      const nextEnd =
        inWatchSession && video && !video.ended
          ? computeEndTimeLabel(now, video.duration, video.currentTime, video.playbackRate, isLive)
          : '';

      const nextEndDisplay = nextEnd ? 'block' : 'none';
      if (endTimeEl.style.display !== nextEndDisplay) endTimeEl.style.display = nextEndDisplay;
      if (endTimeEl.textContent !== nextEnd) endTimeEl.textContent = nextEnd;

      // An empty end line with a session still open means the player has not
      // published a duration yet: keep reading it in a second, so the line
      // appears as soon as playback starts instead of up to a minute later.
      const waitingForEndTime = inWatchSession && !isLive && !video?.ended && nextEnd === '';

      // No timer while hidden: the visibilitychange listener re-renders (and
      // re-arms the timer) when the tab comes back, so nothing drifts.
      if (!targetDoc.hidden) {
        tickAbort = new AbortController();
        scheduleAbortableTimeout(
          renderAndSchedule,
          waitingForEndTime ? END_TIME_RETRY_MS : getNextClockDelayMs(now),
          tickAbort.signal
        );
      }
    };

    const installAbort = new AbortController();
    targetDoc.addEventListener('visibilitychange', renderAndSchedule, { signal: installAbort.signal });
    const unsub = onWatchSession((_videoId, signal) => {
      inWatchSession = true;
      onAbort(signal, () => {
        inWatchSession = false;
        renderAndSchedule();
      });
      renderAndSchedule();
    });

    for (const evt of DOCUMENT_VIDEO_EVENTS) {
      targetDoc.addEventListener?.(evt, renderAndSchedule, { capture: true, signal: installAbort.signal });
    }

    // A <video> removed without a replacement (or inserted before any media
    // event fires on it) triggers no media event at all, so the end line
    // would linger on the detached element until the next minute tick.
    // Re-render only when a mutation actually adds or removes a <video>.
    const nodeContainsVideo = (node: Node): boolean =>
      node.nodeName === 'VIDEO' ||
      (typeof (node as Element).querySelector === 'function' && (node as Element).querySelector('video') !== null);
    observeBodyMutations((mutations) => {
      for (const mutation of mutations) {
        if ([...mutation.addedNodes, ...mutation.removedNodes].some(nodeContainsVideo)) {
          renderAndSchedule();
          return;
        }
      }
    }, installAbort.signal);

    renderAndSchedule();

    // Teardowns are deferred in reverse execution order: dispose() runs LIFO,
    // so uninstall still clears the pending tick and drops the visibilitychange
    // listener (via the install signal) before leaving the Watch session and
    // removing the clock element, and keeps running every teardown even if one
    // throws. The visibilitychange listener is owned by the install
    // AbortController, not by a bare add/removeEventListener pair — a bare
    // remove is skipped if uninstall throws midway, leaking the listener.
    const stack = new DisposableStack();
    stack.defer(() => clock.remove?.());
    stack.defer(unsub);
    stack.defer(() => installAbort.abort());
    stack.defer(() => clearScheduledTick());
    stack.defer(() => {
      tornDown = true;
    });

    return () => stack.dispose();
  },
  () =>
    typeof document !== 'undefined' &&
    !document.getElementById(CLOCK_ID) &&
    !!(document.body ?? document.documentElement)
);
