/**
 * SponsorBlock for TV: crowd-sourced skip segments on the Watch progress bar, fetched from
 * sponsor.ajay.app by SHA-256 hash prefix (privacy: the server never learns the exact
 * videoId), drawn as colored bars over the progress track and fed to the transport overlay.
 */
import { t } from '../core/i18n.ts';
import {
  isPlayerBarVisible,
  NOOP,
  observeDom,
  observePlayerBar,
  onAbort,
  onWatchSession,
  PLAYER_BAR_SELECTOR,
} from '../core/lifecycle.ts';
import { onVideo } from '../core/player-observer.ts';
import { injectCss } from '../core/styles.ts';
import { buttonRenderer, timelyAction } from '../ui/yt-ui.ts';
import { isRecord } from '../utils/type-guards.ts';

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

/** Segment category enabled by default. `poi_highlight` is a point-of-interest marker, not a skippable range. */
export type SponsorBlockCategory = keyof typeof CATEGORY_SPECS;

type CategorySpec = { color: string; opacity?: string };
const CATEGORY_ENTRIES = Object.entries(CATEGORY_SPECS) as Array<[SponsorBlockCategory, CategorySpec]>;

/** Display style (color/opacity/localized name) for one segment category on the progress bar. */
export interface SponsorBlockBarType {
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
const PROGRESS_TRACK_SELECTOR = 'div[idomkey="slider"], ytlr-progress-bar div[idomkey="progress-bar"]';
const PROGRESS_HOST_SELECTOR = 'ytlr-redux-connect-ytlr-progress-bar';

/** Per-category bar styles, derived from `CATEGORY_SPECS` with localized names (default opacity 0.7). */
export const BAR_TYPES: Readonly<Record<string, SponsorBlockBarType>> = Object.fromEntries(
  CATEGORY_ENTRIES.map(([category, { color, opacity = '0.7' }]) => [
    category,
    { color, opacity, name: t(`sponsorblock.segments.${category}`) },
  ])
);

function resolveSegmentActionType(segment: Pick<SponsorBlockSegment, 'actionType' | 'category'>): string {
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

/** Fetches sorted SponsorBlock segments (`skip`, `poi`) for enabled categories. */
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
  const resp = await fetch(`${SPONSORBLOCK_API_URL}/skipSegments/${videoHash}?${query}`, { signal });
  if (!resp.ok) return [];

  const results = (await resp.json()) as Array<{ videoID: string; segments?: SponsorBlockSegment[] }>;
  const entry = Array.isArray(results) ? results.find((v) => v.videoID === videoId) : undefined;
  return (entry?.segments ?? [])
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

  private lastLayoutKey = '';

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
      this.overlayDuration = 0;
      this.video = null;
    });
  }

  async init(): Promise<SponsorBlockSegment[]> {
    try {
      const segments = await fetchSponsorBlockSegments(this.videoId, this.signal);
      if (this.signal.aborted || segments.length === 0) return [];

      this.segments = segments;

      onVideo((video) => {
        this.video = video;
        video.addEventListener('durationchange', this.durationChangeHandler, { signal: this.signal });
        this.buildOverlay();
      }, this.signal);
      return segments;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return [];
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
    observePlayerBar(mountSignal, (bar) => {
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
let sponsorBlockInstalled = false;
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

/** Installs SponsorBlock segment fetching, progress-bar markers, highlight jump, and manual-skip overlay data. */
export function installSponsorBlock(): () => void {
  if (sponsorBlockInstalled || typeof window === 'undefined' || typeof document === 'undefined') return NOOP;
  sponsorBlockInstalled = true;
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
          callback(segments, true);
        }
      }
    });
  });

  return () => {
    unsub();
    activeVideoId = null;
    activeSegments = [];
    pendingSegmentListeners.clear();
    sponsorBlockInstalled = false;
  };
}

// ---- SponsorBlock overlay actions (moved verbatim from transforms/player-overlays.ts) ----
/**
 * Appends one manual-skip timely action per `skip` segment to `target` (the player
 * overlay's timely-actions list), so the viewer can jump past a segment from the
 * on-screen prompt. POI segments are excluded — they get the highlight button instead.
 */
export function appendSponsorBlockTimelyActions(target: unknown[], segments: readonly SponsorBlockSegment[]): void {
  for (const segment of segments) {
    if (resolveSegmentActionType(segment) !== 'skip') continue;
    target.push(
      timelyAction(
        t('sponsorblock.toasts.skip', { segment: t(`sponsorblock.segments.${segment.category}`) }),
        'SKIP_NEXT',
        {
          clickTrackingParams: null,
          showEngagementPanelEndpoint: {
            customAction: {
              action: 'SKIP',
              parameters: { time: segment.segment[1] },
            },
          },
        },
        segment.segment[0] * 1000,
        segment.segment[1] * 1000 - segment.segment[0] * 1000
      )
    );
  }
}

/**
 * Appends the "skip to highlight" transport button for the first POI segment, unless one
 * is already present. No-op when there is no POI segment — most videos have none.
 */
export function appendSponsorBlockHighlightButton(
  promotedActions: unknown[],
  segments: readonly SponsorBlockSegment[]
): void {
  const alreadyPresent = promotedActions.some(
    (entry) => isRecord(entry) && entry.type === 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT'
  );
  if (alreadyPresent) return;

  const highlight = segments.find((seg) => resolveSegmentActionType(seg) === 'poi');
  if (!highlight) return;

  promotedActions.push({
    type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT',
    button: {
      buttonRenderer: buttonRenderer(t('sponsorblock.toasts.skipToHighlight'), 'SKIP_NEXT', {
        clickTrackingParams: null,
        customAction: {
          action: 'SKIP',
          parameters: { time: highlight.segment[0] },
        },
      }),
    },
  });
}

// ---- SponsorBlock custom-action handler (moved verbatim from ui/resolve-command.ts) ----
/**
 * Handles the `SKIP` custom action emitted by SponsorBlock timely actions and the
 * highlight button: dismisses any open overlay with Escape, then seeks to `params.time`.
 * (Moved verbatim from the `SKIP` case of `customAction` in `ui/resolve-command.ts`.)
 */
export function handleSponsorBlockSkipAction(params: Record<string, unknown> | undefined): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, which: 27, bubbles: true }));
  const video = document.querySelector('video');
  // Guard against malformed segment times: assigning a non-finite value to
  // currentTime throws in the browser, so only finite numbers seek.
  if (video && typeof params?.time === 'number' && Number.isFinite(params.time)) {
    video.currentTime = params.time;
  }
}
