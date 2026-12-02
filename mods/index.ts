import { preconnectOrigins, schedulePostFirstPaint, waitForDomReady } from './core/idle-scheduler.ts';
import { installInnertubeInterceptor } from './core/innertube-interceptor.ts';
import { installDeArrow } from './features/dearrow.ts';
import { installDisableWhosWatching } from './features/disable-whos-watching.ts';
import { installHdStoryboard } from './features/hd-storyboard.ts';
import { installPlayerBarInfo } from './features/player-bar-info.ts';
import {
  installPreferredVideoQuality,
  seedPreferredAudioStorage,
  seedPreferredQualityStorage,
} from './features/preferred-video-quality.ts';
import { installReturnYouTubeDislike } from './features/return-youtube-dislike.ts';
import { installRewindOnPause } from './features/rewind-on-pause.ts';
import { installShortsMetadata } from './features/shorts-metadata.ts';
import { installSponsorBlock } from './features/sponsorblock.ts';
import { installTransportControlsStyles } from './features/transport-controls.ts';
import { transformInnertubeResponseSync } from './transforms/innertube-response.ts';
import { installThumbnailErrorFallback } from './transforms/thumbnails.ts';
import { initClock } from './ui/clock.ts';
import { installUiHooks } from './ui/ui.ts';

export function bootstrapMods(): void {
  const win = globalThis.window;
  if (!win || win !== win.top) return;

  installInnertubeInterceptor(transformInnertubeResponseSync);
  installThumbnailErrorFallback();
  installTransportControlsStyles();
  installUiHooks();
  installDeArrow();
  installDisableWhosWatching();
  installHdStoryboard();
  seedPreferredQualityStorage();
  seedPreferredAudioStorage();

  void waitForDomReady().then(() => {
    preconnectOrigins(['https://sponsor.ajay.app']);
    preconnectOrigins(['https://dearrow-thumb.ajay.app'], false);
    schedulePostFirstPaint(() => {
      initClock();
      installPreferredVideoQuality();
      installSponsorBlock();
      installPlayerBarInfo();
      installReturnYouTubeDislike();
      installRewindOnPause();
      installShortsMetadata();
    });
  });
}

bootstrapMods();
