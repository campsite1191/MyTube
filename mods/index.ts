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

interface BootstrapInstall {
  name: string;
  run: () => void;
}

function runInstall(install: BootstrapInstall): void {
  try {
    install.run();
  } catch (error) {
    console.error(`[Bootstrap] ${install.name} failed:`, error);
  }
}

const SYNC_INSTALLS: BootstrapInstall[] = [
  { name: 'InnertubeInterceptor', run: () => installInnertubeInterceptor(transformInnertubeResponseSync) },
  { name: 'ThumbnailErrorFallback', run: installThumbnailErrorFallback },
  { name: 'TransportControlsStyles', run: installTransportControlsStyles },
  { name: 'UiHooks', run: installUiHooks },
  { name: 'DeArrow', run: installDeArrow },
  { name: 'DisableWhosWatching', run: installDisableWhosWatching },
  { name: 'HdStoryboard', run: installHdStoryboard },
  { name: 'PreferredQualityStorage', run: seedPreferredQualityStorage },
  { name: 'PreferredAudioStorage', run: seedPreferredAudioStorage },
];

const DEFERRED_INSTALLS: BootstrapInstall[] = [
  { name: 'Clock', run: initClock },
  { name: 'PreferredVideoQuality', run: installPreferredVideoQuality },
  { name: 'SponsorBlock', run: installSponsorBlock },
  { name: 'PlayerBarInfo', run: installPlayerBarInfo },
  { name: 'ReturnYouTubeDislike', run: installReturnYouTubeDislike },
  { name: 'RewindOnPause', run: installRewindOnPause },
  { name: 'ShortsMetadata', run: installShortsMetadata },
];

export function bootstrapMods(
  syncInstalls: BootstrapInstall[] = SYNC_INSTALLS,
  deferredInstalls: BootstrapInstall[] = DEFERRED_INSTALLS
): void {
  const win = globalThis.window;
  if (!win || win !== win.top) return;

  for (const install of syncInstalls) {
    runInstall(install);
  }

  void waitForDomReady().then(() => {
    preconnectOrigins(['https://sponsor.ajay.app']);
    preconnectOrigins(['https://dearrow-thumb.ajay.app'], false);
    schedulePostFirstPaint(() => {
      for (const install of deferredInstalls) {
        runInstall(install);
      }
    });
  });
}

bootstrapMods();
