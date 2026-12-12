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

  test('filters audio to original/English/Hindi/Punjabi/Haryanvi first, then orders the winning track', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"' },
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
    // Spanish (even though default-marked) and French are filtered out;
    // only the English original survives. Within it, channels rank first
    // (258 5.1), then clean (140) over Voice Boost (144).
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [137, 258, 140, 144]
    );
    assert.equal(filtered[1]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[2]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[3]?.audioTrack?.audioIsDefault, true);
    // Inputs untouched (copies carry the flags).
    assert.notStrictEqual(filtered[1], formats[5]);
    assert.equal(formats[0]?.itag, 137);

    // Among kept tracks, a manual choice marked on a non-first track wins in both input orders.
    const markedHindi = {
      itag: 801,
      mimeType: 'audio/mp4',
      audioChannels: 2,
      audioTrack: { id: 'hi.1', displayName: 'Hindi', audioIsDefault: true },
    };
    const originalSurround: StreamingFormatEntry = {
      itag: 802,
      mimeType: 'audio/mp4; codecs="ec-3"',
      audioChannels: 6,
      audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
    };
    assert.equal(filterStreamingFormats([originalSurround, markedHindi])[0]?.audioTrack?.id, 'hi.1');
    assert.equal(filterStreamingFormats([markedHindi, originalSurround])[0]?.audioTrack?.id, 'hi.1');

    // An audio format with no audioTrack at all follows the named winner
    // untouched (identity passthrough in the marking copies).
    const untracked: StreamingFormatEntry = { itag: 899, mimeType: 'audio/mp4', audioChannels: 2 };
    const withUntracked = filterStreamingFormats([markedHindi, untracked]);
    assert.equal(withUntracked[0]?.audioTrack?.id, 'hi.1');
    assert.strictEqual(withUntracked[1], untracked);
  });

  test('filters out non-kept languages, then falls back to first offered kept track when none is marked', () => {
    // Spanish auto-dub (es.3) is filtered out. Descriptive-original (desc.4)
    // and acont-original Japanese (ja.1) are kept as originals; with none
    // marked, the first offered kept track (descriptive) wins.
    const ranked = filterStreamingFormats([
      {
        itag: 701,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        audioTrack: { id: 'desc.4', displayName: 'English (descriptive) original', audioIsDefault: false },
      },
      {
        itag: 702,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'es-auto.3', displayName: 'Spanish', audioIsDefault: false, isAutoDubbed: true },
      },
      {
        itag: 703,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        xtags: encodeXtagEntry('acont', 'original'),
        audioTrack: { id: 'ja.1', displayName: 'Japanese', audioIsDefault: false },
      },
    ]);
    assert.deepEqual(
      ranked.map((f) => f.audioTrack?.id),
      ['desc.4', 'ja.1']
    );
    assert.equal(ranked[0]?.audioTrack?.audioIsDefault, true);
    assert.equal(ranked[1]?.audioTrack?.audioIsDefault, false);

    // Within the winning (first offered) track: 7.1/5.1 > clean > Voice Boost > DRC.
    const withinTrack = filterStreamingFormats([
      {
        itag: 901,
        mimeType: 'audio/mp4',
        isVb: true,
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
      {
        itag: 902,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 64000,
        audioTrack: { id: 'hi.1', displayName: 'Track Y', audioIsDefault: false },
      },
      {
        itag: 903,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 64000,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
      {
        itag: 904,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 256000,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
      {
        itag: 905,
        mimeType: 'audio/mp4',
        xtags: 'drc=1',
        audioChannels: 2,
        bitrate: 256000,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
    ]);
    assert.deepEqual(
      withinTrack.map((f) => f.itag),
      [904, 903, 901, 905, 902]
    );

    // Channels rank before processing: a DRC 5.1 beats clean stereo.
    const drcSurround = filterStreamingFormats([
      {
        itag: 911,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
      {
        itag: 912,
        mimeType: 'audio/mp4; codecs="ec-3"',
        xtags: 'drc=1',
        audioChannels: 6,
        audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
      },
    ]);
    assert.deepEqual(
      drcSurround.map((f) => f.itag),
      [912, 911]
    );

    // Unsupported mime sorts last within the winning track regardless of
    // channels (5.1 rejected by MediaSource falls behind clean stereo).
    const globals = globalThis as Record<string, unknown>;
    const prevMediaSource = globals['MediaSource'];
    globals['MediaSource'] = {
      isTypeSupported: (mime: string) => !mime.includes('ec-3'),
    };
    try {
      const withUnsupported = filterStreamingFormats([
        {
          itag: 921,
          mimeType: 'audio/mp4; codecs="ec-3"',
          audioChannels: 6,
          audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
        },
        {
          itag: 922,
          mimeType: 'audio/mp4',
          audioChannels: 2,
          audioTrack: { id: 'en.1', displayName: 'Track X', audioIsDefault: false },
        },
      ]);
      assert.deepEqual(
        withUnsupported.map((f) => f.itag),
        [922, 921]
      );
      // Same pair offered the other way round sorts identically.
      assert.deepEqual(
        filterStreamingFormats([
          {
            itag: 922,
            mimeType: 'audio/mp4',
            audioChannels: 2,
            audioTrack: { id: 'x.1', displayName: 'Track X', audioIsDefault: false },
          },
          {
            itag: 921,
            mimeType: 'audio/mp4; codecs="ec-3"',
            audioChannels: 6,
            audioTrack: { id: 'x.1', displayName: 'Track X', audioIsDefault: false },
          },
        ]).map((f) => f.itag),
        [922, 921]
      );
    } finally {
      if (prevMediaSource === undefined) delete globals['MediaSource'];
      else globals['MediaSource'] = prevMediaSource;
    }
  });

  test('breaks within-track ties by channels, then bitrate, then server order', () => {
    const tieFormats: StreamingFormatEntry[] = [
      {
        itag: 301,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 302,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 128000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 303,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 96000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 304,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 256000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 305,
        mimeType: 'audio/mp4; codecs="ec-3"',
        audioChannels: 6,
        bitrate: 384000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
      {
        itag: 306,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        bitrate: 64000,
        audioTrack: { id: 'en.1', displayName: 'Same', audioIsDefault: false },
      },
    ];

    // Surround tier by bitrate (305 > 304), then stereo by bitrate with the
    // 128k pair keeping server order (301 before 302).
    assert.deepEqual(
      filterStreamingFormats(tieFormats).map((f) => f.itag),
      [305, 304, 301, 302, 303, 306]
    );

    // Id-less formats form one '' track, ordered the same way.
    const noTrackIdFormats: StreamingFormatEntry[] = [
      { itag: 601, mimeType: 'audio/mp4', audioChannels: 2 },
      { itag: 602, mimeType: 'audio/mp4', bitrate: 64000 },
      { itag: 603, mimeType: 'audio/mp4', audioChannels: 2, bitrate: 128000 },
    ];
    assert.deepEqual(
      filterStreamingFormats(noTrackIdFormats).map((f) => f.itag),
      [603, 601, 602]
    );

    // Missing fields and video-only lists pass through untouched.
    assert.equal(getAudioTier({} as StreamingFormatEntry), 3);
    assert.deepEqual(filterStreamingFormats([{ itag: 137, mimeType: 'video/mp4' }]), [
      { itag: 137, mimeType: 'video/mp4' },
    ]);
    assert.deepEqual(
      filterStreamingFormats([null as unknown as StreamingFormatEntry, { itag: 137, mimeType: 'video/mp4' }]).map(
        (f) => f.itag
      ),
      [137]
    );
  });

  test('keeps name-matched languages and name-marked originals, and falls back to all tracks when none match', () => {
    const audio = (itag: number, id: string, displayName: string): StreamingFormatEntry => ({
      itag,
      mimeType: 'audio/mp4',
      audioChannels: 2,
      audioTrack: { id, displayName, audioIsDefault: false },
    });

    // Original signalled only by display name (id is neither ".4" nor a kept language).
    const nameOriginal = filterStreamingFormats([
      audio(1001, 'es.3', 'Spanish'),
      audio(1002, 'ko.1', 'Korean original'),
    ]);
    assert.deepEqual(
      nameOriginal.map((f) => f.itag),
      [1002]
    );
    assert.equal(nameOriginal[0]?.audioTrack?.audioIsDefault, true);

    // Language signalled only by display name (unknown id codes): Punjabi/Haryanvi kept.
    const byName = filterStreamingFormats([
      audio(1011, 'xx.9', 'Punjabi'),
      audio(1012, 'yy.9', 'Haryanvi'),
      audio(1013, 'zz.9', 'Malayalam'),
      // No display name at all: name match falls back to no-match, track drops.
      { itag: 1014, mimeType: 'audio/mp4', audioChannels: 2, audioTrack: { id: 'zz.8', audioIsDefault: false } },
    ]);
    assert.deepEqual(
      byName.map((f) => f.itag),
      [1011, 1012]
    );

    // Language codes pa/bgc in the track id.
    const byCode = filterStreamingFormats([
      audio(1021, 'pa.3', 'Punjabi'),
      audio(1022, 'bgc.3', 'Haryanvi'),
      audio(1023, 'te.3', 'Telugu'),
    ]);
    assert.deepEqual(
      byCode.map((f) => f.itag),
      [1021, 1022]
    );

    // Nothing matches the keep-list: every track is kept (never silent), first offered wins.
    const fallback = filterStreamingFormats([audio(1031, 'fr.1', 'French'), audio(1032, 'es.1', 'Spanish')]);
    assert.deepEqual(
      fallback.map((f) => f.itag),
      [1031, 1032]
    );
    assert.equal(fallback[0]?.audioTrack?.audioIsDefault, true);
  });

  test('does not mutate the input formats when marking the best audio track as default', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080 },
      {
        itag: 141,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: false },
      },
      {
        itag: 140,
        mimeType: 'audio/mp4',
        audioChannels: 2,
        audioTrack: { id: 'hi.1', displayName: 'Hindi', audioIsDefault: false },
      },
    ];

    const filtered = filterStreamingFormats(formats);

    // No track is marked, so the first offered track (English) wins and is
    // marked on the returned copies; the input objects are untouched.
    assert.equal(formats[1]?.audioTrack?.audioIsDefault, false);
    assert.equal(formats[2]?.audioTrack?.audioIsDefault, false);
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [137, 141, 140]
    );
    assert.equal(filtered[1]?.audioTrack?.audioIsDefault, true);
    assert.equal(filtered[2]?.audioTrack?.audioIsDefault, false);
    assert.notStrictEqual(filtered[1], formats[1]);
    assert.notStrictEqual(filtered[1]?.audioTrack, formats[1]?.audioTrack);
    assert.notStrictEqual(filtered[2], formats[2]);
    assert.notStrictEqual(filtered[2]?.audioTrack, formats[2]?.audioTrack);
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

  test('picks codec by tier then bitrate at the first offered height only, leaving the rest in server order', () => {
    const formats: StreamingFormatEntry[] = [
      // First offered video is 2160p, so 2160p is the top group; YouTube
      // lists formats topmost-first, and everything below keeps its place.
      { itag: 248, mimeType: 'video/webm; codecs="vp9"', height: 2160, bitrate: 18_000_000 },
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 30_000_000 },
      { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 25_000_000 },
      { itag: 303, mimeType: 'video/webm; codecs="vp9"', height: 1080, bitrate: 5_000_000 },
      // H.264 at the top height trails the modern tier despite its bitrate.
      { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 2160, bitrate: 24_000_000 },
      { itag: 399, mimeType: 'video/mp4; codecs="av01.0.05M.08"', height: 1080, bitrate: 6_000_000 },
      // Same tier and bitrate as 701: stable server order keeps 701 first.
      { itag: 700, mimeType: 'video/mp4; codecs="av01.0.12M.08"', height: 2160, bitrate: 25_000_000 },
      { itag: 249, mimeType: 'video/webm; codecs="vp9"', height: 1440, bitrate: 10_000_000 },
      // Below the top height nothing is re-sorted, whatever the fields:
      // missing bitrate, missing/invalid (0, NaN, negative) heights all
      // stay exactly where YouTube put them.
      { itag: 161, mimeType: 'video/webm; codecs="vp9"', height: 720 },
      { itag: 162, mimeType: 'video/mp4; codecs="av01.0.12M.08"', bitrate: 40_000_000 },
      { itag: 160, mimeType: 'video/mp4; codecs="avc1.640028"', height: 0, bitrate: -1 },
      { itag: 163, mimeType: 'video/webm; codecs="vp9"', height: Number.NaN, bitrate: Number.NaN },
      { itag: 140, mimeType: 'audio/mp4', audioChannels: 2 },
    ];

    assert.deepEqual(
      filterStreamingFormats(formats).map((f) => f.itag),
      // Top group (tier, then bitrate): 701/700 AV1 25M, 248 VP9 18M, 266 H.264.
      // Rest in exact server order, then the audio tail.
      [701, 700, 248, 266, 137, 303, 399, 249, 161, 162, 160, 163, 140]
    );

    // No video formats at all: nothing to reorder, audio passes through.
    assert.deepEqual(filterStreamingFormats([]), []);
    assert.deepEqual(
      filterStreamingFormats([{ itag: 140, mimeType: 'audio/mp4', audioChannels: 2 }]).map((f) => f.itag),
      [140]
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

  test('ranks Dolby Vision first at the top height, then AV1/VP9/HEVC by bitrate, H.264 last', () => {
    const formats: StreamingFormatEntry[] = [
      { itag: 266, mimeType: 'video/mp4; codecs="avc1.640033"', height: 2160, bitrate: 24_000_000 },
      // Modern-tier bitrates ascend against server order on purpose: inside
      // the tier, bitrate alone decides (300 HEVC 30M > 701 AV1 15M > 248 VP9 12M).
      { itag: 248, mimeType: 'video/webm; codecs="vp9"', height: 2160, bitrate: 12_000_000 },
      { itag: 701, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 15_000_000 },
      { itag: 300, mimeType: 'video/mp4; codecs="hev1.1.6.L150.B0"', height: 2160, bitrate: 30_000_000 },
      // Lowest bitrate at this height, but Dolby Vision tier still leads.
      { itag: 301, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 2160, bitrate: 12_000_000 },
      // Below the first offered height: untouched, even though it is DV.
      { itag: 302, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 1080, bitrate: 8_000_000 },
    ];
    assert.deepEqual(
      filterStreamingFormats(formats).map((f) => f.itag),
      [301, 300, 701, 248, 266, 302]
    );
  });
});

describe('filterStreamingFormats audit edges', () => {
  test('derives the top height from qualityLabel when height is missing', () => {
    // No height field (some TV/SABR shapes): the first format's 2160p60
    // label sets the top height, and a later label-derived 2160p format
    // joins its group even though a 1080p format sits between them.
    const filtered = filterStreamingFormats([
      { itag: 1, mimeType: 'video/mp4; codecs="avc1.640033"', qualityLabel: '2160p60', bitrate: 1_000_000 },
      { itag: 2, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 50_000_000 },
      { itag: 3, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '2160p', bitrate: 2_000_000 },
    ]);
    // Top group by tier: VP9 (3) ahead of H.264 (1); 1080p (2) untouched last.
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [3, 1, 2]
    );

    // First format with no height anywhere: top height 0, it alone is the
    // top group, and the 1080p format behind it keeps its place.
    assert.deepEqual(
      filterStreamingFormats([
        { itag: 1, mimeType: 'video/mp4; codecs="avc1.640033"', bitrate: 1_000_000 },
        { itag: 2, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 50_000_000 },
      ]).map((f) => f.itag),
      [1, 2]
    );
  });

  test('leaves formats below the first offered height in server order, whatever their tier', () => {
    const filtered = filterStreamingFormats([
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640033"', height: 1080, bitrate: 8_000_000 },
      { itag: 399, mimeType: 'video/mp4; codecs="av01.0.12M.10"', height: 2160, bitrate: 18_000_000 },
      { itag: 301, mimeType: 'video/mp4; codecs="dvh1.05.1"', height: 2160, bitrate: 12_000_000 },
    ]);
    // First offered height is 1080p, so only it is the top group; the DV and
    // AV1 2160p formats behind it are not pulled forward or re-ordered.
    assert.equal(filtered.length, 3);
    assert.deepEqual(
      filtered.map((f) => f.itag),
      [137, 399, 301]
    );
  });

  test('real captured player formats carry fps/height and rank sanely', () => {
    // tv-player-formats.json: reduced adaptiveFormats (ranking-relevant
    // fields only) from real watch payloads — a 2160p60 source and the
    // MrBeast video used for on-TV smokes. Pins the premises the video
    // ordering relies on: real payloads carry `fps` (never `frameRate`)
    // and numeric `height` on every video format, and list video formats
    // strictly topmost-first (heights descending, nothing above 2160p).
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
      const heights = videoFormats.map((f) => f.height as number);
      assert.deepEqual(
        heights,
        [...heights].sort((a, b) => b - a),
        `${video.videoId} lists video heights topmost-first`
      );
      const filtered = filterStreamingFormats(video.adaptiveFormats);
      // Every surviving named audio track is original (.4) or a kept language (en/hi/pa/bgc).
      for (const f of filtered) {
        const trackId = f.audioTrack?.id;
        if (!trackId) continue;
        assert.ok(
          trackId.endsWith('.4') || /^(en|hi|pa|bgc)([.-]|$)/i.test(trackId),
          `${video.videoId} kept audio track ${trackId}`
        );
      }
      const maxHeight = Math.max(...heights);
      assert.equal(filtered.find((f) => f.mimeType?.startsWith('video/'))?.height, maxHeight);
    }
  });

  test('real captured Cobalt TV formats carry fps/height and rank by tier+bitrate at the top', () => {
    // tv-cobalt-formats.json: reduced adaptiveFormats from the Cobalt TV
    // /player response for the MrBeast smoke video, captured on-device via
    // a temporary diag build. Pins the field presence the ordering relies
    // on (`fps`, never `frameRate`, numeric `height`) on the TV client.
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
    // Audio language filter keeps only the English original and Hindi dub.
    const keptAudioIds = new Set(
      filtered.flatMap((f) => (f.mimeType?.startsWith('audio/') && f.audioTrack?.id ? [f.audioTrack.id] : []))
    );
    assert.deepEqual([...keptAudioIds].sort(), ['en.4', 'hi.3']);
    const at2160 = filtered.filter((f) => f.height === 2160);
    assert.ok(at2160.length >= 2, 'multiple 2160p candidates');
    // Within the modern tier at the top height, bitrate decides: VP9 (313)
    // at 18.0M beats AV1 (401) at 15.7M.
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
      audioTrack: { id: 'hi.2', displayName: 'Hindi descriptive', audioIsDefault: false },
    };
    // Winning track has an audioTrack but no id (marked default): there is
    // no id to mark the winner with, so named tracks are cleared instead.
    const idLess: StreamingFormatEntry = {
      itag: 140,
      mimeType: 'audio/mp4',
      audioChannels: 2,
      bitrate: 128_000,
      audioTrack: { audioIsDefault: true },
    };
    const filtered = filterStreamingFormats([
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"' },
      namedDescriptive,
      idLess,
    ]);
    const filteredDescriptive = filtered.find((f) => f.itag === 142);
    assert.equal(filteredDescriptive?.audioTrack?.audioIsDefault, false);
    assert.notStrictEqual(filteredDescriptive, namedDescriptive);
    // Copy-on-write: the source payload object is untouched, and the id-less
    // winner passes through by identity (nothing to mark on it).
    assert.equal(namedDescriptive.audioTrack?.audioIsDefault, false);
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
