/**
 * Central dispatcher for InnerTube response transforms: walks each parsed
 * `/youtubei/v1/*` payload once, running the stages (guide, ads, formats,
 * captions, feeds, chapters, overlays) in isolation so one stage failing
 * can't take down the rest, and marking the payload processed so a re-parse
 * never double-applies a mutation.
 */
import { isPlaybackPageActive } from '../core/lifecycle.ts';
import { applyAiSlopBadgesToItems } from '../features/ai-slop.ts';
import { applyDeArrowBrandingToItems } from '../features/dearrow.ts';
import { applyShortsFeedMetadata } from '../features/shorts-metadata.ts';
import { transformTransportControls } from '../features/transport-controls.ts';
import type { FeedItem } from '../types/innertube.ts';
import { recordPlayerResponseFormats } from '../utils/streaming-formats.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';
import { filterFeedItemsSync, filterShelvesInPlaceSync, isHiddenShelf, isStandaloneHeaderNode } from './feed-filter.ts';
import { transformGuideResponse } from './guide.ts';
import type { StreamingFormatEntry, SubscriptionTab } from './innertube-player.ts';
import {
  dedupeAndSortSubscriptionTabs,
  disableAutoCaptionsInPayload,
  filterStreamingFormats,
  stripAdsFromPayload,
} from './innertube-player.ts';
import { addLongPress } from './long-press.ts';
import { injectChapters, recordTransportLikeCount, transformPlayerOverlays } from './player-overlays.ts';
import { addPreviews } from './previews.ts';
import { enrichShortsPlayerOverlay } from './shorts-overlay.ts';
import { upgradeFeedThumbnails } from './thumbnails.ts';

// Renderer keys whose `items` arrays hold feed items to filter/enrich.
const ITEM_LIST_KEYS = ['horizontalListRenderer', 'gridRenderer', 'shelfListRenderer', 'verticalListRenderer'] as const;

const processedPayloads = new WeakSet<object>();

/**
 * Feed items already enriched, once per previews setting: the same object can be
 * reached via several paths (shelf + continuation), and a weak set lets old
 * entries be collected with their payloads. The second set lets a watch page
 * strip the previews an object gained on the feed.
 */
const enrichedFeedItems = new WeakSet<object>();
const enrichedFeedItemsWithoutPreviews = new WeakSet<object>();

function processShelfContentSync(content: unknown, shouldAddPreviews = true): void {
  if (!isRecord(content)) return;
  if (Array.isArray(content['items'])) {
    content['items'] = processItemsListSync(content['items'] as FeedItem[], shouldAddPreviews);
  }
  for (const key of ITEM_LIST_KEYS) {
    const listContainer = readRecordPath(content, key);
    if (listContainer && Array.isArray(listContainer['items'])) {
      listContainer['items'] = processItemsListSync(listContainer['items'] as FeedItem[], shouldAddPreviews);
    }
  }
}

function enrichFeedItemsSync(items: FeedItem[], shouldAddPreviews = true): FeedItem[] {
  // Enrich each item object once per pass; the returned list is unchanged.
  // Items are marked enriched only after their own sync enrichments succeed:
  // a throwing getter-backed field must neither abort the rest of the batch
  // nor permanently skip the item on later payloads.
  const enriched = shouldAddPreviews ? enrichedFeedItems : enrichedFeedItemsWithoutPreviews;
  const toEnrich: FeedItem[] = [];
  for (const item of items) {
    if (isRecord(item) && !enriched.has(item)) {
      toEnrich.push(item);
    }
  }
  // A badge-pass throw aborts via the caller's stage isolation; items stay
  // unmarked (marking happens below) and are retried on the next payload.
  applyAiSlopBadgesToItems(toEnrich);
  // Fire async metadata enrichments without blocking synchronous feed rendering.
  void applyDeArrowBrandingToItems(toEnrich);
  void applyShortsFeedMetadata(toEnrich);
  for (const item of toEnrich) {
    let ok = true;
    try {
      upgradeFeedThumbnails([item]);
      addLongPress([item]);
      addPreviews([item], shouldAddPreviews);
    } catch (error) {
      ok = false;
      console.error('[InnertubeResponse] Feed item enrichment failed:', error);
    }
    if (ok) enriched.add(item);
  }
  return items;
}

function processItemsListSync(items: FeedItem[], shouldAddPreviews = true): FeedItem[] {
  return enrichFeedItemsSync(filterFeedItemsSync(items), shouldAddPreviews);
}

/** Processes each feed node exactly once, avoiding duplicate/conflicting
 * in-place mutations. */
function processContentNodeSync(node: Record<string, unknown>, shouldAddPreviews = true): void {
  if (isRecord(node['shelfRenderer'])) {
    processShelfContentSync(node['shelfRenderer']['content'], shouldAddPreviews);
  } else {
    const isr = readRecordPath(node, 'itemSectionRenderer');
    if (isr && Array.isArray(isr['contents'])) {
      processShelvesSync(isr['contents'] as FeedItem[], shouldAddPreviews);
    } else if (node['richSectionRenderer']) {
      const richContent = readRecordPath(node, 'richSectionRenderer', 'content');
      const richShelf = readRecordPath(richContent, 'richShelfRenderer');
      if (richShelf && Array.isArray(richShelf['contents'])) {
        processShelvesSync(richShelf['contents'] as FeedItem[], shouldAddPreviews);
      } else if (richContent) {
        processShelfContentSync(richContent, shouldAddPreviews);
      }
    }
  }

  for (const key of ITEM_LIST_KEYS) {
    const listContainer = readRecordPath(node, key);
    if (listContainer && Array.isArray(listContainer['items'])) {
      listContainer['items'] = processItemsListSync(listContainer['items'] as FeedItem[], shouldAddPreviews);
    }
  }
}

function isStandaloneHiddenHeader(entry: FeedItem): boolean {
  return isStandaloneHeaderNode(entry) && isHiddenShelf(entry);
}

function isUntitledShelfRenderer(entry: FeedItem): boolean {
  const sr = readRecordPath(entry, 'shelfRenderer');
  if (!sr) return false;
  return !sr['title'] && !sr['headerRenderer'] && !sr['header'];
}

/** Cards still held by one row's content, across the list shapes YouTube TV uses. */
function countContentItems(content: unknown): number {
  if (!isRecord(content)) return 0;
  let count = Array.isArray(content['items']) ? content['items'].length : 0;
  for (const key of ITEM_LIST_KEYS) {
    const listContainer = content[key];
    if (isRecord(listContainer) && Array.isArray(listContainer['items'])) {
      count += listContainer['items'].length;
    }
  }
  return count;
}

/**
 * Total cards a feed row still holds. Captured before processing and again
 * after, so a row that had cards but lost every one to filtering can be
 * dropped whole instead of rendering as an empty strip. Rows that were
 * already empty are left alone (their content may still be loading).
 */
function countRowItems(entry: FeedItem): number {
  let count = 0;
  const shelf = entry.shelfRenderer;
  if (shelf) count += countContentItems(shelf.content);

  const isr = readRecordPath(entry, 'itemSectionRenderer');
  if (isRecord(isr) && Array.isArray(isr['contents'])) count += isr['contents'].length;

  const richContent = readRecordPath(entry, 'richSectionRenderer', 'content');
  if (isRecord(richContent)) {
    const richShelf = readRecordPath(richContent, 'richShelfRenderer');
    if (Array.isArray(richShelf?.['contents'])) {
      count += richShelf['contents'].length;
    } else {
      count += countContentItems(richContent);
    }
  }

  for (const key of ITEM_LIST_KEYS) {
    const listContainer = entry[key];
    if (isRecord(listContainer) && Array.isArray(listContainer['items'])) {
      count += listContainer['items'].length;
    }
  }

  // A browse row of rows (section list / rich grid) counts its own children.
  const browseContent = entry['sectionListRenderer'] ?? entry['richGridRenderer'];
  if (isRecord(browseContent) && Array.isArray(browseContent['contents'])) {
    count += browseContent['contents'].length;
  }

  return count;
}

function processShelvesSync(shelves: FeedItem[], shouldAddPreviews = true): void {
  // Drop paired untitled shelves immediately following a hidden standalone header item.
  // The shelf is swapped for an ad-slot placeholder so the filter below removes it.
  let skipNextShelf = false;
  for (let i = 0; i < shelves.length; i++) {
    try {
      const entry = shelves[i];
      if (!isRecord(entry)) continue;
      if (skipNextShelf && isUntitledShelfRenderer(entry)) {
        skipNextShelf = false;
        shelves[i] = { adSlotRenderer: {} };
        continue;
      }
      skipNextShelf = isStandaloneHiddenHeader(entry);
    } catch (error) {
      // One poison entry must not abort shelf processing for the rest.
      skipNextShelf = false;
      console.error('[InnertubeResponse] Shelf header check failed:', error);
    }
  }

  filterShelvesInPlaceSync(shelves);

  const directItems: FeedItem[] = [];
  const emptiedRows = new Set<FeedItem>();

  for (const entry of shelves) {
    if (!isRecord(entry)) continue;
    try {
      const itemCountBefore = countRowItems(entry);

      if (entry.shelfRenderer || entry['itemSectionRenderer'] || entry['richSectionRenderer']) {
        processContentNodeSync(entry, shouldAddPreviews);
      } else if (entry['sectionListRenderer'] || entry['richGridRenderer']) {
        processBrowseContentSync(entry, shouldAddPreviews);
      } else if (ITEM_LIST_KEYS.some((k) => entry[k])) {
        processContentNodeSync(entry, shouldAddPreviews);
      } else if (
        entry.tileRenderer ||
        entry.lockupViewModel ||
        entry.shortsLockupViewModel ||
        entry.richItemRenderer?.content
      ) {
        directItems.push((entry.richItemRenderer?.content ?? entry) as FeedItem);
      }

      // A row whose entries were all filtered out would stay as a blank strip
      // the D-pad can land on: the row is dropped with its last entry.
      if (itemCountBefore > 0 && countRowItems(entry) === 0) {
        emptiedRows.add(entry);
      }
    } catch (error) {
      // Keep the entry as-is: a throwing getter must not abort processing
      // for later entries, nor count this row as emptied.
      console.error('[InnertubeResponse] Shelf entry processing failed:', error);
    }
  }

  if (emptiedRows.size > 0) {
    for (let i = shelves.length - 1; i >= 0; i--) {
      const entry = shelves[i];
      if (entry && emptiedRows.has(entry)) {
        shelves.splice(i, 1);
      }
    }
  }

  if (directItems.length > 0) {
    enrichFeedItemsSync(directItems, shouldAddPreviews);
  }
}

function processContinuationItemsListSync(items: FeedItem[], shouldAddPreviews = true): void {
  processShelvesSync(items, shouldAddPreviews);
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    for (const key of ['sectionListContinuation', 'itemSectionContinuation', 'richGridContinuation'] as const) {
      const cont = readRecordPath(entry, key);
      if (Array.isArray(cont?.['contents'])) {
        processShelvesSync(cont['contents'] as FeedItem[], shouldAddPreviews);
      }
    }
    const surfaceCont = readRecordPath(entry, 'tvSurfaceContentContinuation');
    if (surfaceCont?.['content']) {
      processBrowseContentSync(surfaceCont['content'], shouldAddPreviews);
    }
  }
}

function processBrowseActionsSync(actions: readonly unknown[], shouldAddPreviews = true): void {
  for (const action of actions) {
    if (!isRecord(action)) continue;
    const reload = readRecordPath(action, 'reloadContinuationItemsCommand');
    if (Array.isArray(reload?.['continuationItems'])) {
      processContinuationItemsListSync(reload['continuationItems'] as FeedItem[], shouldAddPreviews);
    }
    const append = readRecordPath(action, 'appendContinuationItemsAction');
    if (Array.isArray(append?.['continuationItems'])) {
      processContinuationItemsListSync(append['continuationItems'] as FeedItem[], shouldAddPreviews);
    }
    const operationsWrapper = readRecordPath(action, 'listMutationCommand', 'operations');
    if (Array.isArray(operationsWrapper?.['operations'])) {
      for (const op of operationsWrapper['operations']) {
        const insertSection = readRecordPath(op, 'insertItemSectionContent');
        if (Array.isArray(insertSection?.['contents'])) {
          processShelvesSync(insertSection['contents'] as FeedItem[], shouldAddPreviews);
        }
      }
    }
    const replaceContainer = readRecordPath(action, 'replaceEnclosingAction');
    const replace = readRecordPath(replaceContainer, 'item');
    if (replace && replaceContainer) {
      if (
        replace['tileRenderer'] ||
        replace['lockupViewModel'] ||
        replace['shortsLockupViewModel'] ||
        (isRecord(replace['richItemRenderer']) && replace['richItemRenderer']['content'])
      ) {
        const kept = processItemsListSync([replace as FeedItem], shouldAddPreviews);
        if (kept.length === 0) {
          delete replaceContainer['item'];
        }
      } else {
        const arr = [replace as FeedItem];
        processShelvesSync(arr, shouldAddPreviews);
        if (arr.length === 0) {
          delete replaceContainer['item'];
        }
      }
    }
  }
}

function isSubscriptionNavSection(tabs: readonly SubscriptionTab[]): boolean {
  return tabs.some((tab) => {
    const browseId = tab.tabRenderer?.endpoint?.browseEndpoint?.browseId;
    return typeof browseId === 'string' && (browseId.startsWith('UC') || browseId === 'FEsubscriptions');
  });
}

function processSecondaryNavSync(secondaryNav: Record<string, unknown> | undefined, shouldAddPreviews = true): void {
  if (!Array.isArray(secondaryNav?.['sections'])) return;
  const seenTabs = new Set<string>();
  for (const rawSection of secondaryNav['sections']) {
    const section = readRecordPath(rawSection, 'tvSecondaryNavSectionRenderer');
    if (!section || !Array.isArray(section['tabs'])) continue;

    if (isSubscriptionNavSection(section['tabs'] as SubscriptionTab[])) {
      section['tabs'] = dedupeAndSortSubscriptionTabs(section['tabs'] as SubscriptionTab[], seenTabs);
    }
    for (const tab of section['tabs'] as SubscriptionTab[]) {
      const content = tab.tabRenderer?.content?.tvSurfaceContentRenderer?.content;
      if (content) processBrowseContentSync(content, shouldAddPreviews);
    }
  }
}

function processBrowseContentSync(node: unknown, shouldAddPreviews = true): void {
  if (!isRecord(node)) return;
  processContentNodeSync(node, shouldAddPreviews);

  for (const key of [
    'sectionListRenderer',
    'richGridRenderer',
    'sectionListContinuation',
    'itemSectionContinuation',
    'richGridContinuation',
  ] as const) {
    const container = readRecordPath(node, key);
    if (container && Array.isArray(container['contents'])) {
      processShelvesSync(container['contents'] as FeedItem[], shouldAddPreviews);
    }
  }

  for (const surfaceKey of ['tvSurfaceContentRenderer', 'tvSurfaceRenderer'] as const) {
    const surface = readRecordPath(node, surfaceKey);
    if (surface?.['content']) {
      processBrowseContentSync(surface['content'], shouldAddPreviews);
    }
  }
}

/** Payload keys any stage of the pipeline can touch. */
const RELEVANT_INNERTUBE_KEYS = [
  'items',
  'adPlacements',
  'playerAds',
  'adSlots',
  'entries',
  'streamingData',
  'captions',
  'contents',
  'tvBrowseContent',
  'continuationContents',
  'onResponseReceivedActions',
  'onResponseReceivedCommands',
  'onResponseReceivedEndpoints',
  'onResponseReceivedCommand',
  'listMutationCommand',
  'endscreen',
  'messages',
  'playerOverlays',
  'overlay',
  'transportControls',
  'transportControlsRenderer',
  'videoDetails',
  'playerResponse',
] as const;

function hasRelevantInnertubeKey(r: Record<string, unknown>): boolean {
  return RELEVANT_INNERTUBE_KEYS.some((key) => Boolean(r[key]));
}

function stripPlayerNoise(target: Record<string, unknown>): void {
  if (
    target['adPlacements'] ||
    target['playerAds'] ||
    target['adSlots'] ||
    target['entries'] ||
    target['paidContentOverlay']
  ) {
    stripAdsFromPayload(target);
  }
  if (target['endscreen']) {
    target['endscreen'] = null;
  }
  if (Array.isArray(target['messages'])) {
    target['messages'] = target['messages'].filter((msg) => !isRecord(msg) || !msg['youThereRenderer']);
  }
}

/** Stages slower than one frame (16ms) are worth a look in DevTools: the
 * info log names the stage so a slow transform can be found while profiling.
 * Info level (not warn) keeps it off the TV logcat, where gold builds only
 * surface warn/error and a slow-but-successful stage is not a failure. */
const SLOW_STAGE_MS = 16;

/** Runs one transform stage, logging (with the stage name) and continuing on
 * failure instead of aborting the rest of the pipeline. */
function runStage(name: string, fn: () => void): void {
  // performance.now exists in Cobalt/Chromium and Node but not every host (e.g. the e2e vm sandbox); without it the stage runs untimed.
  const canTime = typeof performance !== 'undefined' && typeof performance.now === 'function';
  const start = canTime ? performance.now() : 0;
  try {
    fn();
  } catch (error) {
    console.error(`[InnertubeInterceptor] Stage ${name} failed:`, error);
  } finally {
    if (canTime) {
      const elapsed = performance.now() - start;
      if (elapsed >= SLOW_STAGE_MS) console.info(`[InnertubeInterceptor] Stage ${name} took ${elapsed.toFixed(1)}ms`);
    }
  }
}

/**
 * Synchronously mutates parsed InnerTube payloads across `fetch` (`Response.json`),
 * `JSON.parse`, and `_yttv` internal JSON parsers without double-processing objects.
 */
export function transformInnertubeResponseSync(r: unknown): unknown {
  if (!isRecord(r) || processedPayloads.has(r) || !hasRelevantInnertubeKey(r)) return r;

  try {
    const playerResponse = readRecordPath(r, 'playerResponse');

    if (Array.isArray(r['items'])) {
      runStage('guide', () => {
        transformGuideResponse(r);
      });
    }

    const adKeys = [
      'adPlacements',
      'playerAds',
      'adSlots',
      'entries',
      'paidContentOverlay',
      'endscreen',
      'messages',
    ] as const;
    if (adKeys.some((key) => r[key]) || playerResponse) {
      runStage('stripPlayerNoise', () => {
        stripPlayerNoise(r);
        if (playerResponse) stripPlayerNoise(playerResponse);
      });
    }

    if (r['streamingData'] || playerResponse?.['streamingData']) {
      runStage('streamingFormats', () => {
        // Process every distinct copy: Kabuki may render from either the
        // top-level or the playerResponse payload (stripPlayerNoise does).
        const candidates = [readRecordPath(r, 'streamingData'), readRecordPath(playerResponse, 'streamingData')];
        for (const [index, streamingData] of candidates.entries()) {
          if (!streamingData || candidates.indexOf(streamingData) !== index) {
            continue;
          }
          if (Array.isArray(streamingData['adaptiveFormats'])) {
            streamingData['adaptiveFormats'] = filterStreamingFormats(
              streamingData['adaptiveFormats'] as StreamingFormatEntry[]
            );
            recordPlayerResponseFormats(r, playerResponse, streamingData['adaptiveFormats'] as StreamingFormatEntry[]);
          }
        }
      });
    }

    if (r['captions'] || playerResponse?.['captions']) {
      runStage('disableAutoCaptions', () => disableAutoCaptionsInPayload(r));
    }

    if (r['overlay']) {
      runStage('shortsOverlay', () => {
        enrichShortsPlayerOverlay(r);
      });
    }

    const contents = readRecordPath(r, 'contents');
    const isWatchNextPayload =
      contents?.['singleColumnWatchNextResults'] || r['playerOverlays'] || r['transportControls'] || r['overlay'];
    // Previews are browse-only: on a watch page they'd fight the player, and
    // on the playback page the video is already playing.
    const allowPreviews = !isWatchNextPayload && !isPlaybackPageActive();

    if (contents) {
      runStage('browseContent', () => {
        processBrowseContentSync(contents, allowPreviews);
        const tvBrowseInner = readRecordPath(contents, 'tvBrowseRenderer', 'content');
        if (tvBrowseInner) processBrowseContentSync(tvBrowseInner, allowPreviews);
        processSecondaryNavSync(readRecordPath(tvBrowseInner, 'tvSecondaryNavRenderer') ?? undefined, allowPreviews);

        const singleColTabs = readRecordPath(contents, 'singleColumnBrowseResultsRenderer')?.['tabs'];
        if (Array.isArray(singleColTabs)) {
          for (const tab of singleColTabs) {
            const tabRenderer = readRecordPath(tab, 'tabRenderer');
            if (tabRenderer?.['content']) processBrowseContentSync(tabRenderer['content'], allowPreviews);
          }
        }
      });
    }

    const tvBrowseContent = readRecordPath(r, 'tvBrowseContent');
    if (tvBrowseContent) {
      runStage('tvBrowseContent', () => {
        processBrowseContentSync(tvBrowseContent, allowPreviews);
        processSecondaryNavSync(readRecordPath(tvBrowseContent, 'tvSecondaryNavRenderer') ?? undefined, allowPreviews);
      });
    }

    const cont = readRecordPath(r, 'continuationContents');
    if (cont) {
      runStage('continuationContents', () => {
        for (const key of ['sectionListContinuation', 'itemSectionContinuation', 'richGridContinuation'] as const) {
          const listCont = readRecordPath(cont, key);
          if (Array.isArray(listCont?.['contents']))
            processShelvesSync(listCont['contents'] as FeedItem[], allowPreviews);
        }
        const horizCont = readRecordPath(cont, 'horizontalListContinuation');
        if (horizCont && Array.isArray(horizCont['items'])) {
          horizCont['items'] = processItemsListSync(horizCont['items'] as FeedItem[], allowPreviews);
        }
        const gridCont = readRecordPath(cont, 'gridContinuation');
        if (gridCont && Array.isArray(gridCont['items'])) {
          gridCont['items'] = processItemsListSync(gridCont['items'] as FeedItem[], allowPreviews);
        }
        const surfaceCont = readRecordPath(cont, 'tvSurfaceContentContinuation');
        if (surfaceCont?.['content']) processBrowseContentSync(surfaceCont['content'], allowPreviews);
      });
    }

    const browseKeys = [
      'onResponseReceivedActions',
      'onResponseReceivedCommands',
      'onResponseReceivedEndpoints',
    ] as const;
    if (
      browseKeys.some((key) => Array.isArray(r[key])) ||
      isRecord(r['onResponseReceivedCommand']) ||
      isRecord(r['listMutationCommand'])
    ) {
      runStage('browseActions', () => {
        for (const actionsKey of browseKeys) {
          if (Array.isArray(r[actionsKey])) processBrowseActionsSync(r[actionsKey], allowPreviews);
        }
        if (isRecord(r['onResponseReceivedCommand']))
          processBrowseActionsSync([r['onResponseReceivedCommand']], allowPreviews);
        if (isRecord(r['listMutationCommand'])) {
          processBrowseActionsSync([{ listMutationCommand: r['listMutationCommand'] }], allowPreviews);
        }
      });
    }

    const pivotSectionList = readRecordPath(contents, 'singleColumnWatchNextResults', 'pivot', 'sectionListRenderer');
    if (pivotSectionList && Array.isArray(pivotSectionList['contents'])) {
      runStage('pivot', () => {
        // Alert banners in the up-next pivot are dropped; the shelf items stay.
        const pivotContents = (pivotSectionList['contents'] as unknown[]).filter(
          (elm) => !isRecord(elm) || !elm['alertWithActionsRenderer']
        );
        pivotSectionList['contents'] = pivotContents;
        // No previews in the up-next pivot: it renders on the watch page.
        processShelvesSync(pivotContents as FeedItem[], false);
      });
    }

    if (isWatchNextPayload || r['videoDetails'] || playerResponse) {
      runStage('chapters', () => injectChapters(r));
    }

    if (r['playerOverlays'] || r['transportControls'] || r['transportControlsRenderer']) {
      runStage('playerOverlays', () => transformPlayerOverlays(r));
      runStage('transportLikeCount', () => recordTransportLikeCount(r));
      runStage('transportControls', () => transformTransportControls(r));
    }
  } catch (error) {
    console.error('[InnertubeInterceptor] Failed to process JSON payload:', error);
    return r;
  }

  // Only mark the payload processed once the pipeline completed: a failure
  // outside any stage leaves it unmarked so a retry can re-process it.
  processedPayloads.add(r);
  return r;
}
