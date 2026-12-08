import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CUSTOM_ACTION_NAMES, customActionCommand, isCustomActionName } from '../../mods/core/custom-actions.ts';

describe('custom action protocol', () => {
  test('names every action exactly once', () => {
    assert.equal(new Set(CUSTOM_ACTION_NAMES).size, CUSTOM_ACTION_NAMES.length);
    assert.ok(CUSTOM_ACTION_NAMES.length > 0);
  });

  test('isCustomActionName accepts our names and rejects everything else', () => {
    for (const name of CUSTOM_ACTION_NAMES) {
      assert.equal(isCustomActionName(name), true, `${name} must be recognised`);
    }

    // YouTube's own actions are forwarded, not ours: they must not match.
    for (const foreign of ['ACTION_ADD_VIDEO', 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', 'SKIP_NEXT', 'skip', '']) {
      assert.equal(isCustomActionName(foreign), false, `${foreign} must not match`);
    }

    for (const nonString of [undefined, null, 42, {}, []]) {
      assert.equal(isCustomActionName(nonString), false);
    }
  });

  test('customActionCommand omits parameters when there are none', () => {
    assert.deepEqual(customActionCommand('TT_SPEED_SETTINGS_SHOW'), {
      customAction: { action: 'TT_SPEED_SETTINGS_SHOW' },
    });
    assert.equal('parameters' in customActionCommand('TT_SPEED_SETTINGS_SHOW').customAction, false);
  });

  test('customActionCommand carries the payload it was given', () => {
    assert.deepEqual(customActionCommand('SKIP', { time: 42 }), {
      customAction: { action: 'SKIP', parameters: { time: 42 } },
    });
    // A falsy-but-present payload is still passed through.
    assert.deepEqual(customActionCommand('SHOW_TOAST', 0), {
      customAction: { action: 'SHOW_TOAST', parameters: 0 },
    });
    assert.deepEqual(customActionCommand('SHOW_TOAST', ''), {
      customAction: { action: 'SHOW_TOAST', parameters: '' },
    });
  });

  test('customActionCommand output is recognised by the guard', () => {
    for (const name of CUSTOM_ACTION_NAMES) {
      assert.equal(isCustomActionName(customActionCommand(name).customAction.action), true);
    }
  });
});
