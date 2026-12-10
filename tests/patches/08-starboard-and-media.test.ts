import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getFileDiff, hasAddedLineContaining, hasRemovedLineContaining, loadPatch } from '../helpers/patch-parser.ts';

const PATCH_NAME = '08-starboard-and-media.patch';

describe(PATCH_NAME, () => {
  test('owns solely the 7 HDR/DV, buffer-budget, audio-experiment, capabilities-cache, and AAudio pull-sink files', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/apk/app/src/main/java/dev/cobalt/media/MediaCodecUtil.java',
      'media/base/starboard/experimental_features.h',
      'starboard/android/shared/media_capabilities_cache.cc',
      'starboard/android/shared/media_capabilities_cache.h',
      'starboard/android/shared/player_components_factory.cc',
      'starboard/extension/feature_config.h',
      'starboard/shared/starboard/experimental_features.h',
    ]);
  });

  test('[CP-08-01] recognizes HEVC/DV/HDR10+ HDR profiles and advertises PQ for DV and HDR10+ displays', () => {
    const patch = loadPatch(PATCH_NAME);
    const codecUtil = getFileDiff(patch, 'cobalt/android/apk/app/src/main/java/dev/cobalt/media/MediaCodecUtil.java');
    assert.equal(hasAddedLineContaining(codecUtil, 'private static final String HEVC_MIME_TYPE = "video/hevc";'), true);
    assert.equal(
      hasAddedLineContaining(codecUtil, 'private static final String DOLBY_VISION_MIME_TYPE = "video/dolby-vision";'),
      true
    );
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.HEVCProfileMain10HDR10'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.HEVCProfileMain10HDR10Plus'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.VP9Profile2HDR10Plus'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.VP9Profile3HDR10Plus'), true);
    assert.equal(hasAddedLineContaining(codecUtil, 'CodecProfileLevel.AV1ProfileMain10HDR10Plus'), true);

    const capsCache = getFileDiff(patch, 'starboard/android/shared/media_capabilities_cache.cc');
    assert.equal(
      hasAddedLineContaining(capsCache, 'supported_transfer_ids.insert(kSbMediaTransferIdSmpteSt2084);'),
      true
    );
    for (const hdrType of ['HDR_TYPE_DOLBY_VISION', 'HDR_TYPE_HDR10_PLUS']) {
      const hunk = capsCache.hunks.find((candidate) =>
        candidate.rawLines.some((line) => line.includes(`case ${hdrType}:`))
      );
      assert.ok(hunk, `Expected a hunk for ${hdrType}`);
      const caseIndex = hunk.rawLines.findIndex((line) => line.includes(`case ${hdrType}:`));
      const addedLine = hunk.rawLines[caseIndex + 1];
      assert.equal(addedLine?.startsWith('+'), true, `Expected ${hdrType} to add a transfer ID`);
      assert.equal(addedLine?.includes('kSbMediaTransferIdSmpteSt2084'), true);
    }
  });

  test('[CP-08-02] leaves AreaBasedVideoBufferBudget and AV1 at their disabled upstream defaults', () => {
    const featureConfig = getFileDiff(loadPatch(PATCH_NAME), 'starboard/extension/feature_config.h');
    assert.equal(hasAddedLineContaining(featureConfig, 'AreaBasedVideoBufferBudget'), false);
    assert.equal(hasRemovedLineContaining(featureConfig, 'AreaBasedVideoBufferBudget'), false);
    assert.equal(hasAddedLineContaining(featureConfig, 'kEnableAv1StartupOptimization'), false);
    assert.equal(hasRemovedLineContaining(featureConfig, 'kEnableAv1StartupOptimization'), false);
    // Only the two approved flips: the ExoPlayer SbPlayer and the H264 1080p cap.
    assert.deepEqual(
      featureConfig.hunks.map((hunk) => hunk.added),
      [['STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", true)'], ['                  true)']]
    );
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

  test('[CP-08-07] enables move-based trivial optimizations on the media-layer key read by SbPlayerBridge', () => {
    const patch = loadPatch(PATCH_NAME);
    // SbPlayerBridge reads media::kMediaEnableTrivialOptimizations, so the
    // default must be set in media/base/starboard/experimental_features.h.
    const mediaFeatures = getFileDiff(patch, 'media/base/starboard/experimental_features.h');
    assert.equal(hasRemovedLineContaining(mediaFeatures, '"Media.EnableTrivialOptimizations");'), true);
    assert.equal(hasAddedLineContaining(mediaFeatures, '"Media.EnableTrivialOptimizations", true);'), true);

    // Keep the matching Starboard-layer default for any Starboard consumer.
    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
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

  test('[CP-08-03] enables Av1StartupOptimization only through the media experiment key', () => {
    const patch = loadPatch(PATCH_NAME);
    const featureConfig = getFileDiff(patch, 'starboard/extension/feature_config.h');
    assert.equal(hasAddedLineContaining(featureConfig, 'kEnableAv1StartupOptimization'), false);
    assert.equal(hasRemovedLineContaining(featureConfig, 'kEnableAv1StartupOptimization'), false);

    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
    assert.equal(
      hasRemovedLineContaining(
        expFeatures,
        'kMediaEnableAv1StartupOptimization("Media.EnableAv1StartupOptimization");'
      ),
      true
    );

    const av1Hunk = expFeatures.hunks.find((hunk) =>
      hunk.rawLines.some((line) => line.includes('kMediaEnableAv1StartupOptimization'))
    );
    assert.ok(av1Hunk, 'Expected the media AV1 experiment key hunk');
    const addedKeyIndex = av1Hunk.rawLines.findIndex(
      (line) => line.startsWith('+') && line.includes('kMediaEnableAv1StartupOptimization(')
    );
    assert.notEqual(addedKeyIndex, -1, 'Expected the AV1 experiment key to be added');
    const defaultValueLine = av1Hunk.rawLines[addedKeyIndex + 1];
    assert.equal(defaultValueLine?.startsWith('+'), true, 'Expected an added AV1 default line');
    assert.equal(defaultValueLine?.slice(1).trim(), 'true);');
  });

  test('[CP-08-04] keeps NEON SIMD behind the experiment key and skips 1.0x unchanged-rate resampling', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.equal(patch.files.has('starboard/shared/starboard/player/decoded_audio_internal.cc'), false);

    const expFeatures = getFileDiff(patch, 'starboard/shared/starboard/experimental_features.h');
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.EnableSimdBasedAudioFormatSwitching", true);'), true);
    assert.equal(hasAddedLineContaining(expFeatures, '"Media.SkipAudioResamplingOnUnchangedSampleRate",'), true);
  });

  test('[CP-08-09] caps H264 MediaCodec at 1080p', () => {
    // YouTube's H264 tops out at 1080p, so configuring the decoder's maximum
    // supported size as KEY_MAX_WIDTH/KEY_MAX_HEIGHT reserves memory we never use.
    const featureConfig = getFileDiff(loadPatch(PATCH_NAME), 'starboard/extension/feature_config.h');
    assert.equal(
      hasRemovedLineContaining(featureConfig, 'STARBOARD_FEATURE(kLimitH264MaxVideoSizeTo1080p,'),
      false,
      'the declaration line itself is unchanged; only its default flips'
    );
    const h264Hunk = featureConfig.hunks.find((hunk) =>
      hunk.rawLines.some((line) => line.includes('kLimitH264MaxVideoSizeTo1080p'))
    );
    assert.ok(h264Hunk, 'Expected the H264 max-video-size hunk');
    assert.equal(
      h264Hunk.added.some((line) => line.trim() === 'true)'),
      true,
      'kLimitH264MaxVideoSizeTo1080p must default to true'
    );
    assert.equal(
      h264Hunk.removed.some((line) => line.trim() === 'false)'),
      true,
      'the false default must be replaced, not duplicated'
    );
  });

  test('[CP-08-05] defaults the NDK audio mode to AAudio pull sink (kPullSink) in player_components_factory.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    const factory = getFileDiff(patch, 'starboard/android/shared/player_components_factory.cc');
    assert.equal(hasRemovedLineContaining(factory, '.value_or(static_cast<int>(NdkAudioMode::kDisabled)));'), true);
    assert.equal(hasAddedLineContaining(factory, '.value_or(static_cast<int>(NdkAudioMode::kPullSink)));'), true);
  });

  test('[CP-08-10] gates software decoders on advertised ranges without the JNI size query', () => {
    // Bare codec-support probes (e.g. AV1) must not JNI-query a software
    // decoder's VideoCapabilities: on MediaTek that call stalls for seconds
    // and blocks every AV1 startup, even though playback itself would use
    // the hardware decoder via SbPlayer. The advertised ranges the cache
    // already holds answer the 1080p software gate without it.
    const patch = loadPatch(PATCH_NAME);
    const capsCache = getFileDiff(patch, 'starboard/android/shared/media_capabilities_cache.cc');
    const capsHeader = getFileDiff(patch, 'starboard/android/shared/media_capabilities_cache.h');
    assert.equal(
      hasAddedLineContaining(capsCache, 'bool VideoCodecCapability::IsResolutionInAdvertisedRanges(Size size) const {'),
      true
    );
    assert.equal(hasAddedLineContaining(capsCache, 'video_capability->IsResolutionInAdvertisedRanges('), true);
    assert.equal(
      hasRemovedLineContaining(capsCache, 'video_capability->AreResolutionAndRateSupported(Resolution::k1080p,'),
      true
    );
    // Explicit-size queries also skip the JNI double-check for software
    // entries: that query is the one observed stalling ~5s on MediaTek AV1.
    assert.equal(hasAddedLineContaining(capsCache, 'if (is_software_decoder_) {'), true);
    assert.equal(hasAddedLineContaining(capsHeader, 'bool IsResolutionInAdvertisedRanges(Size size) const;'), true);
    // The JNI-backed check itself stays for hardware entries' explicit-size queries.
    assert.equal(hasRemovedLineContaining(capsCache, 'Java_MediaCodecUtil_areSizeAndRateSupported'), false);
  });
});
