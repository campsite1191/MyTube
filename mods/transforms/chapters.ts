/**
 * Synthetic video chapters: parses `m:ss` / `h:mm:ss` timestamps out of a
 * video description and injects them as YouTube macro-marker chapters when
 * the video has no native chapters, so the TV chapter UI works for
 * description-chapter videos too.
 */
import { t } from '../core/i18n.ts';
import { getActiveWatchVideoId } from '../core/lifecycle.ts';
import { dispatchYttvCommand } from '../core/yttv-bridge.ts';
import type { FormattedText } from '../types/innertube.ts';
import { readFormattedText } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { buildHq720Url } from './thumbnails.ts';

/** One parsed description chapter: start time in milliseconds and its label. */
export interface ChapterTimestamp {
  time: number;
  name: string;
}

/** The `entityBatchUpdate` mutation shape YouTube expects for a macro-markers chapter list. */
export interface ChapterMarkerEntity {
  entityKey: string;
  type: 'ENTITY_MUTATION_TYPE_REPLACE';
  payload: {
    macroMarkersListEntity: Record<string, unknown>;
  };
}

// Description timestamps come in many shapes ("0:00 Intro", "[1:23] - Foo",
// "• 12:34 Bar"): strip leading bullets/brackets, match the timestamp, then
// trim whatever separator follows it before the chapter name.
const LEADING_PREFIX_RE = /^(?:[-–—•*]+\s*)?[([]?/;
// Two-part timestamps are minutes:seconds with any number of minute digits
// ("123:45" is 2h03m45s, not 12h03m45s); three-part timestamps are
// hours:minutes:seconds. One alternation keeps the two shapes apart — the
// old optional-hours group greedily split "123:45" into 12h + 3m.
const TIMESTAMP_RE =
  /^(?:(?<hours>\d+):(?<hMinutes>\d{1,2}):(?<hSeconds>\d{2})|(?<minutes>\d+):(?<seconds>\d{2}))[)\]]?(?:(?:\s+|[-–—:|•]+\s*)(?<name>.*))?$/;
const LEADING_SEPARATOR_RE = /^[-–—:|•]+\s*/;

/**
 * Parses `m:ss` or `h:mm:ss` timestamp lines from a video description into millisecond chapters.
 */
export function parseTimestamps(input: string): ChapterTimestamp[] {
  const lines = input.trim().split(/\r?\n/);
  const result: ChapterTimestamp[] = [];

  for (const rawLine of lines) {
    const cleaned = rawLine.trim().replace(LEADING_PREFIX_RE, '');
    const match = cleaned.match(TIMESTAMP_RE);
    if (!match?.groups) continue;
    const {
      hours: hoursRaw,
      hMinutes,
      hSeconds,
      minutes: minutesRaw,
      seconds: secondsRaw,
      name: nameRaw,
    } = match.groups;
    const hasHours = hoursRaw !== undefined;
    const hours = hasHours ? Number.parseInt(hoursRaw, 10) : 0;
    // The alternation above guarantees exactly one minute/second pair is present:
    // hMinutes/hSeconds when hours matched, minutesRaw/secondsRaw otherwise.
    const minutes = Number.parseInt((hasHours ? hMinutes : minutesRaw) as string, 10);
    const seconds = Number.parseInt((hasHours ? hSeconds : secondsRaw) as string, 10);
    if (seconds >= 60 || (hasHours && minutes >= 60)) continue;

    const milliseconds = (hours * 3600 + minutes * 60 + seconds) * 1000;
    const name = (nameRaw ?? '').replace(LEADING_SEPARATOR_RE, '').trim();
    result.push({ time: milliseconds, name });
  }

  return result;
}

/**
 * Builds one chapter marker in the shape YouTube's macro-markers panel
 * expects. The key is derived from videoId + start + duration (no server
 * round-trip), and `onActive` syncs the engagement panel to this chapter.
 */
function createChapterMarker(title: string, start: string, duration: string, videoId: string, index: number) {
  const markerKey = `${videoId}${start}${duration}`;
  return {
    title: {
      simpleText: title,
    },
    startMillis: start,
    durationMillis: duration,
    thumbnailDetails: {
      thumbnails: [
        {
          url: buildHq720Url(videoId),
          width: 1280,
          height: 720,
        },
      ],
    },
    onActive: {
      innertubeCommand: {
        clickTrackingParams: null,
        entityUpdateCommand: {
          entityBatchUpdate: {
            mutations: [
              {
                entityKey: markerKey,
                type: 'ENTITY_MUTATION_TYPE_REPLACE',
                payload: {
                  markersEngagementPanelSyncEntity: {
                    key: markerKey,
                    panelId: 'engagement-panel-macro-markers-description-chapters',
                    activeItemIndex: index,
                    syncEnabled: true,
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
}

/**
 * Wraps the markers in the `macroMarkersListEntity` mutation the chapters
 * panel reads, with the localised header and nudge strings.
 */
function createMarkerEntity(videoId: string, markers: unknown[]): ChapterMarkerEntity {
  return {
    entityKey: `${videoId}-key`,
    type: 'ENTITY_MUTATION_TYPE_REPLACE',
    payload: {
      macroMarkersListEntity: {
        key: `${videoId}-key`,
        externalVideoId: videoId,
        markersList: {
          markerType: 'MARKER_TYPE_CHAPTERS',
          markers,
          headerTitle: {
            runs: [
              {
                text: t('player.chapters.title'),
              },
            ],
          },
          onTap: {
            innertubeCommand: {
              clickTrackingParams: null,
              changeEngagementPanelVisibilityAction: {
                targetId: 'engagement-panel-macro-markers-description-chapters',
                visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
              },
            },
          },
          markersEdu: {
            enterNudgeText: {
              runs: [
                {
                  text: t('player.chapters.enterNudge'),
                },
              ],
            },
            enterNudgeA11yText: t('player.chapters.enterNudge'),
            navNudgeText: {
              runs: [
                {
                  text: t('player.chapters.navNudge'),
                },
              ],
            },
            navNudgeA11yText: t('player.chapters.navNudgeA11y'),
          },
          loggingDirectives: {
            trackingParams: null,
            enableDisplayloggerExperiment: true,
          },
        },
      },
    },
  };
}

// Native chapters already in frameworkUpdates mean YouTube supplied its own
// markers; injecting ours would duplicate the chapter list.
function hasNativeChapters(video: Record<string, unknown>): boolean {
  const batchUpdate = readRecordPath(video, 'frameworkUpdates', 'entityBatchUpdate');
  const mutations = Array.isArray(batchUpdate?.['mutations']) ? batchUpdate['mutations'] : undefined;
  if (!mutations) return false;

  return mutations.some((mutation) => {
    const markersList = readRecordPath(mutation, 'payload', 'macroMarkersListEntity', 'markersList');
    return markersList?.['markerType'] === 'MARKER_TYPE_CHAPTERS';
  });
}

// The metadata renderer lives deep in the watch-next layout; every step is a
// guarded lookup so a renamed YouTube field just yields "no metadata".
function extractVideoMetadataRenderer(video: Record<string, unknown>): Record<string, unknown> | undefined {
  const innerResults = readRecordPath(video, 'contents', 'singleColumnWatchNextResults', 'results', 'results');
  const sectionList = Array.isArray(innerResults?.['contents']) ? innerResults['contents'] : undefined;
  if (!sectionList) return undefined;

  for (const section of sectionList) {
    const itemSection = readRecordPath(section, 'itemSectionRenderer');
    const sectionItems = Array.isArray(itemSection?.['contents']) ? itemSection['contents'] : undefined;
    if (!sectionItems) continue;
    for (const item of sectionItems) {
      const metadata = readRecordPath(item, 'videoMetadataRenderer');
      if (metadata) return metadata;
    }
  }
  return undefined;
}

/**
 * Last duration seen in a `/player` response, keyed by videoId. `/next`
 * responses don't always carry `lengthSeconds`, so this bridges the gap;
 * keyed per video so a stale duration from a previous video is never reused.
 */
let lastKnownVideoDuration: { videoId: string; durationMs: number } | null = null;

/** `lengthSeconds` arrives as a number or a numeric string; anything else (or <= 0) is unknown. */
function parseLengthSecondsMs(rawLength: unknown): number {
  const lengthSeconds =
    typeof rawLength === 'number'
      ? rawLength
      : typeof rawLength === 'string'
        ? Number.parseFloat(rawLength)
        : Number.NaN;
  return Number.isFinite(lengthSeconds) && lengthSeconds > 0 ? lengthSeconds * 1000 : 0;
}

/** Parses a `m:ss` / `h:mm:ss` clock string (e.g. `lengthText`); anything malformed is unknown. */
function parseClockDurationMs(clockText: string): number {
  const match = clockText.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/) as
    | [string, string | undefined, string, string]
    | null;
  if (!match) return 0;
  const [, hoursRaw, minutesRaw, secondsRaw] = match;
  const hasHours = hoursRaw !== undefined;
  const hours = hasHours ? Number.parseInt(hoursRaw, 10) : 0;
  const minutes = Number.parseInt(minutesRaw, 10);
  const seconds = Number.parseInt(secondsRaw, 10);
  if (seconds >= 60 || (hasHours && minutes >= 60)) return 0;
  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  return totalSeconds > 0 ? totalSeconds * 1000 : 0;
}

/** `videoDetails`, whether it sits at the top level or under `playerResponse`. */
function readVideoDetails(payload: Record<string, unknown>): Record<string, unknown> | null {
  return (
    (isRecord(payload['videoDetails']) ? payload['videoDetails'] : null) ??
    readRecordPath(payload, 'playerResponse', 'videoDetails')
  );
}

/**
 * Records `videoDetails.lengthSeconds` from `/youtubei/v1/player` responses so subsequent
 * `/youtubei/v1/next` responses can resolve the exact video duration without reading stale DOM state.
 */
export function recordVideoDurationFromPayload(payload: Record<string, unknown>): void {
  const details = readVideoDetails(payload);
  const videoId = typeof details?.['videoId'] === 'string' ? details['videoId'] : '';
  if (!videoId) return;
  const durationMs = parseLengthSecondsMs(details?.['lengthSeconds']);
  if (durationMs > 0) {
    lastKnownVideoDuration = { videoId, durationMs };
  }
}

/**
 * Resolves the video duration from the most reliable source available, in
 * order: explicit override, `videoDetails.lengthSeconds`, the last `/player`
 * duration for this videoId, the metadata `lengthText`, and finally the live
 * `<video>` element — but only when this video is the active watch video, so
 * a background element can't leak another video's duration.
 */
function resolveVideoDurationMs(
  videoId: string,
  videoDetails: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
  durationMsOverride?: number
): number {
  if (typeof durationMsOverride === 'number' && Number.isFinite(durationMsOverride) && durationMsOverride > 0) {
    return durationMsOverride;
  }

  const fromDetails = parseLengthSecondsMs(videoDetails?.['lengthSeconds']);
  if (fromDetails > 0) return fromDetails;

  if (videoId && lastKnownVideoDuration?.videoId === videoId && lastKnownVideoDuration.durationMs > 0) {
    return lastKnownVideoDuration.durationMs;
  }

  const fromLengthText = parseClockDurationMs(
    readFormattedText(metadata?.['lengthText'] as FormattedText | string | undefined)
  );
  if (fromLengthText > 0) return fromLengthText;

  if (typeof document !== 'undefined') {
    const activeWatchId = getActiveWatchVideoId();
    if (!activeWatchId || activeWatchId === videoId) {
      const videoEl = document.getElementsByTagName('video')[0];
      if (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        return videoEl.duration * 1000;
      }
    }
  }

  return 0;
}

/**
 * Builds a chapters macro-marker entity from a watch-next InnerTube response when description timestamps exist
 * and YouTube has not already provided native chapters.
 */
export function buildChaptersMarkerEntity(
  video: Record<string, unknown>,
  durationMsOverride?: number
): ChapterMarkerEntity | null {
  if (hasNativeChapters(video)) return null;

  recordVideoDurationFromPayload(video);
  const metadata = extractVideoMetadataRenderer(video);
  const videoDetails = readVideoDetails(video) ?? undefined;
  const videoId =
    (typeof metadata?.['videoId'] === 'string' && metadata['videoId']) ||
    (typeof videoDetails?.['videoId'] === 'string' && videoDetails['videoId']) ||
    '';
  const description =
    readFormattedText(metadata?.['description'] as FormattedText | string | undefined) ||
    (typeof videoDetails?.['shortDescription'] === 'string' ? videoDetails['shortDescription'] : '');

  if (!videoId || !description) return null;

  const parsedChapters = parseTimestamps(description);
  if (parsedChapters.length < 2) return null;

  const videoDurationMs = resolveVideoDurationMs(videoId, videoDetails, metadata, durationMsOverride);
  if (!Number.isFinite(videoDurationMs) || videoDurationMs <= 0) return null;

  // Drop chapters past the end of the video and non-monotonic ones:
  // descriptions often repeat a timestamp or list chapters out of order.
  const chapters: ChapterTimestamp[] = [];
  for (const chapter of parsedChapters) {
    if (chapter.time >= videoDurationMs) continue;
    const previous = chapters.at(-1);
    if (previous && chapter.time <= previous.time) continue;
    chapters.push(chapter);
  }
  if (chapters.length < 2) return null;

  const markers: unknown[] = [];
  for (const [i, chapter] of chapters.entries()) {
    const nextChapter = chapters[i + 1];
    const duration = nextChapter ? nextChapter.time - chapter.time : videoDurationMs - chapter.time;
    // Untitled timestamps still seek; label them "Chapter N" (index in the
    // final filtered list) so the panel never shows a blank row.
    markers.push(
      createChapterMarker(chapter.name || `Chapter ${i + 1}`, String(chapter.time), String(duration), videoId, i)
    );
  }

  return createMarkerEntity(videoId, markers);
}

/**
 * Injects synthetic description chapters into `frameworkUpdates` and dispatches `loadMarkersCommand`
 * when no native chapter markers are present.
 */
export function injectChapters(r: Record<string, unknown>): void {
  const chapterData = buildChaptersMarkerEntity(r);
  if (!chapterData) return;

  const fwUpdates: Record<string, unknown> = isRecord(r['frameworkUpdates']) ? r['frameworkUpdates'] : {};
  r['frameworkUpdates'] = fwUpdates;
  const batchUpdate: Record<string, unknown> = isRecord(fwUpdates['entityBatchUpdate'])
    ? fwUpdates['entityBatchUpdate']
    : {};
  fwUpdates['entityBatchUpdate'] = batchUpdate;
  const mutations: unknown[] = Array.isArray(batchUpdate['mutations']) ? batchUpdate['mutations'] : [];
  batchUpdate['mutations'] = mutations;
  mutations.push(chapterData);
  // Dispatched after this transform returns, so the command runs once the payload (with the new entity) reaches the app.
  queueMicrotask(() => {
    dispatchYttvCommand({
      clickTrackingParams: null,
      loadMarkersCommand: {
        visibleOnLoadKeys: [chapterData.entityKey],
        entityKeys: [chapterData.entityKey],
      },
    });
  });
}
