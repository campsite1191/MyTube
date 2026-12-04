/**
 * Playback-speed picker: a modal of 0.25x steps up to 2x, opened from the
 * rewired speed row in the playback-settings popup. Speed is read from the
 * live `<video>` element each time rather than kept in module state, so the
 * picker never disagrees with the player after a navigation or a YouTube-side
 * rate change.
 */
import { t } from '../core/i18n.ts';
import { buttonItem, overlayPanelItemListRenderer, showModal } from './yt-ui.ts';

const DEFAULT_PLAYBACK_SPEED = 1;
const SPEED_INCREMENT = 0.25;
const MAX_PLAYBACK_SPEED = 2;

let activeSpeedSubtitleEl: WeakRef<Element> | null = null;

// Clamps to (0, 2x] and rounds to 2 decimals so a rate read back from the
// player (e.g. 1.2500000001) still matches a picker option exactly.
function normalizeSpeed(speed: number): number | undefined {
  if (!Number.isFinite(speed) || speed <= 0 || speed > MAX_PLAYBACK_SPEED) return undefined;
  return Math.round(speed * 100) / 100;
}

function queryLiveVideo(): HTMLVideoElement | null {
  return typeof document !== 'undefined' && typeof document.querySelector === 'function'
    ? document.querySelector('video')
    : null;
}

/**
 * Reads the active `<video>` playback rate without carrying speed state across videos.
 */
export function getActivePlaybackSpeed(): number {
  const rate = queryLiveVideo()?.playbackRate;
  return normalizeSpeed(rate ?? Number.NaN) ?? DEFAULT_PLAYBACK_SPEED;
}

/**
 * Formats a speed for display: plain "Normal" at 1x, otherwise e.g. "1.25x".
 * Defaults to the currently active playback rate.
 */
export function formatPlaybackSpeedLabel(speed = getActivePlaybackSpeed()): string {
  const validSpeed = normalizeSpeed(speed) ?? DEFAULT_PLAYBACK_SPEED;
  return validSpeed === DEFAULT_PLAYBACK_SPEED ? t('player.playbackSpeed.normal') : `${validSpeed}x`;
}

/**
 * Applies a playback speed to the live video and refreshes the subtitle in
 * the settings popup that opened the picker (if it is still mounted). Out-of
 * range or non-finite speeds are ignored; a missing video element is a no-op.
 */
export function setPlaybackSpeed(speed: number): void {
  const validSpeed = normalizeSpeed(speed);
  if (validSpeed === undefined) return;
  const video = queryLiveVideo();
  if (video && video.playbackRate !== validSpeed) {
    video.playbackRate = validSpeed;
  }
  const subtitleEl = activeSpeedSubtitleEl?.deref() ?? null;
  activeSpeedSubtitleEl = null;
  if (subtitleEl?.isConnected) {
    subtitleEl.textContent = formatPlaybackSpeedLabel(validSpeed);
  }
}

function createSpeedOption(title: string, speed: number) {
  return buttonItem(title, [
    { signalAction: { signal: 'POPUP_BACK' } },
    {
      customAction: {
        action: 'SET_PLAYER_SPEED',
        parameters: speed.toString(),
      },
    },
  ]);
}

/**
 * Opens the speed picker modal: 0.25x–2x options with the current rate
 * pre-selected, each closing the modal and applying its speed on activation.
 */
export function speedSettings(): void {
  // The subtitle to refresh after a pick lives in the popup row that opened
  // this modal; grab it from the focused row now, before the modal takes
  // focus. A WeakRef means a discarded popup can't be kept alive by us.
  const subtitleTarget =
    typeof document !== 'undefined'
      ? (document.activeElement?.querySelector?.('yt-formatted-string + div > yt-formatted-string') ?? null)
      : null;
  activeSpeedSubtitleEl = subtitleTarget ? new WeakRef(subtitleTarget) : null;

  const activeSpeed = getActivePlaybackSpeed();
  const buttons: unknown[] = [];
  let selectedIndex = 0;

  // Math.round keeps each step exact in the label and the SET_PLAYER_SPEED
  // parameter — 0.25 steps are already exact in binary, so this is cheap
  // insurance if the increment ever changes.
  for (let speed = SPEED_INCREMENT; speed <= MAX_PLAYBACK_SPEED; speed += SPEED_INCREMENT) {
    const fixedSpeed = Math.round(speed * 100) / 100;
    buttons.push(createSpeedOption(formatPlaybackSpeedLabel(fixedSpeed), fixedSpeed));
    if (activeSpeed === fixedSpeed) {
      selectedIndex = buttons.length - 1;
    }
  }

  showModal(t('player.playbackSpeed.title'), overlayPanelItemListRenderer(buttons, selectedIndex), 'tt-speed');
}
