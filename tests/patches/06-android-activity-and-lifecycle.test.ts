import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getFileDiff,
  hasAddedLineContaining,
  hasContextLineContaining,
  hasRemovedLineContaining,
  loadPatch,
} from '../helpers/patch-parser.ts';

const PATCH_NAME = '06-android-activity-and-lifecycle.patch';

describe(PATCH_NAME, () => {
  test('owns solely CobaltActivity.java, BaseStarboardBridge.java, and h5vcc_system_impl_android.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/BaseStarboardBridge.java',
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java',
      'cobalt/browser/h5vcc_system/h5vcc_system_impl_android.cc',
    ]);
  });

  test('[CP-06-01] verifies APK SHA-256 signature in onCreate strictly before super.onCreate and fails closed when unconfigured', () => {
    const activity = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java'
    );
    assert.equal(
      hasAddedLineContaining(
        activity,
        'private static final String EXPECTED_SIGNING_SHA256 = "__BUILD_TIME_SHA256__";'
      ),
      true
    );
    assert.equal(hasAddedLineContaining(activity, 'PackageManager.GET_SIGNING_CERTIFICATES'), true);
    // Fail closed when the build never substituted the expected SHA-256: an
    // unconfigured check must refuse to run, not silently pass.
    assert.equal(
      hasAddedLineContaining(activity, 'Log.e(TAG, "Signing SHA-256 not configured; APK integrity check failed.");'),
      true
    );
    assert.equal(hasAddedLineContaining(activity, 'skipping APK integrity check.'), false);

    const onCreateHunk = activity.hunks.find((h) =>
      h.rawLines.some((line) => line.includes('protected void onCreate(Bundle savedInstanceState)'))
    );
    assert.ok(onCreateHunk, 'Expected hunk containing onCreate(Bundle savedInstanceState)');
    const verifyIdx = onCreateHunk.rawLines.findIndex((line) => line.includes('if (!verifyApkSignature())'));
    const superIdx = onCreateHunk.rawLines.findIndex((line) => line.includes('super.onCreate(savedInstanceState);'));
    assert.ok(verifyIdx !== -1 && superIdx !== -1 && verifyIdx < superIdx);
  });

  test('[CP-06-02] enforces HTTPS YouTube host/port allowlist and dispatches the deep link exactly once', () => {
    const activity = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java'
    );
    // BaseCobaltActivity.onNewIntent() already dispatches; a super call here would dispatch twice.
    assert.equal(hasAddedLineContaining(activity, 'super.onNewIntent(intent);'), false);
    assert.equal(hasAddedLineContaining(activity, 'bridge.handleDeepLink(deepLink);'), true);
    assert.equal(hasAddedLineContaining(activity, '!"https".equalsIgnoreCase(scheme)'), true);
    assert.equal(hasAddedLineContaining(activity, '(port != -1 && port != 443)'), true);
    for (const host of ['"youtube.com"', '"www.youtube.com"', '"m.youtube.com"', '"youtu.be"']) {
      assert.equal(hasAddedLineContaining(activity, host), true, `Missing allowlisted deep-link host: ${host}`);
    }
  });

  test('[CP-06-03] bypasses IME for hardware volume up, volume down, and mute keys in onKeyDown and onKeyUp', () => {
    const activity = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java'
    );
    const volumeUpMatches = activity.added.filter((line) => line.includes('KeyEvent.KEYCODE_VOLUME_UP'));
    const volumeDownMatches = activity.added.filter((line) => line.includes('KeyEvent.KEYCODE_VOLUME_DOWN'));
    const volumeMuteMatches = activity.added.filter((line) => line.includes('KeyEvent.KEYCODE_VOLUME_MUTE'));
    assert.equal(volumeUpMatches.length, 2, 'Expected KEYCODE_VOLUME_UP in both onKeyDown and onKeyUp');
    assert.equal(volumeDownMatches.length, 2, 'Expected KEYCODE_VOLUME_DOWN in both onKeyDown and onKeyUp');
    assert.equal(volumeMuteMatches.length, 2, 'Expected KEYCODE_VOLUME_MUTE in both onKeyDown and onKeyUp');
  });

  test('[CP-06-04] switches exit strategy from kMinimize/RequestSuspend to kClose/RequestStop with full teardown', () => {
    const patch = loadPatch(PATCH_NAME);
    const systemImpl = getFileDiff(patch, 'cobalt/browser/h5vcc_system/h5vcc_system_impl_android.cc');
    assert.equal(hasRemovedLineContaining(systemImpl, 'UserOnExitStrategy::kMinimize'), true);
    assert.equal(hasAddedLineContaining(systemImpl, 'UserOnExitStrategy::kClose'), true);
    assert.equal(hasRemovedLineContaining(systemImpl, 'starboard_bridge->RequestSuspend(env);'), true);
    assert.equal(hasAddedLineContaining(systemImpl, 'starboard_bridge->RequestStop(env, 0);'), true);

    const bridge = getFileDiff(patch, 'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/BaseStarboardBridge.java');
    assert.equal(hasAddedLineContaining(bridge, 'requestStop(0);'), true);
    assert.equal(hasAddedLineContaining(bridge, 'System.exit(0);'), true);
  });

  test('[CP-06-05] allows DevTools origins for qa and every other non-release build', () => {
    const activity = getFileDiff(
      loadPatch(PATCH_NAME),
      'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java'
    );
    // qa is is_official_build=true, so isDevelopmentBuild() is false even
    // though qa is not a release build. Gate on isReleaseBuild() instead; gold
    // is the only build that must not expose a DevTools origin allowance.
    assert.equal(hasRemovedLineContaining(activity, 'if (isDevelopmentBuild())'), true);
    assert.equal(hasAddedLineContaining(activity, 'if (!isReleaseBuild())'), true);
    assert.equal(
      hasContextLineContaining(activity, '--remote-allow-origins=https://chrome-devtools-frontend.appspot.com'),
      true
    );
  });
});
