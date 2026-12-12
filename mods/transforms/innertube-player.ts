/**
 * Player-response shaping: orders audio tracks/formats so the TV picks the
 * best one (original audio first, clean stereo over Voice Boost/DRC,
 * multichannel first), orders video formats by resolution, then codec tier
 * (Dolby Vision, then AV1/VP9/HEVC by bitrate), turns auto-captions off, strips ads, and
 * dedupes the subscription tabs. Unknown shapes pass through untouched.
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

function getAudioTierFromTags(fmt: StreamingFormatEntry, tags: Record<string, string>): number {
  // Unsupported mime types sort last (tier 6) rather than being dropped, so a
  // video never ends up with no playable audio at all.
  if (!isAudioMimeSupported(fmt.mimeType)) return 6;

  // Tier order (lower is better): 1 = >6 channels, 2 = surround / >2ch,
  // 3 = clean stereo, 4 = Voice Boost, 5 = DRC, 6 = unsupported mime.
  const channels = typeof fmt.audioChannels === 'number' ? fmt.audioChannels : 0;
  if (channels > 6) return 1;
  if (channels > 2 || /ec-3|ac-3/i.test(fmt.mimeType || '')) return 2;

  if (fmt.isDrc || (tags['drc'] && tags['drc'] !== '0')) return 5;
  if (
    fmt.isVb ||
    fmt.isVoiceBoost ||
    (tags['vb'] && tags['vb'] !== '0') ||
    /\bvoice[\s_-]*boost\b/i.test(fmt.audioTrack?.displayName || '')
  ) {
    return 4;
  }
  return 3;
}

/**
 * Audio quality tier for one format (1 = best, 6 = worst): multichannel >
 * clean stereo > Voice Boost > DRC > unsupported mime. See
 * `getAudioTierFromTags` for the exact ordering.
 */
export function getAudioTier(fmt: StreamingFormatEntry): number {
  return getAudioTierFromTags(fmt, parseXtags(fmt.xtags));
}

interface TrackSummary {
  id: string;
  displayName: string;
  isOriginal: boolean;
  isAutoDubbed: boolean;
  isDescriptive: boolean;
  rank: number;
  bestTier: number;
  bestChannels: number;
  sourceDefault: boolean;
  firstIndex: number;
}

function getTrackRank(track: TrackSummary): number {
  if (track.isDescriptive) return 3;
  if (track.isAutoDubbed) return 2;
  if (track.isOriginal) return 0;
  return 1;
}

/**
 * Track ordering: original first, then standard, auto-dubbed, descriptive.
 * For non-original tracks YouTube's own default wins over codec tier, so a
 * user-chosen default dub isn't demoted below a "better" codec.
 */
function compareTrackSummaries(a: TrackSummary, b: TrackSummary): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank > 0 && a.sourceDefault !== b.sourceDefault) return a.sourceDefault ? -1 : 1;
  if (a.bestTier !== b.bestTier) return a.bestTier - b.bestTier;
  if (a.bestChannels !== b.bestChannels) return b.bestChannels - a.bestChannels;
  if (a.sourceDefault !== b.sourceDefault) return a.sourceDefault ? -1 : 1;
  const nameCmp = a.displayName.localeCompare(b.displayName);
  if (nameCmp !== 0) return nameCmp;
  return a.firstIndex - b.firstIndex;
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
 * The MSE type string probed for one video format: its mimeType plus the
 * width/height/framerate/bitrate parameters when the response carries them,
 * mirroring the extended-type sweep YouTube's own player runs (a bare-mime
 * probe accepts tiers the decoder then rejects, such as 8K on this TV).
 * Null when there is no mime to probe.
 */
function videoProbeMime(fmt: StreamingFormatEntry): string | null {
  if (!fmt.mimeType) return null;
  let probe = fmt.mimeType;
  const width = positiveNumberField(fmt, 'width');
  if (width) probe += `; width=${width}`;
  const height = readHeight(fmt);
  if (height) probe += `; height=${height}`;
  // Real InnerTube adaptiveFormats carry `fps`; `frameRate` never occurs in
  // server payloads and is kept only as a fallback for other shapes.
  const frameRate = positiveNumberField(fmt, 'fps') ?? positiveNumberField(fmt, 'frameRate');
  if (frameRate) probe += `; framerate=${frameRate}`;
  const bitrate = positiveNumberField(fmt, 'bitrate');
  if (bitrate) probe += `; bitrate=${bitrate}`;
  return probe;
}

/**
 * Whether MediaSource claims this video format can play. Formats that cannot
 * be probed (no mime, or no MediaSource to ask) count as supported so missing
 * information never demotes; a probe answering false or throwing counts as
 * unsupported. Mirrors isAudioMimeSupported's fail-open/fail-closed split.
 */
function isVideoFormatSupported(fmt: StreamingFormatEntry): boolean {
  const probe = videoProbeMime(fmt);
  if (!probe || typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
    return true;
  }
  try {
    return MediaSource.isTypeSupported(probe);
  } catch {
    return false;
  }
}

/**
 * Codec tier within one height: Dolby Vision first (its dynamic metadata is a
 * superset of the HDR10 base layer, and reaching this tier already implies
 * the support probe passed), then the modern AV1/VP9/HEVC group ranked by
 * bitrate, then H.264 and anything else as fallbacks.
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
  // derive the sort/probe height from it instead of sinking the format to 0,
  // which would let a lower-resolution high-bitrate format outrank it.
  const label = fmt['qualityLabel'];
  const match = typeof label === 'string' ? label.match(/^(\d+)p/i) : null;
  return match?.[1] ? Number(match[1]) : 0;
}

function readBitrate(fmt: StreamingFormatEntry): number {
  return positiveNumberField(fmt, 'bitrate') ?? 0;
}

/**
 * Preserves video formats and all audio tracks, ordering tracks as
 * `Original -> Standard -> Auto-Dubbed -> Descriptive` (keeping `sourceDefault` ahead of codec tier
 * for non-original tracks) and sorting formats by `7.1 -> 5.1 -> Clean Stereo -> Voice Boost -> DRC`
 * and bitrate descending, while marking the best track as `audioIsDefault: true`.
 * Video formats are ordered by probed MediaSource support first, then by
 * resolution (height) descending, then by codec tier (Dolby Vision first,
 * then AV1/VP9/HEVC), then by bitrate descending within a tier, so the
 * highest-bitrate supported modern stream wins at every resolution. H.264
 * and other codecs stay after the modern tiers at the same height as
 * compatibility fallbacks, and unsupported formats follow all supported ones.
 * Audio formats are returned as fresh copies (copy-on-write), so the input
 * objects are never mutated in place.
 */
export function filterStreamingFormats(formats: StreamingFormatEntry[]): StreamingFormatEntry[] {
  const videoFormats: StreamingFormatEntry[] = [];
  const tracks = new Map<string, TrackSummary>();
  const audioEntries: Array<{
    fmt: StreamingFormatEntry;
    track: TrackSummary;
    tier: number;
    channels: number;
    bitrate: number;
  }> = [];

  for (let i = 0; i < formats.length; i++) {
    const fmt = formats[i];
    if (!fmt) continue;
    if (!fmt.mimeType?.startsWith('audio/')) {
      videoFormats.push(fmt);
      continue;
    }

    const tags = parseXtags(fmt.xtags);
    const id = fmt.audioTrack?.id ?? '';
    const displayName = fmt.audioTrack?.displayName ?? '';
    const tier = getAudioTierFromTags(fmt, tags);
    const channels = typeof fmt.audioChannels === 'number' ? fmt.audioChannels : 0;
    const isDescriptive =
      tags['acont'] === 'descriptive' || /\b(?:descriptive|audio\s*description)\b/i.test(displayName);
    const isAutoDubbed =
      Boolean(fmt.audioTrack?.isAutoDubbed) ||
      tags['acont'] === 'dubbed-auto' ||
      /\bauto[-\s]?dub(?:bed)?\b/i.test(displayName);
    // YouTube's original-language track ids end in ".4"; the display-name and
    // `acont=original` checks cover tracks where the id gives no hint.
    const isOriginal = Boolean(
      id && (tags['acont'] === 'original' || /\boriginal\b/i.test(displayName) || id.endsWith('.4'))
    );

    let track = tracks.get(id);
    if (!track) {
      track = {
        id,
        displayName,
        isOriginal,
        isAutoDubbed,
        isDescriptive,
        rank: 1,
        bestTier: tier,
        bestChannels: channels,
        sourceDefault: Boolean(fmt.audioTrack?.audioIsDefault),
        firstIndex: i,
      };
      tracks.set(id, track);
    } else {
      if (!track.displayName && displayName) track.displayName = displayName;
      if (isDescriptive) track.isDescriptive = true;
      if (isAutoDubbed) track.isAutoDubbed = true;
      if (isOriginal) track.isOriginal = true;
      if (tier < track.bestTier || (tier === track.bestTier && channels > track.bestChannels)) {
        track.bestTier = tier;
        track.bestChannels = channels;
      }
      if (fmt.audioTrack?.audioIsDefault) track.sourceDefault = true;
    }

    audioEntries.push({
      fmt,
      track,
      tier,
      channels,
      bitrate: typeof fmt.bitrate === 'number' ? fmt.bitrate : 0,
    });
  }

  // Supported formats first (probed via MediaSource, see isVideoFormatSupported),
  // then highest resolution; at the same height Dolby Vision leads, then the
  // AV1/VP9/HEVC group by bitrate within its tier. H.264/other formats follow
  // as fallbacks. Unsupported formats keep their relative order behind every
  // supported one rather than being dropped, so a wrong probe can never leave
  // a video with no playable format. The sort is stable, so equal
  // support/height/codec/bitrate entries keep YouTube's own order.
  // Sort keys are precomputed once per format: the comparator otherwise
  // re-parses the codec out of every mimeType on every comparison.
  const sortedVideo = videoFormats
    .map((fmt) => ({
      fmt,
      supported: isVideoFormatSupported(fmt),
      height: readHeight(fmt),
      tier: videoCodecTier(fmt.mimeType),
      bitrate: readBitrate(fmt),
    }))
    .toSorted((a, b) => {
      const supportedDiff = Number(b.supported) - Number(a.supported);
      if (supportedDiff !== 0) return supportedDiff;
      const heightDiff = b.height - a.height;
      if (heightDiff !== 0) return heightDiff;
      const tierDiff = b.tier - a.tier;
      if (tierDiff !== 0) return tierDiff;
      return b.bitrate - a.bitrate;
    })
    .map((entry) => entry.fmt);

  if (audioEntries.length === 0) return sortedVideo;

  for (const track of tracks.values()) {
    track.rank = getTrackRank(track);
  }

  const sortedAudio = audioEntries
    .toSorted((a, b) => {
      if (a.track !== b.track) return compareTrackSummaries(a.track, b.track);
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.channels !== b.channels) return b.channels - a.channels;
      return b.bitrate - a.bitrate;
    })
    .map((entry) => entry.fmt);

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
