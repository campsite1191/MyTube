/**
 * Inline playback previews on feed focus: tunes or injects a muted
 * `startInlinePlaybackCommand` so focusing a tile previews the video without
 * leaving the feed. Watch/playback pages never get previews (see
 * `innertube-response.ts`).
 */
import type { FeedItem } from '../types/innertube.ts';
import { compactInPlace, unwrapFeedItem } from '../utils/feed-helpers.ts';
import { walkCommands } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

// Preview behaviour: muted, 1.5s focus delay, up to 1h long, never
// auto-advancing into Watch (`autotransitionDelayMs: -1`), never resuming a
// half-watched preview, and restarting from the start when within the first
// 10s — so a preview always starts near the beginning.
const INLINE_PREVIEW_OPTIONS = {
  blockAdoption: true,
  autotransitionDelayMs: -1,
  forceSeamlessAutotransition: false,
  caption: false,
  delayMs: 1500,
  durationMs: 3600000,
  muted: true,
  restartPlaybackBeforeSeconds: 10,
  resumeVideo: false,
} as const;

/**
 * Drops a clip `endTimeSeconds` so a preview plays past the clip boundary
 * instead of stopping where the clipped segment ends.
 */
function stripEndTimeSeconds(watchEndpoint: Record<string, unknown>): Record<string, unknown> {
  if (!('endTimeSeconds' in watchEndpoint)) return { ...watchEndpoint };
  const cleaned = { ...watchEndpoint };
  delete cleaned.endTimeSeconds;
  return cleaned;
}

function tunePreview(cmd: Record<string, unknown>): void {
  Object.assign(cmd, INLINE_PREVIEW_OPTIONS);
  const ep = readRecordPath(cmd, 'playbackEndpoint');
  const watchEndpoint = readRecordPath(ep, 'watchEndpoint');
  if (ep && watchEndpoint && 'endTimeSeconds' in watchEndpoint) {
    cmd.playbackEndpoint = { ...ep, watchEndpoint: stripEndTimeSeconds(watchEndpoint) };
  }
}

function isWrappedInlinePreview(node: unknown): boolean {
  let current: unknown = node;
  let depth = 0;
  // Commands nest through `innertubeCommand` wrappers; four levels is plenty.
  while (isRecord(current) && depth <= 4) {
    if (isRecord(current.startInlinePlaybackCommand)) return true;
    current = current.innertubeCommand;
    depth++;
  }
  return false;
}

function stripInlinePreviewCommands(cmd: unknown): void {
  walkCommands(cmd, (node) => {
    if ('startInlinePlaybackCommand' in node) {
      delete node.startInlinePlaybackCommand;
    }
    const executor = readRecordPath(node, 'commandExecutorCommand');
    if (executor && Array.isArray(executor.commands)) {
      // Also drop preview commands nested inside a command executor list.
      compactInPlace(executor.commands, isWrappedInlinePreview);
    }
    return false;
  });
}

function inspectFocusCmd(cmd: unknown): boolean {
  let found = false;
  walkCommands(cmd, (node) => {
    if (isRecord(node.startInlinePlaybackCommand)) {
      tunePreview(node.startInlinePlaybackCommand);
      found = true;
    } else if (node.playbackEndpoint) {
      found = true;
    }
    return false;
  });
  return found;
}

function extractWatchOrReelEndpoint(cmd: unknown): Record<string, unknown> | null {
  const result: { endpoint: Record<string, unknown> | null } = { endpoint: null };
  walkCommands(cmd, (node) => {
    const reelEp = readRecordPath(node, 'reelWatchEndpoint');
    const watchEp = readRecordPath(node, 'watchEndpoint');
    if (typeof reelEp?.videoId === 'string') {
      result.endpoint = { watchEndpoint: { videoId: reelEp.videoId } };
    } else if (typeof watchEp?.videoId === 'string') {
      result.endpoint = { watchEndpoint: stripEndTimeSeconds(watchEp) };
    }
    return Boolean(result.endpoint);
  });
  return result.endpoint;
}

function findCommandExecutor(cmd: unknown): Record<string, unknown> | undefined {
  const result: { executor: Record<string, unknown> | undefined } = { executor: undefined };
  walkCommands(cmd, (node) => {
    const candidate = readRecordPath(node, 'commandExecutorCommand');
    if (candidate && Array.isArray(candidate.commands)) {
      result.executor = candidate;
      return true;
    }
    return false;
  });
  return result.executor;
}

/**
 * Attaches a preview command to an existing focus command: appended to an
 * existing executor, wrapped together with the original command in a new
 * executor, or set directly when there is no existing command at all.
 */
function attachPreviewCmd(
  existing: unknown,
  previewCmd: Record<string, unknown>,
  setCmd: (cmd: Record<string, unknown>) => void
): void {
  const executor = findCommandExecutor(existing);
  if (executor && Array.isArray(executor.commands)) {
    executor.commands.push(previewCmd);
  } else if (isRecord(existing)) {
    setCmd({ commandExecutorCommand: { commands: [existing, previewCmd] } });
  } else {
    setCmd(previewCmd);
  }
}

function makePreviewCmd(playbackEndpoint: Record<string, unknown>): Record<string, unknown> {
  return {
    startInlinePlaybackCommand: {
      ...INLINE_PREVIEW_OPTIONS,
      playbackEndpoint,
    },
  };
}

/**
 * Injects a preview command built from the item's own watch/reel endpoint,
 * but only when the focus command doesn't already trigger playback.
 */
function injectPreviewIfMissing(
  hasPreview: boolean,
  sourceCommand: unknown,
  targetCommand: unknown,
  setCmd: (cmd: Record<string, unknown>) => void
): void {
  if (hasPreview) return;
  const endpoint = extractWatchOrReelEndpoint(sourceCommand);
  if (endpoint) {
    attachPreviewCmd(targetCommand, makePreviewCmd(endpoint), setCmd);
  }
}

/**
 * Ensures feed tiles, lockups, shorts, and masthead companion videos trigger muted inline playback
 * previews on focus without auto-advancing into Watch or preserving clip end boundaries.
 */
export function addPreviews(items: FeedItem[], shouldInject = true): void {
  if (!Array.isArray(items)) return;
  const allowInject = Boolean(shouldInject);

  for (const entry of items) {
    const item = unwrapFeedItem(entry) as Record<string, unknown> | null;
    if (!item) continue;

    const masthead = readRecordPath(item, 'tvMastheadRenderer');
    if (Array.isArray(masthead?.companionVideos)) {
      addPreviews(masthead.companionVideos as FeedItem[], allowInject);
    }

    if (isRecord(item.shortsLockupViewModel)) {
      const slv = item.shortsLockupViewModel;
      if (!allowInject) {
        stripInlinePreviewCommands(slv.onFocusCommand);
        continue;
      }
      injectPreviewIfMissing(inspectFocusCmd(slv.onFocusCommand), slv.onTap, slv.onFocusCommand, (cmd) => {
        slv.onFocusCommand = cmd;
      });
      continue;
    }

    if (isRecord(item.lockupViewModel)) {
      const lv = item.lockupViewModel;
      const lvCmdCtx = readRecordPath(lv, 'rendererContext', 'commandContext');
      const itemPlayback = readRecordPath(lv, 'itemPlayback');
      if (!allowInject) {
        stripInlinePreviewCommands(itemPlayback?.playbackCommand);
        stripInlinePreviewCommands(lvCmdCtx?.onFocus);
        continue;
      }
      const hasPlayback = inspectFocusCmd(itemPlayback?.playbackCommand);
      const hasOnFocus = inspectFocusCmd(lvCmdCtx?.onFocus);
      injectPreviewIfMissing(hasPlayback || hasOnFocus, lvCmdCtx?.onTap, itemPlayback?.playbackCommand, (cmd) => {
        if (!isRecord(lv.itemPlayback)) {
          lv.itemPlayback = {};
        }
        (lv.itemPlayback as Record<string, unknown>).playbackCommand = cmd;
      });
      continue;
    }

    if (isRecord(item.tileRenderer)) {
      const tr = item.tileRenderer;
      if (!allowInject) {
        stripInlinePreviewCommands(tr.onFocusCommand);
        continue;
      }
      injectPreviewIfMissing(inspectFocusCmd(tr.onFocusCommand), tr.onSelectCommand, tr.onFocusCommand, (cmd) => {
        tr.onFocusCommand = cmd;
      });
    }
  }
}
