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

  test('readActiveCodecsLabel prefers player stats and falls back to the formats-derived label', () => {
    const withStats = { getVideoStats: () => ({ codecs: 'vp09.00.51.08 (315) / opus (251)' }) };
    assert.equal(readActiveCodecsLabel(withStats, 'AV1 • Opus'), 'VP9 • Opus');
    assert.equal(readActiveCodecsLabel(null, 'AV1 • Opus'), 'AV1 • Opus');
    assert.equal(readActiveCodecsLabel({}, 'AV1 • Opus'), 'AV1 • Opus');
    assert.equal(readActiveCodecsLabel(null, null), null);
    assert.equal(readActiveCodecsLabel(null, '  '), null);
    assert.equal(readActiveCodecsLabel(null, ' AV1 '), 'AV1');
  });

  test('resolveCodecsFromFormats picks the playing format by quality label, then height', () => {
    const formats: StoredStreamingFormat[] = [
      { qualityLabel: '2160p', height: 2160, mimeType: 'video/mp4; codecs="av01.0.12M.08"', isAudio: false },
      { qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="av01.0.08M.08"', isAudio: false },
      { qualityLabel: '1080p', height: 1080, mimeType: 'video/webm; codecs="vp09.00.51.08"', isAudio: false },
      { qualityLabel: '720p', height: 720, mimeType: 'video/mp4; codecs="avc1.640028"', isAudio: false },
      { qualityLabel: null, height: 0, mimeType: 'audio/webm; codecs="opus"', isAudio: true },
      { qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="mp4a.40.2"', isAudio: true },
    ];
    // First format at the playing quality wins; the response-ordering step
    // puts the higher-bitrate AV1/VP9 stream first at each resolution.
    assert.equal(resolveCodecsFromFormats(formats, '1080p', 1080), 'AV1 • Opus');
    // No AV1 at 720p: the H.264 format is the one playing.
    assert.equal(resolveCodecsFromFormats(formats, '720p', 720), 'H.264 • Opus');
    // Quality label matches nothing: the height match still finds the format.
    assert.equal(resolveCodecsFromFormats(formats, '1080p Premium', 1080), 'AV1 • Opus');
    // Neither label nor height matches: the video codec is unknown, but the
    // audio track is still the first audio format, so only it is shown.
    assert.equal(resolveCodecsFromFormats(formats, '480p', 480), 'Opus');
    // No quality label at all: height alone resolves the video.
    assert.equal(resolveCodecsFromFormats(formats, null, 2160), 'AV1 • Opus');
    assert.equal(resolveCodecsFromFormats(formats, null, 0), 'Opus');
    assert.equal(resolveCodecsFromFormats([], '1080p', 1080), null);
    assert.equal(resolveCodecsFromFormats(null, '1080p', 1080), null);

    // Audio-only formats: video is null, audio still resolves.
    assert.equal(
      resolveCodecsFromFormats(
        [{ qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="ec-3"', isAudio: true }],
        '1080p',
        1080
      ),
      'E-AC-3'
    );
    // Unrecognized codecs on both sides: null, not a guess.
    assert.equal(
      resolveCodecsFromFormats(
        [
          { qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="av02.0.00.08"', isAudio: false },
          { qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="flac"', isAudio: true },
        ],
        '1080p',
        1080
      ),
      null
    );
    // A mimeType without a codecs parameter and a comma-separated list both classify from the first token.
    assert.equal(
      resolveCodecsFromFormats(
        [
          { qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4', isAudio: false },
          { qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs="mp4a.40.2, opus"', isAudio: true },
        ],
        '1080p',
        1080
      ),
      'AAC'
    );
    // A whitespace-only first codec token resolves to null on its side, and
    // a missing audio track resolves to null too — neither is guessed.
    assert.equal(
      resolveCodecsFromFormats(
        [
          { qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="av01.0.08M.08"', isAudio: false },
          { qualityLabel: null, height: 0, mimeType: 'audio/mp4; codecs=" , opus"', isAudio: true },
        ],
        '1080p',
        1080
      ),
      'AV1'
    );
    assert.equal(
      resolveCodecsFromFormats(
        [{ qualityLabel: '1080p', height: 1080, mimeType: 'video/mp4; codecs="av01.0.08M.08"', isAudio: false }],
        '1080p',
        1080
      ),
      'AV1'
    );
  });
});
