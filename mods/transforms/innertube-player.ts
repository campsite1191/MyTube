/**
 * Player-response shaping: orders audio tracks/formats so the TV picks the
 * best one (original/English/Hindi/Punjabi/Haryanvi tracks only, the
 * default-marked/first offered of those, clean stereo over Voice
 * Boost/DRC, multichannel first), picks the codec at
 * YouTube's topmost offered resolution (Dolby Vision, then
 * AV1/VP9/HEVC by bitrate), turns
 * auto-captions off, strips ads, and dedupes the subscription tabs.
 * Unknown shapes pass through untouched.
 */
import type { AdaptiveFormat } from '../types/innertube.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

/**
 * An adaptive format plus the fields the rankings read: audio channel count,
 * video height, bitrate, and the `xtags` / DRC / Voice Boost markers YouTube
 * attaches to processed audio.
 */
export interface StreamingFormatEntry extends AdaptiveFormat {
  audioChannels?: number;
  height?: number;
  bitrate?: number;
  xtags?: string;
  isDrc?: boolean;
  isVb?: boolean;
  isVoiceBoost?: boolean;
}

/**
 * Decodes InnerTube `xtags` from either plain `key=value` tokens or YouTube's
 * base64url-encoded protobuf (`0x0a` entry -> `0x0a` key, `0x12` value).
 */
export function parseXtags(raw: string | undefined): Record<string, string> {
  const tags: Record<string, string> = {};
  if (!raw) return tags;

  if (/[a-z0-9_-]=[^=]/i.test(raw)) {
    for (const part of raw.split(/[:;&,]/)) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part
        .slice(eq + 1)
        .trim()
        .toLowerCase();
      if (key && val) tags[key] = val;
    }
    return tags;
  }

  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const bin = atob(`${normalized}${'='.repeat(pad)}`);
    let i = 0;

    while (i + 1 < bin.length) {
      const tag = bin.charCodeAt(i++);
      const len = bin.charCodeAt(i++);
      if (i + len > bin.length) break;
      const end = i + len;
      if (tag !== 0x0a) {
        i = end;
        continue;
      }

      let key = '';
      let val = '';
      while (i + 1 < end) {
        const fieldTag = bin.charCodeAt(i++);
        const fieldLen = bin.charCodeAt(i++);
        if (i + fieldLen > end) break;
        const slice = bin.slice(i, i + fieldLen).toLowerCase();
        i += fieldLen;
        if (fieldTag === 0x0a) key = slice;
        else if (fieldTag === 0x12) val = slice;
      }
      i = end;
      if (key && val) tags[key] = val;
    }
  } catch {
    return tags;
  }

  return tags;
}

function isAudioMimeSupported(mimeType: string | undefined): boolean {
  if (!mimeType || typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
    return true;
  }
  try {
    return MediaSource.isTypeSupported(mimeType);
  } catch {
    return false;
  }
}

/** Processing rank of one audio format (lower is better): 0 = clean, 1 = Voice Boost, 2 = DRC. */
function audioProcessingRank(fmt: StreamingFormatEntry, tags: Record<string, string>): number {
  if (fmt.isDrc || (tags['drc'] && tags['drc'] !== '0')) return 2;
  if (
    fmt.isVb ||
    fmt.isVoiceBoost ||
    (tags['vb'] && tags['vb'] !== '0') ||
    /\bvoice[\s_-]*boost\b/i.test(fmt.audioTrack?.displayName || '')
  ) {
    return 1;
  }
  return 0;
}

function getAudioTierFromTags(fmt: StreamingFormatEntry, tags: Record<string, string>): number {
  // Unsupported mime types sort last (tier 6) rather than being dropped, so a
  // video never ends up with no playable audio at all.
  if (!isAudioMimeSupported(fmt.mimeType)) return 6;

  // Tier order (lower is better): 1 = >6 channels, 2 = surround / >2ch,
  // 3 = clean stereo, 4 = Voice Boost, 5 = DRC, 6 = unsupported mime.
  const channels = typeof fmt.audioChannels === 'number' ? fmt.audioChannels : 0;
  if (channels > 6) return 1;
  if (channels > 2 || /ec-3|ac-3/i.test(fmt.mimeType || '')) return 2;

  const rank = audioProcessingRank(fmt, tags);
  return rank === 2 ? 5 : rank === 1 ? 4 : 3;
}

/**
 * Audio quality tier for one format (1 = best, 6 = worst): multichannel >
 * clean stereo > Voice Boost > DRC > unsupported mime. See
 * `getAudioTierFromTags` for the exact ordering.
 */
export function getAudioTier(fmt: StreamingFormatEntry): number {
  return getAudioTierFromTags(fmt, parseXtags(fmt.xtags));
}

/**
 * Reads the video codec out of a format's mimeType (`codecs="..."`): AV1
 * (`av01`), VP9 (`vp9` / `vp09`, including the HDR profile `vp09.02`), HEVC
 * (`hev1` / `hvc1`), Dolby Vision (`dvh1` / `dvhe` over HEVC, `dva1` / `dvav`
 * over AVC), H.264 (`avc1`). Anything else is 'other'. Only the first codec
 * token is read (a format carries one video codec; anything after a comma is
 * not the video codec).
 */
export function getVideoCodec(mimeType: string | undefined): 'av1' | 'vp9' | 'hevc' | 'dv' | 'avc1' | 'other' {
  const match = mimeType?.match(/codecs="([^"]+)"/i);
  const raw = match?.[1];
  if (!raw) return 'other';
  const comma = raw.indexOf(',');
  const first = (comma === -1 ? raw : raw.slice(0, comma)).trim().toLowerCase();
  if (!first) return 'other';
  if (first.startsWith('dvh1') || first.startsWith('dvhe') || first.startsWith('dva1') || first.startsWith('dvav')) {
    return 'dv';
  }
  if (first.startsWith('hev1') || first.startsWith('hvc1')) return 'hevc';
  if (first.startsWith('av01')) return 'av1';
  if (first.startsWith('vp9') || first.startsWith('vp09')) return 'vp9';
  if (first.startsWith('avc1')) return 'avc1';
  return 'other';
}

function positiveNumberField(fmt: StreamingFormatEntry, key: string): number | null {
  const value = fmt[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Codec tier within the topmost height: Dolby Vision first (its dynamic
 * metadata is a superset of the HDR10 base layer), then the modern
 * AV1/VP9/HEVC group, then H.264 and anything else as fallbacks. Within a
 * tier, the highest bitrate wins (see `filterStreamingFormats`).
 */
function videoCodecTier(mimeType: string | undefined): number {
  const codec = getVideoCodec(mimeType);
  if (codec === 'dv') return 2;
  if (codec === 'av1' || codec === 'vp9' || codec === 'hevc') return 1;
  return 0;
}

function readHeight(fmt: StreamingFormatEntry): number {
  const height = positiveNumberField(fmt, 'height');
  if (height) return height;
  // Some TV/SABR responses omit `height` but carry `qualityLabel` ("2160p60");
  // derive the group height from it instead of sinking the format to 0.
  const label = fmt['qualityLabel'];
  const match = typeof label === 'string' ? label.match(/^(\d+)p/i) : null;
  return match?.[1] ? Number(match[1]) : 0;
}

function readBitrate(fmt: StreamingFormatEntry): number {
  return positiveNumberField(fmt, 'bitrate') ?? 0;
}

/** Whether an audio entry is YouTube's original-language track (`.4` id suffix, `acont=original`, or "original" in the display name). */
function isOriginalAudioTrack(entry: { fmt: StreamingFormatEntry; trackId: string }): boolean {
  return (
    entry.trackId.endsWith('.4') ||
    parseXtags(entry.fmt.xtags)['acont'] === 'original' ||
    /\boriginal\b/i.test(entry.fmt.audioTrack?.displayName || '')
  );
}

/** English/Hindi/Punjabi/Haryanvi, by track-id language code (`en`, `hi`, `pa`, `bgc`) or display name. */
function hasPreferredAudioLanguage(entry: { fmt: StreamingFormatEntry; trackId: string }): boolean {
  return (
    /^(en|hi|pa|bgc)([.-]|$)/i.test(entry.trackId) ||
    /\b(?:english|hindi|punjabi|haryanvi|haryani)\b/i.test(entry.fmt.audioTrack?.displayName || '')
  );
}

/**
 * Preserves video formats and the kept audio tracks. Audio is filtered
 * first, in server order, to the original-language track plus
 * English/Hindi/Punjabi/Haryanvi tracks (id-less tracks are kept, and if
 * nothing matches every track is kept rather than leaving the video
 * silent). The winning kept track is the first track YouTube marks
 * `audioIsDefault` (where a manual in-player track choice comes back on
 * later payloads), or the first offered kept track when none is marked;
 * no dubbed/descriptive re-ranking is applied. Within the winning track, formats sort by
 * channels descending (7.1 > 5.1 > stereo), then clean > Voice Boost >
 * DRC, then bitrate descending, with unsupported mime types last
 * regardless of channels, and that track is marked
 * `audioIsDefault: true`. Other tracks follow in server order.
 * Video formats keep YouTube's server order, except at the topmost
 * resolution YouTube offers (the height of the first video format): at
 * that height, formats are ordered by codec tier (Dolby Vision first,
 * then AV1/VP9/HEVC, then H.264/other) and then by bitrate descending,
 * so the best codec at the top resolution is picked first. No
 * MediaSource support probe or height re-sort is applied — YouTube's
 * payloads already list formats topmost-first for this client (pinned
 * by the captured TV/desktop fixtures).
 * Audio formats are returned as fresh copies (copy-on-write), so the input
 * objects are never mutated in place.
 */
export function filterStreamingFormats(formats: StreamingFormatEntry[]): StreamingFormatEntry[] {
  const videoFormats: StreamingFormatEntry[] = [];
  const audioEntries: Array<{
    fmt: StreamingFormatEntry;
    trackId: string;
    unsupported: boolean;
    processingRank: number;
    channels: number;
    bitrate: number;
  }> = [];

  for (const fmt of formats) {
    if (!fmt) continue;
    if (!fmt.mimeType?.startsWith('audio/')) {
      videoFormats.push(fmt);
      continue;
    }

    const tags = parseXtags(fmt.xtags);
    const entry = {
      fmt,
      trackId: fmt.audioTrack?.id ?? '',
      unsupported: !isAudioMimeSupported(fmt.mimeType),
      processingRank: audioProcessingRank(fmt, tags),
      channels: typeof fmt.audioChannels === 'number' ? fmt.audioChannels : 0,
      bitrate: typeof fmt.bitrate === 'number' ? fmt.bitrate : 0,
    };
    audioEntries.push(entry);
  }

  // Filter first, in server order: keep the original-language track and
  // English/Hindi/Punjabi/Haryanvi tracks. Id-less ('') tracks cannot be
  // attributed to a language, so they are kept. If no track matches at
  // all, keep everything rather than leaving the video silent.
  const keptTrackIds = new Set<string>();
  for (const entry of audioEntries) {
    if (entry.trackId === '' || isOriginalAudioTrack(entry) || hasPreferredAudioLanguage(entry)) {
      keptTrackIds.add(entry.trackId);
    }
  }
  const hasKeptTrack = audioEntries.some((entry) => keptTrackIds.has(entry.trackId));
  const keptAudioEntries = hasKeptTrack
    ? audioEntries.filter((entry) => keptTrackIds.has(entry.trackId))
    : audioEntries;
  let firstTrackId: string | null = null;
  let markedTrackId: string | null = null;
  for (const entry of keptAudioEntries) {
    if (firstTrackId === null) firstTrackId = entry.trackId;
    if (markedTrackId === null && entry.fmt.audioTrack?.audioIsDefault) markedTrackId = entry.trackId;
  }

  // YouTube already lists formats topmost-first for this client, so the
  // first video format's height defines the top group. Only that group is
  // re-ordered (codec tier first, then bitrate descending; H.264/other
  // formats follow the modern tiers as fallbacks); every format below the
  // top height keeps its exact server position. The group sort is stable,
  // so equal tier/bitrate entries keep YouTube's own order. Sort keys are
  // precomputed once per format: the comparator otherwise re-parses the
  // codec out of every mimeType on every comparison.
  const firstVideo = videoFormats[0];
  const topHeight = firstVideo ? readHeight(firstVideo) : 0;
  const decorated = videoFormats.map((fmt) => ({
    fmt,
    height: readHeight(fmt),
    tier: videoCodecTier(fmt.mimeType),
    bitrate: readBitrate(fmt),
  }));
  const topGroup = decorated
    .filter((entry) => entry.height === topHeight)
    .toSorted((a, b) => {
      const tierDiff = b.tier - a.tier;
      if (tierDiff !== 0) return tierDiff;
      return b.bitrate - a.bitrate;
    });
  const sortedVideo = [...topGroup, ...decorated.filter((entry) => entry.height !== topHeight)].map(
    (entry) => entry.fmt
  );

  if (keptAudioEntries.length === 0) return sortedVideo;

  // Winning track: the first track YouTube marks default (a manual
  // in-player choice returns marked on later payloads), else the first
  // offered track. Only the winning track's formats are re-ordered
  // (unsupported last, then channels, processing, bitrate); other tracks
  // keep server order. Manual switching during playback is
  // player-internal and never re-runs this transform, so it is
  // unaffected either way.
  const winningTrackId = markedTrackId ?? firstTrackId;
  const winningAudio = keptAudioEntries
    .filter((entry) => entry.trackId === winningTrackId)
    .toSorted((a, b) => {
      if (a.unsupported !== b.unsupported) return a.unsupported ? 1 : -1;
      if (a.channels !== b.channels) return b.channels - a.channels;
      if (a.processingRank !== b.processingRank) return a.processingRank - b.processingRank;
      return b.bitrate - a.bitrate;
    });
  const sortedAudio = [...winningAudio, ...keptAudioEntries.filter((entry) => entry.trackId !== winningTrackId)].map(
    (entry) => entry.fmt
  );

  const bestTrackId = sortedAudio.at(0)?.audioTrack?.id ?? '';
  if (bestTrackId) {
    // Copy-on-write: return fresh format/audioTrack objects so the input
    // objects (shared with the player response) are never mutated in place.
    return [
      ...sortedVideo,
      ...sortedAudio.map((fmt) =>
        fmt.audioTrack
          ? {
              ...fmt,
              audioTrack: { ...fmt.audioTrack, audioIsDefault: fmt.audioTrack.id === bestTrackId },
            }
          : fmt
      ),
    ];
  }

  // Winner has no track id (id-less formats merge into the '' track): there
  // is no id to mark on it, but named tracks must not keep a stale source
  // `audioIsDefault` sitting behind the winner, so clear it on those.
  return [
    ...sortedVideo,
    ...sortedAudio.map((fmt) =>
      fmt.audioTrack?.id ? { ...fmt, audioTrack: { ...fmt.audioTrack, audioIsDefault: false } } : fmt
    ),
  ];
}

/**
 * Forces YouTube TV's initial caption state to OFF so auto-captions do not turn
 * on unexpectedly at playback start (manual CC toggling remains unaffected).
 */
export function disableAutoCaptionsInPayload(payload: Record<string, unknown>): void {
  const candidates = [
    readRecordPath(payload, 'captions', 'playerCaptionsTracklistRenderer'),
    readRecordPath(payload, 'playerResponse', 'captions', 'playerCaptionsTracklistRenderer'),
  ];
  for (const [index, tracklist] of candidates.entries()) {
    if (tracklist && candidates.indexOf(tracklist) === index) {
      disableCaptionsInTracklist(tracklist);
    }
  }
}

function disableCaptionsInTracklist(tracklist: Record<string, unknown>): void {
  tracklist['captionsInitialState'] = 'CAPTIONS_INITIAL_STATE_OFF_REQUIRED';
  if (!Array.isArray(tracklist['audioTracks'])) return;

  for (const track of tracklist['audioTracks']) {
    if (!isRecord(track)) continue;
    track['captionsInitialState'] = 'CAPTIONS_INITIAL_STATE_OFF_REQUIRED';
    track['visibility'] = 'OFF';
    track['hasDefaultTrack'] = false;
    // Drop the default-track pointer too, so no caption track stays pre-selected.
    delete track['defaultCaptionTrackIndex'];
  }
}

/** One subscription-page tab, in the minimal shape the dedupe/sort needs. */
export interface SubscriptionTab {
  tabRenderer?: {
    selected?: boolean;
    title?: string;
    tabIdentifier?: string;
    endpoint?: {
      browseEndpoint?: {
        browseId?: string;
        params?: string;
      };
    };
    content?: {
      tvSurfaceContentRenderer?: {
        content?: unknown;
      };
    };
  };
}

/**
 * Dedupes subscription tabs across nav sections (the same channel can appear
 * in several sections) and sorts them with the selected tab first, then
 * alphabetically. The dedupe key includes `params`/title because one browseId
 * can back several different tabs.
 */
export function dedupeAndSortSubscriptionTabs(tabs: SubscriptionTab[], seenTabs: Set<string>): SubscriptionTab[] {
  return tabs
    .filter((tab) => {
      const tr = tab.tabRenderer;
      if (!tr) return true;
      const ep = tr.endpoint?.browseEndpoint;
      const key = ep?.browseId ? `${ep.browseId}:${ep.params || tr.title || ''}` : tr.tabIdentifier || tr.title;
      if (!key) return true;
      if (seenTabs.has(key)) return false;
      seenTabs.add(key);
      return true;
    })
    .toSorted((a, b) => {
      if (a.tabRenderer?.selected && !b.tabRenderer?.selected) return -1;
      if (!a.tabRenderer?.selected && b.tabRenderer?.selected) return 1;
      return (a.tabRenderer?.title || '').localeCompare(b.tabRenderer?.title || '');
    });
}

/**
 * Strips InnerTube ad placements, player ads, ad slots, and Shorts ad entries in place.
 */
export function stripAdsFromPayload(payload: Record<string, unknown>): void {
  if (payload['adPlacements']) {
    payload['adPlacements'] = [];
  }
  if (payload['playerAds']) {
    payload['playerAds'] = false;
  }
  if (payload['adSlots']) {
    payload['adSlots'] = [];
  }
  // Shorts reel entries flag ads via `adClientParams.isAd` on the reel endpoint.
  if (Array.isArray(payload['entries'])) {
    payload['entries'] = payload['entries'].filter((entry) => {
      if (!isRecord(entry)) return true;
      return !readRecordPath(entry, 'command', 'reelWatchEndpoint', 'adClientParams')?.['isAd'];
    });
  }
  // Paid-promotion overlay ("includes paid promotion" chip on the player).
  if (payload['paidContentOverlay']) {
    payload['paidContentOverlay'] = null;
  }
}
