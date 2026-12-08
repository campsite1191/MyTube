import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createInstaller } from '../../mods/core/installer.ts';
import { NOOP } from '../../mods/core/lifecycle.ts';

describe('createInstaller', () => {
  test('runs setup once and returns NOOP while already installed', () => {
    let setups = 0;
    const install = createInstaller(() => {
      setups++;
      return () => {};
    });

    const uninstall = install();
    assert.equal(setups, 1);
    assert.notEqual(uninstall, NOOP);
    // A second install is refused with the shared no-op, not a second setup.
    assert.equal(install(), NOOP);
    assert.equal(setups, 1);
  });

  test('returns NOOP without running setup when the precondition says no', () => {
    let setups = 0;
    let allowed = false;
    const install = createInstaller(
      () => {
        setups++;
      },
      () => allowed
    );

    assert.equal(install(), NOOP);
    assert.equal(setups, 0);

    allowed = true;
    assert.notEqual(install(), NOOP);
    assert.equal(setups, 1);
  });

  test('runs the teardown at most once, however often uninstall is called', () => {
    let teardowns = 0;
    const uninstall = createInstaller(() => () => {
      teardowns++;
    })();

    uninstall();
    uninstall();
    uninstall();
    assert.equal(teardowns, 1);
  });

  test('clears the installed flag so a later install works again', () => {
    let setups = 0;
    const install = createInstaller(() => {
      setups++;
      return () => {};
    });

    install()();
    assert.notEqual(install(), NOOP);
    assert.equal(setups, 2);
  });

  test('supports a feature that only installs (no teardown) and clears its flag too', () => {
    let setups = 0;
    const install = createInstaller(() => {
      setups++;
    });

    install()();
    install()();
    assert.equal(setups, 2);
  });

  test('clears the installed flag even when the teardown throws', () => {
    let setups = 0;
    const install = createInstaller(() => {
      setups++;
      return () => {
        throw new Error('teardown boom');
      };
    });

    const uninstall = install();
    assert.throws(uninstall, /teardown boom/);
    // The failure must not strand the feature as un-installable.
    assert.notEqual(install(), NOOP);
    assert.equal(setups, 2);
  });

  test('clears the installed flag when setup throws, and rethrows', () => {
    let attempts = 0;
    const install = createInstaller(() => {
      attempts++;
      if (attempts === 1) throw new Error('setup boom');
      return () => {};
    });

    assert.throws(install, /setup boom/);
    assert.notEqual(install(), NOOP);
    assert.equal(attempts, 2);
  });

  test('runs the teardown in the order the feature registered it (LIFO stacks keep their own order)', () => {
    const order: string[] = [];
    const uninstall = createInstaller(() => {
      const stack = new DisposableStack();
      stack.defer(() => order.push('first'));
      stack.defer(() => order.push('second'));
      return () => stack.dispose();
    })();

    uninstall();
    // The installer must not reorder or wrap the feature's own teardown.
    assert.deepEqual(order, ['second', 'first']);
  });
});
