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
  test('owns solely androidtv_flag_map.cc, JavaSwitches.java, and cobalt_switch_defaults_android.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/androidtv_flag_map.cc',
      'cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java',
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
    assert.equal(hasContextLineContaining(flagMap, 'constexpr char kDefaultMaxOldSpaceSizeMb[] = "512";'), true);
  });

  test('[CP-07-04] retains --no-decommit-pooled-pages for 32-bit VAS safety while enabling concurrent V8 marking', () => {
    const defaults = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/app/cobalt_switch_defaults_android.cc');
    assert.equal(hasRemovedLineContaining(defaults, '"--no-concurrent-marking"}'), true);
    assert.equal(hasAddedLineContaining(defaults, '"--no-decommit-pooled-pages"}'), true);
    assert.equal(hasAddedLineContaining(defaults, '--no-concurrent-marking'), false);
  });

  test('[CP-07-05] removes blanket --enable-low-end-device-mode override from JavaSwitches.java', () => {
    const javaSwitches = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java'
    );
    assert.equal(hasRemovedLineContaining(javaSwitches, 'BaseSwitches.ENABLE_LOW_END_DEVICE_MODE'), true);
    assert.equal(hasAddedLineContaining(javaSwitches, 'ENABLE_LOW_END_DEVICE_MODE'), false);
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
    assert.equal(hasRemovedLineContaining(defaults, '{switches::kMaxHttpCacheSize, "26214400"},'), true);
    assert.equal(hasAddedLineContaining(defaults, '{switches::kMaxHttpCacheSize, "67108864"},'), true);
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

  test('[CP-07-08] forces MmapFontCache and Av1StartupOptimization while keeping area budget and memory pressure experiment-gated', () => {
    const flagMap = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(hasAddedLineContaining(flagMap, 'enable_features.emplace_back(kCobaltMmapFontCacheFeature);'), true);
    assert.equal(
      hasAddedLineContaining(flagMap, 'enable_features.emplace_back(kEnableAv1StartupOptimizationFeature);'),
      true
    );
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
});
