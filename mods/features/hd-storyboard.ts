/**
 * HD seek-preview storyboards for YouTube TV.
 *
 * YouTube TV gates its top storyboard level (320x180, "L3") behind the `web_l3_storyboard`
 * experiment flag and the `enableHdStoryboardThumbnails` tectonic switch, and the app can
 * reset them after boot. This module forces both on at document-start — patching the live
 * config objects and wrapping `ytcfg.set` so any later write is forced back on — without
 * touching memory-saving mode, so the higher-resolution previews cost nothing else.
 */
import { isRecord } from '../utils/type-guards.ts';

type AnyRecord = Record<string, unknown>;
type AnyFn = (...args: unknown[]) => unknown;

/** Setters already wrapped, keyed by the original function so a second install never double-wraps. */
const wrappedSetFns = new WeakSet<AnyFn>();
let patchFailureLogged = false;

/**
 * Patching is best-effort cosmetics: a frozen config object or a throwing getter
 * must never make our trap/wrapper throw into YouTube's own assignment or `set()`
 * call. Log the first failure and stay silent after that.
 */
function warnPatchFailure(error: unknown): void {
  if (patchFailureLogged) return;
  patchFailureLogged = true;
  console.warn('[HdStoryboard] Failed to patch config (further failures suppressed):', error);
}
// Manual flag (not createInstaller): installs are parameterized by target
// window (tests pass fakes that must bypass the once-guard) and the property
// traps are irreversible by design, so there is no teardown to register.
let hdStoryboardInstalled = false;

/** Forces the L3 storyboard flag on in an EXPERIMENT_FLAGS map (creating nothing — caller owns the map). */
function patchExperimentFlags(flags: AnyRecord): void {
  flags['web_l3_storyboard'] = true;
}

/** Forces HD storyboard thumbnails on in a tectonic `featureSwitches` object, if it is one. */
function patchTectonicFeatureSwitches(switches: unknown): void {
  if (!isRecord(switches)) return;
  switches['enableHdStoryboardThumbnails'] = true;
}

function patchYtConfigData(configData: unknown): void {
  if (!isRecord(configData)) return;
  const rawFlags = configData['EXPERIMENT_FLAGS'];
  const flags: AnyRecord = isRecord(rawFlags) ? rawFlags : {};
  configData['EXPERIMENT_FLAGS'] = flags;
  patchExperimentFlags(flags);
}

/** Re-patches `data_` (and `d()`) — the app may replace the config object underneath us. */
function refreshYtcfgConfig(ytcfgObj: AnyRecord): void {
  try {
    patchYtConfigData(ytcfgObj['data_']);
    if (typeof ytcfgObj['d'] === 'function') {
      patchYtConfigData((ytcfgObj['d'] as () => unknown)());
    }
  } catch (error) {
    warnPatchFailure(error);
  }
}

/**
 * Patches a ytcfg object in place and wraps its `set` so later writes can't turn the flag
 * off. Handles all three `set` shapes YouTube uses: the object form (`set({...})`), the
 * two-arg EXPERIMENT_FLAGS form, and the direct `set('web_l3_storyboard', ...)` form.
 * Re-patches `data_` (and `d()`) after every call because the app may replace the config
 * object underneath us.
 */
function wrapYtcfg(ytcfgObj: unknown): unknown {
  if (!isRecord(ytcfgObj)) return ytcfgObj;

  refreshYtcfgConfig(ytcfgObj);

  if (typeof ytcfgObj['set'] === 'function' && !wrappedSetFns.has(ytcfgObj['set'] as AnyFn)) {
    const origSet = ytcfgObj['set'] as AnyFn;
    const wrappedSet: AnyFn = function (this: unknown, ...args: unknown[]): unknown {
      try {
        if (args.length === 1 && isRecord(args[0])) {
          if (isRecord(args[0]['EXPERIMENT_FLAGS'])) {
            patchExperimentFlags(args[0]['EXPERIMENT_FLAGS']);
          }
          if (Object.hasOwn(args[0], 'web_l3_storyboard')) args[0]['web_l3_storyboard'] = true;
        } else if (args[0] === 'EXPERIMENT_FLAGS' && isRecord(args[1])) {
          patchExperimentFlags(args[1]);
        } else if (args[0] === 'web_l3_storyboard') {
          // Direct two-arg set of the flag itself: force it back on.
          args[1] = true;
        }
      } catch (error) {
        // Frozen caller objects: skip patching, never break the host `set()` call.
        warnPatchFailure(error);
      }

      const result = origSet.apply(this, args);
      refreshYtcfgConfig(ytcfgObj);
      return result;
    };
    wrappedSetFns.add(origSet);
    wrappedSetFns.add(wrappedSet);
    ytcfgObj['set'] = wrappedSet;
  }

  return ytcfgObj;
}

/**
 * Traps assignment to `target[prop]` so `onAssign` runs both for a value already present
 * and for every later assignment. Needed because `ytcfg`, `yt`, and `tectonicConfig` are
 * typically created by YouTube's scripts after this module runs at document-start — a
 * one-time patch would miss them. Bails out when the property is non-configurable rather
 * than throwing, and preserves any pre-existing getter/setter.
 */
function installPropertyTrap(target: AnyRecord, prop: string, onAssign: (value: unknown) => void): void {
  const existing = target[prop];
  if (existing !== undefined) {
    try {
      onAssign(existing);
    } catch (error) {
      warnPatchFailure(error);
    }
  }

  const desc = Object.getOwnPropertyDescriptor(target, prop);
  if (desc && !desc.configurable) return;

  // Preserve any pre-existing getter/setter when trapping (not expected at document-start, but safe).
  let currentValue = existing;
  Object.defineProperty(target, prop, {
    configurable: true,
    enumerable: desc?.enumerable ?? true,
    get() {
      return desc?.get ? desc.get.call(this) : currentValue;
    },
    set(nextValue: unknown) {
      if (desc?.set) {
        desc.set.call(this, nextValue);
      } else {
        currentValue = nextValue;
      }
      try {
        onAssign(nextValue);
      } catch (error) {
        warnPatchFailure(error);
      }
    },
  });
}

function patchTectonicConfig(config: unknown): void {
  if (!isRecord(config)) return;
  installPropertyTrap(config, 'featureSwitches', patchTectonicFeatureSwitches);
}

function patchYtNamespace(ytObj: unknown): void {
  if (!isRecord(ytObj)) return;
  installPropertyTrap(ytObj, 'config_', patchYtConfigData);
}

/**
 * Forces YouTube TV's HD storyboard flags (`web_l3_storyboard` and `enableHdStoryboardThumbnails`)
 * at `document-start` so seek previews use `320x180` (`L3`) frames without disabling memory-saving mode.
 */
export function installHdStoryboard(targetWindow?: AnyRecord): void {
  const defaultWindow = typeof window !== 'undefined' ? (window as unknown as AnyRecord) : undefined;
  const win = targetWindow ?? defaultWindow;
  if (!win) return;
  if (win === defaultWindow) {
    if (hdStoryboardInstalled) return;
    hdStoryboardInstalled = true;
  }

  installPropertyTrap(win, 'ytcfg', wrapYtcfg);
  installPropertyTrap(win, 'yt', patchYtNamespace);
  installPropertyTrap(win, 'tectonicConfig', patchTectonicConfig);
}
