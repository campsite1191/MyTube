/**
 * Feed filtering: drops ads, sign-in nudges, surveys, paid/members-only
 * offers and unwanted shelves from InnerTube feed payloads before the TV app
 * renders them. Fail-safe by design: anything unrecognised is kept, never
 * hidden, so a YouTube rename can only un-hide, never blank the feed.
 *
 * One walk per item: collectFeedItemSignals answers every hide question
 * (survey, hidden shelf, paid offer, blocked badge) in a single traversal,
 * so the feed is filtered without re-walking each item four times.
 */
import type { FeedItem } from '../types/innertube.ts';
import { compactInPlace, isDirectMediaCard, unwrapFeedItem } from '../utils/feed-helpers.ts';
import { readFormattedText, walkCommands } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

let feedFilterFailureLogged = false;

/** A throwing getter must never abort filtering for the rest of the list. */
function warnFeedFilterFailure(error: unknown): void {
  if (feedFilterFailureLogged) return;
  feedFilterFailureLogged = true;
  console.error('[FeedFilter] Hide-check failed for an item (further failures suppressed):', error);
}

const BADGE_KEY_RE = /badge/i;
const SURVEY_KEY_RE = /survey|questionnaire/i;
// Shelves whose only purpose is discovery/promotion ("Top channels you
// watch", "Explore more topics") rather than videos the user asked for.
const HIDDEN_SHELF_TITLE_RE = /^(?:(?:top\s+)?channels you watch|explore more topics)\b/i;
const STANDALONE_HEADER_KEYS = [
  'shelfHeaderRenderer',
  'richShelfHeaderRenderer',
  'tvShelfHeaderRenderer',
  'tvhtml5ShelfHeaderRenderer',
  'sectionHeaderViewModel',
  'shelfHeaderViewModel',
  'gridHeaderRenderer',
  'carouselHeaderRenderer',
  'richListHeaderRenderer',
] as const;
const SHELF_CONTAINER_KEYS = [
  'shelfRenderer',
  'richSectionRenderer',
  'richShelfRenderer',
  'itemSectionRenderer',
  'gridRenderer',
  'horizontalListRenderer',
  'horizontalCardListRenderer',
  'topicPickerRenderer',
] as const;
const HEADER_CONTAINER_KEYS = new Set<string>([
  ...STANDALONE_HEADER_KEYS,
  'feedFilterChipBarRenderer',
  'headerRenderer',
  'header',
]);
const SHELF_HEADER_KEY_SET = new Set<string>([...SHELF_CONTAINER_KEYS, ...HEADER_CONTAINER_KEYS]);
// Subtrees that hold items or telemetry, never a shelf title — skipped by the header walk.
const HEADER_SKIP_KEYS = new Set<string>(['items', 'contents', 'buttons', 'trackingParams', 'loggingDirectives']);
const TITLE_FIELD_KEYS = ['title', 'headline', 'headerText', 'superlabel', 'text'] as const;
// Subtrees that can't hold a badge (params, thumbnails, commands, menus):
// skipping them avoids false positives from e.g. a thumbnail URL that
// happens to contain the word "badge".
const BADGE_SKIP_KEYS = new Set([
  'parameters',
  'trackingParams',
  'thumbnail',
  'thumbnails',
  'accessibility',
  'menu',
  'onLongPressCommand',
  'onSelectCommand',
  'onFocusCommand',
  'commandContext',
  'itemPlayback',
  'loggingDirectives',
]);
const PAID_BADGE_STYLES = ['BADGE_STYLE_TYPE_YPC', 'BADGE_STYLE_TYPE_PAID', 'PAID_CONTENT'] as const;
// "Promotion" labels are marketing, not a paywall — excluded in isBlockedBadge below.
const PAID_BADGE_LABEL_RE = /\b(buy or rent|rent or buy|paid content)\b|^(paid|rent|buy)\b/i;
// YouTube mixes are auto-generated playlists whose id starts with "RD"
// (RDMM, RDCM, RDEM, ...). Regular playlists start with PL/UU/LL/OLAK5uy_.
const MIX_PLAYLIST_ID_PREFIX = 'RD';
// A bare contentId is only a playlist id when the card says it is one; a
// video id may start with "RD" by chance, so TYPE_VIDEO must not match.
const PLAYLIST_CONTENT_TYPE_RE = /PLAYLIST|MIX/i;

function isSurveyTitle(titleText: unknown): boolean {
  if (!titleText) return false;
  const normalized = String(titleText).toLowerCase();
  return normalized.includes('help us improve') || normalized.includes('help us make youtube');
}

function readBadgeNodeText(node: Record<string, unknown>): string {
  if (typeof node['label'] === 'string') return node['label'];
  if (typeof node['badgeText'] === 'string') return node['badgeText'];
  if (typeof node['badgeLabel'] === 'string') return node['badgeLabel'];
  if (typeof node['text'] === 'string') return node['text'];
  if (isRecord(node['text'])) {
    return readFormattedText(node['text']);
  }
  return '';
}

/**
 * True for badges that gate the video behind payment or membership
 * (members-only, sponsors-only, paid/rent/buy). A "Promotion" label is
 * marketing, not a paywall, and is explicitly allowed through.
 */
export function isBlockedBadge(style: string, label: string): boolean {
  const normalizedStyle = style.toUpperCase();
  const trimmedLabel = label.trim();

  if (
    normalizedStyle.includes('MEMBERS_ONLY') ||
    normalizedStyle.includes('MEMBERS_FIRST') ||
    normalizedStyle.includes('SPONSORS_ONLY') ||
    /^members[-\s]?(?:only|first)$/i.test(trimmedLabel)
  ) {
    return true;
  }

  if (normalizedStyle && PAID_BADGE_STYLES.some((paidStyle) => normalizedStyle.includes(paidStyle))) {
    return true;
  }

  return Boolean(trimmedLabel && !/promotion/i.test(trimmedLabel) && PAID_BADGE_LABEL_RE.test(trimmedLabel));
}

function matchBadgeNode(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 6) return false;

  if (Array.isArray(node)) {
    for (const element of node) {
      if (matchBadgeNode(element, depth + 1)) return true;
    }
    return false;
  }

  const record = node as Record<string, unknown>;
  const rawStyle =
    typeof record['style'] === 'string'
      ? record['style']
      : typeof record['badgeStyle'] === 'string'
        ? record['badgeStyle']
        : '';

  if (isBlockedBadge(rawStyle, readBadgeNodeText(record))) {
    return true;
  }

  for (const child of Object.values(record)) {
    if (child && typeof child === 'object' && matchBadgeNode(child, depth + 1)) {
      return true;
    }
  }

  return false;
}

/** The four hide-worthy signals for one feed item, collected in one walk. */
interface FeedItemSignals {
  survey: boolean;
  hiddenShelf: boolean;
  paidOffer: boolean;
  blockedBadge: boolean;
}

/**
 * Walks `target` once and collects every signal shouldHideFeedItem needs.
 * The walk merges the two traversals the old predicates each did on their
 * own: the header-scoped title hunt (titles at depth <= 5, via header keys
 * or inside a header container, plus the richSection/itemSection descents)
 * and the broad badge hunt (every key except BADGE_SKIP_KEYS, depth <= 10,
 * badge-keyed children checked by matchBadgeNode). Per-node flags keep each
 * check on exactly the nodes its old traversal visited: titles are read
 * only at titleRelevant nodes, survey keys only at the root, badges only at
 * badgeRelevant nodes. Paid offers are direct path checks, not a walk.
 * The leaf rules (isBlockedBadge, isSurveyTitle, the shelf-title regex) are
 * reused, not re-implemented, so the exported predicates below stay thin
 * wrappers over this one walk. A subtree reached by two paths is visited
 * twice at most; all signals are booleans, so the extra visit is idempotent.
 * Callers that cannot use a signal pass `{ badge: false }` / `{ paid: false }`
 * to skip that hunt entirely (shelf containers only need survey/title).
 */
function collectFeedItemSignals(target: FeedItem, options: { badge?: boolean; paid?: boolean } = {}): FeedItemSignals {
  const signals: FeedItemSignals = { survey: false, hiddenShelf: false, paidOffer: false, blockedBadge: false };
  // Direct media cards are never hidden shelves, so the shelf-title signal
  // is gated on the target shape, as isHiddenShelf did.
  const isMediaCard = isDirectMediaCard(target);

  // Paid offer: direct path checks, exactly as hasPaidOfferEndpoint did.
  // Skipped when the caller cannot use the result (shelf containers).
  if (options.paid ?? true) {
    if (target.tileRenderer?.onSelectCommand?.ypcGetOffersEndpoint) {
      signals.paidOffer = true;
    }
    const onTap: unknown = target.lockupViewModel?.rendererContext?.commandContext?.onTap;
    if (
      isRecord(onTap) &&
      (onTap['ypcGetOffersEndpoint'] || walkCommands(onTap, (cmd) => Boolean(cmd['ypcGetOffersEndpoint'])))
    ) {
      signals.paidOffer = true;
    }
  }

  const visit = (
    node: unknown,
    depth: number,
    insideHeader: boolean,
    titleRelevant: boolean,
    badgeRelevant: boolean
  ): void => {
    if (!node || typeof node !== 'object' || depth > 10) return;

    if (Array.isArray(node)) {
      // The title hunt never descends bare arrays (only itemSection contents,
      // handled explicitly below), so elements lose title relevance here.
      for (const element of node) {
        visit(element, depth + 1, insideHeader, false, badgeRelevant);
      }
      return;
    }

    const record = node as Record<string, unknown>;

    // Survey renderer keys live at the top level only.
    if (depth === 0) {
      for (const key of Object.keys(record)) {
        if (SURVEY_KEY_RE.test(key)) signals.survey = true;
      }
    }

    // Shelf titles: the same sources the old title hunt collected.
    if (titleRelevant && depth <= 5) {
      for (const key of TITLE_FIELD_KEYS) {
        const candidate = record[key];
        if (candidate === undefined) continue;
        if (isSurveyTitle(readFormattedText(candidate))) signals.survey = true;
        if (!isMediaCard) {
          const title = readFormattedText(candidate).replace(/\s+/g, ' ').trim();
          if (title && HIDDEN_SHELF_TITLE_RE.test(title)) signals.hiddenShelf = true;
        }
      }
    }

    // Title-only descents into richSection content and itemSection contents,
    // exactly as the old title hunt did them.
    if (titleRelevant) {
      const richContent = readRecordPath(record, 'richSectionRenderer', 'content');
      if (richContent) {
        visit(richContent, depth + 1, insideHeader, true, badgeRelevant);
      }
      const itemSection = readRecordPath(record, 'itemSectionRenderer');
      if (Array.isArray(itemSection?.['contents'])) {
        for (const child of itemSection['contents']) {
          if (isRecord(child) && !isDirectMediaCard(child)) {
            visit(child, depth + 1, false, true, badgeRelevant);
          }
        }
      }
    }

    // One pass over the node's keys serves both descents: the title hunt's
    // (inside a header, every key except HEADER_SKIP_KEYS; outside, only
    // header keys) and the badge hunt's (every key except BADGE_SKIP_KEYS,
    // with badge-keyed children checked by matchBadgeNode instead of descended
    // into). A single loop also keeps each property read to one — a
    // getter-backed field (see the [M5] test) must not be read twice for the
    // same node.
    //
    // `Object.keys` + index, not `Object.entries`: entries allocates a
    // [key, value] pair per property on every node, and this walk is the
    // hottest loop in the payload pipeline (measured at ~3x the cost of the
    // keys form on a 60-tile shelf).
    // `for...of` over the key array rather than an index loop: it types `key`
    // as `string` without the `noUncheckedIndexedAccess` guard branch, and V8
    // runs both forms at the same speed.
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (!child || typeof child !== 'object') continue;
      let childInsideHeader = insideHeader;
      let childTitleRelevant = false;
      if (titleRelevant) {
        if (insideHeader) {
          if (!HEADER_SKIP_KEYS.has(key)) {
            childTitleRelevant = true;
            childInsideHeader = true;
          }
        } else if (SHELF_HEADER_KEY_SET.has(key)) {
          childTitleRelevant = true;
          childInsideHeader = HEADER_CONTAINER_KEYS.has(key);
        }
      }
      let childBadgeRelevant = false;
      if (badgeRelevant && !BADGE_SKIP_KEYS.has(key)) {
        if (BADGE_KEY_RE.test(key)) {
          if (matchBadgeNode(child, 0)) signals.blockedBadge = true;
        } else {
          childBadgeRelevant = true;
        }
      }
      if (childTitleRelevant || childBadgeRelevant) {
        visit(child, depth + 1, childInsideHeader, childTitleRelevant, childBadgeRelevant);
      }
    }
  };

  visit(target, 0, false, true, options.badge ?? true);
  return signals;
}

/**
 * True when the item is a feedback survey — detected by renderer key names
 * (`*survey*`, `*questionnaire*`) or by a "help us improve YouTube" title.
 * Thin wrapper over the single-pass evaluator.
 */
export function isSurveyItem(item: FeedItem | null | undefined): boolean {
  if (!isRecord(item)) return false;
  return collectFeedItemSignals(item).survey;
}

/**
 * True when the entry is a bare shelf header with no items of its own (used
 * to spot a hidden shelf's header sitting ahead of its untitled shelf).
 */
export function isStandaloneHeaderNode(entry: Record<string, unknown>): boolean {
  return STANDALONE_HEADER_KEYS.some((key) => Boolean(entry[key]));
}

/**
 * True when the item is a shelf whose title matches the hidden-shelf list.
 * Direct media cards are never shelves, so they are excluded up front.
 * Thin wrapper over the single-pass evaluator.
 */
export function isHiddenShelf(item: FeedItem | null | undefined): boolean {
  if (!isRecord(item) || isDirectMediaCard(item)) return false;
  return collectFeedItemSignals(item).hiddenShelf;
}

/**
 * True when any badge in the item (outside the skipped subtrees) is a
 * blocked paid/members-only badge. Walks at most 10 levels deep.
 * Thin wrapper over the single-pass evaluator.
 */
export function hasBlockedBadge(item: FeedItem | null | undefined): boolean {
  const target = unwrapFeedItem(item);
  if (!target) return false;
  return collectFeedItemSignals(target).blockedBadge;
}

/**
 * True when selecting the item would open a YouTube paid-offer flow
 * (`ypcGetOffersEndpoint`) instead of playing the video.
 * Thin wrapper over the single-pass evaluator.
 */
export function hasPaidOfferEndpoint(item: FeedItem | null | undefined): boolean {
  const target = unwrapFeedItem(item);
  if (!target) return false;
  return collectFeedItemSignals(target).paidOffer;
}

function isMixPlaylistId(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(MIX_PLAYLIST_ID_PREFIX);
}

/** A mix id hides in a playlist card's `contentId` or in a watch command. */
function hasMixPlaylistId(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (isMixPlaylistId(node['playlistId'])) return true;

  const watchEndpoint = node['watchEndpoint'];
  if (isRecord(watchEndpoint) && isMixPlaylistId(watchEndpoint['playlistId'])) return true;

  const watchPlaylistEndpoint = node['watchPlaylistEndpoint'];
  return isRecord(watchPlaylistEndpoint) && isMixPlaylistId(watchPlaylistEndpoint['playlistId']);
}

function isMixPlaylistCard(contentType: string | undefined, contentId: string | undefined): boolean {
  return Boolean(contentType && PLAYLIST_CONTENT_TYPE_RE.test(contentType)) && isMixPlaylistId(contentId);
}

/**
 * True for a YouTube mix card. A mix is an auto-generated playlist with an
 * `RD...` id, carried in the card's playlist id or in its watch command.
 * Checking the id also catches mixes YouTube ships as ordinary playlist
 * cards. Direct fields only, so every feed item stays cheap.
 */
export function isMixItem(item: FeedItem | null | undefined): boolean {
  if (!isRecord(item)) return false;
  const target = unwrapFeedItem(item);
  // Cheap rejection first: rows and non-media nodes never carry a mix id.
  if (!target.tileRenderer && !target.lockupViewModel) return false;
  if (!isDirectMediaCard(target)) return false;

  const card = target.tileRenderer ?? target.lockupViewModel;
  if (!isRecord(card)) return false;
  const contentType = typeof card['contentType'] === 'string' ? card['contentType'] : undefined;
  const contentId = typeof card['contentId'] === 'string' ? card['contentId'] : undefined;
  if (isMixPlaylistCard(contentType, contentId)) return true;

  // A lockup keeps its watch command one level deeper than a tile does.
  const command = target.tileRenderer
    ? card['onSelectCommand']
    : readRecordPath(card, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand');
  return hasMixPlaylistId(command);
}

function isShelfContainer(item: FeedItem): boolean {
  return Boolean(
    item.shelfRenderer ||
      item['itemSectionRenderer'] ||
      item['richSectionRenderer'] ||
      item['sectionListRenderer'] ||
      item['richGridRenderer']
  );
}

/**
 * Determines whether a feed item or shelf entry should be filtered out (ads, sign-in nudges,
 * surveys, paid offers, or paid/members-only badges). One walk of the item
 * answers every question; the checks on the item itself (ad slot, nudge,
 * survey key) are plain property reads.
 */
export function shouldHideFeedItem(item: FeedItem | null | undefined): boolean {
  try {
    if (!isRecord(item)) return false;
    const target = unwrapFeedItem(item);

    if (item.adSlotRenderer || target.adSlotRenderer) return true;
    if (item.feedNudgeRenderer || target.feedNudgeRenderer) return true;
    // A survey key on the wrapper itself: the walk below only sees the
    // unwrapped target, so the wrapper's own keys need this direct check.
    if (Object.keys(item).some((key) => SURVEY_KEY_RE.test(key))) return true;
    // Mixes are matched by id before the general walk: the check is a few
    // direct reads, and it keeps mix cards out of the expensive signal scan.
    if (isMixItem(target)) return true;

    // A shelf container is never hidden wholesale for one bad badge — its
    // entries are filtered individually by the shelf processing instead —
    // so its verdict only needs the survey/title signals. Skip the badge
    // hunt and paid-offer checks entirely for shelves.
    const shelfContainer = isShelfContainer(target);
    const signals = collectFeedItemSignals(target, shelfContainer ? { badge: false, paid: false } : undefined);

    if (shelfContainer) {
      return signals.survey || signals.hiddenShelf;
    }

    return signals.survey || signals.hiddenShelf || signals.paidOffer || signals.blockedBadge;
  } catch (error) {
    // Fail-safe: an item we cannot inspect is kept, never hidden, and must
    // not abort filtering for the rest of the list.
    warnFeedFilterFailure(error);
    return false;
  }
}

/**
 * Synchronously filters an InnerTube feed item list.
 */
export function filterFeedItemsSync(items: FeedItem[]): FeedItem[] {
  if (!Array.isArray(items)) return items;
  return items.filter((item) => !shouldHideFeedItem(item));
}

/**
 * Synchronously compacts a shelves array in place, dropping hidden shelves/entries.
 */
export function filterShelvesInPlaceSync(shelves: FeedItem[]): FeedItem[] {
  return compactInPlace(shelves, (item) => shouldHideFeedItem(item));
}
