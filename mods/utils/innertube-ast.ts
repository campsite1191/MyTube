/**
 * Structural queries over InnerTube JSON: walking nested command trees,
 * reading formatted text, and pulling channel names and menu lists out of
 * feed items. InnerTube nests the same data under several renderer shapes, so
 * these helpers centralise the shape-sniffing instead of spreading it across
 * features. All functions are pure and defensive — unknown or malformed nodes
 * yield empty results, never throws.
 */
import type { CustomActionPayload, FeedItem } from '../types/innertube.ts';
import { classifyFeedItem } from './feed-helpers.ts';
import { isRecord, readRecordPath } from './type-guards.ts';

/** YouTube video ids are always 11 URL-safe base64 characters. */
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
/** Max nesting depth when walking/peeling InnerTube command trees (YouTube nests commands a few levels deep). */
export const MAX_COMMAND_DEPTH = 4;
/** Separator YouTube uses between metadata parts (views • age • channel). */
export const META_SEPARATOR = ' • ';

// `BUG_REPORT` contains "REPORT" but is a diagnostics entry, not a user-facing
// report/feedback action — matching it would strip the wrong menu item.
const NON_REPORT_ICONS = new Set(['BUG_REPORT']);
const REPORT_OR_FEEDBACK_ICON_RE = /(?:REPORT|FLAG|FEEDBACK)/i;
const REPORT_OR_FEEDBACK_TEXT_RE = /\b(?:report|feedback)\b/i;

/**
 * Traverses an InnerTube command object, following nested `innertubeCommand` and
 * `commandExecutorCommand.commands` entries up to `maxDepth`, stopping early if
 * `visitor` returns `true`.
 */
export function walkCommands(
  node: unknown,
  visitor: (command: Record<string, unknown>) => boolean,
  maxDepth = MAX_COMMAND_DEPTH
): boolean {
  const visit = (current: unknown, depth: number): boolean => {
    if (!isRecord(current) || depth > maxDepth) return false;
    if (visitor(current)) return true;

    if (visit(current['innertubeCommand'], depth + 1)) return true;

    const executor = current['commandExecutorCommand'];
    if (isRecord(executor) && Array.isArray(executor['commands'])) {
      for (const subCommand of executor['commands']) {
        if (visit(subCommand, depth + 1)) return true;
      }
    }

    return false;
  };

  return visit(node, 0);
}

/** First command node matching `predicate`, or null; stops the walk at the match. */
export function findCommand(
  node: unknown,
  predicate: (command: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  walkCommands(node, (cmd) => {
    if (predicate(cmd)) {
      found = cmd;
      return true;
    }
    return false;
  });
  return found;
}

// Real formatted text nests one `text`/`attributedString` level at most; the
// cap turns a hand-built cycle into an empty string instead of a stack overflow.
const MAX_FORMATTED_TEXT_DEPTH = 6;

/**
 * Extracts plain text from an InnerTube formatted text node (`simpleText`, `content`, or `runs`).
 */
export function readFormattedText(node: unknown, depth = 0): string {
  if (!node || depth > MAX_FORMATTED_TEXT_DEPTH) return '';
  if (typeof node === 'string') return node;
  if (!isRecord(node)) return '';

  if (typeof node['simpleText'] === 'string') return node['simpleText'];
  if (typeof node['content'] === 'string') return node['content'];
  if (Array.isArray(node['runs'])) {
    return node['runs'].map((run) => (isRecord(run) && typeof run['text'] === 'string' ? run['text'] : '')).join('');
  }
  if (isRecord(node['text'])) {
    const nested = readFormattedText(node['text'], depth + 1);
    if (nested) return nested;
  }
  if (isRecord(node['attributedString'])) {
    const attributed = readFormattedText(node['attributedString'], depth + 1);
    if (attributed) return attributed;
  }
  const accessLabel = readRecordPath(node, 'accessibility', 'accessibilityData')?.['label'];
  return typeof accessLabel === 'string' ? accessLabel : '';
}

// First non-empty text wins: metadata lines list channel first, so scanning
// in order and stopping at the first hit yields the channel name.
function firstNonEmptyText(nodes: unknown, pick: (entry: Record<string, unknown>) => unknown): string {
  if (!Array.isArray(nodes)) return '';
  for (const entry of nodes) {
    if (!isRecord(entry)) continue;
    const text = readFormattedText(pick(entry)).trim();
    if (text) return text;
  }
  return '';
}

/**
 * Extracts the channel display name from a `tileRenderer` or `lockupViewModel` feed item.
 */
export function extractItemChannelName(item: FeedItem | null | undefined): string {
  const shape = classifyFeedItem(item);
  if (shape.kind === 'tile') {
    const lines = shape.renderer.metadata?.tileMetadataRenderer?.lines;
    const lineItems = readRecordPath(Array.isArray(lines) ? lines[0] : undefined, 'lineRenderer')?.['items'];
    return firstNonEmptyText(lineItems, (entry) => readRecordPath(entry, 'lineItemRenderer')?.['text']);
  }
  if (shape.kind !== 'lockup') return '';

  const contentMeta = readRecordPath(
    shape.renderer.metadata?.lockupMetadataViewModel,
    'metadata',
    'contentMetadataViewModel'
  );
  const rows = Array.isArray(contentMeta?.['metadataRows']) ? contentMeta['metadataRows'] : undefined;
  const parts = isRecord(rows?.[0]) ? rows[0]['metadataParts'] : undefined;
  return firstNonEmptyText(parts, (entry) => entry['text']);
}

/**
 * Collects unique existing menu item arrays attached to a feed item's menu or long-press commands.
 */
export function getExistingMenuItemLists(item: FeedItem | null | undefined): Array<Array<Record<string, unknown>>> {
  const shape = classifyFeedItem(item);
  if (shape.kind === 'other') return [];

  const lists: Array<Array<Record<string, unknown>>> = [];
  const collectMenuItems = (command: unknown): void => {
    walkCommands(command, (cmd) => {
      const menuRenderer = readRecordPath(cmd, 'showMenuCommand', 'menu', 'menuRenderer');
      if (Array.isArray(menuRenderer?.['items'])) {
        lists.push(menuRenderer['items'] as Array<Record<string, unknown>>);
      }
      return false;
    });
  };

  if (shape.kind === 'tile') {
    const tileMenuRenderer = readRecordPath(shape.renderer.menu, 'menuRenderer');
    if (Array.isArray(tileMenuRenderer?.['items'])) {
      lists.push(tileMenuRenderer['items'] as Array<Record<string, unknown>>);
    }
    collectMenuItems(shape.renderer.onLongPressCommand);
  } else if (shape.kind === 'lockup') {
    // A lockup can carry its menu standalone (like a tile's `menu`), apart
    // from the long-press command — collect it too, so the menu is cleaned
    // and a missing showMenuCommand can be synthesised for it.
    const lockupMenuRenderer = readRecordPath(shape.renderer['menu'], 'menuRenderer');
    if (Array.isArray(lockupMenuRenderer?.['items'])) {
      lists.push(lockupMenuRenderer['items'] as Array<Record<string, unknown>>);
    }
    collectMenuItems(shape.renderer.rendererContext?.commandContext?.onLongPress);
  }

  // De-duplicated by reference: the same menu array is often reachable via
  // both the tile menu and the long-press command, and mutating it twice
  // would double-apply the transform.
  return Array.from(new Set(lists));
}

/**
 * Extracts our `customAction` from a command, wherever YouTube nested it.
 * The direct `customAction` key is checked first, then the three wrapper
 * shapes commands arrive in (`signalAction`, `showEngagementPanelEndpoint`,
 * `playlistEditEndpoint`) — our own menus emit actions through all of them.
 * Returns `null` when the command carries no custom action.
 */
export function extractCustomAction(cmd: unknown): CustomActionPayload | null {
  if (!isRecord(cmd)) return null;
  const direct = isRecord(cmd['customAction']) ? cmd['customAction'] : undefined;
  if (typeof direct?.['action'] === 'string') return { action: direct['action'], parameters: direct['parameters'] };

  for (const wrapperKey of ['signalAction', 'showEngagementPanelEndpoint', 'playlistEditEndpoint'] as const) {
    const nested = readRecordPath(cmd, wrapperKey, 'customAction');
    if (typeof nested?.['action'] === 'string') return { action: nested['action'], parameters: nested['parameters'] };
  }
  return null;
}

/**
 * True when an icon type names a report/feedback action (`REPORT_*`,
 * `FLAG_*`, `FEEDBACK_*`). Icon matching is by substring because YouTube
 * varies the exact icon name; `BUG_REPORT` is excluded above.
 */
export function isReportOrFeedbackIcon(iconType: unknown): boolean {
  return typeof iconType === 'string' && !NON_REPORT_ICONS.has(iconType) && REPORT_OR_FEEDBACK_ICON_RE.test(iconType);
}

/**
 * True when a label is a report/feedback menu entry. Word-boundaried so
 * substrings like "reported" don't match — only the standalone words count.
 */
export function isReportOrFeedbackText(text: unknown): boolean {
  return typeof text === 'string' && text.length > 0 && REPORT_OR_FEEDBACK_TEXT_RE.test(text);
}

/**
 * True when a command node carries any of the report/feedback endpoints
 * YouTube attaches to menu items (`getReportVideoFormEndpoint`,
 * `getReportFormEndpoint`, `flagVideoEndpoint`, `sendFeedbackEndpoint`).
 */
export function hasReportOrFeedbackEndpointNode(node: Record<string, unknown>): boolean {
  return Boolean(
    node['getReportVideoFormEndpoint'] ||
      node['getReportFormEndpoint'] ||
      node['flagVideoEndpoint'] ||
      node['sendFeedbackEndpoint']
  );
}
