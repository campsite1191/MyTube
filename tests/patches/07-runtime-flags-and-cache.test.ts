import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getFileDiff,
  hasAddedLineContaining,
  hasContextLineContaining,
  hasRemovedLineContaining,
  loadPatch,
} from '../helpers/patch-parser.ts';

const PATCH_NAME = '07-runtime-flags-and-cache.patch';

describe(PATCH_NAME, () => {
  test('owns solely androidtv_flag_map.cc, JavaSwitches.java and its Robolectric test, and cobalt_switch_defaults_android.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/androidtv_flag_map.cc',
      'cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java',
      'cobalt/android/apk/app/src/test/java/dev/cobalt/util/JavaSwitchesTest.java',
      'cobalt/app/cobalt_switch_defaults_android.cc',
    ]);
  });

  test('[CP-07-01] removes --disable-quic to enable HTTP/3 QUIC', () => {
    const flagMap = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(hasRemovedLineContaining(flagMap, 'AppendSwitchIfAbsent(cmd_line, ::switches::kDisableQuic);'), true);
    assert.equal(hasAddedLineContaining(flagMap, 'kDisableQuic'), false);
  });

  test('[CP-07-02] removes PreciseMemoryInfo Blink feature switch', () => {
    const defaults = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/app/cobalt_switch_defaults_android.cc');
    assert.equal(hasRemovedLineContaining(defaults, '{::switches::kEnableBlinkFeatures, "PreciseMemoryInfo"},'), true);
    assert.equal(hasAddedLineContaining(defaults, 'PreciseMemoryInfo'), false);
  });

  test('[CP-07-03] keeps MinorMS and bytecode flushing behind their upstream experiment gates while retaining 64/512 MB old-space limits', () => {
    const flagMap = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(hasAddedLineContaining(flagMap, 'js_flags.push_back(v8_switches::kMinorMs);'), false);
    assert.equal(hasContextLineContaining(flagMap, 'js_flags.push_back(v8_switches::kMinorMs);'), true);
    assert.equal(hasContextLineContaining(flagMap, 'flags::kUseMinorMsForMinorGc'), true);
    assert.equal(hasAddedLineContaining(flagMap, 'kFlushBytecode'), false);
    assert.equal(hasRemovedLineContaining(flagMap, 'kFlushBytecode'), false);
    assert.equal(hasRemovedLineContaining(flagMap, 'kDefaultMaxOldSpaceSizeMb'), false);
  });

  test('[CP-07-04] retains --no-decommit-pooled-pages for 32-bit VAS safety while enabling concurrent V8 marking', () => {
    const defaults = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/app/cobalt_switch_defaults_android.cc');
    assert.equal(hasRemovedLineContaining(defaults, '"--no-concurrent-marking"}'), true);
    assert.equal(hasAddedLineContaining(defaults, '"--no-decommit-pooled-pages"}'), true);
    assert.equal(hasAddedLineContaining(defaults, '--no-concurrent-marking'), false);
  });

  test('[CP-07-05] removes the blanket --enable-low-end-device-mode override and the opt-out key left without it', () => {
    const patch = loadPatch(PATCH_NAME);
    const javaSwitches = getFileDiff(patch, 'cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java');
    assert.equal(hasRemovedLineContaining(javaSwitches, 'BaseSwitches.ENABLE_LOW_END_DEVICE_MODE'), true);
    assert.equal(hasAddedLineContaining(javaSwitches, 'ENABLE_LOW_END_DEVICE_MODE'), false);
    // Removing only the read left a constant nothing consumes, so the key and
    // its javadoc go with the switch.
    assert.equal(
      hasRemovedLineContaining(javaSwitches, 'DISABLE_LOW_END_DEVICE_MODE = "DisableLowEndDeviceMode"'),
      true
    );
    assert.equal(hasRemovedLineContaining(javaSwitches, 'Opts out of --enable-low-end-device-mode.'), true);
    assert.equal(hasAddedLineContaining(javaSwitches, 'DISABLE_LOW_END_DEVICE_MODE'), false);

    // The upstream Robolectric suite keeps compiling and passing: the removed
    // key and the forced-switch expectations go, the rest stays.
    const javaSwitchesTest = getFileDiff(
      patch,
      'cobalt/android/apk/app/src/test/java/dev/cobalt/util/JavaSwitchesTest.java'
    );
    assert.equal(hasRemovedLineContaining(javaSwitchesTest, 'private static final String LOW_END ='), true);
    assert.equal(hasRemovedLineContaining(javaSwitchesTest, 'JavaSwitches.DISABLE_LOW_END_DEVICE_MODE'), true);
    assert.equal(hasRemovedLineContaining(javaSwitchesTest, 'containsExactly(LOW_END, DEFAULT_SCALE)'), true);
    assert.equal(hasAddedLineContaining(javaSwitchesTest, 'LOW_END'), false);
    assert.equal(hasAddedLineContaining(javaSwitchesTest, 'DISABLE_LOW_END_DEVICE_MODE'), false);
  });

  test('[CP-07-06] keeps 64 MB 32-bit GPU ceiling, leaves image-cache limits to upstream, and raises HTTP disk cache to 64 MiB', () => {
    const patch = loadPatch(PATCH_NAME);
    const flagMap = getFileDiff(patch, 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(hasRemovedLineContaining(flagMap, 'kDefaultForceGpuMemAvailableMb[] = "64"'), false);
    assert.equal(hasContextLineContaining(flagMap, '::switches::kCCImageCacheLimitMbs);'), true);
    assert.equal(hasAddedLineContaining(flagMap, 'kDefaultImageDecodeCacheLimitMbs'), false);
    assert.equal(hasAddedLineContaining(flagMap, 'kCCImageCacheLimitMbs'), false);
    assert.equal(
      hasAddedLineContaining(flagMap, 'AppendSwitchIfAbsent(cmd_line, ::switches::kEnableClippedImageScaling);'),
      true
    );

    const defaults = getFileDiff(patch, 'cobalt/app/cobalt_switch_defaults_android.cc');
    // Upstream dropped the built-in 25 MiB cache entry; we add the 64 MiB one.
    assert.equal(hasRemovedLineContaining(defaults, '{switches::kMaxHttpCacheSize, "26214400"},'), false);
    assert.equal(hasAddedLineContaining(defaults, '{switches::kMaxHttpCacheSize, "67108864"},'), true);
    // The temporary NetLog switches were removed: the shell BrowserMainParts
    // never starts a NetLog from them (the -202 host diagnostic lives in
    // patch 08's ssl_client_socket_impl.cc log line instead).
    assert.equal(hasAddedLineContaining(defaults, '{"net-log-capture-mode", "Everything"},'), false);
    assert.equal(
      hasAddedLineContaining(
        defaults,
        '{"net-log-capture-file", "/sdcard/Android/data/com.cobalt.mytube/files/netlog.json"},'
      ),
      false
    );
  });

  test('[CP-07-07] enables dynamic and content-length-aware Mojo pipe sizing without bypassing Blink ResourceLoadScheduler or HTMLPreloadScanner', () => {
    const flagMap = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(
      hasRemovedLineContaining(flagMap, 'if (flag_map.Has(flags::kEnableCobaltDynamicMojoPipeSizing)'),
      true
    );
    assert.equal(hasRemovedLineContaining(flagMap, 'flags::kEnableCobaltContentLengthAwareMojoPipeSizing,'), true);
    assert.equal(
      hasContextLineContaining(flagMap, 'network::features::kCobaltContentLengthAwareMojoPipeSizing.name);'),
      true
    );
    assert.equal(hasRemovedLineContaining(flagMap, 'flags::kCobaltBypassResourceLoadScheduler'), false);
    assert.equal(hasRemovedLineContaining(flagMap, 'flags::kCobaltBypassHtmlPreloadScanner'), false);
  });

  test('[CP-07-08] forces MmapFontCache and leaves AV1, area budget, and memory pressure to their experiment keys', () => {
    const flagMap = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(hasAddedLineContaining(flagMap, 'enable_features.emplace_back(kCobaltMmapFontCacheFeature);'), true);
    assert.equal(hasAddedLineContaining(flagMap, 'kEnableAv1StartupOptimization'), false);
    assert.equal(hasContextLineContaining(flagMap, 'kEnableAv1StartupOptimization'), false);
    assert.equal(
      hasAddedLineContaining(flagMap, 'enable_features.emplace_back(kAreaBasedVideoBufferBudgetFeature);'),
      false
    );
    assert.equal(hasRemovedLineContaining(flagMap, 'kAreaBasedVideoBufferBudgetFeature'), false);
    assert.equal(hasContextLineContaining(flagMap, 'flags::kAreaBasedVideoBufferBudget,'), true);
    assert.equal(
      hasAddedLineContaining(flagMap, 'cmd_line, switches::kAllowCriticalMemoryPressureHandlingInForeground);'),
      false
    );
    assert.equal(hasRemovedLineContaining(flagMap, 'kAllowCriticalMemoryPressureHandlingInForeground'), false);
    assert.equal(hasAddedLineContaining(flagMap, 'kEnableModerateMemoryPressure'), false);
    assert.equal(hasRemovedLineContaining(flagMap, 'kEnableModerateMemoryPressure'), false);
    assert.equal(hasAddedLineContaining(flagMap, 'base::features::kCobaltEnableModerateMemoryPressure.name'), false);
  });

  test('[CP-07-09] keeps clear DV playable while enabling encrypted DV', () => {
    const defaults = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/app/cobalt_switch_defaults_android.cc');
    assert.equal(hasAddedLineContaining(defaults, 'media::kPlatformEncryptedDolbyVision.name'), true);
    assert.equal(
      hasAddedLineContaining(defaults, 'media::kAllowClearDolbyVisionInMseWhenPlatformEncryptedDvEnabled.name'),
      true
    );
  });
});
