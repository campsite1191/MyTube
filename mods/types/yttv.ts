/**
 * Shapes for YouTube TV's own runtime objects: the player element, the
 * `_yttv` module registry, and the services resolved through it. None of this
 * is a public API — field names come from observing the TV app at runtime, so
 * every member is optional and call sites must check before using it.
 */
import type { InnertubeCommand } from './innertube.ts';

/** The subset of the player's state the mods read (play/pause/ended). */
export interface YtPlayerState {
  isPlaying?: boolean;
  isPaused?: boolean;
  isEnded?: boolean;
  isOrWillBePlaying?: boolean;
}

interface YtVideoData {
  video_id?: string;
  title?: string;
  author?: string;
  isLive?: boolean;
}

/** One entry of `getAvailableQualityData()`: the quality id and its label. */
export interface YtQualityData {
  quality: string;
  qualityLabel: string;
}

/**
 * The YouTube TV player element (`.html5-video-player`) with the methods the
 * mods call. The getters are how features read state without touching the
 * `<video>` element directly; `setPlaybackQualityRange` is the quality lock.
 */
export interface YtPlayerElement extends HTMLElement {
  getPlayerStateObject?: () => YtPlayerState;
  getVideoData?: () => YtVideoData;
  getVideoStats?: () => Record<string, unknown>;
  getStatsForNerds?: () => Record<string, unknown>;
  getPlaybackQuality?: () => string;
  getPlaybackQualityLabel?: () => string;
  getAvailableQualityData?: () => YtQualityData[];
  setPlaybackQualityRange?: (min: string, max: string) => void;
  getSubtitlesUserSettings?: () => Record<string, unknown>;
  updateSubtitlesUserSettings?: (settings: Record<string, unknown>, apply?: boolean) => void;
}

/**
 * The InnerTube client reachable through the `_yttv` service map. `fetch`
 * returns an RxJS-style observable rather than a promise — subscribe, don't
 * await it.
 */
export interface KabukiInnerTubeClient {
  fetch: (req: Record<string, unknown>) => {
    subscribe: (
      onNext: (res: unknown) => void,
      onError?: (err: unknown) => void,
      onComplete?: () => void
    ) => { unsubscribe?: () => void } | undefined;
  };
}

/** The identity service from the `_yttv` service map (account/channel state). */
export interface CurrentIdentityService {
  get: () => Promise<unknown>;
}

/** A `_yttv` entry whose instance owns the app's `resolveCommand` dispatcher. */
export interface YttvResolveCommandHost {
  instance: {
    resolveCommand: (cmd: InnertubeCommand, unused?: unknown) => unknown;
  };
}

declare global {
  interface Window {
    /** YouTube TV's internal module/service registry; the mods' entry point into the app. */
    _yttv?: Record<string, unknown>;
    /** Page config: written before boot and readable through `data_` or `d()`. */
    ytcfg?: {
      data_?: unknown;
      d?: () => unknown;
      [key: string]: unknown;
    };
    yt?: {
      config_?: {
        HL?: string;
        GL?: string;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
  }
}
