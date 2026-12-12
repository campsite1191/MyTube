/**
 * The current video's adaptive formats, recorded from the player response so
 * codec resolution can fall back to them when the player element's own stats
 * (`getVideoStats` / nerd stats, used first by the player bar) are missing or
 * incomplete. Only the latest video is kept, and readers must pass the video
 * id they are showing, so a stale snapshot from another video is never used.
 */
import { readRecordPath } from './type-guards.ts';

/** One adaptive format, reduced to the fields codec resolution needs. */
export interface StoredStreamingFormat {
  itag: number | null;
  qualityLabel: string | null;
  height: number;
  mimeType: string | null;
  isAudio: boolean;
}

/** Raw format shape the store accepts: a mimeType plus the optional Innertube fields. */
export interface StreamingFormatInput {
  itag?: unknown;
  mimeType?: string | null;
  qualityLabel?: unknown;
  height?: unknown;
}

let current: { videoId: string; formats: StoredStreamingFormat[] } | null = null;

/**
 * Records the adaptive formats for `videoId`, keeping only the fields codec
 * resolution reads. A snapshot without a video id is ignored, so it cannot
 * overwrite a good one.
 */
export function recordStreamingFormats(
  videoId: string | null | undefined,
  formats: readonly StreamingFormatInput[]
): void {
  if (!videoId) return;
  current = {
    videoId,
    formats: formats.map((fmt) => ({
      itag: typeof fmt.itag === 'number' ? fmt.itag : null,
      qualityLabel: typeof fmt.qualityLabel === 'string' ? fmt.qualityLabel : null,
      height: typeof fmt.height === 'number' ? fmt.height : 0,
      mimeType: typeof fmt.mimeType === 'string' ? fmt.mimeType : null,
      isAudio: typeof fmt.mimeType === 'string' && fmt.mimeType.startsWith('audio/'),
    })),
  };
}

/** The recorded formats for `videoId`, or null when none was recorded for that video. */
export function readStoredStreamingFormats(videoId: string | null | undefined): StoredStreamingFormat[] | null {
  if (!videoId || current?.videoId !== videoId) return null;
  return current.formats;
}

/** Drops the recorded snapshot (tests; the app never needs to forget mid-session). */
export function clearStoredStreamingFormats(): void {
  current = null;
}

/**
 * Records the resolution/bitrate-ordered adaptive formats from an Innertube
 * player response (a `/player` payload or a `/next` `playerResponse`), reading
 * the video id off its `videoDetails`. The video id gates readers against a
 * stale snapshot from another video.
 */
export function recordPlayerResponseFormats(
  response: Record<string, unknown>,
  playerResponse: Record<string, unknown> | null,
  formats: readonly StreamingFormatInput[]
): void {
  const videoDetails = readRecordPath(response, 'videoDetails') ?? readRecordPath(playerResponse, 'videoDetails');
  const videoId = typeof videoDetails?.['videoId'] === 'string' ? videoDetails['videoId'] : null;
  recordStreamingFormats(videoId, formats);
}
