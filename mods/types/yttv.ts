import type { InnertubeCommand } from './innertube.ts';

export interface YtPlayerStateObject {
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

export interface YtQualityData {
  quality: string;
  qualityLabel: string;
}

export interface YtPlayerElement extends HTMLElement {
  getPlayerStateObject?: () => YtPlayerStateObject;
  getVideoData?: () => YtVideoData;
  getVideoStats?: () => Record<string, unknown>;
  getPlaybackQuality?: () => string;
  getPlaybackQualityLabel?: () => string;
  getAvailableQualityData?: () => YtQualityData[];
  setPlaybackQualityRange?: (min: string, max: string) => void;
  getSubtitlesUserSettings?: () => Record<string, unknown>;
  updateSubtitlesUserSettings?: (settings: Record<string, unknown>, apply?: boolean) => void;
}

export interface KabukiInnerTubeClient {
  fetch: (req: Record<string, unknown>) => {
    subscribe: (
      onNext: (res: unknown) => void,
      onError?: (err: unknown) => void,
      onComplete?: () => void
    ) => { unsubscribe?: () => void } | undefined;
  };
}

export interface CurrentIdentityService {
  get: () => Promise<unknown>;
}

export interface YttvResolveCommandHost {
  instance: {
    resolveCommand: (cmd: InnertubeCommand, unused?: unknown) => unknown;
  };
}

declare global {
  interface Window {
    _yttv?: Record<string, unknown>;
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
