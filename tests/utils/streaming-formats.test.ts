import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  clearStoredStreamingFormats,
  readStoredStreamingFormats,
  recordPlayerResponseFormats,
  recordStreamingFormats,
} from '../../mods/utils/streaming-formats.ts';

describe('streaming-formats store', () => {
  test('records formats for a video and reads them back only for that video id', (t) => {
    t.after(() => clearStoredStreamingFormats());
    clearStoredStreamingFormats();

    const formats = [
      { itag: 337, mimeType: 'video/mp4; codecs="av01.0.12M.08"', qualityLabel: '2160p', height: 2160 },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', qualityLabel: null, height: 0 },
    ];
    recordStreamingFormats('vid1', formats);
    assert.deepEqual(readStoredStreamingFormats('vid1'), [
      { itag: 337, qualityLabel: '2160p', height: 2160, mimeType: 'video/mp4; codecs="av01.0.12M.08"', isAudio: false },
      { itag: 251, qualityLabel: null, height: 0, mimeType: 'audio/webm; codecs="opus"', isAudio: true },
    ]);

    // A different video never sees another video's snapshot.
    assert.equal(readStoredStreamingFormats('vid2'), null);
    assert.equal(readStoredStreamingFormats(null), null);
    assert.equal(readStoredStreamingFormats(undefined), null);

    // A newer recording replaces the old one.
    recordStreamingFormats('vid2', [
      { itag: 315, mimeType: 'video/mp4; codecs="vp09.00.51.08"', qualityLabel: '1080p' },
    ]);
    assert.equal(readStoredStreamingFormats('vid1'), null);
    assert.deepEqual(readStoredStreamingFormats('vid2'), [
      { itag: 315, qualityLabel: '1080p', height: 0, mimeType: 'video/mp4; codecs="vp09.00.51.08"', isAudio: false },
    ]);

    // Recording without a video id never overwrites a good snapshot.
    recordStreamingFormats(null, []);
    recordStreamingFormats(undefined, []);
    assert.deepEqual(readStoredStreamingFormats('vid2'), [
      { itag: 315, qualityLabel: '1080p', height: 0, mimeType: 'video/mp4; codecs="vp09.00.51.08"', isAudio: false },
    ]);

    clearStoredStreamingFormats();
    assert.equal(readStoredStreamingFormats('vid2'), null);
  });

  test('coerces missing or mistyped format fields to nulls and zeroes', (t) => {
    t.after(() => clearStoredStreamingFormats());
    clearStoredStreamingFormats();

    recordStreamingFormats('vid9', [
      { itag: '313', mimeType: 42, qualityLabel: 1080, height: '720' } as unknown as { mimeType: string },
      {},
    ]);
    assert.deepEqual(readStoredStreamingFormats('vid9'), [
      { itag: null, qualityLabel: null, height: 0, mimeType: null, isAudio: false },
      { itag: null, qualityLabel: null, height: 0, mimeType: null, isAudio: false },
    ]);
  });

  test('recordPlayerResponseFormats reads the video id off videoDetails, preferring the top-level response', (t) => {
    t.after(() => clearStoredStreamingFormats());
    clearStoredStreamingFormats();

    recordPlayerResponseFormats(
      { videoDetails: { videoId: 'respVid0001' } },
      { videoDetails: { videoId: 'playVid0001' } },
      [{ mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: '720p', height: 720 }]
    );
    assert.equal(readStoredStreamingFormats('respVid0001')?.[0]?.mimeType, 'video/mp4; codecs="avc1.640028"');
    assert.equal(readStoredStreamingFormats('playVid0001'), null);

    // Falls back to the nested playerResponse when the top level has none.
    recordPlayerResponseFormats({}, { videoDetails: { videoId: 'playVid0001' } }, [
      { mimeType: 'video/webm; codecs="vp9"', qualityLabel: '720p', height: 720 },
    ]);
    assert.equal(readStoredStreamingFormats('playVid0001')?.[0]?.mimeType, 'video/webm; codecs="vp9"');

    // No video id anywhere: nothing is recorded and the previous snapshot stays.
    recordPlayerResponseFormats({}, null, [{ mimeType: 'video/mp4; codecs="avc1.640028"' }]);
    assert.equal(readStoredStreamingFormats('playVid0001')?.[0]?.mimeType, 'video/webm; codecs="vp9"');
  });
});
