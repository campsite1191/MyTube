/**
 * SponsorBlock overlay actions: the manual-skip timely actions and the "skip to
 * highlight" transport button that Watch overlays build from loaded segments, plus
 * the `SKIP` custom-action handler that seeks when one of them is pressed. Split
 * out of `sponsorblock.ts` (segment fetching and the progress-bar overlay live
 * there) so that file stays under the 500-line guideline.
 */
import { t } from '../core/i18n.ts';
import { buttonRenderer, timelyAction } from '../ui/yt-ui.ts';
import { isRecord } from '../utils/type-guards.ts';
import {
  AUTO_SKIP_CATEGORIES,
  resolveSegmentActionType,
  type SponsorBlockCategory,
  type SponsorBlockSegment,
} from './sponsorblock.ts';

// ---- SponsorBlock overlay actions (moved verbatim from transforms/player-overlays.ts) ----
/**
 * Appends one manual-skip timely action per `skip` segment to `target` (the player
 * overlay's timely-actions list), so the viewer can jump past a segment from the
 * on-screen prompt. POI segments are excluded — they get the highlight button instead —
 * and auto-skip categories are excluded too: those segments are gone before the
 * viewer could press anything, so a prompt for them would never be actionable.
 */
export function appendSponsorBlockTimelyActions(target: unknown[], segments: readonly SponsorBlockSegment[]): void {
  for (const segment of segments) {
    if (resolveSegmentActionType(segment) !== 'skip') continue;
    if (AUTO_SKIP_CATEGORIES.includes(segment.category as SponsorBlockCategory)) continue;
    target.push(
      timelyAction(
        t('sponsorblock.toasts.skip', { segment: t(`sponsorblock.segments.${segment.category}`) }),
        'SKIP_NEXT',
        {
          clickTrackingParams: null,
          showEngagementPanelEndpoint: {
            customAction: {
              action: 'SKIP',
              parameters: { time: segment.segment[1] },
            },
          },
        },
        segment.segment[0] * 1000,
        segment.segment[1] * 1000 - segment.segment[0] * 1000
      )
    );
  }
}

/**
 * Appends the "skip to highlight" transport button for the first POI segment, unless one
 * is already present. No-op when there is no POI segment — most videos have none.
 */
export function appendSponsorBlockHighlightButton(
  promotedActions: unknown[],
  segments: readonly SponsorBlockSegment[]
): void {
  const alreadyPresent = promotedActions.some(
    (entry) => isRecord(entry) && entry.type === 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT'
  );
  if (alreadyPresent) return;

  const highlight = segments.find((seg) => resolveSegmentActionType(seg) === 'poi');
  if (!highlight) return;

  promotedActions.push({
    type: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPONSORBLOCK_HIGHLIGHT',
    button: {
      buttonRenderer: buttonRenderer(t('sponsorblock.toasts.skipToHighlight'), 'SKIP_NEXT', {
        clickTrackingParams: null,
        customAction: {
          action: 'SKIP',
          parameters: { time: highlight.segment[0] },
        },
      }),
    },
  });
}

// ---- SponsorBlock custom-action handler (moved verbatim from ui/resolve-command.ts) ----
/**
 * Handles the `SKIP` custom action emitted by SponsorBlock timely actions and the
 * highlight button: dismisses any open overlay with Escape, then seeks to `params.time`.
 * (Moved verbatim from the `SKIP` case of `customAction` in `ui/resolve-command.ts`.)
 */
export function handleSponsorBlockSkipAction(params: Record<string, unknown> | undefined): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, which: 27, bubbles: true }));
  const video = document.querySelector('video');
  // Guard against malformed segment times: assigning a non-finite value to
  // currentTime throws in the browser, so only finite numbers seek.
  if (video && typeof params?.time === 'number' && Number.isFinite(params.time)) {
    video.currentTime = params.time;
  }
}
