import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { StreamingFormatEntry, SubscriptionTab } from '../../mods/transforms/innertube-player.ts';
import {
  dedupeAndSortSubscriptionTabs,
  disableAutoCaptionsInPayload,
  filterStreamingFormats,
  getAudioTier,
  getVideoCodec,
  parseXtags,
  stripAdsFromPayload,
} from '../../mods/transforms/innertube-player.ts';

const encodeXtagEntry = (key: string, val: string): string => {
  const inner = `\x0a${String.fromCharCode(key.length)}${key}\x12${String.fromCharCode(val.length)}${val}`;
  return Buffer.from(`\x0a${String.fromCharCode(inner.length)}${inner}`, 'latin1').toString('base64url');
};

describe('parseXtags', () => {
  test('decodes plain-text key=value strings and base64url protobuf xtags safely', () => {
    assert.deepEqual(parseXtags(undefined), {});
    assert.deepEqual(parseXtags(''), {});

    assert.deepEqual(parseXtags('acont=original:drc=0:vb=1;noequals;=missingkey;emptyval= ; =1;lang=en-US'), {
      acont: 'original',
      drc: '0',
      vb: '1',
      lang: 'en-us',
    });

    // Real YouTube base64url protobuf captured from /youtubei/v1/player
    assert.deepEqual(parseXtags('ChEKBWFjb250EghvcmlnaW5hbAoICgNkcmMSATEKDQoEbGFuZxIFZW4tVVM'), {
      acont: 'original',
      drc: '1',
      lang: 'en-us',
    });

    // Handles base64url -/_ chars, skipped non-0x0a outer tags, unknown inner tags, missing key/value, truncated lengths, and invalid base64
    const withSkippedOuter = Buffer.from([
      0x12, 0x03, 0xfb, 0xff, 0xef, 0x0a, 0x0a, 0x0a, 0x02, 0x76, 0x62, 0x18, 0x01, 0x31, 0x12, 0x01, 0x31, 0x0a, 0x04,
      0x12, 0x02, 0x78, 0x79,
    ]).toString('base64url');
    assert.deepEqual(parseXtags(withSkippedOuter), { vb: '1' });

    const onlyKeyNoVal = Buffer.from([0x0a, 0x04, 0x0a, 0x02, 0x76, 0x62]).toString('base64url');
    assert.deepEqual(parseXtags(onlyKeyNoVal), {});

    const truncatedOuter = Buffer.from([0x0a, 0x20, 0x0a, 0x01, 0x61]).toString('base64url');
    assert.deepEqual(parseXtags(truncatedOuter), {});

    const truncatedInner = Buffer.from([0x0a, 0x03, 0x0a, 0x05, 0x61]).toString('base64url');
    assert.deepEqual(parseXtags(truncatedInner), {});

    assert.deepEqual(parseXtags('!!!'), {});
  });
});

describe('getAudioTier and filterStreamingFormats', () => {
  test('ranks 7.1 > 5.1 > Clean Stereo > Voice Boost > DRC across boolean, plain, and protobuf tags', () => {
    const drc: StreamingFormatEntry = { mimeType: 'audio/mp4', isDrc: true, audioChannels: 2 };
    const drcDisabledTag: StreamingFormatEntry = { mimeType: 'audio/mp4', xtags: 'drc=0', audioChannels: 2 };
    const drcProto: StreamingFormatEntry = { mimeType: 'audio/mp4', xtags: encodeXtagEntry('drc', '1') };
    const stereo: StreamingFormatEntry = { mimeType: 'audio/mp4', audioChannels: 2 };
    const voiceBoost: StreamingFormatEntry = { mimeType: 'audio/mp4', xtags: 'vb=1', audioChannels: 2 };
    const voiceBoostProto: StreamingFormatEntry = { mimeType: 'audio/mp4', xtags: encodeXtagEntry('vb', '1') };
    const voiceBoostProp: StreamingFormatEntry = { mimeType: 'audio/mp4', isVb: true, audioChannels: 2 };
    const voiceBoostLegacyProp: StreamingFormatEntry = { mimeType: 'audio/mp4', isVoiceBoost: true, audioChannels: 2 };
    const voiceBoostDisabled: StreamingFormatEntry = { mimeType: 'audio/mp4', xtags: 'vb=0', audioChannels: 2 };
    const voiceBoostName: StreamingFormatEntry = {
      mimeType: 'audio/mp4',
      audioTrack: { id: 'en.4', displayName: 'English Voice Boost' },
    };
    const surround51: StreamingFormatEntry = { mimeType: 'audio/mp4; codecs="ec-3"', audioChannels: 6 };
    const surround71: StreamingFormatEntry = { mimeType: 'audio/mp4', audioChannels: 8 };

    assert.equal(getAudioTier(surround71), 1);
    assert.equal(getAudioTier(surround51), 2);
    assert.equal(getAudioTier(stereo), 3);
    assert.equal(getAudioTier(drcDisabledTag), 3);
    assert.equal(getAudioTier(voiceBoostDisabled), 3);
    assert.equal(getAudioTier(voiceBoost), 4);
    assert.equal(getAudioTier(voiceBoostProto), 4);
    assert.equal(getAudioTier(voiceBoostProp), 4);
    assert.equal(getAudioTier(voiceBoostLegacyProp), 4);
    assert.equal(getAudioTier(voiceBoostName), 4);
    assert.equal(getAudioTier(drc), 5);
    assert.equal(getAudioTier(drcProto), 5);

    // Demotes codecs rejected by MediaSource.isTypeSupported (or throwing) below Clean Stereo.
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    globals['MediaSource'] = {
      isTypeSupported: (mime: string) => {
        if (mime.includes('throw')) throw new Error('bad mime');
        return !mime.includes('ec-3');
      },
    };
    try {
      assert.equal(getAudioTier(surround51), 6);
      assert.equal(getAudioTier({ mimeType: 'audio/mp4; codecs="throw"', audioChannels: 6 }), 6);
      assert.equal(getAudioTier(stereo), 3);
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });

  test('preserves all video/audio formats and ranks Original > Surround > Clean Stereo > Voice Boost > DRC', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"' },
      { itag: 248, mimeType: 'video/webm; codecs="vp9"' },
      {
        itag: 142,
        mimeType: 'audio/mp4',
        xtags: 'drc=1',
        audioChannels: 2,
        audioTrack: { id: 'es.1', displayName: 'Spanish', audioIsDefault: true },
      },
      {
        itag: 144,
        mimeType: 'audio/mp4',
        isVb: true,
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
      },
      {
        itag: 141,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'es.1', displayName: 'Spanish', audioIsDefault: true },
      },
      {
        itag: 140,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
      },
      {
        itag: 258,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 384000,
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
      },
      {
        itag: 143,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'fr.1', displayName: 'French', audioIsDefault: false },
      },
    ];

    const filtered = filterStreamingFormats(formats);
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [248, 137, 258, 140, 144, 141, 142, 143]
    );
    assert.equal(filtered[2]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[3]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[4]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[5]?.audioTrack?.audioIsDefault, false);
    assert.equal(filtered[6]?.audioTrack?.audioIsDefault, false);
    assert.equal(filtered[7]?.audioTrack?.audioIsDefault, false);

    // Covers missing mimeType/audioTrack/channels/bitrate, bestChannels track tie-break, multiple original tracks, and video-only fallback.
    assert.equal(getAudioTier({} as StreamingFormatEntry), 3);
    assert.deepEqual(filterStreamingFormats([{ itag: 137, mimeType: 'video/mp4' }]), [
      { itag: 137, mimeType: 'video/mp4' },
    ]);

    const multiEdgeFormats: StreamingFormatEntry[] = [
      null as unknown as StreamingFormatEntry,
      { itag: 501, mimeType: 'audio/mp4', audioTrack: { id: 'no-orig.1' } },
      { itag: 507, mimeType: 'audio/mp4', audioTrack: { id: 'no-orig.1', displayName: 'Filled Name' } },
      { itag: 502, mimeType: 'audio/mp4', audioChannels: 1, audioTrack: { id: 'mono.2', displayName: 'Mono' } },
      { itag: 508, mimeType: 'audio/mp4', audioChannels: 2, audioTrack: { id: 'mono.2', displayName: 'Mono' } },
      {
        itag: 503,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'best.4', displayName: 'Best original' },
      },
      {
        itag: 504,
        mimeType: 'audio/mp4',
        xtags: encodeXtagEntry('drc', '1'),
        audioTrack: { id: 'orig2.4', displayName: 'Alt Original', audioIsDefault: false },
      },
      {
        itag: 505,
        mimeType: 'audio/mp4',
        audioChannels: 4,
        bitrate: 192000,
        audioTrack: { id: 'orig2.4', displayName: 'Alt Original', audioIsDefault: true },
      },
      { itag: 506, mimeType: 'audio/mp4' },
    ];
    const multiOut = filterStreamingFormats(multiEdgeFormats);
    assert.equal(multiOut[0]?.audioTrack?.id, 'orig2.4');

    const noTrackIdFormats: StreamingFormatEntry[] = [
      { itag: 601, mimeType: 'audio/mp4', audioChannels: 2 },
      { itag: 602, mimeType: 'audio/mp4', bitrate: 64000 },
      { itag: 603, mimeType: 'audio/mp4', audioChannels: 2, bitrate: 128000 },
    ];
    assert.deepEqual(
      filterStreamingFormats(noTrackIdFormats).map((f) => f.itag),
      [603, 601, 602]
    );
  });

  test('detects acont protobuf tags, deprioritizes descriptive and auto-dubbed tracks, and preserves non-original sourceDefault', () => {
    const ranked = filterStreamingFormats([
      // Descriptive 5.1 even with ".4 original" must rank last (rank 3).
      {
        itag: 701,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        audioTrack: { id: 'desc.4', displayName: 'English (descriptive) original', audioIsDefault: true },
      },
      // Auto-dubbed track flagged via isAutoDubbed must rank below standard tracks (rank 2).
      {
        itag: 702,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'es-auto.3', displayName: 'Spanish', audioIsDefault: true, isAutoDubbed: true },
      },
      // Standard track without original marker in id/displayName, only via protobuf xtags acont=original.
      {
        itag: 703,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        xtags: encodeXtagEntry('acont', 'original'),
        audioTrack: { id: 'ja.1', displayName: 'Japanese', audioIsDefault: false },
      },
      // Auto-dubbed via xtags acont=dubbed-auto.
      {
        itag: 704,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        xtags: encodeXtagEntry('acont', 'dubbed-auto'),
        audioTrack: { id: 'fr.3', displayName: 'French', audioIsDefault: false },
      },
      // Human dub.
      {
        itag: 705,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'de.3', displayName: 'German', audioIsDefault: false },
      },
    ]);

    assert.deepEqual(
      ranked.map((f) => f.audioTrack?.id),
      ['ja.1', 'de.3', 'es-auto.3', 'fr.3', 'desc.4']
    );
    assert.equal(ranked[0]?.audioTrack?.audioIsDefault, true);
    assert.equal(ranked[1]?.audioTrack?.audioIsDefault, false);

    // Non-original sourceDefault beats higher-tier dubbed 5.1 track in both input orders.
    const defaultVsSurroundA = filterStreamingFormats([
      {
        itag: 801,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'hi.1', displayName: 'Hindi', audioIsDefault: true },
      },
      {
        itag: 802,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        audioTrack: { id: 'es.1', displayName: 'Spanish', audioIsDefault: false },
      },
    ]);
    assert.equal(defaultVsSurroundA[0]?.audioTrack?.id, 'hi.1');

    const defaultVsSurroundB = filterStreamingFormats([
      {
        itag: 802,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        audioTrack: { id: 'es.1', displayName: 'Spanish', audioIsDefault: false },
      },
      {
        itag: 801,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'hi.1', displayName: 'Hindi', audioIsDefault: true },
      },
    ]);
    assert.equal(defaultVsSurroundB[0]?.audioTrack?.id, 'hi.1');

    // Multiple original tracks of equal tier/channels break ties by sourceDefault regardless of input order,
    // plus later formats in the same track propagating isDescriptive / isAutoDubbed / isOriginal.
    const origTieA = filterStreamingFormats([
      {
        itag: 810,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'orig-a.4', displayName: 'Same', audioIsDefault: true },
      },
      {
        itag: 811,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'orig-b.4', displayName: 'Same', audioIsDefault: false },
      },
    ]);
    assert.equal(origTieA[0]?.audioTrack?.id, 'orig-a.4');

    const origTieB = filterStreamingFormats([
      {
        itag: 811,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'orig-b.4', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 810,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'orig-a.4', displayName: 'Same', audioIsDefault: true },
      },
    ]);
    assert.equal(origTieB[0]?.audioTrack?.id, 'orig-a.4');

    const aggregatedFlags = filterStreamingFormats([
      { itag: 901, mimeType: 'audio/mp4', audioTrack: { id: 'agg-desc', displayName: 'English' } },
      {
        itag: 902,
        mimeType: 'audio/mp4',
        xtags: encodeXtagEntry('acont', 'descriptive'),
        audioTrack: { id: 'agg-desc', displayName: 'English' },
      },
      { itag: 903, mimeType: 'audio/mp4', audioTrack: { id: 'agg-auto', displayName: 'Auto-dubbed Audio' } },
      {
        itag: 904,
        mimeType: 'audio/mp4',
        audioTrack: { id: 'agg-auto', displayName: 'Auto-dubbed Audio', isAutoDubbed: true },
      },
      { itag: 905, mimeType: 'audio/mp4', audioTrack: { id: 'agg-orig', displayName: 'Studio' } },
      {
        itag: 906,
        mimeType: 'audio/mp4',
        xtags: encodeXtagEntry('acont', 'original'),
        audioTrack: { id: 'agg-orig', displayName: 'Studio' },
      },
    ]);
    assert.equal(aggregatedFlags[0]?.audioTrack?.id, 'agg-orig');
    assert.equal(aggregatedFlags.at(-1)?.audioTrack?.id, 'agg-desc');
  });

  test('breaks audio track ties by channels, sourceDefault, bitrate, and original input order', () => {
    const tieFormats: StreamingFormatEntry[] = [
      {
        itag: 301,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'a.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 302,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'b.1', displayName: 'Same', audioIsDefault: true },
      },
      {
        itag: 303,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 96000,
        audioTrack: { id: 'c.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 304,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 256000,
        audioTrack: { id: 'c.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 305,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 384000,
        audioTrack: { id: 'a.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 306,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 64000,
        audioTrack: { id: 'a.1', displayName: 'Same', audioIsDefault: false },
      },
    ];

    const ranked = filterStreamingFormats(tieFormats);
    assert.equal(ranked[0]?.audioTrack?.id, 'b.1');
    assert.equal(ranked[0]?.audioTrack?.audioIsDefault, true);

    const noDefaultTie = filterStreamingFormats(
      tieFormats.map((fmt) => ({
        ...fmt,
        audioTrack: { ...fmt.audioTrack, audioIsDefault: false },
      }))
    );
    assert.equal(noDefaultTie[0]?.audioTrack?.id, 'a.1');
    assert.deepEqual(
      noDefaultTie.filter((f) => f.audioTrack?.id === 'a.1').map((f) => f.itag),
      [305, 301, 306]
    );

    const sameNonBestRanked = filterStreamingFormats([
      {
        itag: 401,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'best.4', displayName: 'Original', audioIsDefault: false },
      },
      {
        itag: 402,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'dup.2', displayName: 'Alt', audioIsDefault: false },
      },
      {
        itag: 403,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'dup.1', displayName: 'Alt', audioIsDefault: false },
      },
    ]);
    assert.deepEqual(
      sameNonBestRanked.map((f) => f.itag),
      [401, 402, 403]
    );
  });

  test('does not mutate the input formats when marking the best audio track as default', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"' },
      {
        itag: 140,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'es.1', displayName: 'Spanish', audioIsDefault: true },
      },
      {
        itag: 141,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
      },
    ];

    const filtered = filterStreamingFormats(formats);

    // The input objects are untouched: the Spanish track stays default and the
    // English track stays non-default on the caller's objects.
    assert.equal(formats[1]?.audioTrack?.audioIsDefault, true);
    assert.equal(formats[2]?.audioTrack?.audioIsDefault, false);
    // The returned copies carry the flipped flags (English original wins) on
    // fresh objects, and video formats pass through unchanged.
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [137, 141, 140]
    );
    assert.equal(filtered[1]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[2]?.audioTrack?.audioIsDefault, false);
    assert.notStrictEqual(filtered[1], formats[2]);
    assert.notStrictEqual(filtered[1]?.audioTrack, formats[2]?.audioTrack);
    assert.notStrictEqual(filtered[2], formats[1]);
    assert.notStrictEqual(filtered[2]?.audioTrack, formats[1]?.audioTrack);
    assert.strictEqual(filtered[0], formats[0]);
  });
});

describe('getVideoCodec and video format ordering', () => {
  test('classifies AV1, VP9 (incl. HDR profile), HEVC, Dolby Vision, H.264, and everything else', () => {
    assert.equal(getVideoCodec('video/mp4; codecs="av01.0.12M.08"'), 'av1');
    assert.equal(getVideoCodec('video/mp4; codecs="av01.0.12M.10"'), 'av1');
    assert.equal(getVideoCodec('video/webm; codecs="vp9"'), 'vp9');
    assert.equal(getVideoCodec('video/mp4; codecs="vp09.00.51.08"'), 'vp9');
    assert.equal(getVideoCodec('video/mp4; codecs="vp09.02.51.10"'), 'vp9');
    assert.equal(getVideoCodec('video/mp4; codecs="hev1.1.6.L150.B0"'), 'hevc');
    assert.equal(getVideoCodec('video/mp4; codecs="hvc1.1.6.L150.B0"'), 'hevc');
    assert.equal(getVideoCodec('video/mp4; codecs="dvh1.05.1"'), 'dv');
    assert.equal(getVideoCodec('video/mp4; codecs="dvhe.05.1"'), 'dv');
    assert.equal(getVideoCodec('video/mp4; codecs="dva1.0"'), 'dv');
    assert.equal(getVideoCodec('video/mp4; codecs="dvav.0"'), 'dv');
    assert.equal(getVideoCodec('video/mp4; codecs="avc1.640033"'), 'avc1');
    assert.equal(getVideoCodec('video/webm; codecs="vp8"'), 'other');
    assert.equal(getVideoCodec(undefined), 'other');
    assert.equal(getVideoCodec('video/mp4'), 'other');
    assert.equal(getVideoCodec('video/mp4; codecs=","'), 'other');
    assert.equal(getVideoCodec('video/mp4; codecs="av01.0.05M.08, mp4a.40.2"'), 'av1');
    assert.equal(getVideoCodec('video/mp4; CODECS="AV01.0.12M.08"'), 'av1');
  });

  test('orders by resolution, then codec tier, keeping server order within a tier, with H.264 as fallback', () => {
    const formats: StreamingFormatEntry[] = [
      // 1080p has a higher bitrate than 2160p here, but resolution still wins.
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 30_000_000 },
      { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 25_000_000 },
      { itag: 303, mimeType: 'video/webm; codecs="vp9"', height: 1080, bitrate: 5_000_000 },
      { itag: 399, mimeType: 'video/mp4; codecs="av01.0.05M.08"', height: 1080, bitrate: 6_000_000 },
      // Same height and tier: stable server order.
      { itag: 249, mimeType: 'video/webm; codecs="vp9"', height: 1440, bitrate: 10_000_000 },
      { itag: 700, mimeType: 'video/mp4; codecs="av01.0.12M.08"', height: 1440, bitrate: 10_000_000 },
      // At 2160p AV1 carries the higher bitrate, but server order (VP9
      // offered first) wins within the tier: bitrate no longer re-ranks.
      { itag: 248, mimeType: 'video/webm; codecs="vp9"', height: 2160, bitrate: 18_000_000 },
      { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 25_000_000 },
      // Missing height sinks to the end of its support group.
      { itag: 163, mimeType: 'video/webm; codecs="vp9"', height: 720, bitrate: 1_000_000 },
      { itag: 161, mimeType: 'video/webm; codecs="vp9"', height: 720 },
      { itag: 162, mimeType: 'video/mp4; codecs="av01.0.12M.08"', bitrate: 40_000_000 },
      { itag: 160, mimeType: 'video/mp4; codecs="avc1.640028"' },
      { itag: 140, mimeType: 'audio/mp4', audioChannels: 2 },
    ];

    assert.deepEqual(
      filterStreamingFormats(formats).map((f) => f.itag),
      [248, 701, 249, 700, 303, 399, 137, 266, 163, 161, 162, 160, 140]
    );
  });

  test('keeps video-only lists ordered without an audio tail', () => {
    assert.deepEqual(
      filterStreamingFormats([
        { itag: 337, mimeType: 'video/mp4; codecs="vp09.02.51.10"', height: 2160, bitrate: 20_000_000 },
        { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 18_000_000 },
        { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 2160, bitrate: 24_000_000 },
      ]).map((f) => f.itag),
      [337, 701, 266]
    );
  });

  test('ranks Dolby Vision first at the same height, HEVC with AV1/VP9 in server order, and both above the H.264 fallback', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 2160, bitrate: 24_000_000 },
      // Modern-tier bitrates ascend against server order on purpose: the
      // tier group must keep offered order (248, 701, 300), not re-rank.
      { itag: 248, mimeType: 'video/webm; codecs="vp9"', height: 2160, bitrate: 12_000_000 },
      { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 15_000_000 },
      { itag: 300, mimeType: 'video/mp4; codecs="hev1.1.6.L150.B0"', height: 2160, bitrate: 30_000_000 },
      // Lowest bitrate at this height, but Dolby Vision tier still leads.
      { itag: 301, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 2160, bitrate: 12_000_000 },
      // Higher resolution beats every 2160p tier; lower resolution trails them.
      { itag: 302, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 1080, bitrate: 8_000_000 },
    ];
    assert.deepEqual(
      filterStreamingFormats(formats).map((f) => f.itag),
      [301, 248, 701, 300, 266, 302]
    );

    // A DV format the support probe rejects sinks below every supported
    // format, including a lower-resolution supported one.
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    globals['MediaSource'] = {
      isTypeSupported: (mime: string) => !mime.includes('dvh1'),
    };
    try {
      assert.deepEqual(
        filterStreamingFormats(formats).map((f) => f.itag),
        [248, 701, 300, 266, 301, 302]
      );
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });

  test('ranks probed-supported video first, then resolution, then codec tier (server order within a tier)', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    const probes: string[] = [];
    globals['MediaSource'] = {
      isTypeSupported: (mime: string) => {
        probes.push(mime);
        if (mime.includes('throw')) throw new Error('bad mime');
        // AV1 at 2160p is rejected by this decoder; everything else is supported.
        return !(mime.includes('av01') && mime.includes('height=2160'));
      },
    };
    try {
      const formats: StreamingFormatEntry[] = [
        // Unsupported by probe, so it sinks below every supported format
        // despite being 2160p AV1. Probe carries the extended MSE parameters.
        {
          itag: 701,
          mimeType: 'video/mp4; codecs="av01.0.12M.10"',
          width: 3840,
          height: 2160,
          fps: 30,
          bitrate: 18_000_000,
        },
        // Supported 2160p leads the supported group on resolution alone.
        { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 2160, bitrate: 24_000_000 },
        // Supported 1080p: both in the modern tier, so server order (VP9
        // offered first) leads even though AV1 carries the higher bitrate.
        {
          itag: 248,
          mimeType: 'video/webm; codecs="vp9"',
          width: 1920,
          height: 1080,
          fps: 30,
          bitrate: 8_000_000,
        },
        {
          itag: 399,
          mimeType: 'video/mp4; codecs="av01.0.05M.08"',
          width: 1920,
          height: 1080,
          frameRate: 30,
          bitrate: 9_000_000,
        },
        // No mime to probe counts as supported and never reaches MediaSource.
        { itag: 999, mimeType: '', height: 720, bitrate: 1_000_000 },
        // A throwing probe counts as unsupported; non-modern codec trails AV1 at 2160p.
        { itag: 998, mimeType: 'video/webm; codecs="throw"', height: 2160, bitrate: 30_000_000 },
        // Invalid numeric fields are omitted from the probe (bare-mime probe).
        {
          itag: 997,
          mimeType: 'video/webm; codecs="vp9"',
          width: '1920',
          height: 0,
          fps: Number.NaN,
          bitrate: -1,
        },
      ];
      assert.deepEqual(
        filterStreamingFormats(formats).map((f) => f.itag),
        [266, 248, 399, 999, 997, 701, 998]
      );
      assert.ok(
        probes.includes('video/mp4; codecs="av01.0.12M.10"; width=3840; height=2160; framerate=30; bitrate=18000000')
      );
      assert.ok(probes.includes('video/webm; codecs="vp9"'));
      // itag 399 carries only the legacy `frameRate` field: fallback still probes framerate.
      assert.ok(
        probes.includes('video/mp4; codecs="av01.0.05M.08"; width=1920; height=1080; framerate=30; bitrate=9000000')
      );
      assert.equal(probes.includes(''), false);

      // MediaSource present but without a usable probe: everything counts as
      // supported (fail-open) and same-tier formats keep server order.
      globals['MediaSource'] = {};
      assert.deepEqual(
        filterStreamingFormats([
          { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 18_000_000 },
          { itag: 248, mimeType: 'video/webm; codecs="vp9"', height: 2160, bitrate: 20_000_000 },
        ]).map((f) => f.itag),
        [701, 248]
      );
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });
});

describe('filterStreamingFormats audit edges', () => {
  test('derives height from qualityLabel when height is missing', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    const probes: string[] = [];
    globals['MediaSource'] = {
      isTypeSupported: (mime: string) => {
        probes.push(mime);
        return true;
      },
    };
    try {
      const filtered = filterStreamingFormats([
        // No height field (some TV/SABR shapes): 2160p60 label must still win
        // over a 1080p format despite far lower bitrate.
        { itag: 1, mimeType: 'video/mp4; codecs="avc1.640033"', qualityLabel: '2160p60', bitrate: 1_000_000 },
        { itag: 2, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 50_000_000 },
      ]);
      assert.deepEqual(
        filtered.map((f) => f.itag),
        [1, 2]
      );
      assert.ok(probes.some((m) => m.includes('height=2160')));
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });

  test('keeps every format when all probes fail, ordered by height then tier', () => {
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    globals['MediaSource'] = { isTypeSupported: () => false };
    try {
      const filtered = filterStreamingFormats([
        { itag: 137, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 8_000_000 },
        { itag: 399, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 18_000_000 },
        { itag: 301, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 2160, bitrate: 12_000_000 },
      ]);
      assert.equal(filtered.length, 3);
      assert.deepEqual(
        filtered.map((f) => f.itag),
        [301, 399, 137]
      );
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });

  test('real captured player formats carry fps/height and rank sanely', () => {
    // tv-player-formats.json: reduced adaptiveFormats (ranking-relevant
    // fields only) from real watch payloads — a 2160p60 source and the
    // MrBeast video used for on-TV smokes. Pins the field presence the
    // probe/ranking fixes rely on: real payloads carry `fps` (never
    // `frameRate`) and numeric `height` on every video format.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixture = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-player-formats.json'), 'utf8')
    ) as { videos: Array<{ videoId: string; adaptiveFormats: StreamingFormatEntry[] }> };
    assert.ok(fixture.videos.length >= 2);
    for (const video of fixture.videos) {
      const videoFormats = video.adaptiveFormats.filter((f) => f.mimeType?.startsWith('video/'));
      assert.ok(videoFormats.length > 0, `${video.videoId} carries video formats`);
      for (const format of videoFormats) {
        assert.equal(typeof format.height, 'number', `${video.videoId} itag ${format.itag} height`);
        assert.equal(typeof format['fps'], 'number', `${video.videoId} itag ${format.itag} fps`);
      }
      const filtered = filterStreamingFormats(video.adaptiveFormats);
      assert.equal(filtered.length, video.adaptiveFormats.length);
      const maxHeight = Math.max(...videoFormats.map((f) => f.height as number));
      assert.equal(filtered.find((f) => f.mimeType?.startsWith('video/'))?.height, maxHeight);
    }
  });

  test('real captured Cobalt TV formats carry fps/height and rank by tier, server order within tier', () => {
    // tv-cobalt-formats.json: reduced adaptiveFormats from the Cobalt TV
    // /player response for the MrBeast smoke video, captured on-device via
    // a temporary diag build. Pins the field presence the probe relies on
    // (`fps`, never `frameRate`) on the TV client specifically.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixture = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-cobalt-formats.json'), 'utf8')
    ) as { videoId: string; adaptiveFormats: StreamingFormatEntry[] };
    assert.equal(fixture.videoId, '_c2e1NcI3Sc');
    const videoFormats = fixture.adaptiveFormats.filter((f) => f.mimeType?.startsWith('video/'));
    assert.ok(videoFormats.length > 0);
    for (const format of videoFormats) {
      assert.equal(typeof format.height, 'number', `itag ${format.itag} height`);
      assert.equal(typeof format['fps'], 'number', `itag ${format.itag} fps`);
    }
    const filtered = filterStreamingFormats(fixture.adaptiveFormats);
    assert.equal(filtered.length, fixture.adaptiveFormats.length);
    const at2160 = filtered.filter((f) => f.height === 2160);
    assert.ok(at2160.length >= 2, 'multiple 2160p candidates');
    // Within the modern tier at 2160p, YouTube's server order is kept: the
    // capture offers VP9 (313) before AV1 (401), and nothing re-ranks them.
    assert.deepEqual(
      at2160.slice(0, 2).map((f) => f.itag),
      [313, 401]
    );
  });

  test('clears stale audioIsDefault on named tracks when the winning track has no id', () => {
    const namedDescriptive: StreamingFormatEntry = {
      itag: 142,
      mimeType: 'audio/mp4',
      xtags: 'acont=descriptive',
      audioChannels: 2,
      bitrate: 64_000,
      audioTrack: { id: 'desc.2', displayName: 'Descriptive', audioIsDefault: true },
    };
    const idLess: StreamingFormatEntry = {
      itag: 140,
      mimeType: 'audio/mp4',
      audioChannels: 2,
      bitrate: 128_000,
    };
    const filtered = filterStreamingFormats([
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"' },
      namedDescriptive,
      idLess,
    ]);
    const filteredDescriptive = filtered.find((f) => f.itag === 142);
    assert.equal(filteredDescriptive?.audioTrack?.audioIsDefault, false);
    // Copy-on-write: the source payload object is untouched, and the id-less
    // winner passes through by identity (nothing to mark on it).
    assert.equal(namedDescriptive.audioTrack?.audioIsDefault, true);
    assert.equal(
      filtered.find((f) => f.itag === 140),
      idLess
    );
  });
});

describe('disableAutoCaptionsInPayload', () => {
  test('forces captionsInitialState and audioTracks visibility off', () => {
    const payload: Record<string, unknown> = {
      captions: {
        playerCaptionsTracklistRenderer: {
          captionsInitialState: 'CAPTIONS_INITIAL_STATE_ON_REQUIRED',
          audioTracks: [{ defaultCaptionTrackIndex: 0, visibility: 'ON', hasDefaultTrack: true }],
        },
      },
    };

    disableAutoCaptionsInPayload(payload);
    const tl = (payload['captions'] as Record<string, Record<string, unknown>>)['playerCaptionsTracklistRenderer'];
    assert.equal(tl?.['captionsInitialState'], 'CAPTIONS_INITIAL_STATE_OFF_REQUIRED');
    const track = (tl?.['audioTracks'] as Array<Record<string, unknown>> | undefined)?.[0];
    assert.equal(track?.['visibility'], 'OFF');
    assert.equal(track?.['hasDefaultTrack'], false);
    assert.equal('defaultCaptionTrackIndex' in (track ?? {}), false);

    // Non-array audioTracks, null track entries, playerResponse captions, and missing captions are handled safely.
    disableAutoCaptionsInPayload({});
    disableAutoCaptionsInPayload({
      playerResponse: {
        captions: {
          playerCaptionsTracklistRenderer: { captionsInitialState: 'CAPTIONS_INITIAL_STATE_ON_REQUIRED' },
        },
      },
    });
    const noTracksPayload: Record<string, unknown> = {
      captions: { playerCaptionsTracklistRenderer: { audioTracks: null } },
    };
    disableAutoCaptionsInPayload(noTracksPayload);
    const nullTrackPayload: Record<string, unknown> = {
      captions: { playerCaptionsTracklistRenderer: { audioTracks: [null] } },
    };
    disableAutoCaptionsInPayload(nullTrackPayload);
  });
});

describe('dedupeAndSortSubscriptionTabs', () => {
  test('deduplicates tabs by browseId+params and keeps selected tab first when sorting', () => {
    const tabs: SubscriptionTab[] = [
      {},
      { tabRenderer: {} },
      { tabRenderer: { title: 'Zeta', endpoint: { browseEndpoint: { browseId: 'UCz', params: 'p1' } } } },
      { tabRenderer: { title: 'Alpha', endpoint: { browseEndpoint: { browseId: 'UCa', params: 'p1' } } } },
      { tabRenderer: { title: 'Alpha Dup', endpoint: { browseEndpoint: { browseId: 'UCa', params: 'p1' } } } },
      { tabRenderer: { endpoint: { browseEndpoint: { browseId: 'UCnoTitle' } } } },
      { tabRenderer: { selected: false, tabIdentifier: 'TAB_VIDEOS' } },
      { tabRenderer: { selected: true } },
      { tabRenderer: { selected: true, title: 'SelectedA', endpoint: { browseEndpoint: { browseId: 'UCs' } } } },
      { tabRenderer: { selected: true, title: 'SelectedB', endpoint: { browseEndpoint: { browseId: 'UCs2' } } } },
    ];

    const result = dedupeAndSortSubscriptionTabs(tabs, new Set<string>());
    assert.deepEqual(
      result.slice(0, 3).map((t) => t.tabRenderer?.title ?? ''),
      ['', 'SelectedA', 'SelectedB']
    );
    assert.deepEqual(
      dedupeAndSortSubscriptionTabs(
        [
          { tabRenderer: { selected: true, title: 'Sel', endpoint: { browseEndpoint: { browseId: 'UCs' } } } },
          { tabRenderer: { title: 'Unselected', endpoint: { browseEndpoint: { browseId: 'UCu' } } } },
        ],
        new Set<string>()
      ).map((t) => t.tabRenderer?.title),
      ['Sel', 'Unselected']
    );
  });
});

describe('stripAdsFromPayload', () => {
  test('clears player ad fields and filters Shorts ad entries', () => {
    const payload: Record<string, unknown> = {
      adPlacements: [{ adPlacementRenderer: {} }],
      playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
      adSlots: [{ adSlotRenderer: {} }],
      paidContentOverlay: { paidContentOverlayRenderer: {} },
      entries: [
        null,
        { command: { reelWatchEndpoint: { videoId: 'v1' } } },
        { command: { reelWatchEndpoint: { videoId: 'ad1', adClientParams: { isAd: true } } } },
        { command: { reelWatchEndpoint: { videoId: 'v2', adClientParams: { isAd: false } } } },
      ],
    };

    stripAdsFromPayload(payload);

    assert.deepEqual(payload['adPlacements'], []);
    assert.equal(payload['playerAds'], false);
    assert.deepEqual(payload['adSlots'], []);
    assert.equal(payload['paidContentOverlay'], null);
    assert.equal((payload['entries'] as unknown[]).length, 3);
  });
});
