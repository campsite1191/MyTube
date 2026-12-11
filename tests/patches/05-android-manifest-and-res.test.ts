import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getFileDiff, hasAddedLineContaining, hasRemovedLineContaining, loadPatch } from '../helpers/patch-parser.ts';

const PATCH_NAME = '05-android-manifest-and-res.patch';

describe(PATCH_NAME, () => {
  test('owns solely colors.xml and AndroidManifest.xml.jinja2', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/shell/android/java/res/values/colors.xml',
      'cobalt/shell/android/shell_apk/AndroidManifest.xml.jinja2',
    ]);
  });

  test('[CP-05-01] replaces cobalt_blue startup background with #0f0f0f cobalt_gray', () => {
    const colors = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/android/java/res/values/colors.xml');
    assert.equal(hasRemovedLineContaining(colors, '<color name="cobalt_blue">#ff16396b</color>'), true);
    assert.equal(hasAddedLineContaining(colors, '<color name="cobalt_gray">#0f0f0f</color>'), true);
  });

  test('[CP-05-02] hardens Jinja defaults, disables backup/cleartext/extractNativeLibs, and sets YouTube label', () => {
    const manifest = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/android/shell_apk/AndroidManifest.xml.jinja2');
    assert.equal(
      hasAddedLineContaining(manifest, '{% set enable_ad_id_permission = enable_ad_id_permission | default(False) %}'),
      true
    );
    assert.equal(hasAddedLineContaining(manifest, "{% set debuggable = debuggable | default('false') %}"), true);
    assert.equal(hasAddedLineContaining(manifest, 'android:allowBackup="false"'), true);
    assert.equal(hasAddedLineContaining(manifest, 'android:extractNativeLibs="false"'), true);
    assert.equal(hasAddedLineContaining(manifest, 'android:usesCleartextTraffic="false"'), true);
    // The GMS ads library re-adds AD_ID at merge time; remove it explicitly.
    assert.equal(
      hasAddedLineContaining(
        manifest,
        '<uses-permission android:name="com.google.android.gms.permission.AD_ID" tools:node="remove" />'
      ),
      true
    );
    assert.equal(
      hasAddedLineContaining(manifest, 'android:label="{% block application_label %}MyTube{% endblock %}">'),
      true
    );
  });

  test('[CP-05-03] strips location, camera, external storage, accounts, and duplicate network permissions', () => {
    const manifest = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/android/shell_apk/AndroidManifest.xml.jinja2');
    for (const perm of [
      'android.permission.ACCESS_COARSE_LOCATION',
      'android.permission.CAMERA',
      'android.permission.VIBRATE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.GET_ACCOUNTS',
    ]) {
      assert.equal(hasRemovedLineContaining(manifest, perm), true, `Expected removed permission: ${perm}`);
    }
  });

  test('[CP-05-04] disables splash/Perfetto metadata, drops http scheme, and unexports test service', () => {
    const manifest = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/android/shell_apk/AndroidManifest.xml.jinja2');
    assert.equal(
      hasAddedLineContaining(manifest, '<meta-data android:name="cobalt.ENABLE_SPLASH_SCREEN" android:value="false"/>'),
      true
    );
    assert.equal(hasRemovedLineContaining(manifest, 'EnablePerfettoSystemTracing'), true);
    assert.equal(hasRemovedLineContaining(manifest, '<data android:scheme="http"/>'), true);
    assert.equal(hasAddedLineContaining(manifest, 'android:exported="false" />'), true);
  });
});
