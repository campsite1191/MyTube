import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getFileDiff,
  hasAddedLineContaining,
  hasContextLineContaining,
  hasRemovedLineContaining,
  loadPatch,
} from '../helpers/patch-parser.ts';

const PATCH_NAME = '08-starboard-and-media.patch';

describe(PATCH_NAME, () => {
  test('owns solely the 6 HDR10+, buffer-budget, AV1 cache, audio DSP, and AAudio pull-sink files', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/apk/app/src/main/java/dev/cobalt/media/MediaCodecUtil.java',
      'starboard/android/shared/media_capabilities_cache.cc',
      'starboard/android/shared/player_components_factory.cc',
      'starboard/extension/feature_config.h',
      'starboard/shared/starboard/experimental_features.h',
      'starboard/shared/starboard/player/decoded_audio_internal.cc',
    ]);
  });

  test('[CP-08-01] adds HDR10+ profile checks in MediaCodecUtil.java and PQ transfer ID in media_capabilities_cache.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    const codecUtil = getFileDiff(patch, 'cobalt/android/apk/app/src/main/java/dev/cobalt/media/MediaCodecUtil.java');
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.VP9Profile2HDR10Plus'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.VP9Profile3HDR10Plus'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.AV1ProfileMain10HDR10Plus'), true);

    const capsCache = getFileDiff(patch, 'starboard/android/shared/media_capabilities_cache.cc');
    assert.equal(
      hasAddedLineContaining(capsCache, 'supported_transfer_ids.insert(kSbMediaTransferIdSmpteSt2084);'),
      true
    );
  });

  test('[CP-08-02] keeps AreaBasedVideoBufferBudget disabled in starboard/extension/feature_config.h', () => {
    const featureConfig = getFileDiff(loadPatch(PATCH_NAME), 'starboard/extension/feature_config.h');
    assert.equal(featureConfig.hunks.length, 1);
    const hunk = featureConfig.hunks[0];
    assert.ok(hunk);
    assert.equal(hasAddedLineContaining(featureConfig, 'AreaBasedVideoBufferBudget'), false);
    assert.equal(hasRemovedLineContaining(featureConfig, 'AreaBasedVideoBufferBudget'), false);
    assert.equal(hunk.added.filter((line) => line.trim() === 'true)').length, 1);
    assert.equal(hasContextLineContaining(featureConfig, 'kEnableAv1StartupOptimization'), true);
  });

  test('[CP-08-06] enables the ExoPlayer-based SbPlayer and the NDK video decoder path', () => {
    const patch = loadPatch(PATCH_NAME);
    const featureConfig = getFileDiff(patch, 'starboard/extension/feature_config.h');
    assert.equal(
      hasRemovedLineContaining(featureConfig, 'STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", false)'),
      true
    );
    assert.equal(
      hasAddedLineContaining(featureConfig, 'STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", true)'),
      true
    );

    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
    assert.equal(hasRemovedLineContaining(expFeatures, 'kMediaNdkVideo("Media.NdkVideo");'), true);
    assert.equal(hasAddedLineContaining(expFeatures, 'kMediaNdkVideo("Media.NdkVideo",'), true);
  });

  test('[CP-08-07] enables move-based trivial optimizations in the video decoder input path', () => {
    const expFeatures = getFileDiff(loadPatch(PATCH_NAME), 'starboard/shared/starboard/experimental_features.h');
    assert.equal(hasRemovedLineContaining(expFeatures, '"Media.EnableTrivialOptimizations");'), true);
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.EnableTrivialOptimizations", true);'), true);
  });

  test('[CP-08-08] enables codec thread improvements and skips the flush on decoder teardown', () => {
    const expFeatures = getFileDiff(loadPatch(PATCH_NAME), 'starboard/shared/starboard/experimental_features.h');
    assert.equal(
      hasRemovedLineContaining(
        expFeatures,
        'kMediaEnableCodecThreadImprovements("Media.EnableCodecThreadImprovements");'
      ),
      true
    );
    assert.equal(
      hasAddedLineContaining(expFeatures, 'kMediaEnableCodecThreadImprovements("Media.EnableCodecThreadImprovements",'),
      true
    );
    assert.equal(hasRemovedLineContaining(expFeatures, '"Media.SkipFlushOnDecoderTeardown");'), true);
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.SkipFlushOnDecoderTeardown", true);'), true);
  });

  test('[CP-08-03] enables Av1StartupOptimization in both feature_config.h and experimental_features.h', () => {
    const patch = loadPatch(PATCH_NAME);
    const featureConfig = getFileDiff(patch, 'starboard/extension/feature_config.h');
    assert.equal(
      featureConfig.hunks[0]?.rawLines.some((line) =>
        line.includes('STARBOARD_FEATURE(kEnableAv1StartupOptimization,')
      ),
      true
    );

    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
    assert.equal(
      hasAddedLineContaining(expFeatures, 'kMediaEnableAv1StartupOptimization("Media.EnableAv1StartupOptimization",'),
      true
    );
  });

  test('[CP-08-04] enables NEON SIMD audio format switching and skips 1.0x unchanged-rate resampling', () => {
    const patch = loadPatch(PATCH_NAME);
    const decodedAudio = getFileDiff(patch, 'starboard/shared/starboard/player/decoded_audio_internal.cc');
    assert.equal(
      hasRemovedLineContaining(decodedAudio, 'constexpr bool kIsSimdBasedAudioFormatSwitchingDefaultEnabled = false;'),
      true
    );
    assert.equal(
      hasAddedLineContaining(decodedAudio, 'constexpr bool kIsSimdBasedAudioFormatSwitchingDefaultEnabled = true;'),
      true
    );

    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.EnableSimdBasedAudioFormatSwitching", true);'), true);
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.SkipAudioResamplingOnUnchangedSampleRate",'), true);
  });

  test('[CP-08-05] defaults the NDK audio mode to AAudio pull sink (kPullSink) in player_components_factory.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    const factory = getFileDiff(patch, 'starboard/android/shared/player_components_factory.cc');
    assert.equal(hasRemovedLineContaining(factory, '.value_or(static_cast<int>(NdkAudioMode::kDisabled)));'), true);
    assert.equal(hasAddedLineContaining(factory, '.value_or(static_cast<int>(NdkAudioMode::kPullSink)));'), true);
  });
});
