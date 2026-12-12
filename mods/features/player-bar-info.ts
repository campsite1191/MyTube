/**
 * Player-bar info: remaining time, playback speed, picture quality, and codecs on the Watch bar.
 * YouTube TV shows elapsed time and duration only; this appends the remaining time
 * (`• -m:ss`, usually via a `data-tt-remaining` attribute rendered by injected CSS so the
 * native label text is left alone — except when elapsed and duration share one combined
 * label, where the remaining time is written into the text instead) and annotates the
 * duration label with speed (when != 1x), the active quality label, and the video/audio
 * codecs from the player's stats. It updates only while the bar is visible, throttled to
 * one render per animation frame per second of playback.
 */
import { createInstaller } from '../core/installer.ts';
import { onAbort, onWatchSession, scheduleAbortableTimeout } from '../core/lifecycle.ts';
import { isPlayerBarVisible, observePlayerBar, onVideo, PLAYER_SELECTOR } from '../core/player-observer.ts';
import { injectCss } from '../core/styles.ts';
import type { YtPlayerElement } from '../types/yttv.ts';
import { readStoredStreamingFormats } from '../utils/streaming-formats.ts';
import type { ClockTarget } from './player-bar-format.ts';
import {
  CLOCK_RE,
  computeRemainingText,
  formatDurationLabel,
  formatRemainingLabel,
  parseClockSeconds,
  readActiveCodecsLabel,
  readActiveQualityLabel,
  readPlayingFormatItag,
  resolveCodecsFromFormats,
  TRAILING_CLOCK_RE,
} from './player-bar-format.ts';

const TIME_LABEL_SELECTOR = '[idomkey="time-label"]';
const ELAPSED_SELECTOR = '[idomkey="elapsedTime"]';
const DURATION_SELECTOR = '[idomkey="duration"]';
const TEXT_NODE_TYPE = 3; // Node.TEXT_NODE (numeric fallback avoids ReferenceError when Node is unmocked in tests)

const VIDEO_EVENTS = [
  'timeupdate',
  'durationchange',
  'seeking',
  'seeked',
  'ratechange',
  'resize',
  'loadedmetadata',
] as const;

function findClockTextNode(node: Node): Text | null {
  if (node.nodeType === TEXT_NODE_TYPE) {
    return CLOCK_RE.test(node.nodeValue || '') ? (node as Text) : null;
  }
  const children = node.childNodes;
  if (!children) return null;
  for (const child of children) {
    const hit = findClockTextNode(child);
    if (hit) return hit;
  }
  return null;
}

function toClockTarget(el: Element, isCombinedDurationLabel = false): ClockTarget {
  const htmlEl = el as HTMLElement;
  const textNode = findClockTextNode(htmlEl);
  if (textNode) return { node: textNode, isText: true, el: htmlEl, isCombinedDurationLabel };
  return { node: htmlEl, isText: false, el: htmlEl, isCombinedDurationLabel };
}

function findElapsedTarget(bar: Element): ClockTarget | null {
  for (const direct of bar.querySelectorAll(ELAPSED_SELECTOR)) {
    if (!direct || direct.closest?.('ytlr-storyboard')) continue;
    if (CLOCK_RE.test(direct.textContent || '')) return toClockTarget(direct);
  }
  for (const label of bar.querySelectorAll(TIME_LABEL_SELECTOR)) {
    if (!label || label.closest?.('ytlr-storyboard')) continue;
    const span = label.querySelector(
      '[idomkey="elapsedTime"], [idomkey="position"], [idomkey="time"], [idomkey="current-time"], [idomkey="elapsed"]'
    );
    if (span && CLOCK_RE.test(span.textContent || '')) return toClockTarget(span);
    const dur = label.querySelector(DURATION_SELECTOR);
    if (dur && CLOCK_RE.test(dur.textContent || '')) return toClockTarget(dur, true);
    if (CLOCK_RE.test(label.textContent || '')) return toClockTarget(label);
  }
  return null;
}

function findDurationTarget(bar: Element): ClockTarget | null {
  for (const dur of bar.querySelectorAll(DURATION_SELECTOR)) {
    if (!dur || dur.closest?.('ytlr-storyboard')) continue;
    if (TRAILING_CLOCK_RE.test(dur.textContent || '')) return toClockTarget(dur);
  }
  return null;
}

function readTarget(target: ClockTarget): string {
  return target.isText ? target.node.nodeValue || '' : target.node.textContent || '';
}

function writeTarget(target: ClockTarget, value: string): void {
  if (target.isText) {
    if (target.node.nodeValue !== value) target.node.nodeValue = value;
  } else if (target.node.textContent !== value) {
    target.node.textContent = value;
  }
}

function writeRemainingAttribute(el: HTMLElement, value: string | null): void {
  if (!el.dataset) return;
  if (value) {
    if (el.dataset['ttRemaining'] !== value) el.dataset['ttRemaining'] = value;
  } else if ('ttRemaining' in el.dataset) {
    delete el.dataset['ttRemaining'];
  }
}

function resolveRemainingAttrTarget(elapsedEl: HTMLElement): {
  target: HTMLElement;
  marker: HTMLElement | null;
  isMarker: boolean;
} {
  const marker = elapsedEl.querySelector?.<HTMLElement>('[idomkey="marker-title"]') ?? null;
  const hasMarkerText = Boolean(marker?.textContent?.trim());
  return hasMarkerText && marker
    ? { target: marker, marker, isMarker: true }
    : { target: elapsedEl, marker, isMarker: false };
}

/** Installs remaining-time (`• -m:ss`) and metadata display on the Watch player bar, updating only while visible. */
export const installPlayerBarInfo = createInstaller(
  () => {
    injectCss(`
      /* Player-bar time at 90% white: YouTube's native 70% white (left) /
       * #aaa (right) is too dim over bright frames, while 100% white glares
       * in a dark room. Appended remaining/duration text inherits the host
       * label's tone. (The floating always-on clock in ui/clock.ts stays
       * 100% white: it has no chrome scrim behind it.) */
      ytlr-progress-bar :is([idomkey="elapsedTime"], [idomkey="duration"]) {
        color: rgba(255, 255, 255, 0.9) !important;
      }
      ytlr-progress-bar
        :is(
          [idomkey="elapsedTime"],
          [idomkey="position"],
          [idomkey="time"],
          [idomkey="current-time"],
          [idomkey="elapsed"]
        )[data-tt-remaining]::after {
        content: ' • ' attr(data-tt-remaining);
        color: inherit;
      }
      ytlr-progress-bar [idomkey="marker-title"][data-tt-remaining]::before {
        content: attr(data-tt-remaining) ' • ';
        color: inherit;
      }
    `);

    const unsub = onWatchSession((videoId, signal) => {
      let cachedElapsed: ClockTarget | null = null;
      let cachedDuration: ClockTarget | null = null;
      let desiredElapsed: string | null = null;
      let desiredRemaining: string | null = null;
      let desiredDuration: string | null = null;
      let lastRenderedElapsedRaw: string | null = null;
      let boundVideo: HTMLVideoElement | null = null;
      let videoAbort: AbortController | null = null;
      let boundPlayer: YtPlayerElement | null = null;
      let lastAppliedSec = -1;
      let pendingApply = false;
      let pendingForceRender = false;

      onAbort(signal, () => {
        videoAbort?.abort();
        videoAbort = null;
        boundVideo = null;
        boundPlayer = null;
      });

      const getElapsedTarget = (bar: Element): ClockTarget | null => {
        if (cachedElapsed?.node.isConnected) return cachedElapsed;
        cachedElapsed = findElapsedTarget(bar);
        return cachedElapsed;
      };

      const getDurationTarget = (bar: Element): ClockTarget | null => {
        if (cachedDuration?.node.isConnected) return cachedDuration;
        cachedDuration = findDurationTarget(bar);
        return cachedDuration;
      };

      const bindVideo = (video: HTMLVideoElement): HTMLVideoElement => {
        if (video === boundVideo) return boundVideo;
        videoAbort?.abort();
        boundVideo = video;
        videoAbort = new AbortController();
        const vSignal = videoAbort.signal;
        for (const name of VIDEO_EVENTS) {
          video.addEventListener(name, scheduleRender, { signal: vSignal });
        }
        return boundVideo;
      };

      const resolveLiveVideo = (): HTMLVideoElement | null => {
        const current = document.querySelector<HTMLVideoElement>('video');
        if (current) return bindVideo(current);
        return boundVideo?.isConnected !== false ? boundVideo : null;
      };

      const resolvePlayer = (): YtPlayerElement | null => {
        const player = document.querySelector<YtPlayerElement>(PLAYER_SELECTOR);
        if (player && player !== boundPlayer) {
          boundPlayer = player;
          player.addEventListener?.('onPlaybackQualityChange', scheduleRender, { signal });
        }
        return player ?? boundPlayer;
      };

      /**
       * Codec label for the duration line: the player's own stats first,
       * falling back to the formats recorded from this video's player response,
       * matched by the itag the player reports as decoding.
       */
      const getCodecsLabel = (
        player: YtPlayerElement | null,
        video: HTMLVideoElement,
        qualityLabel: string | null
      ): string | null => {
        try {
          return readActiveCodecsLabel(
            player,
            resolveCodecsFromFormats(
              readStoredStreamingFormats(videoId),
              qualityLabel,
              video.videoHeight,
              readPlayingFormatItag(player)
            )
          );
        } catch {
          return null;
        }
      };

      const render = (
        bar: Element,
        video: HTMLVideoElement,
        labels?: { qualityLabel: string | null; codecsLabel: string | null }
      ): boolean => {
        const elapsedTarget = getElapsedTarget(bar);
        // Live streams have infinite duration, so there is no remaining time — clear any
        // stale label left over from the previous VOD instead of rendering nonsense.
        if (video.duration === Number.POSITIVE_INFINITY) {
          desiredElapsed = null;
          desiredRemaining = null;
          desiredDuration = null;
          lastRenderedElapsedRaw = null;
          if (elapsedTarget && !elapsedTarget.isCombinedDurationLabel) {
            const { target, marker } = resolveRemainingAttrTarget(elapsedTarget.el);
            writeRemainingAttribute(elapsedTarget.el, null);
            writeRemainingAttribute(target, null);
            if (marker) writeRemainingAttribute(marker, null);
          }
          return false;
        }

        let updated = false;
        const durTarget = elapsedTarget?.isCombinedDurationLabel ? null : getDurationTarget(bar);
        const durMatch = durTarget ? readTarget(durTarget).match(TRAILING_CLOCK_RE) : null;
        const durOverride = durMatch ? parseClockSeconds(durMatch[1]) : null;
        const effectiveDuration =
          Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (durOverride ?? 0);

        if (elapsedTarget && effectiveDuration > 0) {
          const rawElapsedBefore = readTarget(elapsedTarget);
          if (elapsedTarget.isCombinedDurationLabel) {
            const nextElapsed = formatRemainingLabel(
              rawElapsedBefore,
              effectiveDuration,
              video.currentTime,
              durOverride,
              true
            );
            if (nextElapsed !== null) {
              desiredElapsed = nextElapsed;
              lastRenderedElapsedRaw = nextElapsed;
              writeTarget(elapsedTarget, nextElapsed);
              updated = true;
            }
          } else {
            const nextRemaining = computeRemainingText(
              rawElapsedBefore,
              effectiveDuration,
              video.currentTime,
              durOverride,
              false
            );
            if (nextRemaining !== null) {
              desiredRemaining = nextRemaining;
              lastRenderedElapsedRaw = rawElapsedBefore;
              const { target, marker, isMarker } = resolveRemainingAttrTarget(elapsedTarget.el);
              if (isMarker) {
                writeRemainingAttribute(elapsedTarget.el, null);
              } else if (marker) {
                writeRemainingAttribute(marker, null);
              }
              writeRemainingAttribute(target, nextRemaining);
              updated = true;
            }
          }
        }

        if (durTarget) {
          const player = resolvePlayer();
          const qualityLabel = labels?.qualityLabel ?? readActiveQualityLabel(player, video);
          const codecsLabel = labels?.codecsLabel ?? getCodecsLabel(player, video, qualityLabel);
          const nextDuration = formatDurationLabel(
            readTarget(durTarget),
            video.playbackRate,
            qualityLabel,
            codecsLabel
          );
          if (nextDuration !== null) {
            desiredDuration = nextDuration;
            writeTarget(durTarget, nextDuration);
            updated = true;
          }
        }

        return updated;
      };

      function scheduleRender(e?: Event): void {
        if (signal.aborted) return;
        if (e?.type !== 'timeupdate') {
          // Non-timeupdate events (seek, rate change, resize) force a render even within the same second.
          pendingForceRender = true;
        }
        if (pendingApply) return;
        const bar = getBar();
        if (!bar || !isPlayerBarVisible(bar)) return;
        pendingApply = true;
        const flush = (): void => {
          const force = pendingForceRender;
          pendingApply = false;
          pendingForceRender = false;
          if (signal.aborted) return;
          const video = resolveLiveVideo();
          const liveBar = getBar();
          if (!video || !liveBar || !isPlayerBarVisible(liveBar)) return;
          const sec = Math.floor(video.currentTime);
          if (!force && sec === lastAppliedSec) return;
          if (render(liveBar, video)) {
            lastAppliedSec = sec;
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(flush);
        } else {
          scheduleAbortableTimeout(flush, 16, signal);
        }
      }

      const getBar = observePlayerBar(
        signal,
        (bar) => {
          if (!isPlayerBarVisible(bar)) return;
          const video = resolveLiveVideo();
          if (!video) return;
          const elapsedTarget = getElapsedTarget(bar);
          const durTarget = elapsedTarget?.isCombinedDurationLabel ? null : getDurationTarget(bar);
          const rawElapsed = elapsedTarget ? readTarget(elapsedTarget) : null;
          const elapsedReady =
            !elapsedTarget ||
            (rawElapsed === lastRenderedElapsedRaw &&
              (elapsedTarget.isCombinedDurationLabel
                ? desiredElapsed !== null && rawElapsed === desiredElapsed
                : desiredRemaining !== null &&
                  resolveRemainingAttrTarget(elapsedTarget.el).target.dataset?.['ttRemaining'] === desiredRemaining));
          // Cheap ready-check first: if YouTube's bar text is still exactly
          // what we rendered and no forced update is pending, skip without
          // asking the player for quality/codec stats. External quality
          // changes arrive via onPlaybackQualityChange, which sets the
          // force flag (handled by the timer path), so skipping here cannot
          // strand a stale label.
          const durTextReady =
            !durTarget ||
            (!pendingForceRender && desiredDuration !== null && readTarget(durTarget) === desiredDuration);
          if (elapsedReady && durTextReady) return;
          const player = durTarget ? resolvePlayer() : null;
          const qualityLabel = durTarget ? readActiveQualityLabel(player, video) : null;
          const codecsLabel = durTarget ? getCodecsLabel(player, video, qualityLabel) : null;
          if (render(bar, video, { qualityLabel, codecsLabel })) {
            pendingForceRender = false;
            lastAppliedSec = Math.floor(video.currentTime);
          }
        },
        {
          characterData: true,
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['hybridnavfocusable', 'class'],
        }
      );

      onVideo((video) => {
        bindVideo(video);
        scheduleRender();
      }, signal);
    });

    return () => {
      unsub();
    };
  },
  () => typeof window !== 'undefined' && typeof document !== 'undefined'
);
