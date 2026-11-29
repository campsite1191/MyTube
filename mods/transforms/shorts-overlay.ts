import { getCachedDeArrowBranding, setFormattedTitle } from '../features/dearrow.ts';
import { setShortsOverlayStats } from '../features/return-youtube-dislike.ts';
import {
  adjustOverlayEnrichmentSuppression,
  extractShortsMetadataFromReel,
  formatShortsUploadedAt,
  formatShortsViewCount,
  readHeaderRenderer,
  suppressOverlayEnrichmentCount,
} from '../features/shorts-data.ts';
import type { FormattedText } from '../types/innertube.ts';
import { readFormattedText, VIDEO_ID_RE } from '../utils/innertube-ast.ts';
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

export {
  adjustOverlayEnrichmentSuppression,
  extractShortsMetadataFromReel,
  formatShortsUploadedAt,
  formatShortsViewCount,
};

function enrichShortsActionBar(payload: Record<string, unknown>): boolean {
  const bar = readRecordPath(payload, 'overlay', 'reelPlayerOverlayRenderer', 'buttonBar', 'reelActionBarViewModel');
  const buttons = bar && Array.isArray(bar.buttonViewModels) ? bar.buttonViewModels : undefined;
  if (!buttons) return false;

  let videoId: string | null = null;
  let likeCount: string | null = null;
  let likeIndex = -1;
  let hasDislike = false;

  for (let i = 0; i < buttons.length; i++) {
    const btn = readRecordPath(buttons[i], 'reelActionBarButtonViewModel', 'buttonViewModel');
    if (!btn) continue;
    const inner = readRecordPath(btn, 'buttonViewModel');
    if (inner?.accessibilityText === 'Dislike' || inner?.iconName === 'DISLIKE') {
      hasDislike = true;
    }
    const toggleBtn = readRecordPath(
      btn,
      'likeButtonViewModel',
      'toggleButtonViewModel',
      'toggleButtonViewModel',
      'defaultButtonViewModel',
      'buttonViewModel'
    );
    if (toggleBtn) {
      likeIndex = i;
      if (typeof toggleBtn.title === 'string' && toggleBtn.title.trim()) {
        likeCount = toggleBtn.title.trim();
        delete toggleBtn.title;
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
        delete toggledBtn.title;
      }
      const onTap = readRecordPath(toggleBtn, 'onTap', 'innertubeCommand');
      const authTarget = readRecordPath(
        onTap,
        'authDeterminedCommand',
        'authenticatedCommand',
        'likeEndpoint',
        'target'
      );
      const directTarget = readRecordPath(onTap, 'likeEndpoint', 'target');
      const idVal = authTarget?.videoId ?? directTarget?.videoId;
      if (typeof idVal === 'string' && VIDEO_ID_RE.test(idVal)) {
        videoId = idVal;
      }
    }
  }

  let updated = false;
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
  return updated;
}

/**
 * Reads the currently playing Short's videoId from the reel action bar's Like
 * button (same lookup `enrichShortsActionBar` uses for overlay stats).
 */
function extractReelVideoId(payload: Record<string, unknown>): string | null {
  const bar = readRecordPath(payload, 'overlay', 'reelPlayerOverlayRenderer', 'buttonBar', 'reelActionBarViewModel');
  const buttons = bar && Array.isArray(bar.buttonViewModels) ? bar.buttonViewModels : undefined;
  if (!buttons) return null;
  for (const button of buttons) {
    const btn = readRecordPath(button, 'reelActionBarButtonViewModel', 'buttonViewModel');
    if (!btn) continue;
    const toggleBtn = readRecordPath(
      btn,
      'likeButtonViewModel',
      'toggleButtonViewModel',
      'toggleButtonViewModel',
      'defaultButtonViewModel',
      'buttonViewModel'
    );
    if (!toggleBtn) continue;
    const onTap = readRecordPath(toggleBtn, 'onTap', 'innertubeCommand');
    const authTarget = readRecordPath(onTap, 'authDeterminedCommand', 'authenticatedCommand', 'likeEndpoint', 'target');
    const directTarget = readRecordPath(onTap, 'likeEndpoint', 'target');
    const idVal = authTarget?.videoId ?? directTarget?.videoId;
    if (typeof idVal === 'string' && VIDEO_ID_RE.test(idVal)) return idVal;
  }
  return null;
}

/**
 * Replaces the reel title with the cached DeArrow title (when the shelf fetch
 * already resolved it), appends views & upload time onto the Shorts player
 * header, and adds Like/Dislike counts to the Shorts action bar.
 */
export function enrichShortsPlayerOverlay(payload: unknown): boolean {
  if (suppressOverlayEnrichmentCount > 0 || !isRecord(payload)) return false;
  let updated = enrichShortsActionBar(payload);

  const hdr = readHeaderRenderer(payload);
  if (!hdr) return updated;

  const titleObj = readRecordPath(hdr, 'reelTitleText');
  if (!titleObj) return updated;
  const videoId = extractReelVideoId(payload);
  const cachedDeArrow = videoId ? getCachedDeArrowBranding(videoId) : null;
  if (cachedDeArrow?.title) {
    const currentTitle = readFormattedText(titleObj);
    if (currentTitle !== cachedDeArrow.title) {
      setFormattedTitle(titleObj as FormattedText, cachedDeArrow.title);
      updated = true;
    }
  }

  const metaText = extractShortsMetadataFromReel(payload);
  if (!metaText) return updated;

  const currentText = readFormattedText(titleObj);
  if (!currentText || currentText.includes(metaText)) return updated;

  const metaRun = { text: `\n${metaText}` };
  if (Array.isArray(titleObj.runs)) {
    titleObj.runs.push(metaRun);
  } else if (typeof titleObj.simpleText === 'string') {
    titleObj.runs = [{ text: titleObj.simpleText }, metaRun];
    delete titleObj.simpleText;
  } else {
    return updated;
  }
  return true;
}
