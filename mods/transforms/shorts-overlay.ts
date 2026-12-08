/**
 * Shorts player overlay enrichment: adds a Dislike button and like/dislike
 * counts to the reel action bar, appends "views • uploaded" to the reel
 * title, and swaps the title for the DeArrow crowd-sourced one when
 * available. Every lookup is best-effort — a renamed YouTube field just
 * skips that enrichment.
 */
import { observeDom } from '../core/lifecycle.ts';
import { fetchDeArrowBranding } from '../features/dearrow.ts';
import { setShortsOverlayStats } from '../features/return-youtube-dislike.ts';
import {
  adjustOverlayEnrichmentSuppression,
  extractShortsMetadataFromReel,
  formatShortsUploadedAt,
  formatShortsViewCount,
  readHeaderRenderer,
  suppressOverlayEnrichmentCount,
} from '../features/shorts-data.ts';
import { readFormattedText, VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

export {
  adjustOverlayEnrichmentSuppression,
  extractShortsMetadataFromReel,
  formatShortsUploadedAt,
  formatShortsViewCount,
};

/** Reads the reel action bar's button list, or undefined when the bar is absent. */
function readActionBarButtons(payload: Record<string, unknown>): unknown[] | undefined {
  const bar = readRecordPath(payload, 'overlay', 'reelPlayerOverlayRenderer', 'buttonBar', 'reelActionBarViewModel');
  return bar && Array.isArray(bar['buttonViewModels']) ? bar['buttonViewModels'] : undefined;
}

/** The Like toggle button of one action-bar button, with its videoId. */
interface ShortsLikeButton {
  /** The Like toggle's default view model (carries the count title and endpoint). */
  toggleButton: Record<string, unknown>;
  /** The videoId from the Like endpoint, or null when missing/invalid. */
  videoId: string | null;
}

/**
 * Reads the Like toggle button out of one action-bar button's view model,
 * plus the videoId from its Like endpoint (auth-wrapped or direct). Returns
 * null when the button has no Like toggle. Shared by the action-bar
 * enrichment and the reel-videoId lookup so the two can never drift apart.
 */
function readShortsLikeButton(buttonViewModel: Record<string, unknown>): ShortsLikeButton | null {
  const toggleBtn = readRecordPath(
    buttonViewModel,
    'likeButtonViewModel',
    'toggleButtonViewModel',
    'toggleButtonViewModel',
    'defaultButtonViewModel',
    'buttonViewModel'
  );
  if (!toggleBtn) return null;
  const onTap = readRecordPath(toggleBtn, 'onTap', 'innertubeCommand');
  const authTarget = readRecordPath(onTap, 'authDeterminedCommand', 'authenticatedCommand', 'likeEndpoint', 'target');
  const directTarget = readRecordPath(onTap, 'likeEndpoint', 'target');
  const idVal = authTarget?.['videoId'] ?? directTarget?.['videoId'];
  return {
    toggleButton: toggleBtn,
    videoId: typeof idVal === 'string' && VIDEO_ID_RE.test(idVal) ? idVal : null,
  };
}

/**
 * Whether an action-bar button is the Gemini "Ask" button: its label is
 * "Ask" (the string the web player exposes as aria-label="Ask") or mentions
 * Ask Gemini, or its icon is a Gemini icon. Matched on the view-model
 * fields, never on position, so no other button can be removed by mistake.
 */
function isAskGeminiButton(inner: Record<string, unknown> | null | undefined): boolean {
  if (!inner) return false;
  const label = typeof inner['accessibilityText'] === 'string' ? inner['accessibilityText'].trim().toLowerCase() : '';
  if (label === 'ask' || label.includes('ask gemini')) return true;
  const icon = typeof inner['iconName'] === 'string' ? inner['iconName'].toUpperCase() : '';
  return icon.includes('GEMINI') || icon === 'ASK';
}

/**
 * Adds a Dislike button after Like (when YouTube ships none), lifts the like
 * count out of the Like button's title and hands it to Return YouTube
 * Dislike, reads the reel videoId from the Like button's endpoint, and
 * removes the Gemini "Ask" button from the bar entirely.
 * Returns true when the action bar was changed.
 */
function enrichShortsActionBar(payload: Record<string, unknown>): { updated: boolean; videoId: string | null } {
  const buttons = readActionBarButtons(payload);
  if (!buttons) return { updated: false, videoId: null };

  let videoId: string | null = null;
  let likeCount: string | null = null;
  let likeIndex = -1;
  let hasDislike = false;
  const askIndices: number[] = [];

  for (let i = 0; i < buttons.length; i++) {
    const btn = readRecordPath(buttons[i], 'reelActionBarButtonViewModel', 'buttonViewModel');
    if (!btn) continue;
    const inner = readRecordPath(btn, 'buttonViewModel');
    if (inner?.['accessibilityText'] === 'Dislike' || inner?.['iconName'] === 'DISLIKE') {
      hasDislike = true;
    }
    if (isAskGeminiButton(inner)) {
      askIndices.push(i);
    }
    const like = readShortsLikeButton(btn);
    if (like) {
      likeIndex = i;
      const toggleBtn = like.toggleButton;
      if (typeof toggleBtn['title'] === 'string' && toggleBtn['title'].trim()) {
        likeCount = toggleBtn['title'].trim();
        delete toggleBtn['title'];
      }
      const toggledBtn = readRecordPath(
        btn,
        'likeButtonViewModel',
        'toggleButtonViewModel',
        'toggleButtonViewModel',
        'toggledButtonViewModel',
        'buttonViewModel'
      );
      if (toggledBtn && 'title' in toggledBtn) {
        delete toggledBtn['title'];
      }
      if (like.videoId) {
        videoId = like.videoId;
      }
    }
  }

  // The Gemini "Ask" button is removed from the bar entirely: spliced in
  // reverse index order so earlier indices — the Dislike insert position
  // below — stay valid.
  let updated = false;
  for (const askIndex of [...askIndices].reverse()) {
    buttons.splice(askIndex, 1);
    if (askIndex < likeIndex) likeIndex--;
    updated = true;
  }

  if (!hasDislike && likeIndex >= 0) {
    buttons.splice(likeIndex + 1, 0, {
      reelActionBarButtonViewModel: {
        buttonViewModel: {
          buttonViewModel: {
            iconName: 'DISLIKE',
            accessibilityText: 'Dislike',
            style: 'BUTTON_VIEW_MODEL_STYLE_UNKNOWN',
            type: 'BUTTON_VIEW_MODEL_TYPE_UNKNOWN',
          },
        },
        shouldHideInLandscape: false,
      },
    });
    updated = true;
  }

  if (videoId) {
    setShortsOverlayStats(videoId, likeCount);
  }
  return { updated, videoId };
}

/**
 * The videoId of the most recently processed reel. A reel-title fetch that
 * resolves after the user swiped to another Short is ignored when this no
 * longer matches the fetched videoId.
 */
let currentReelVideoId: string | null = null;
let activeReelTitleObserverAbort: AbortController | null = null;

/**
 * How many DOM mutations the reel-title observer tolerates before giving up.
 * Without a cap it runs querySelector on every DOM mutation for the whole
 * session when the title element never matches.
 * A mutation count, not a timeout, so no timer is left pending in tests.
 */
const REEL_TITLE_OBSERVER_MAX_ATTEMPTS = 100;

/** VideoIds with a reel-title DeArrow fetch already in flight (dedup). */
const inFlightReelTitleFetches = new Set<string>();

/**
 * Finds the reel title element inside a mounted reel player overlay. Primary:
 * the header renderer's title slot (`[idomkey="MV7Ztb"]`, the same chain the
 * transport-controls CSS targets). Fallback: text-match — pick the formatted
 * string whose text is (or starts with) the known original title, so a
 * missing/renamed idomkey still resolves and the channel/timestamp siblings
 * are not mistaken for the title.
 */
function findReelTitleElement(overlay: Element, originalTitle: string): HTMLElement | null {
  const header = overlay.querySelector('ytlr-reel-player-header-renderer');
  const direct = header?.querySelector<HTMLElement>(
    '[idomkey="MV7Ztb"] yt-formatted-string, [idomkey="MV7Ztb"] yt-core-attributed-string'
  );
  if (direct) return direct;
  if (!header || !originalTitle) return null;
  for (const candidate of header.querySelectorAll<HTMLElement>('yt-formatted-string, yt-core-attributed-string')) {
    const text = candidate.textContent ?? '';
    if (text === originalTitle || text.startsWith(`${originalTitle}\n`)) return candidate;
  }
  return null;
}

/**
 * Updates the mounted reel title in the DOM. Replaces only the first line
 * (the original title), preserving an appended "\nviews • uploaded" metadata
 * line. Returns true when the title was updated.
 */
function updateMountedReelTitle(videoId: string, replacementTitle: string, originalTitle: string): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  if (currentReelVideoId !== videoId) return false;
  const overlay = document.querySelector('ytlr-reel-player-overlay-renderer');
  if (!overlay) return false;
  const titleEl = findReelTitleElement(overlay, originalTitle);
  if (!titleEl) return false;
  const currentText = titleEl.textContent ?? '';
  const newlineIndex = currentText.indexOf('\n');
  const firstLine = newlineIndex === -1 ? currentText : currentText.slice(0, newlineIndex);
  // Only rewrite when the first line is still the original title; otherwise this isn't our reel's title anymore.
  if (firstLine !== originalTitle) return false;
  const newText = replacementTitle + currentText.slice(firstLine.length);
  if (titleEl.textContent === newText) return true;
  titleEl.textContent = newText;
  return true;
}

/**
 * Replaces the reel title in the payload while preserving any appended
 * metadata runs (`"\nviews • uploaded"`). Unlike `setFormattedTitle` (which
 * replaces the whole `runs` array), this only rewrites the first run — the
 * title — because the metadata line is appended synchronously during the
 * transform, before the async DeArrow fetch resolves.
 */
function setReelTitle(titleObj: Record<string, unknown>, replacementTitle: string): void {
  if (Array.isArray(titleObj['runs']) && titleObj['runs'].length > 0) {
    const first = titleObj['runs'][0];
    if (isRecord(first)) {
      first['text'] = replacementTitle;
    } else {
      titleObj['runs'][0] = { text: replacementTitle };
    }
  } else if (typeof titleObj['simpleText'] === 'string') {
    titleObj['simpleText'] = replacementTitle;
  } else {
    titleObj['runs'] = [{ text: replacementTitle }];
  }
}

/**
 * Fetches the DeArrow branding for a reel's videoId on demand and applies the
 * title to the payload (so a re-render picks it up) and to the mounted DOM
 * title. Deduped per videoId while a fetch is in flight; no caching.
 */
function requestReelDeArrowTitle(videoId: string, titleObj: Record<string, unknown>, originalTitle: string): void {
  if (currentReelVideoId !== videoId) {
    activeReelTitleObserverAbort?.abort();
    activeReelTitleObserverAbort = null;
    currentReelVideoId = videoId;
  }
  if (inFlightReelTitleFetches.has(videoId)) return;
  inFlightReelTitleFetches.add(videoId);
  void fetchDeArrowBranding(videoId).then((resolved) => {
    inFlightReelTitleFetches.delete(videoId);
    if (!resolved?.title || currentReelVideoId !== videoId) return;
    const title = resolved.title;
    setReelTitle(titleObj, title);
    if (updateMountedReelTitle(videoId, title, originalTitle)) return;
    // The overlay is not mounted yet; wait for it, then apply once or abort if swiped away.
    if (typeof document === 'undefined') return;
    const root = document.body ?? document.documentElement;
    if (!root) return;
    activeReelTitleObserverAbort?.abort();
    const controller = new AbortController();
    activeReelTitleObserverAbort = controller;
    let attempts = 0;
    observeDom(
      root,
      () => {
        attempts++;
        if (
          updateMountedReelTitle(videoId, title, originalTitle) ||
          currentReelVideoId !== videoId ||
          attempts >= REEL_TITLE_OBSERVER_MAX_ATTEMPTS
        ) {
          controller.abort();
          if (activeReelTitleObserverAbort === controller) {
            activeReelTitleObserverAbort = null;
          }
        }
      },
      { childList: true, subtree: true },
      controller.signal
    );
  });
}

/**
 * Replaces the reel title with the DeArrow title (fetched on demand when the
 * reel opens; the mounted DOM title is updated when it resolves), appends
 * views & upload time onto the Shorts player header, and adds Like/Dislike
 * counts to the Shorts action bar.
 */
// The title mutations below (and in `setReelTitle`) change a title object's
// shape at most once per freshly parsed payload, outside any hot loop, so
// there is no V8 deopt to chase — and the `delete` stays, because a stale
// `simpleText` would win over `runs` in readers that check it first.
export function enrichShortsPlayerOverlay(payload: unknown): boolean {
  if (suppressOverlayEnrichmentCount > 0 || !isRecord(payload)) return false;
  const { updated, videoId } = enrichShortsActionBar(payload);

  const hdr = readHeaderRenderer(payload);
  if (!hdr) return updated;

  const titleObj = readRecordPath(hdr, 'reelTitleText');
  if (!titleObj) return updated;
  if (videoId) {
    const originalTitle = readFormattedText(titleObj);
    if (originalTitle) {
      requestReelDeArrowTitle(videoId, titleObj, originalTitle);
    }
  }

  const metaText = extractShortsMetadataFromReel(payload);
  if (!metaText) return updated;

  const currentText = readFormattedText(titleObj);
  if (!currentText || currentText.includes(metaText)) return updated;

  const metaRun = { text: `\n${metaText}` };
  if (Array.isArray(titleObj['runs'])) {
    titleObj['runs'].push(metaRun);
  } else if (typeof titleObj['simpleText'] === 'string') {
    titleObj['runs'] = [{ text: titleObj['simpleText'] }, metaRun];
    delete titleObj['simpleText'];
  } else {
    return updated;
  }
  return true;
}
