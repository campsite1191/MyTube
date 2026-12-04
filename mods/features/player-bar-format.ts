/**
 * Player-bar label formatting: pure helpers for the Watch player bar — clock
 * parsing/formatting, remaining-time labels, the active quality label, the
 * video/audio codec labels from the player's stats, and the composed duration
 * label. No DOM access here; the install side lives in player-bar-info.ts.
 */
import type { YtPlayerElement } from '../types/yttv.ts';
import { formatPlaybackSpeedLabel } from '../ui/speed-ui.ts';
import { META_SEPARATOR } from '../utils/innertube-ast.ts';

/** Matches our own previously-appended remaining-time suffix, so it is stripped before re-parsing the label. */
const APPENDED_REMAINING_SUFFIX_RE = /\s*(?:\(-\d+:\d{2}(?::\d{2})?\)|•\s*-\d+:\d{2}(?::\d{2})?)/g;
export const CLOCK_RE = /\d+:\d{2}(?::\d{2})?/;
const CLOCK_SPLIT_RE = /^(.*?\d+:\d{2}(?::\d{2})?)([\s\S]*)$/;
export const TRAILING_CLOCK_RE = /(\d+:\d{2}(?::\d{2})?)\s*$/;
/** Speeds above 3x are not annotated — the label would crowd the duration text. */
const MAX_DISPLAY_SPEED = 3;

export interface ClockTarget {
  node: Node;
  isText: boolean;
  el: HTMLElement;
  /** True when this target is the duration node doubling as the elapsed label (combined `elapsed/duration` label). */
  isCombinedDurationLabel: boolean;
}

/** Parses a clock string (`m:ss` or `h:mm:ss`) into total seconds. */
export function parseClockSeconds(str: string | null | undefined): number | null {
  const m = String(str || '').match(/(\d+):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (m[3] !== undefined) return a * 3600 + b * 60 + Number(m[3]);
  return a * 60 + b;
}

function matchClockSplit(rawText: string): [string, string] | null {
  const clean = rawText.replace(APPENDED_REMAINING_SUFFIX_RE, '');
  const m = clean.match(CLOCK_SPLIT_RE) as [string, string, string] | null;
  return m ? [m[1], m[2]] : null;
}

/** Formats a duration in seconds as `m:ss` or `h:mm:ss`. */
export function formatSecondsAsClockTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(rest).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Computes the formatted remaining-time label (`-m:ss` or `-h:mm:ss`) for the player bar. */
export function computeRemainingText(
  rawText: string,
  durationSec: number,
  currentTimeSec: number,
  durationOverrideSec: number | null,
  fallbackDur: boolean,
  splitMatch: [string, string] | null = matchClockSplit(rawText)
): string | null {
  if (!durationSec || !Number.isFinite(durationSec) || !splitMatch) return null;
  const elapsedSec = fallbackDur ? null : parseClockSeconds(splitMatch[0]);
  const effectiveDuration = durationOverrideSec ?? Math.floor(durationSec);
  const secondsLeft =
    elapsedSec !== null
      ? Math.max(0, effectiveDuration - elapsedSec)
      : Math.max(0, effectiveDuration - Math.floor(currentTimeSec));
  return `-${formatSecondsAsClockTime(secondsLeft)}`;
}

/** Formats a combined elapsed/duration fallback label by inserting `• -remaining`. */
export function formatRemainingLabel(
  rawText: string,
  durationSec: number,
  currentTimeSec: number,
  durationOverrideSec: number | null,
  fallbackDur: boolean
): string | null {
  const split = matchClockSplit(rawText);
  if (!split) return null;
  const rem = computeRemainingText(rawText, durationSec, currentTimeSec, durationOverrideSec, fallbackDur, split);
  if (rem === null) return null;
  const [prefix, suffix] = split;
  if (suffix && /\S/.test(suffix)) {
    return `${prefix}${META_SEPARATOR}${rem}${/^\s/.test(suffix) ? '' : ' '}${suffix}`;
  }
  return `${prefix.trim()}${META_SEPARATOR}${rem}`;
}

/** Resolves the active picture quality label from the YouTube player API with a video-dimension fallback. */
export function readActiveQualityLabel(
  player?: Pick<YtPlayerElement, 'getPlaybackQualityLabel'> | null,
  video?: Pick<HTMLVideoElement, 'videoWidth' | 'videoHeight'> | null
): string | null {
  const rawLabel = typeof player?.getPlaybackQualityLabel === 'function' ? player.getPlaybackQualityLabel() : '';
  const apiLabel = typeof rawLabel === 'string' ? rawLabel.trim().replace(/^Auto\s*\(([^)]+)\)$/i, '$1') : '';
  if (apiLabel && !/^auto$/i.test(apiLabel)) {
    return apiLabel;
  }
  const width = video?.videoWidth ?? 0;
  const height = video?.videoHeight ?? 0;
  const shortEdge = width > 0 && height > 0 ? Math.min(width, height) : Math.max(height, 0);
  return shortEdge > 0 ? `${shortEdge}p` : null;
}

const VIDEO_CODEC_PREFIXES = [
  ['av01', 'AV1'],
  ['vp9', 'VP9'],
  ['vp09', 'VP9'],
  ['avc1', 'H.264'],
  ['vp8', 'VP8'],
] as const;

const AUDIO_CODEC_BY_TOKEN = new Map([
  ['opus', 'Opus'],
  ['ec-3', 'E-AC-3'],
  ['ac-3', 'AC-3'],
  ['vorbis', 'Vorbis'],
]);

/** Short display name for a video codec token from the player's stats (`av01…`, `vp09…`, …). */
function classifyStatsVideoCodec(token: string): string | null {
  return VIDEO_CODEC_PREFIXES.find(([prefix]) => token.startsWith(prefix))?.[1] ?? null;
}

/** Short display name for an audio codec token from the player's stats (`opus`, `mp4a…`, …). */
function classifyStatsAudioCodec(token: string): string | null {
  return AUDIO_CODEC_BY_TOKEN.get(token) ?? (token.startsWith('mp4a') ? 'AAC' : null);
}

/** First whitespace-or-paren-delimited token of one half of the stats `codecs` string, lowercased. */
function firstStatsToken(part: string): string {
  const cut = part.search(/[\s(]/);
  return (cut === -1 ? part : part.slice(0, cut)).trim().toLowerCase();
}

/**
 * Parses the player's stats-for-nerds `codecs` string
 * (`<video codec> (<video itag>) / <audio codec> (<audio itag>)`, e.g.
 * `av01.0.12M.08 (399) / opus (251)`) into short display labels. Unknown or
 * missing parts are null, so the bar stays clean when the stats are not
 * available yet.
 */
export function parseVideoStatsCodecs(stats: unknown): { video: string | null; audio: string | null } {
  const raw = (stats as { codecs?: unknown } | null | undefined)?.codecs;
  if (typeof raw !== 'string' || !raw) return { video: null, audio: null };
  const slash = raw.indexOf(' / ');
  const videoPart = slash === -1 ? raw : raw.slice(0, slash);
  const audioPart = slash === -1 ? '' : raw.slice(slash + 3);
  return {
    video: classifyStatsVideoCodec(firstStatsToken(videoPart)),
    audio: classifyStatsAudioCodec(firstStatsToken(audioPart)),
  };
}

/** Resolves the active video/audio codec labels from the player's stats (`getVideoStats`), or null when unavailable. */
export function readActiveCodecsLabel(player?: Pick<YtPlayerElement, 'getVideoStats'> | null): string | null {
  const stats = typeof player?.getVideoStats === 'function' ? player.getVideoStats() : null;
  const { video, audio } = parseVideoStatsCodecs(stats);
  const parts = [video, audio].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(META_SEPARATOR) : null;
}

/** Formats the right-side player bar duration label with non-default playback speed and picture quality. */
export function formatDurationLabel(
  rawText: string,
  playbackRate: number,
  qualityLabel: string | null | undefined,
  codecsLabel: string | null | undefined = null
): string | null {
  const match = String(rawText || '').match(TRAILING_CLOCK_RE);
  if (!match?.[1]) return null;

  const parts: string[] = [];
  if (
    Number.isFinite(playbackRate) &&
    playbackRate > 0 &&
    playbackRate <= MAX_DISPLAY_SPEED &&
    Math.abs(playbackRate - 1) > 1e-6
  ) {
    parts.push(formatPlaybackSpeedLabel(playbackRate));
  }
  const cleanQuality = typeof qualityLabel === 'string' ? qualityLabel.trim() : '';
  if (cleanQuality) {
    parts.push(cleanQuality);
  }
  const cleanCodecs = typeof codecsLabel === 'string' ? codecsLabel.trim() : '';
  if (cleanCodecs) {
    parts.push(cleanCodecs);
  }
  parts.push(match[1]);
  return parts.join(META_SEPARATOR);
}
