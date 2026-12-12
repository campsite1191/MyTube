/**
 * Intercepts YouTube TV's `resolveCommand` dispatcher and rewrites the
 * commands the mods care about before the app sees them: language changes are
 * applied via the PREF cookie, playback-settings popups lose their
 * report/feedback items and gain the custom speed row, our `customAction`s
 * (speed, skip, feedback, go-to-channel) are handled in-process, and
 * account-exit is turned into an app exit. Everything else passes through to
 * YouTube's original resolver untouched.
 */
import { type CustomActionName, customActionCommand, isCustomActionName } from '../core/custom-actions.ts';
import { t } from '../core/i18n.ts';
import { getFeedbackPanelTokens, requestNextAndNavigateChannel, sendFeedbackToken } from '../core/innertube-calls.ts';
import { isPlaybackPageActive } from '../core/lifecycle.ts';
import { findResolveCommandHost, registerCommandDispatcher, showToast } from '../core/yttv-bridge.ts';
import { patchAutoTranslateCommand } from '../features/more-subtitles.ts';
import { handleSponsorBlockSkipAction } from '../features/sponsorblock-actions.ts';
import type { FormattedText, InnertubeCommand } from '../types/innertube.ts';
import type { YttvResolveCommandHost } from '../types/yttv.ts';
import { compactInPlace } from '../utils/feed-helpers.ts';
import {
  extractCustomAction,
  hasReportOrFeedbackEndpointNode,
  isReportOrFeedbackIcon,
  isReportOrFeedbackText,
  MAX_COMMAND_DEPTH,
  readFormattedText,
  walkCommands,
} from '../utils/innertube-ast.ts';
import { isObjectLike, isRecord, readRecordPath } from '../utils/type-guards.ts';
import { formatPlaybackSpeedLabel, setPlaybackSpeed, speedSettings } from './speed-ui.ts';
import { compactLinkItem, overlayPanelItemListRenderer, showModal } from './yt-ui.ts';

type ResolveInstance = YttvResolveCommandHost['instance'];

/**
 * The resolveCommand instance currently being patched. Cached so the default
 * export can dispatch without re-scanning `_yttv` on every call — but only
 * trusted while the instance is still registered there (see
 * `isLiveResolveInstance`); YouTube rebuilds its modules on navigation, which
 * silently orphans a cached instance.
 */
let activeResolveInstance: ResolveInstance | null = null;

/**
 * Guards against dispatching into a stale instance: the resolver must still
 * be one of the live `_yttv` entries, otherwise commands would vanish into a
 * discarded module.
 */
function isLiveResolveInstance(instance: ResolveInstance | null): instance is ResolveInstance {
  if (!instance || typeof instance.resolveCommand !== 'function' || typeof window === 'undefined' || !window._yttv) {
    return false;
  }
  return Object.values(window._yttv).some((entry) => isObjectLike(entry) && entry['instance'] === instance);
}

/**
 * Drop-in replacement for YouTube TV's `resolveCommand`: ensures the patch is
 * installed, then forwards the command to the live resolver instance (cached
 * if still live, otherwise re-discovered). Returns `undefined` when no live
 * resolver exists yet — the app isn't ready to take commands.
 */
export default function resolveCommand(cmd: unknown, arg?: unknown): unknown {
  patchResolveCommand();
  const target = isLiveResolveInstance(activeResolveInstance)
    ? activeResolveInstance
    : findResolveCommandHost()?.instance;
  return target ? target.resolveCommand(cmd as InnertubeCommand, arg) : undefined;
}

/**
 * Rebuilds the PREF cookie value with a new `hl` (interface language), keeping
 * every other PREF entry and moving `hl` first. YouTube TV only honours the
 * language after a reload, so the caller follows this with RELOAD_PAGE.
 */
function buildUpdatedPrefCookieValue(existingCookie: string, lang: string): string {
  const prefEntry = existingCookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('PREF='));
  const rawPref = prefEntry ? prefEntry.slice('PREF='.length) : '';
  const parts = rawPref ? rawPref.split('&').filter((entry) => entry && !entry.startsWith('hl=')) : [];
  parts.unshift(`hl=${encodeURIComponent(lang)}`);
  return parts.join('&');
}

/**
 * Handles a `setClientSettingEndpoint` command in-process. Only the
 * `I18N_LANGUAGE` setting is intercepted — it is written to the PREF cookie
 * (the TV app reads it synchronously on reload) and the page reloads. Returns
 * `true` when the command was fully handled and must not reach YouTube's
 * resolver; any other setting falls through to it.
 */
function handleSetClientSetting(endpoint: Record<string, unknown>): boolean {
  const settingDatas = Array.isArray(endpoint['settingDatas']) ? endpoint['settingDatas'] : [];
  for (const rawSetting of settingDatas) {
    const enumObj = readRecordPath(rawSetting, 'clientSettingEnum');
    if (enumObj?.['item'] === 'I18N_LANGUAGE') {
      const setting = rawSetting as Record<string, unknown>;
      const lang = typeof setting['stringValue'] === 'string' ? setting['stringValue'].trim() : '';
      if (!lang) return false;
      const date = new Date();
      date.setFullYear(date.getFullYear() + 10);
      const nextPref = buildUpdatedPrefCookieValue(document.cookie, lang);
      const host = String(window.location?.hostname || '');
      const domainAttr = /(?:^|\.)youtube\.com$/i.test(host) ? ' domain=.youtube.com; Secure;' : '';
      // biome-ignore lint/suspicious/noDocumentCookie: YouTube TV reads PREF cookie synchronously before RELOAD_PAGE.
      document.cookie = `PREF=${nextPref}; path=/;${domainAttr} expires=${date.toUTCString()};`;
      resolveCommand({ signalAction: { signal: 'RELOAD_PAGE' } });
      return true;
    }
  }
  return false;
}

// The renderer shapes a popup menu item can arrive in; the item itself is a
// one-key wrapper and the useful fields live under that key.
const POPUP_ITEM_RENDERER_KEYS = [
  'compactLinkRenderer',
  'compactToggleRenderer',
  'menuServiceItemRenderer',
  'menuNavigationItemRenderer',
] as const;

function unwrapPopupItemRenderer(item: unknown): Record<string, unknown> | undefined {
  if (!isRecord(item)) return undefined;
  for (const key of POPUP_ITEM_RENDERER_KEYS) {
    if (isRecord(item[key])) return item[key];
  }
  return undefined;
}

function hasReportOrFeedbackEndpoint(endpoint: unknown): boolean {
  if (!isRecord(endpoint)) return false;
  return walkCommands(endpoint, (node) => {
    if (hasReportOrFeedbackEndpointNode(node)) {
      return true;
    }
    const clientOverlay = readRecordPath(node, 'openClientOverlayAction');
    if (isReportOrFeedbackText(clientOverlay?.['type'])) {
      return true;
    }
    const openPopup = readRecordPath(node, 'openPopupAction');
    if (isReportOrFeedbackText(openPopup?.['uniqueId'])) {
      return true;
    }
    const signal = readRecordPath(node, 'signalAction');
    return isReportOrFeedbackText(signal?.['signal']);
  });
}

function isReportOrFeedbackPopupItem(item: unknown): boolean {
  const renderer = unwrapPopupItemRenderer(item);
  if (!renderer) return false;

  const icon = readRecordPath(renderer, 'icon');
  if (isReportOrFeedbackIcon(icon?.['iconType'])) {
    return true;
  }

  if (isReportOrFeedbackText(readFormattedText(renderer['title'] ?? renderer['text']))) {
    return true;
  }

  return (
    hasReportOrFeedbackEndpoint(renderer['serviceEndpoint']) ||
    hasReportOrFeedbackEndpoint(renderer['navigationEndpoint']) ||
    hasReportOrFeedbackEndpoint(renderer['command'])
  );
}

/**
 * Rewrites a playback/settings popup in place before YouTube renders it:
 * strips report/feedback items, clamps `selectedIndex` back into range after
 * the removal, and — for the primary playback-settings popup only — rewires
 * the speed row to open our own speed modal and show the current rate.
 */
function patchPlaybackSettingsPopup(cmd: Record<string, unknown>, isPrimaryPlaybackSettings: boolean): void {
  const popup = readRecordPath(cmd, 'openPopupAction', 'popup');
  const itemList = readRecordPath(
    popup,
    'overlaySectionRenderer',
    'overlay',
    'overlayTwoPanelRenderer',
    'actionPanel',
    'overlayPanelRenderer',
    'content',
    'overlayPanelItemListRenderer'
  );
  const menuPopup = readRecordPath(popup, 'menuPopupRenderer');
  const listContainer = itemList ?? menuPopup;
  if (!listContainer || !Array.isArray(listContainer['items'])) return;
  const items = listContainer['items'];

  compactInPlace(items, isReportOrFeedbackPopupItem);

  // Removing items can leave selectedIndex pointing past the end of the list,
  // which would break remote navigation in the popup.
  if (typeof listContainer['selectedIndex'] === 'number' && listContainer['selectedIndex'] >= items.length) {
    listContainer['selectedIndex'] = Math.max(0, items.length - 1);
  }

  if (!isPrimaryPlaybackSettings) return;

  for (const item of items) {
    const clr = readRecordPath(item, 'compactLinkRenderer');
    if (!clr) continue;
    const iconType = readRecordPath(clr, 'icon')?.['iconType'];
    if (iconType === 'SLOW_MOTION_VIDEO' || iconType === 'SPEEDOMETER') {
      clr['subtitle'] = { simpleText: formatPlaybackSpeedLabel() };
      clr['serviceEndpoint'] = {
        clickTrackingParams: null,
        signalAction: customActionCommand('TT_SPEED_SETTINGS_SHOW', []),
      };
    }
  }
}

// Tracks original resolvers already wrapped, so a re-patch never wraps a
// wrapper (each wrap would re-run the interception and leak the old one).
const patchedResolveFns = new WeakSet<object>();

/**
 * Runs one of our actions, logging instead of throwing. `action` is a
 * `CustomActionName`, so the dispatcher's switch stays exhaustive.
 */
function runCustomAction(action: CustomActionName, parameters?: unknown): void {
  void customAction(action, parameters).catch((error) => {
    console.error('[ResolveCommand] customAction failed:', action, error);
  });
}

/**
 * Decides whether a popup belongs to the player/settings family we rewrite.
 * Our own modals carry `tt-` ids and are never intercepted; anything else
 * mentioning playback, player, "more", or settings is treated as a popup to
 * strip report/feedback items from.
 */
function isInterceptedPopupUniqueId(uniqueId: string): boolean {
  return (
    uniqueId === 'playback-settings' ||
    uniqueId === 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE' ||
    (Boolean(uniqueId) && !uniqueId.startsWith('tt-') && /(?:playback|player|more|settings)/i.test(uniqueId))
  );
}

/**
 * Peels `innertubeCommand` wrapper layers (max 4 — YouTube nests commands a
 * few levels deep) so interception logic always sees the real command.
 */
function unwrapInnertubeCommand(cmd: Record<string, unknown>): Record<string, unknown> {
  let current = cmd;
  let depth = 0;
  while (isRecord(current['innertubeCommand']) && depth < MAX_COMMAND_DEPTH) {
    current = current['innertubeCommand'];
    depth++;
  }
  return current;
}

function needsCommandInterception(cmd: unknown, depth = 0): boolean {
  if (!isRecord(cmd) || depth > MAX_COMMAND_DEPTH) return false;
  if (isRecord(cmd['setClientSettingEndpoint']) || extractCustomAction(cmd)) return true;
  if (isRecord(cmd['startInlinePlaybackCommand']) && isPlaybackPageActive()) return true;
  if (isRecord(cmd['innertubeCommand']) && needsCommandInterception(cmd['innertubeCommand'], depth + 1)) {
    return true;
  }

  const openPopup = readRecordPath(cmd, 'openPopupAction');
  const uniqueId = typeof openPopup?.['uniqueId'] === 'string' ? openPopup['uniqueId'] : '';
  if (isInterceptedPopupUniqueId(uniqueId)) return true;

  const acctCtx = readRecordPath(cmd, 'requestAccountSelectorCommand', 'identityActionContext');
  if (acctCtx?.['eventTrigger'] === 'ACCOUNT_EVENT_TRIGGER_ON_EXIT') return true;

  const cmdExec = readRecordPath(cmd, 'commandExecutorCommand');
  if (Array.isArray(cmdExec?.['commands'])) {
    return cmdExec['commands'].some((subCmd) => needsCommandInterception(subCmd, depth + 1));
  }
  return false;
}

/**
 * Wraps every live `resolveCommand` in `_yttv` with the interceptor. Safe to
 * call repeatedly (navigation, keydown, click all re-trigger it): instances
 * already wrapped are skipped via `patchedResolveFns`, and newly created
 * instances get wrapped on the next call.
 */
export function patchResolveCommand(): void {
  registerCommandDispatcher(resolveCommand);
  if (typeof window === 'undefined' || !window._yttv) return;
  for (const entry of Object.values(window._yttv)) {
    if (
      !isObjectLike(entry) ||
      !isObjectLike(entry['instance']) ||
      typeof entry['instance']['resolveCommand'] !== 'function'
    ) {
      continue;
    }
    const instance = entry['instance'] as { resolveCommand: (cmd: unknown, arg?: unknown) => unknown };
    const ogResolve = instance.resolveCommand;
    if (patchedResolveFns.has(ogResolve)) continue;

    const wrappedResolve = function (this: unknown, rawCmd: unknown, arg?: unknown): unknown {
      activeResolveInstance = instance as ResolveInstance;
      if (!isRecord(rawCmd)) return ogResolve.call(this, rawCmd, arg);
      let dispatched = false;
      const dispatchOriginal = (cmd: unknown, innerArg?: unknown): unknown => {
        dispatched = true;
        return ogResolve.call(this, cmd, innerArg);
      };
      try {
        return resolvePatchedCommand.call(
          this,
          instance,
          dispatchOriginal,
          rawCmd,
          () => {
            dispatched = true;
          },
          arg
        );
      } catch (error) {
        // A malformed command must not kill the click: YouTube's own resolver
        // still gets it, exactly as if nothing had been intercepted — and a
        // command it already received is never dispatched a second time.
        console.error('[ResolveCommand] Failed to intercept a command:', error);
        return dispatched ? false : ogResolve.call(this, rawCmd, arg);
      }
    };
    const resolvePatchedCommand = function (
      this: unknown,
      instance: ResolveInstance,
      ogResolve: (cmd: unknown, arg?: unknown) => unknown,
      rawCmd: Record<string, unknown>,
      markDispatched: () => void,
      arg?: unknown
    ): unknown {
      const effectiveCmd = unwrapInnertubeCommand(rawCmd);
      // Inline playback previews on the watch page would start a second video
      // over the one already playing; swallow the command instead.
      if (isRecord(effectiveCmd['startInlinePlaybackCommand']) && isPlaybackPageActive()) {
        return false;
      }

      if (isRecord(effectiveCmd['setClientSettingEndpoint'])) {
        if (handleSetClientSetting(effectiveCmd['setClientSettingEndpoint'])) return true;
      } else {
        const extracted = extractCustomAction(effectiveCmd);
        // Only our own actions are handled here; anything else is YouTube's
        // and falls through to the original resolver below.
        if (extracted && isCustomActionName(extracted.action)) {
          runCustomAction(extracted.action, extracted.parameters);
          return true;
        }
        const openPopup = readRecordPath(effectiveCmd, 'openPopupAction');
        const uniqueId = typeof openPopup?.['uniqueId'] === 'string' ? openPopup['uniqueId'] : '';
        if (uniqueId === 'playback-settings') {
          patchPlaybackSettingsPopup(effectiveCmd, true);
        } else if (uniqueId === 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE') {
          patchAutoTranslateCommand(effectiveCmd);
        } else if (isInterceptedPopupUniqueId(uniqueId)) {
          patchPlaybackSettingsPopup(effectiveCmd, false);
        }
      }

      // A commandExecutorCommand mixes our custom actions with YouTube's own:
      // run ours in-process and forward the rest one by one, instead of
      // letting the whole batch (including our actions) reach the app.
      const cmdExec = readRecordPath(effectiveCmd, 'commandExecutorCommand');
      if (
        Array.isArray(cmdExec?.['commands']) &&
        cmdExec['commands'].some((subCmd) => needsCommandInterception(subCmd))
      ) {
        for (const subCmd of cmdExec['commands']) {
          const unwrappedSub = isRecord(subCmd) ? unwrapInnertubeCommand(subCmd) : null;
          const extracted = unwrappedSub ? extractCustomAction(unwrappedSub) : null;
          if (extracted && isCustomActionName(extracted.action)) {
            runCustomAction(extracted.action, extracted.parameters);
          } else {
            // Forwarding through the WRAPPED resolver (nested interception),
            // but mark dispatched first: a later sub-command throwing must
            // not make the catch re-send the whole executor batch.
            markDispatched();
            instance.resolveCommand.call(this, subCmd, arg);
          }
        }
        return true;
      }

      // Exiting the account selector on a TV should quit the app, not drop
      // back to a signed-out home screen.
      const acctCtx = readRecordPath(effectiveCmd, 'requestAccountSelectorCommand', 'identityActionContext');
      if (acctCtx?.['eventTrigger'] === 'ACCOUNT_EVENT_TRIGGER_ON_EXIT') {
        ogResolve.call(this, { signalAction: { signal: 'EXIT_APP' } });
        return false;
      }

      return ogResolve.call(this, rawCmd, arg);
    };

    patchedResolveFns.add(wrappedResolve);
    instance.resolveCommand = wrappedResolve;
  }
}

/** One action's implementation: the payload as a record, and the raw payload. */
type ActionHandler = (params: Record<string, unknown> | undefined, parameters: unknown) => void | Promise<void>;

/**
 * One handler per action, typed as a complete `Record<CustomActionName, …>`.
 *
 * Exhaustive by construction: adding a name to `CustomActionName` without a
 * handler fails to compile, and there is no unreachable `default` arm to keep
 * the coverage gate honest about. Actions we do not define never reach here —
 * the call sites guard on `isCustomActionName`.
 */
const ACTION_HANDLERS: Record<CustomActionName, ActionHandler> = {
  SKIP: (params) => {
    handleSponsorBlockSkipAction(params);
  },
  TT_SPEED_SETTINGS_SHOW: () => {
    speedSettings();
  },
  SET_PLAYER_SPEED: (_params, parameters) => {
    setPlaybackSpeed(Number(parameters));
  },
  SHOW_TOAST: (_params, parameters) => {
    showToast('YouTube', String(parameters ?? ''));
  },
  GO_TO_CHANNEL: (_params, parameters) => {
    requestNextAndNavigateChannel(parameters as Parameters<typeof requestNextAndNavigateChannel>[0]);
  },
  NOT_INTERESTED: (params) => {
    void markFeedback(params, 0, true);
  },
  DONT_RECOMMEND_CHANNEL: (params) => {
    void markFeedback(params, 1, false);
  },
  FEEDBACK_REASON: (params) => {
    if (typeof params?.['token'] === 'string') {
      void sendFeedbackToken(params['token'])
        .then((response) => {
          if (isRecord(response)) {
            showToast('Feedback', t('toasts.feedbackSent'));
          }
        })
        .catch((err) => console.error('[ResolveCommand] Failed to send feedback:', err));
    }
  },
};

/**
 * Dispatches one of our `customAction`s (the actions our own menus and modals
 * emit).
 */
async function customAction(action: CustomActionName, parameters?: unknown): Promise<void> {
  await ACTION_HANDLERS[action](isRecord(parameters) ? parameters : undefined, parameters);
}

/**
 * Sends a "not interested" (`tokenIndex` 0) or "don't recommend channel" (1)
 * feedback token for the video, then — for "not interested" only — shows the
 * follow-up reasons modal so the user can say why.
 */
async function markFeedback(
  params: Record<string, unknown> | undefined,
  tokenIndex: number,
  showReasons: boolean
): Promise<void> {
  try {
    const panelId = typeof params?.['panelId'] === 'string' ? params['panelId'] : '';
    const panelParams = typeof params?.['params'] === 'string' ? params['params'] : '';
    if (!panelId || !panelParams) return;

    const tokens = await getFeedbackPanelTokens(panelId, panelParams);
    const token = tokens[tokenIndex];
    if (!token) return;

    const response = await sendFeedbackToken(token);
    // Null = no client/deadline/abort: nothing was sent, so no success toast.
    if (!isRecord(response)) return;
    if (!showReasons) {
      showToast('Feedback', t('toasts.feedbackSent'));
      return;
    }

    const feedbackResponses = Array.isArray(response['feedbackResponses']) ? response['feedbackResponses'] : [];
    const dismissal = readRecordPath(feedbackResponses[0], 'followUpDialog', 'dismissalFollowUpRenderer');
    const reasons = dismissal?.['reasons'];
    if (!Array.isArray(reasons) || reasons.length === 0) return;

    const buttons = reasons
      .filter((reason): reason is Record<string, unknown> => isRecord(reason))
      .map((reason) =>
        compactLinkItem(readFormattedText(reason['title'] as FormattedText | string | undefined), [
          { signalAction: { signal: 'POPUP_BACK' } },
          customActionCommand('FEEDBACK_REASON', { token: reason['token'] }),
        ])
      );

    showModal(
      readFormattedText(dismissal?.['dismissalReasonsPrompt'] as FormattedText | string | undefined),
      overlayPanelItemListRenderer(buttons),
      'tt-feedback-reasons'
    );
  } catch (err) {
    console.error('[ResolveCommand] Failed to mark feedback:', err);
  }
}
