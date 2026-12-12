import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { installHdStoryboard } from '../../mods/features/hd-storyboard.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('installHdStoryboard', () => {
  test('forces L3 storyboard flags across ytcfg, yt.config_, and tectonicConfig without disabling memory-saving mode', () => {
    const win: Record<string, unknown> = {};
    installHdStoryboard(win);

    // 1. Inline <script>var ytcfg = { ... }; ytcfg.set({ EXPERIMENT_FLAGS: ... });</script>
    const configData: Record<string, unknown> = {};
    win['ytcfg'] = {
      data_: configData,
      d: () => configData,
      set(arg: unknown, val?: unknown) {
        if (typeof arg === 'string') {
          configData[arg] = val;
        } else if (arg && typeof arg === 'object') {
          Object.assign(configData, arg);
        }
      },
    };
    const ytcfg = win['ytcfg'] as { set: (arg: unknown, val?: unknown) => void };
    ytcfg.set({
      EXPERIMENT_FLAGS: {
        web_l3_storyboard: false,
        force_memory_saving_mode: true,
        existing_flag: 42,
      },
    });
    const flags = configData['EXPERIMENT_FLAGS'] as Record<string, unknown>;
    assert.equal(flags['web_l3_storyboard'], true);
    assert.equal(flags['force_memory_saving_mode'], true);
    assert.equal(flags['force_full_animation'], undefined);
    assert.equal(flags['existing_flag'], 42);

    // 2. Direct key assignment via ytcfg.set('EXPERIMENT_FLAGS', ...) & window.yt.config_
    ytcfg.set('EXPERIMENT_FLAGS', { web_l3_storyboard: false });
    assert.equal((configData['EXPERIMENT_FLAGS'] as Record<string, unknown>)['web_l3_storyboard'], true);

    // 2b. Direct two-arg set of the flag itself is forced back on.
    ytcfg.set('web_l3_storyboard', false);
    assert.equal(configData['web_l3_storyboard'], true);

    win['yt'] = {
      config_: {
        EXPERIMENT_FLAGS: { web_l3_storyboard: false },
      },
    };
    assert.equal(
      (win['yt'] as { config_: { EXPERIMENT_FLAGS: Record<string, unknown> } }).config_.EXPERIMENT_FLAGS[
        'web_l3_storyboard'
      ],
      true
    );

    // 3. Late assignment to tectonicConfig and tectonicConfig.featureSwitches
    const tectonicConfig: Record<string, unknown> = {};
    win['tectonicConfig'] = tectonicConfig;
    tectonicConfig['featureSwitches'] = { enableHdStoryboardThumbnails: false, enableAnimations: false };
    assert.equal((tectonicConfig['featureSwitches'] as Record<string, unknown>)['enableHdStoryboardThumbnails'], true);
    assert.equal((tectonicConfig['featureSwitches'] as Record<string, unknown>)['enableAnimations'], false);
  });

  test('patches already-present globals when installed after page scripts initialize', () => {
    const win: Record<string, unknown> = {
      tectonicConfig: { featureSwitches: { enableHdStoryboardThumbnails: false } },
      ytcfg: {
        data_: { EXPERIMENT_FLAGS: { web_l3_storyboard: false } },
      },
    };

    installHdStoryboard(win);

    assert.equal(
      (win['ytcfg'] as { data_: { EXPERIMENT_FLAGS: Record<string, unknown> } }).data_.EXPERIMENT_FLAGS[
        'web_l3_storyboard'
      ],
      true
    );
    assert.equal(
      (win['tectonicConfig'] as { featureSwitches: Record<string, unknown> }).featureSwitches[
        'enableHdStoryboardThumbnails'
      ],
      true
    );
  });

  test('ignores throwing ytcfg.d(), non-configurable props, preserves descriptors, and guards global window', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    const win: Record<string, unknown> = {};
    Object.defineProperty(win, 'yt', {
      configurable: false,
      writable: true,
      value: { config_: { EXPERIMENT_FLAGS: { web_l3_storyboard: false } } },
    });

    let getterVal: unknown;
    let setterCalls = 0;
    Object.defineProperty(win, 'tectonicConfig', {
      configurable: true,
      get() {
        return getterVal;
      },
      set(v: unknown) {
        setterCalls++;
        getterVal = v;
      },
    });

    installHdStoryboard(win);
    assert.equal(
      (win['yt'] as { config_: { EXPERIMENT_FLAGS: Record<string, unknown> } }).config_.EXPERIMENT_FLAGS[
        'web_l3_storyboard'
      ],
      true
    );

    win['tectonicConfig'] = { featureSwitches: { enableHdStoryboardThumbnails: false } };
    assert.equal(setterCalls, 1);
    assert.equal(
      (win['tectonicConfig'] as { featureSwitches: Record<string, unknown> }).featureSwitches[
        'enableHdStoryboardThumbnails'
      ],
      true
    );

    win['ytcfg'] = {
      data_: {},
      d: () => {
        throw new Error('pre-init');
      },
      set: () => {},
    };
    assert.doesNotThrow(() =>
      (win['ytcfg'] as { set: (k: string, v: unknown) => void }).set('EXPERIMENT_FLAGS', { web_l3_storyboard: false })
    );

    const globalWin: Record<string, unknown> = {};
    globals['window'] = globalWin;
    installHdStoryboard();
    installHdStoryboard(); // Idempotent second call on global window.
    globalWin['yt'] = { config_: {} };
    assert.equal(
      (globalWin['yt'] as { config_: { EXPERIMENT_FLAGS: Record<string, unknown> } }).config_.EXPERIMENT_FLAGS[
        'web_l3_storyboard'
      ],
      true
    );

    // Exercise non-record defensive guards and partial/missing EXPERIMENT_FLAGS / set() payloads.
    const edgeWin: Record<string, unknown> = {};
    installHdStoryboard(edgeWin);
    edgeWin['yt'] = null;
    edgeWin['yt'] = { config_: null };
    edgeWin['tectonicConfig'] = null;
    edgeWin['tectonicConfig'] = { featureSwitches: null };
    edgeWin['ytcfg'] = null;
    edgeWin['ytcfg'] = {
      d: () => null,
      set: () => {},
    };
    (edgeWin['ytcfg'] as { set: (arg1: unknown, arg2?: unknown) => void }).set('OTHER_KEY', {});
    (edgeWin['ytcfg'] as { set: (arg1: unknown, arg2?: unknown) => void }).set({ unrelated: true });
    const directFlags = {
      web_l3_storyboard: false,
      force_memory_saving_mode: true,
    };
    (edgeWin['ytcfg'] as { set: (arg1: unknown, arg2?: unknown) => void }).set(directFlags);
    assert.equal(directFlags.web_l3_storyboard, true);
    assert.equal(directFlags.force_memory_saving_mode, true);

    const keyValFlags = { web_l3_storyboard: false };
    (edgeWin['ytcfg'] as { set: (arg1: unknown, arg2?: unknown) => void }).set('EXPERIMENT_FLAGS', keyValFlags);
    assert.equal(keyValFlags.web_l3_storyboard, true);
    (edgeWin['ytcfg'] as { set: (arg1: unknown, arg2?: unknown) => void }).set('EXPERIMENT_FLAGS', null);

    delete globals['window'];
    assert.doesNotThrow(() => installHdStoryboard());
  });

  test('never throws into host assignments when config objects are frozen or getters throw', () => {
    const win: Record<string, unknown> = {};
    installHdStoryboard(win);

    // Frozen EXPERIMENT_FLAGS: the ytcfg assignment itself still succeeds;
    // only the flag patch is skipped.
    const frozenFlags = Object.freeze({ web_l3_storyboard: false });
    assert.doesNotThrow(() => {
      win['ytcfg'] = { data_: { EXPERIMENT_FLAGS: frozenFlags }, set: () => {} };
    });
    assert.equal(frozenFlags.web_l3_storyboard, false);
    assert.ok(win['ytcfg'] !== undefined);

    // Throwing data_ getter: assignment still succeeds.
    const throwingYtcfg: Record<string, unknown> = {};
    Object.defineProperty(throwingYtcfg, 'data_', {
      configurable: true,
      get() {
        throw new Error('not ready');
      },
    });
    throwingYtcfg['set'] = () => {};
    assert.doesNotThrow(() => {
      win['ytcfg'] = throwingYtcfg;
    });
    assert.strictEqual(win['ytcfg'], throwingYtcfg);

    // Frozen set() argument: the original set still runs with the caller's values.
    const received: unknown[] = [];
    const frozenArg = Object.freeze({ EXPERIMENT_FLAGS: Object.freeze({ web_l3_storyboard: false }) });
    win['ytcfg'] = {
      data_: {},
      set(arg: unknown) {
        received.push(arg);
      },
    };
    assert.doesNotThrow(() => (win['ytcfg'] as { set: (a: unknown) => void }).set(frozenArg));
    assert.deepEqual(received, [frozenArg]);

    // Frozen tectonic switches: the assignment completes, the switch is untouched.
    const tectonic: Record<string, unknown> = {};
    assert.doesNotThrow(() => {
      win['tectonicConfig'] = tectonic;
    });
    const frozenSwitches = Object.freeze({ enableHdStoryboardThumbnails: false });
    assert.doesNotThrow(() => {
      tectonic['featureSwitches'] = frozenSwitches;
    });
    assert.equal(frozenSwitches.enableHdStoryboardThumbnails, false);
    assert.strictEqual(tectonic['featureSwitches'], frozenSwitches);

    // Already-present frozen ytcfg at install time: the initial onAssign
    // failure (cannot replace `set` on a frozen object) is swallowed too.
    const win2: Record<string, unknown> = {
      ytcfg: Object.freeze({ data_: {}, set: () => {} }),
    };
    assert.doesNotThrow(() => installHdStoryboard(win2));
  });
});
