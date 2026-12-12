import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  computeRemainingText,
  formatDurationLabel,
  formatRemainingLabel,
  formatSecondsAsClockTime,
  parseClockSeconds,
  parseVideoStatsCodecs,
  readActiveCodecsLabel,
  readActiveQualityLabel,
  readPlayingFormatItag,
  resolveCodecsFromFormats,
} from '../../mods/features/player-bar-format.ts';
import type { StoredStreamingFormat } from '../../mods/utils/streaming-formats.ts';

describe('player-bar-format helpers', () => {
  test('parseClockSeconds parses mm:ss and h:mm:ss', () => {
    assert.equal(parseClockSeconds('1:05'), 65);
    assert.equal(parseClockSeconds('1:02:03'), 3723);
    assert.equal(parseClockSeconds('invalid'), null);
    assert.equal(parseClockSeconds(null), null);
  });

  test('formatSecondsAsClockTime formats short and hour-long durations', () => {
    assert.equal(formatSecondsAsClockTime(65), '1:05');
    assert.equal(formatSecondsAsClockTime(3723), '1:02:03');
    assert.equal(formatSecondsAsClockTime(-5), '0:00');
  });

  test('computeRemainingText and formatRemainingLabel format • -remaining cleanly', () => {
    assert.equal(computeRemainingText('1:00', 180, 60, null, false), '-2:00');
    assert.equal(computeRemainingText('3:00', 180, 60, null, true), '-2:00');
    assert.equal(computeRemainingText('invalid', 180, 60, null, false), null);
    assert.equal(computeRemainingText('1:00', Number.POSITIVE_INFINITY, 60, null, false), null);
    assert.equal(formatRemainingLabel('invalid', 180, 60, null, false), null);
    assert.equal(formatRemainingLabel('1:00', Number.POSITIVE_INFINITY, 60, null, false), null);
    assert.equal(formatRemainingLabel('1:00', 180, 60, null, false), '1:00 • -2:00');
    assert.equal(formatRemainingLabel('1:00/3:00', 180, 60, 180, false), '1:00 • -2:00 /3:00');
    assert.equal(formatRemainingLabel('1:00 (-9:99) / 3:00', 180, 60, 180, false), '1:00 • -2:00 / 3:00');
    assert.equal(formatRemainingLabel('3:00', 180, 60, null, true), '3:00 • -2:00');
  });

  test('readActiveQualityLabel and formatDurationLabel format right-side speed, quality, and total time', () => {
    assert.equal(readActiveQualityLabel({ getPlaybackQualityLabel: () => '1080p60' }, null), '1080p60');
    assert.equal(
      readActiveQualityLabel(
        { getPlaybackQualityLabel: () => undefined as unknown as string },
        { videoWidth: 0, videoHeight: 480 }
      ),
      '480p'
    );
    assert.equal(readActiveQualityLabel({ getPlaybackQualityLabel: () => 'Auto (720p)' }, null), '720p');
    // A throwing getter (player mid-rebuild) falls back to video dimensions.
    assert.equal(
      readActiveQualityLabel(
        {
          getPlaybackQualityLabel: () => {
            throw new Error('player rebuilding');
          },
        },
        { videoWidth: 3840, videoHeight: 2160 }
      ),
      '2160p'
    );
    assert.equal(
      readActiveQualityLabel({ getPlaybackQualityLabel: () => 'auto' }, { videoWidth: 1920, videoHeight: 1080 }),
      '1080p'
    );
    assert.equal(readActiveQualityLabel(null, { videoWidth: 720, videoHeight: 1280 }), '720p');
    assert.equal(readActiveQualityLabel(null, { videoWidth: 1280, videoHeight: 0 }), null);
    assert.equal(readActiveQualityLabel(null, null), null);

    assert.equal(formatDurationLabel('25:41', 1, '720p'), '720p • 25:41');
    assert.equal(formatDurationLabel('25:41', 1.25, '1080p60'), '1.25x • 1080p60 • 25:41');
    assert.equal(formatDurationLabel('1.25x • 1080p60 • 25:41', 1, '1080p60'), '1080p60 • 25:41');
    assert.equal(formatDurationLabel('25:41', 1, null), '25:41');
    assert.equal(formatDurationLabel('25:41', 1.5, null), '1.5x • 25:41');
    assert.equal(formatDurationLabel('25:41', 3, null), '3x • 25:41');
    assert.equal(formatDurationLabel('25:41', 3.25, null), '25:41');
    assert.equal(formatDurationLabel('LIVE', 1.25, '1080p'), null);
    assert.equal(formatDurationLabel('', 1.25, '1080p'), null);
  });

  test('parseVideoStatsCodecs reads video/audio codecs from the stats string, failing safe', () => {
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'av01.0.12M.08 (399) / opus (251)' }), {
      video: 'AV1',
      audio: 'Opus',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'vp09.00.51.08 (315) / opus (251)' }), {
      video: 'VP9',
      audio: 'Opus',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'vp09.02.51.10 (337) / mp4a.40.2 (140)' }), {
      video: 'VP9',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'avc1.640033 (137) / mp4a.40.2 (140)' }), {
      video: 'H.264',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'avc1.640033 (137) / ec-3 (251)' }), {
      video: 'H.264',
      audio: 'E-AC-3',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'dvh1.05.1 (846) / ec-3 (251)' }), {
      video: 'DV',
      audio: 'E-AC-3',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'dvhe.05.1 (847) / ac-3 (140)' }), {
      video: 'DV',
      audio: 'AC-3',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'dva1.0.10 (846) / mp4a.40.2 (140)' }), {
      video: 'DV',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'dvav.05.1 (847) / mp4a.40.2 (140)' }), {
      video: 'DV',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'hev1.1.6.L150.B0 (371) / mp4a.40.2 (140)' }), {
      video: 'HEVC',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'hvc1.1.6.L150.B0 (372) / mp4a.40.2 (140)' }), {
      video: 'HEVC',
      audio: 'AAC',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'avc1.640033 (137) / ac-3 (140)' }), {
      video: 'H.264',
      audio: 'AC-3',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'vp09.00.51.08 (315) / vorbis (171)' }), {
      video: 'VP9',
      audio: 'Vorbis',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'vp8 (170) / vorbis (171)' }), {
      video: 'VP8',
      audio: 'Vorbis',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'vp09.00.51.08 (315)' }), { video: 'VP9', audio: null });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'av01.0.12M.08 (399)' }), { video: 'AV1', audio: null });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'VP09.00.51.08 (315) / OPUS (251)' }), {
      video: 'VP9',
      audio: 'Opus',
    });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 'av02.0.00.08 (999) / flac (999)' }), {
      video: null,
      audio: null,
    });
    assert.deepEqual(parseVideoStatsCodecs(null), { video: null, audio: null });
    assert.deepEqual(parseVideoStatsCodecs(undefined), { video: null, audio: null });
    assert.deepEqual(parseVideoStatsCodecs({}), { video: null, audio: null });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: 123 }), { video: null, audio: null });
    assert.deepEqual(parseVideoStatsCodecs({ codecs: '' }), { video: null, audio: null });
  });

  test('readActiveCodecsLabel joins video/audio labels and formatDurationLabel shows them with res', () => {
    assert.equal(readActiveCodecsLabel(null), null);
    assert.equal(readActiveCodecsLabel({} as { getVideoStats?: () => Record<string, unknown> }), null);
    assert.equal(
      readActiveCodecsLabel({ getVideoStats: () => ({ codecs: 'av01.0.12M.08 (399) / opus (251)' }) }),
      'AV1 • Opus'
    );
    assert.equal(readActiveCodecsLabel({ getVideoStats: () => ({}) }), null);
    assert.equal(readActiveCodecsLabel({ getVideoStats: () => null as unknown as Record<string, unknown> }), null);

    assert.equal(formatDurationLabel('25:41', 1, '720p', 'AV1 • Opus'), '720p • AV1 • Opus • 25:41');
    assert.equal(formatDurationLabel('25:41', 1.25, '1080p60', 'VP9 • AAC'), '1.25x • 1080p60 • VP9 • AAC • 25:41');
    assert.equal(formatDurationLabel('25:41', 1, '720p', null), '720p • 25:41');
    assert.equal(formatDurationLabel('25:41', 1, null, 'AV1'), 'AV1 • 25:41');
    assert.equal(formatDurationLabel('25:41', 1, '720p', '  '), '720p • 25:41');
  });

  test('readActiveCodecsLabel prefers the nerd stats, then the player stats, then the formats-derived label', () => {
    const bothStats = {
      getVideoStats: () => ({ fmt: '721' }),
      getStatsForNerds: () => ({ codecs: 'av01.0.08M.08 (721) / opus (251)' }),
    };
    // The nerd stats carry both codecs of the streams in the pipeline.
    assert.equal(readActiveCodecsLabel(bothStats, 'VP9'), 'AV1 • Opus');
    // ...and win even when the video stats disagree with them.
    const disagreeing = {
      getVideoStats: () => ({ codecs: 'vp09.00.51.08 (315) / opus (251)' }),
      getStatsForNerds: () => ({ codecs: 'av01.0.08M.08 (721) / opus (251)' }),
    };
    assert.equal(readActiveCodecsLabel(disagreeing), 'AV1 • Opus');
    // No nerd stats (or empty ones): the player stats answer instead.
    const withStats = { getVideoStats: () => ({ codecs: 'vp09.00.51.08 (315) / opus (251)' }) };
    assert.equal(readActiveCodecsLabel(withStats, 'AV1 • Opus'), 'VP9 • Opus');
    assert.equal(readActiveCodecsLabel({ getStatsForNerds: () => ({}) }, 'AV1'), 'AV1');
    // A playing format id alone is not a codec: the fallback label stands.
    assert.equal(readActiveCodecsLabel({ getVideoStats: () => ({ fmt: '721' }) }, 'AV1'), 'AV1');
    assert.equal(readActiveCodecsLabel(null, 'AV1 • Opus'), 'AV1 • Opus');
    assert.equal(readActiveCodecsLabel({}, 'AV1 • Opus'), 'AV1 • Opus');
    assert.equal(readActiveCodecsLabel(null, null), null);
    assert.equal(readActiveCodecsLabel(null, '  '), null);
    assert.equal(readActiveCodecsLabel(null, ' AV1 '), 'AV1');
  });

  test('readPlayingFormatItag reads the itag of the format the player is decoding', () => {
    assert.equal(readPlayingFormatItag({ getVideoStats: () => ({ fmt: '721' }) }), 721);
    assert.equal(readPlayingFormatItag({ getVideoStats: () => ({ fmt: 721 }) }), 721);
    assert.equal(readPlayingFormatItag({ getVideoStats: () => ({}) }), null);
    assert.equal(readPlayingFormatItag({ getVideoStats: () => ({ fmt: 'auto' }) }), null);
    assert.equal(readPlayingFormatItag({ getVideoStats: () => ({ fmt: '0' }) }), null);
    assert.equal(readPlayingFormatItag({ getVideoStats: () => null as unknown as Record<string, unknown> }), null);
    assert.equal(readPlayingFormatItag(null), null);
  });

  test('resolveCodecsFromFormats picks the playing format by itag, then quality label, then height', () => {
    const formats: StoredStreamingFormat[] = [
      {
        itag: 313,
        qualityLabel: '2160p',
        height: 2160,
        mimeType: 'video/webm; codecs="vp09.00.51.08"',
        isAudio: false,
      },
      {
        itag: 336,
        qualityLabel: '1080p Premium',
        height: 1080,
        mimeType: 'video/webm; codecs="vp09.00.51.08"',
        isAudio: false,
      },
      {
        itag: 721,
        qualityLabel: '1080p Premium',
        height: 1080,
        mimeType: 'video/mp4; codecs="av01.0.08M.08"',
        isAudio: false,
      },
      { itag: 137, qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="avc1.640028"', isAudio: false },
      { itag: 398, qualityLabel: '720p', height: 720, mimeType: 'video/mp4; codecs="av01.0.05M.08"', isAudio: false },
      { itag: 140, qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="mp4a.40.2"', isAudio: true },
      { itag: 251, qualityLabel: null, height: 0, mimeType: 'audio/webm; codecs="opus"', isAudio: true },
    ];
    // Two formats share the "1080p Premium" label, and the itag says which
    // one is decoding: 721 is the AV1 stream, 336 the VP9 one.
    assert.equal(resolveCodecsFromFormats(formats, '1080p Premium', 1080, 721), 'AV1');
    assert.equal(resolveCodecsFromFormats(formats, '1080p Premium', 1080, 336), 'VP9');
    // An itag the response no longer lists falls through to the label, then
    // to the height: the first format at "1080p Premium" is the VP9 one.
    assert.equal(resolveCodecsFromFormats(formats, '1080p Premium', 1080, 999), 'VP9');
    assert.equal(resolveCodecsFromFormats(formats, '720p', 720, 251), 'AV1');
    // Quality label matches nothing: the height match still finds a format.
    assert.equal(resolveCodecsFromFormats(formats, '1080p HD', 1080), 'VP9');
    // Neither label nor height matches: no codec, and nothing guessed from
    // the audio side, where the response lists AAC before the Opus track.
    assert.equal(resolveCodecsFromFormats(formats, '480p', 480), null);
    // No quality label at all: height alone resolves the video.
    assert.equal(resolveCodecsFromFormats(formats, null, 2160), 'VP9');
    assert.equal(resolveCodecsFromFormats(formats, null, 0), null);
    assert.equal(resolveCodecsFromFormats([], '1080p', 1080), null);
    assert.equal(resolveCodecsFromFormats(null, '1080p', 1080), null);

    // Audio-only formats: there is no video codec to name.
    assert.equal(
      resolveCodecsFromFormats(
        [{ itag: 140, qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="ec-3"', isAudio: true }],
        '1080p',
        1080
      ),
      null
    );
    // An unrecognized video codec: null, not a guess.
    assert.equal(
      resolveCodecsFromFormats(
        [
          {
            itag: 399,
            qualityLabel: '1080p',
            height: 1080,
            mimeType: 'video/mp4; codecs="av02.0.00.08"',
            isAudio: false,
          },
        ],
        '1080p',
        1080
      ),
      null
    );
    // A comma-separated codecs list classifies from its first token.
    assert.equal(
      resolveCodecsFromFormats(
        [
          {
            itag: 399,
            qualityLabel: '1080p',
            height: 1080,
            mimeType: 'video/webm; codecs="vp09.00.51.08, av01"',
            isAudio: false,
          },
        ],
        '1080p',
        1080
      ),
      'VP9'
    );
    // A mimeType without a codecs parameter has no codec to show.
    assert.equal(
      resolveCodecsFromFormats(
        [{ itag: 399, qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4', isAudio: false }],
        '1080p',
        1080
      ),
      null
    );
    // A whitespace-only codec token resolves to null too.
    assert.equal(
      resolveCodecsFromFormats(
        [{ itag: 399, qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs=" , av01"', isAudio: false }],
        '1080p',
        1080
      ),
      null
    );
  });
});
