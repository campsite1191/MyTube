/**
 * SponsorBlock for TV: crowd-sourced skip segments on the Watch progress bar, fetched from
 * sponsor.ajay.app by SHA-256 hash prefix (privacy: the server never learns the exact
 * videoId), drawn as colored bars over the progress track and fed to the transport overlay.
 * Shorts get the same bars (one handler per short); the Watch-only timely actions and
 * highlight button don't apply there — Shorts have no player overlay to host them.
 */
import { t } from '../core/i18n.ts';
import { createInstaller } from '../core/installer.ts';
import { observeDom, onAbort, onShortsSession, onWatchSession } from '../core/lifecycle.ts';
import { isPlayerBarVisible, observePlayerBar, observeVideo, PLAYER_BAR_SELECTOR } from '../core/player-observer.ts';
import { withRequestTimeout } from '../core/request-timeout.ts';
import { injectCss } from '../core/styles.ts';
import { showSubtitleToast } from '../core/yttv-bridge.ts';
import { isRecord } from '../utils/type-guards.ts';
import { isValidSegment } from './sponsorblock-segments.ts';

// Segment colors and opacities matching upstream ajayyy/SponsorBlock (`src/config.ts`).
const CATEGORY_SPECS = {
  sponsor: { color: '#00d400' },
  intro: { color: '#00ffff' },
  outro: { color: '#0202ed' },
  interaction: { color: '#cc00ff' },
  selfpromo: { color: '#ffff00' },
  preview: { color: '#008fd6' },
  filler: { color: '#7300FF', opacity: '0.9' },
  music_offtopic: { color: '#ff9900' },
  poi_highlight: { color: '#ff1684' },
} as const satisfies Record<string, { color: string; opacity?: string }>;

const ENABLED_CATEGORIES: readonly SponsorBlockCategory[] = [
  'sponsor',
  'intro',
  'outro',
  'interaction',
  'selfpromo',
  'poi_highlight',
];

/**
 * Categories skipped automatically when playback enters them. `intro` is
 * deliberately manual-skip so the viewer can choose to watch it; `poi_highlight`
 * is a skip-to marker, not a skip-past range, so it keeps its button instead.
 */
export const AUTO_SKIP_CATEGORIES: readonly SponsorBlockCategory[] = ['sponsor', 'outro', 'interaction', 'selfpromo'];

/** Segment category enabled by default. `poi_highlight` is a point-of-interest marker, not a skippable range. */
export type SponsorBlockCategory = keyof typeof CATEGORY_SPECS;

// `intro` is fetched like the other range categories but stays out of
// AUTO_SKIP_CATEGORIES, so it gets the manual "Skip intro" prompt instead of
// seeking immediately. Any other fetched category outside the auto-skip set
// gets the same prompt; `poi_highlight` remains the highlight button.

type CategorySpec = { color: string; opacity?: string };
const CATEGORY_ENTRIES = Object.entries(CATEGORY_SPECS) as Array<[SponsorBlockCategory, CategorySpec]>;

/** Display style (color/opacity/localized name) for one segment category on the progress bar. */
interface SponsorBlockBarType {
  color: string;
  opacity: string;
  name: string;
}

/** One SponsorBlock segment: a time range in seconds plus its category and action type. */
export interface SponsorBlockSegment {
  UUID: string;
  category: SponsorBlockCategory | string;
  actionType?: string;
  segment: [number, number];
}

const SPONSORBLOCK_API_URL = 'https://sponsor.ajay.app/api';
const SPONSORBLOCK_ACTION_TYPES = ['skip', 'poi'] as const;
// Failure names that mean "no segments this time", not "something broke": the
// caller's navigation abort and the request deadline from withRequestTimeout.
const QUIET_LOAD_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);
const PROGRESS_TRACK_SELECTOR = 'div[idomkey="slider"], ytlr-progress-bar div[idomkey="progress-bar"]';
const PROGRESS_HOST_SELECTOR = 'ytlr-redux-connect-ytlr-progress-bar';

/** Per-category bar styles, derived from `CATEGORY_SPECS` with localized names (default opacity 0.7). */
export const BAR_TYPES: Readonly<Record<string, SponsorBlockBarType>> = Object.fromEntries(
  CATEGORY_ENTRIES.map(([category, { color, opacity = '0.7' }]) => [
    category,
    { color, opacity, name: t(`sponsorblock.segments.${category}`) },
  ])
);

export function resolveSegmentActionType(segment: Pick<SponsorBlockSegment, 'actionType' | 'category'>): string {
  return segment.actionType ?? (segment.category === 'poi_highlight' ? 'poi' : 'skip');
}

/** Hashes `input` with SHA-256 and returns the first `prefixLength` hex chars, for privacy-preserving API lookups: the server gets only the prefix and returns a bucket the caller matches locally. */
export async function computeSha256HexPrefix(input: string, prefixLength = 4): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest, 0, Math.ceil(prefixLength / 2));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, prefixLength);
}

/** Computes a segment's bar position/size as percentages of the video duration, clamped to `[0, duration]`. A POI highlight has no end, so it renders as a thin 1%-wide point marker (shrinking near the end of the track so it stays in bounds; 1% when the duration is unknown). */
export function computeSegmentBarGeometry(segment: SponsorBlockSegment, videoDuration: number) {
  const [start, end] = segment.segment;
  const { color, opacity } = BAR_TYPES[segment.category] ?? { color: 'blue', opacity: '0.7' };
  const isPoi = resolveSegmentActionType(segment) === 'poi' || segment.category === 'poi_highlight';
  if (videoDuration <= 0 || !Number.isFinite(videoDuration)) {
    return {
      leftPercent: 0,
      widthPercent: isPoi ? 1 : 0,
      color,
      opacity,
    };
  }
  const clampedStart = Math.max(0, Math.min(start, videoDuration));
  const clampedEnd = Math.max(clampedStart, Math.min(end, videoDuration));
  const leftPercent = (100 * clampedStart) / videoDuration;
  const widthPercent = isPoi
    ? Math.min(1, Math.max(0, 100 - leftPercent))
    : (100 * (clampedEnd - clampedStart)) / videoDuration;
  return {
    leftPercent,
    widthPercent,
    color,
    opacity,
  };
}

/**
 * Fetches sorted SponsorBlock segments (`skip`, `poi`) for enabled categories.
 * Untrusted response entries and segments that fail `isValidSegment` are
 * dropped instead of trusted.
 */
export async function fetchSponsorBlockSegments(
  videoId: string,
  signal?: AbortSignal,
  categories: readonly SponsorBlockCategory[] = ENABLED_CATEGORIES
): Promise<SponsorBlockSegment[]> {
  if (categories.length === 0) return [];

  const videoHash = await computeSha256HexPrefix(videoId, 4);
  if (signal?.aborted) return [];

  const query = new URLSearchParams({
    categories: JSON.stringify(categories),
    actionTypes: JSON.stringify(SPONSORBLOCK_ACTION_TYPES),
  });
  const resp = await fetch(`${SPONSORBLOCK_API_URL}/skipSegments/${videoHash}?${query}`, {
    signal: withRequestTimeout(signal),
  });
  if (!resp.ok) return [];

  const results: unknown = await resp.json();
  const entry = Array.isArray(results)
    ? results.find((item): item is Record<string, unknown> => isRecord(item) && item['videoID'] === videoId)
    : undefined;
  const rawSegments = entry?.['segments'];
  const segments = Array.isArray(rawSegments) ? rawSegments.filter(isValidSegment) : [];
  return segments
    .map((seg) => ({ ...seg, actionType: resolveSegmentActionType(seg) }))
    .toSorted((a, b) => a.segment[0] - b.segment[0]);
}

/** Per-video owner of the segment overlay: fetches segments, mounts the bar overlay on the progress track, and keeps it aligned/visible as the bar shows, hides, resizes, or gets remounted. One instance per Watch session. */
class SponsorBlockHandler {
  readonly videoId: string;
  private readonly signal: AbortSignal;
  private video: HTMLVideoElement | null = null;
  private waitingForTrack = false;
  private segmentsOverlay: HTMLDivElement | null = null;
  private overlayAbort: AbortController | null = null;
  private overlayDuration = 0;
  private segments: SponsorBlockSegment[] = [];
  /** Skip-action segments in auto-skip categories, prefiltered at load so the per-tick check never re-derives action/category. */
  private autoSkipSegments: SponsorBlockSegment[] = [];
  /** Skip-action segments outside the auto-skip set (intro etc.): shown as a manual prompt chip instead of seeking. */
  private manualSegments: SponsorBlockSegment[] = [];
  private promptChip: HTMLButtonElement | null = null;
  private promptSegment: SponsorBlockSegment | null = null;

  private lastLayoutKey = '';

  /** UUIDs of segments already auto-skipped once this video; rewinds into them are left alone. */
  private autoSkipped = new Set<string>();

  /**
   * Auto-skips `AUTO_SKIP_CATEGORIES` segments when the playhead enters one:
   * seeks to the end and shows a subtitle-only native toast for the category.
   * Only `skip` segments apply (POI markers are points); each skips once per
   * video, and the `now < end` check stops the seek re-triggering at `end`.
   */
  private checkAutoSkip(video: HTMLVideoElement): void {
    const now = video.currentTime;
    if (!Number.isFinite(now)) return;
    this.syncManualPrompt(now);
    for (const segment of this.autoSkipSegments) {
      if (this.autoSkipped.has(segment.UUID)) continue;
      const [start, end] = segment.segment;
      if (now >= start && now < end) {
        this.autoSkipped.add(segment.UUID);
        video.currentTime = end;
        const segmentName = t(`sponsorblock.segments.${segment.category}`);
        showSubtitleToast(t('sponsorblock.toasts.skipped', { segment: segmentName }));
        return;
      }
    }
  }

  /**
   * Shows/hides the manual-skip chip for the segment under the playhead.
   * Kabuki's SbPlayer path does not render timelyActionRenderers prompts
   * (verified on TV: a sync-appended intro prompt never appeared), so the
   * prompt is a plain DOM button instead — created once per session,
   * visible only inside its segment, click seeks past it.
   */
  private syncManualPrompt(now: number): void {
    const segment = this.manualSegments.find((s) => now >= s.segment[0] && now < s.segment[1]);
    if (!segment) {
      this.hidePrompt();
      return;
    }
    if (this.promptSegment?.UUID === segment.UUID && this.promptChip) return;
    this.promptSegment = segment;
    if (!this.promptChip) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.style.cssText =
        'position:fixed;right:4%;bottom:14%;z-index:2147483646;display:none;background:rgba(0,0,0,0.8);' +
        'color:#fff;border:2px solid rgba(255,255,255,0.85);border-radius:999px;padding:10px 22px;' +
        'font-size:18px;cursor:pointer;';
      chip.addEventListener('click', () => {
        if (this.video && this.promptSegment) {
          this.video.currentTime = this.promptSegment.segment[1];
        }
        this.hidePrompt();
      });
      document.body?.appendChild?.(chip);
      this.promptChip = chip;
    }
    this.promptChip.textContent = t('sponsorblock.toasts.skip', {
      segment: t(`sponsorblock.segments.${segment.category}`),
    });
    this.promptChip.style.setProperty('display', 'block', 'important');
  }

  private hidePrompt(): void {
    if (!this.promptSegment && !this.promptChip) return;
    this.promptSegment = null;
    this.promptChip?.style.setProperty('display', 'none', 'important');
  }

  private readonly durationChangeHandler = (): void => {
    const overlay = this.segmentsOverlay;
    if (
      overlay &&
      overlay.isConnected !== false &&
      this.video?.duration &&
      Math.abs(this.video.duration - this.overlayDuration) > 0.5
    ) {
      this.renderSegmentBars(overlay, this.video.duration);
    } else {
      this.buildOverlay();
    }
    this.syncOverlayLayout();
  };

  constructor(videoId: string, signal: AbortSignal) {
    this.videoId = videoId;
    this.signal = signal;
    onAbort(signal, () => {
      this.overlayAbort?.abort();
      this.overlayAbort = null;
      this.segmentsOverlay?.remove();
      this.segmentsOverlay = null;
      this.promptChip?.remove();
      this.promptChip = null;
      this.promptSegment = null;
      this.overlayDuration = 0;
      this.video = null;
    });
  }

  async init(): Promise<SponsorBlockSegment[]> {
    try {
      const segments = await fetchSponsorBlockSegments(this.videoId, this.signal);
      if (this.signal.aborted || segments.length === 0) return [];

      this.segments = segments;
      this.autoSkipSegments = segments.filter(
        (segment) =>
          resolveSegmentActionType(segment) === 'skip' &&
          AUTO_SKIP_CATEGORIES.includes(segment.category as SponsorBlockCategory)
      );
      this.manualSegments = segments.filter(
        (segment) =>
          resolveSegmentActionType(segment) === 'skip' &&
          !AUTO_SKIP_CATEGORIES.includes(segment.category as SponsorBlockCategory)
      );

      // Rebinds when the <video> element is replaced (teaser -> content), so
      // auto-skip and the overlay read the element that is actually playing
      // instead of the detached one first seen.
      observeVideo((video, bindSignal) => {
        this.video = video;
        video.addEventListener('durationchange', this.durationChangeHandler, { signal: bindSignal });
        video.addEventListener('timeupdate', () => this.checkAutoSkip(video), { signal: bindSignal });
        this.buildOverlay();
      }, this.signal);
      return segments;
    } catch (error) {
      // A navigation abort and a request deadline are both expected, quiet
      // outcomes: the segments are simply unavailable for this video, so
      // neither is worth a warning.
      if (error instanceof DOMException && QUIET_LOAD_ERROR_NAMES.has(error.name)) return [];
      console.warn('[SponsorBlock] Failed to load segments:', error);
      return [];
    }
  }

  private findProgressTrack(): Element | null {
    return document.querySelector(PROGRESS_TRACK_SELECTOR);
  }

  private syncOverlayLayout(): void {
    if (!this.segmentsOverlay) return;
    const track = this.findProgressTrack();
    const host = document.querySelector(PROGRESS_HOST_SELECTOR);
    if (!track || !host) return;

    const trackRect = track.getBoundingClientRect?.();
    const hostRect = host.getBoundingClientRect?.();
    if (!trackRect || trackRect.width <= 0 || trackRect.height <= 0) return;

    const left = hostRect && hostRect.width > 0 ? trackRect.left - hostRect.left : trackRect.left;
    const top = hostRect && hostRect.height > 0 ? trackRect.top - hostRect.top : trackRect.top;
    const layoutKey = `${left},${top},${trackRect.width},${trackRect.height}`;
    if (layoutKey === this.lastLayoutKey) return;
    this.lastLayoutKey = layoutKey;
    this.segmentsOverlay.style.setProperty('left', `${left}px`, 'important');
    this.segmentsOverlay.style.setProperty('top', `${top}px`, 'important');
    this.segmentsOverlay.style.setProperty('width', `${trackRect.width}px`, 'important');
    this.segmentsOverlay.style.setProperty('height', `${trackRect.height}px`, 'important');
  }

  private syncOverlayVisibility(overlay: HTMLDivElement, bar?: Element | null): boolean {
    const progressBar = bar ?? document.querySelector(PLAYER_BAR_SELECTOR);
    const visible = isPlayerBarVisible(progressBar);
    const nextDisplay = visible ? 'block' : 'none';
    if (overlay.style.display !== nextDisplay) {
      overlay.style.setProperty('display', nextDisplay, 'important');
    }
    return visible;
  }

  private renderSegmentBars(overlay: HTMLDivElement, duration: number): void {
    const bars = this.segments.map((segment) => {
      const { color, opacity, widthPercent, leftPercent } = computeSegmentBarGeometry(segment, duration);
      const elm = document.createElement('div');
      elm.style.cssText = `background-color: ${color} !important; opacity: ${opacity} !important; height: 100% !important; width: ${widthPercent}% !important; left: ${leftPercent}% !important; position: absolute !important;`;
      return elm;
    });
    overlay.replaceChildren(...bars);
    this.overlayDuration = duration;
  }

  private mountOverlay(track: Element, host: Element, duration: number): void {
    this.overlayAbort?.abort();
    const mountCtrl = new AbortController();
    this.overlayAbort = mountCtrl;
    const mountSignal = mountCtrl.signal;
    this.lastLayoutKey = '';

    const overlay = document.createElement('div');
    overlay.classList.add('ytLrProgressBarSlider', 'ytLrProgressBarSliderRectangularProgressBar');
    overlay.style.cssText =
      'position: absolute !important; z-index: 1 !important; pointer-events: none !important; background-color: rgba(0, 0, 0, 0) !important; width: 72rem !important; left: 4rem !important; height: 0.5rem !important;';

    if (track.classList && !track.classList.contains('ytLrProgressBarSlider')) {
      overlay.classList.add(...track.classList);
    }

    this.segmentsOverlay = overlay;
    this.renderSegmentBars(overlay, duration);
    this.syncOverlayLayout();
    // observePlayerBar fires its callback synchronously on bind, before the overlay is
    // appended below; rebuilding then would recurse into mountOverlay forever.
    let mounted = false;
    observePlayerBar(mountSignal, (bar) => {
      if (!mounted) return;
      if (overlay.isConnected === false) {
        this.buildOverlay();
        return;
      }
      if (this.syncOverlayVisibility(overlay, bar)) {
        this.syncOverlayLayout();
      }
    });
    observeDom(
      host,
      (mutations) => {
        if (mountSignal.aborted) return;
        // YouTube remounts the progress bar host on navigation; if our overlay was removed
        // with it, re-append it instead of rebuilding — the bars and layout are still valid.
        for (const mutation of mutations) {
          for (const removed of mutation.removedNodes) {
            if (removed === overlay) {
              host.appendChild(overlay);
              break;
            }
          }
        }
        if (this.syncOverlayVisibility(overlay)) {
          this.syncOverlayLayout();
        }
      },
      { childList: true },
      mountSignal
    );
    host.appendChild(overlay);
    mounted = true;
  }

  private buildOverlay(): void {
    if (this.segmentsOverlay?.isConnected === false) {
      this.segmentsOverlay = null;
    }
    if (this.segmentsOverlay || !this.video?.duration) return;

    const tryMount = (): boolean => {
      const track = this.findProgressTrack();
      const host = document.querySelector(PROGRESS_HOST_SELECTOR);
      if (!track || !host || !this.video?.duration) return false;
      this.mountOverlay(track, host, this.video.duration);
      return true;
    };

    if (tryMount() || this.waitingForTrack) return;
    this.waitingForTrack = true;
    const observer = observeDom(
      document.body ?? document.documentElement,
      () => {
        if (this.signal.aborted || !this.video?.duration || this.segmentsOverlay || tryMount()) {
          this.waitingForTrack = false;
          observer?.disconnect();
        }
      },
      { childList: true, subtree: true },
      this.signal
    );
  }
}

let activeVideoId: string | null = null;
let activeSegments: readonly SponsorBlockSegment[] = [];
type PendingSegmentListener = (segments: readonly SponsorBlockSegment[], isLateAsync: boolean) => void;
/** Listeners queued by `/next` before `sponsor.ajay.app` responded, bucketed by videoId. A completion only consumes its own video's bucket, so a slow fetch for video A can never swallow video B's listener when navigating A→B quickly. */
const pendingSegmentListeners = new Map<string, PendingSegmentListener[]>();
let sponsorBlockStylesInstalled = false;

function installSponsorBlockStyles(): void {
  if (sponsorBlockStylesInstalled || typeof document === 'undefined') return;
  sponsorBlockStylesInstalled = true;
  injectCss(`
      ytlr-progress-bar :is(.ytLrProgressBarPlayhead, [idomkey="playhead"]) {
        z-index: 2 !important;
      }
    `);
}

/** Returns the loaded segments for `videoId`, or an empty array when nothing is loaded (or the id isn't the active video). */
export function getActiveSponsorBlockSegments(videoId?: string | null): readonly SponsorBlockSegment[] {
  if (!videoId || activeVideoId !== videoId) return [];
  return activeSegments;
}

/** Invokes `callback` immediately if segments are already loaded for `videoId`, or queues it for the active Watch session if `/next` parsed before `sponsor.ajay.app` responded. */
export function onSponsorBlockSegmentsReady(
  videoId: string | null | undefined,
  callback: (segments: readonly SponsorBlockSegment[], isLateAsync: boolean) => void
): void {
  const current = getActiveSponsorBlockSegments(videoId);
  if (current.length > 0) {
    callback(current, false);
    return;
  }
  if (!videoId) return;
  let bucket = pendingSegmentListeners.get(videoId);
  if (!bucket) {
    bucket = [];
    pendingSegmentListeners.set(videoId, bucket);
  }
  bucket.push(callback);
}

/** Installs SponsorBlock segment fetching, progress-bar markers, highlight jump, and manual-skip overlay data. Shorts get bars only, one handler per short. */
export const installSponsorBlock = createInstaller(
  () => {
    installSponsorBlockStyles();
    const unsub = onWatchSession((videoId, signal) => {
      activeVideoId = videoId;
      activeSegments = [];
      // Drop buckets for videos navigated away from; only the current video's listeners can still fire.
      for (const queuedVideoId of pendingSegmentListeners.keys()) {
        if (queuedVideoId !== videoId) pendingSegmentListeners.delete(queuedVideoId);
      }
      onAbort(signal, () => {
        if (activeVideoId === videoId) {
          activeVideoId = null;
          activeSegments = [];
        }
        pendingSegmentListeners.delete(videoId);
      });
      void new SponsorBlockHandler(videoId, signal).init().then((segments) => {
        if (signal.aborted) return;
        activeVideoId = videoId;
        activeSegments = segments;
        // Only this video's bucket is consumed; listeners queued for another video survive.
        const listeners = pendingSegmentListeners.get(videoId) ?? [];
        pendingSegmentListeners.delete(videoId);
        if (segments.length > 0) {
          for (const callback of listeners) {
            try {
              callback(segments, true);
            } catch (error) {
              console.error('[SponsorBlock] Segment listener failed:', error);
            }
          }
        }
      });
    });

    // Shorts have no Watch session, so track them separately, mirroring
    // installPreferredVideoQuality: each swipe navigates to a new
    // `/shorts/<id>` route and gets its own handler, which fetches that
    // short's segments and draws the bars on the progress track. The
    // Watch-only timely actions and highlight button don't apply — Shorts
    // have no player overlay to host them — and Shorts segments are kept
    // out of the active/pending bookkeeping, which feeds Watch overlays only.
    // If Shorts ever use a different progress bar, the handler simply waits
    // for the track and draws nothing — no crash, no visible change.
    const unsubShorts = onShortsSession((nextVideoId, signal) => {
      void new SponsorBlockHandler(nextVideoId, signal).init();
    });

    return () => {
      unsub();
      unsubShorts();
      activeVideoId = null;
      activeSegments = [];
      pendingSegmentListeners.clear();
    };
  },
  () => typeof window !== 'undefined' && typeof document !== 'undefined'
);
