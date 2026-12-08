/**
 * The `customAction` protocol our own menus and modals use to talk to the
 * command dispatcher. Producers (menu builders, the speed picker, the long-press
 * menu) emit one of these; the dispatcher in `ui/resolve-command.ts` switches on
 * it exhaustively.
 *
 * The names live in one place so a typo cannot become a silent no-op: emitters
 * are typed against `CustomActionName`, and the dispatcher's switch has a
 * `never` check that fails to compile when a name is added without a handler.
 * Actions arriving from YouTube itself are not in this list and are ignored by
 * the dispatcher, which is what keeps a forwarded command from being handled
 * twice.
 */

/** Every action this userscript defines, in the order the dispatcher handles them. */
export const CUSTOM_ACTION_NAMES = [
  'SKIP',
  'TT_SPEED_SETTINGS_SHOW',
  'SET_PLAYER_SPEED',
  'SHOW_TOAST',
  'GO_TO_CHANNEL',
  'NOT_INTERESTED',
  'DONT_RECOMMEND_CHANNEL',
  'FEEDBACK_REASON',
] as const;

/** One of our action names. */
export type CustomActionName = (typeof CUSTOM_ACTION_NAMES)[number];

const CUSTOM_ACTION_NAME_SET: ReadonlySet<string> = new Set(CUSTOM_ACTION_NAMES);

/**
 * Narrows an action string off a command payload to one of ours.
 *
 * @param value - The `action` field of a `customAction` command, of unknown shape.
 * @returns True when `value` names an action this userscript handles.
 */
export function isCustomActionName(value: unknown): value is CustomActionName {
  return typeof value === 'string' && CUSTOM_ACTION_NAME_SET.has(value);
}

/** A `customAction` command object, the shape every producer emits. */
export interface CustomActionCommand {
  customAction: { action: CustomActionName; parameters?: unknown };
}

/**
 * Builds the `customAction` command for one of our actions. Emitters use this
 * instead of writing the literal, so the action name is checked against
 * `CustomActionName` at compile time.
 *
 * @param action - The action to dispatch.
 * @param parameters - Optional payload; omitted entirely when undefined so the
 *   command matches what the dispatcher reads.
 * @returns The command object, ready to nest in a menu item or endpoint.
 */
export function customActionCommand(action: CustomActionName, parameters?: unknown): CustomActionCommand {
  return parameters === undefined ? { customAction: { action } } : { customAction: { action, parameters } };
}
