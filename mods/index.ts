/**
 * Userscript entrypoint: installs every feature and response transform, in two
 * phases. Sync installs run immediately at document-start (response
 * interception must exist before YouTube's first InnerTube call); the rest wait
 * for DOM readiness and first paint so they never block page load on a slow TV.
 * Each install is isolated — one failure logs and the rest still run.
 */
import { preconnectOrigins, schedulePostFirstPaint, waitForDomReady } from './core/idle-scheduler.ts';
import { installInnertubeInterceptor } from './core/innertube-interceptor.ts';
import { installStyleSheetGuard } from './core/styles.ts';
import { refreshAiSlopList } from './features/ai-slop.ts';
import { installDeArrow } from './features/dearrow.ts';
import { installDisableWhosWatching } from './features/disable-whos-watching.ts';
import { installHdStoryboard } from './features/hd-storyboard.ts';
import { installPlaybackRecovery } from './features/playback-recovery.ts';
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
import { installVoteFocusGuard } from './features/vote-focus-guard.ts';
import { transformInnertubeResponseSync } from './transforms/innertube-response.ts';
import { installThumbnailErrorFallback } from './transforms/thumbnails.ts';
import { initClock } from './ui/clock.ts';
import { installUiHooks } from './ui/install-hooks.ts';

/** One named install step; `name` identifies the feature in logs and tests. */
interface BootstrapInstall {
  name: string;
  run: () => void;
}

/**
 * Runs one install, logging instead of throwing on failure so a single broken
 * feature never takes down the rest of the bootstrap.
 *
 * Every install also reports its outcome on one line, `[MyTube] feature
 * <Name>=ok` or `=failed`, so `adb logcat` on a real TV says which feature
 * threw instead of leaving it to disappear silently.
 */
function runInstall(install: BootstrapInstall): void {
  try {
    install.run();
    console.info(`[MyTube] feature ${install.name}=ok`);
  } catch (error) {
    console.error(`[MyTube] feature ${install.name}=failed`);
    console.error(`[Bootstrap] ${install.name} failed:`, error);
  }
}

/**
 * Installs that must run at document-start: the InnerTube interceptor has to be
 * in place before YouTube's first API call, and the UI hooks before the first
 * user interaction. Order matters only for the interceptor, which goes first.
 * The list download starts here too: it is not cached, so every millisecond it
 * starts earlier is a badge that lands on the first feed.
 */
const SYNC_INSTALLS: BootstrapInstall[] = [
  { name: 'InnertubeInterceptor', run: () => installInnertubeInterceptor(transformInnertubeResponseSync) },
  { name: 'AiSlopListFetch', run: () => void refreshAiSlopList() },
  { name: 'ThumbnailErrorFallback', run: installThumbnailErrorFallback },
  { name: 'TransportControlsStyles', run: installTransportControlsStyles },
  { name: 'VoteFocusGuard', run: installVoteFocusGuard },
  { name: 'UiHooks', run: installUiHooks },
  { name: 'DeArrow', run: installDeArrow },
  { name: 'DisableWhosWatching', run: installDisableWhosWatching },
  { name: 'HdStoryboard', run: installHdStoryboard },
  { name: 'PreferredQualityStorage', run: seedPreferredQualityStorage },
  { name: 'PreferredAudioStorage', run: seedPreferredAudioStorage },
];

/**
 * Installs that can wait until after first paint: they touch the player or the
 * DOM and would only slow down initial load if run eagerly.
 */
const DEFERRED_INSTALLS: BootstrapInstall[] = [
  { name: 'StyleSheets', run: installStyleSheetGuard },
  { name: 'Clock', run: initClock },
  { name: 'PreferredVideoQuality', run: installPreferredVideoQuality },
  { name: 'PlaybackRecovery', run: installPlaybackRecovery },
  { name: 'SponsorBlock', run: installSponsorBlock },
  { name: 'PlayerBarInfo', run: installPlayerBarInfo },
  { name: 'ReturnYouTubeDislike', run: installReturnYouTubeDislike },
  { name: 'RewindOnPause', run: installRewindOnPause },
  { name: 'ShortsMetadata', run: installShortsMetadata },
];

/**
 * Runs the bootstrap: sync installs immediately, then deferred installs once
 * the DOM is ready and first paint has happened. The install lists are
 * parameters so tests can substitute their own. Does nothing outside the
 * top-level frame — the script must not run inside YouTube's iframes.
 *
 * Future on-device diagnostics hook points (intentionally not built yet;
 * see RUNBOOK.md): a debug HUD showing per-install state plus a recent
 * feature-error ring buffer would read its state from runInstall outcomes
 * here, and a localStorage kill-switch consulted in runInstall could
 * disable one misbehaving feature on-device without a rebuild. Add them
 * only when TV-side diagnosis actually needs them.
 */
let bundleErrorListenersWin: object | null = null;

export function bootstrapMods(
  syncInstalls: BootstrapInstall[] = SYNC_INSTALLS,
  deferredInstalls: BootstrapInstall[] = DEFERRED_INSTALLS
): void {
  const win = globalThis.window;
  if (!win || win !== win.top) return;

  // Uncaught bundle errors reach TV logcat only as raw Blink console errors
  // (minified, unprefixed). Re-log them at error level with a [MyTube]
  // prefix so `adb logcat | grep MyTube` finds every failure a feature did
  // not catch itself, with the original error/stack preserved. Registered
  // before any install runs so even bootstrap-time throws are covered.
  if (bundleErrorListenersWin !== win) {
    bundleErrorListenersWin = win;
    win.addEventListener?.('error', (event: ErrorEvent) => {
      console.error(`[MyTube] uncaught error: ${event.message}`, event.error ?? `${event.filename}:${event.lineno}`);
    });
    win.addEventListener?.('unhandledrejection', (event: PromiseRejectionEvent) => {
      console.error('[MyTube] unhandled rejection:', event.reason);
    });
  }

  for (const install of syncInstalls) {
    runInstall(install);
  }

  void waitForDomReady().then(() => {
    // Warm the connections the deferred features will need: the SponsorBlock
    // API is fetched cross-origin, while DeArrow thumbnails load as plain
    // images, so only the first preconnect carries `crossorigin`. The AiSList
    // download is not here: it starts at document-start, before this runs.
    preconnectOrigins(['https://sponsor.ajay.app']);
    preconnectOrigins(['https://dearrow-thumb.ajay.app'], false);
    schedulePostFirstPaint(() => {
      for (const install of deferredInstalls) {
        runInstall(install);
      }
      // Startup marker: the one line that proves the userscript was injected
      // and its deferred installs ran, and the first thing to check in
      // `adb logcat` when a build misbehaves.
      console.info(`[MyTube] userscript active (${syncInstalls.length + deferredInstalls.length} installs)`);
    });
  });
}

bootstrapMods();
