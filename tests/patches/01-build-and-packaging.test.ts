import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getFileDiff,
  hasAddedLineContaining,
  hasContextLineContaining,
  hasRemovedLineContaining,
  loadPatch,
} from '../helpers/patch-parser.ts';

const PATCH_NAME = '01-build-and-packaging.patch';

describe(PATCH_NAME, () => {
  test('owns exactly the 6 build and packaging GN files', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/android/BUILD.gn',
      'cobalt/build/configs/android-arm/args.gn',
      'cobalt/build/configs/android-arm64/args.gn',
      'cobalt/build/configs/common.gn',
      'cobalt/shell/android/BUILD.gn',
      'net/BUILD.gn',
    ]);
  });

  test('[CP-01-01] sets manifest_package=com.cobalt.mytube and forces debuggable=false on all release builds', () => {
    const buildGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/BUILD.gn');
    assert.equal(hasRemovedLineContaining(buildGn, '"manifest_package=dev.cobalt.coat"'), true);
    assert.equal(hasAddedLineContaining(buildGn, '"manifest_package=com.cobalt.mytube"'), true);
    assert.equal(hasRemovedLineContaining(buildGn, 'if (cobalt_is_release_build && !is_androidtv) {'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'if (cobalt_is_release_build) {'), true);
  });

  test('[CP-01-02] restricts aapt locales to en-US and sets version_code and version_name without redundant keystore overrides', () => {
    const buildGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/BUILD.gn');
    assert.equal(hasAddedLineContaining(buildGn, 'aapt_locale_allowlist = [ "en-US" ]'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'version_code = "1"'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'version_name = "1.0.0"'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'keystore_path'), false);
    assert.equal(hasAddedLineContaining(buildGn, 'keystore_name'), false);
    assert.equal(hasAddedLineContaining(buildGn, 'keystore_password'), false);
  });

  test('[CP-01-03] bundles uncompressed assets/userscript.js alongside fonts/fonts.xml in coat_assets', () => {
    const buildGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/BUILD.gn');
    assert.equal(hasAddedLineContaining(buildGn, '"$root_out_dir/fonts/fonts.xml"'), true);
    assert.equal(hasAddedLineContaining(buildGn, '"apk/app/src/app/assets/userscript.js"'), true);
    assert.equal(hasAddedLineContaining(buildGn, '"fonts/fonts.xml"'), true);
    assert.equal(hasAddedLineContaining(buildGn, '"userscript.js"'), true);
    assert.equal(hasContextLineContaining(buildGn, 'disable_compression = true'), true);
  });

  test('[CP-01-04] tunes android-arm for ARMv8 Cortex-A73 and enables ThinLTO for C++ only', () => {
    const argsGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/android-arm/args.gn');
    assert.equal(hasAddedLineContaining(argsGn, 'arm_version = 8'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'arm_tune = "cortex-a73"'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'use_thin_lto = true'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'toolchain_supports_rust_thin_lto = false'), true);
    assert.equal(
      argsGn.added.some((line) => /\btv\b/i.test(line)),
      false,
      'args.gn comments must not include TV form-factor labels'
    );
  });

  test('[CP-01-05] targets Android 12 (SDK 31) while keeping NDK C/C++ sysroot at API 29', () => {
    const argsGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/android-arm/args.gn');
    assert.equal(hasAddedLineContaining(argsGn, 'default_min_sdk_version = 31'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'default_target_sdk_version = "31"'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'android_ndk_api_level = 29'), true);
    assert.equal(hasAddedLineContaining(argsGn, 'enable_multi_packets_per_call_quic_optimizations = false'), true);
  });

  test('[CP-01-05b] mirrors the SDK 31 / sysroot 29 floor for android-arm64 (emulator + 64-bit TVs)', () => {
    const args64 = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/android-arm64/args.gn');
    assert.equal(hasAddedLineContaining(args64, 'default_min_sdk_version = 31'), true);
    assert.equal(hasAddedLineContaining(args64, 'default_target_sdk_version = "31"'), true);
    assert.equal(hasAddedLineContaining(args64, 'android_ndk_api_level = 29'), true);
    assert.equal(hasAddedLineContaining(args64, 'enable_multi_packets_per_call_quic_optimizations = false'), true);
    assert.equal(
      args64.added.some((line) => /\btv\b/i.test(line)),
      false,
      'args.gn comments must not include TV form-factor labels'
    );
  });

  test('[CP-01-06] enables HEVC, NEON vectorized HTML scanning, and disables printing in common.gn', () => {
    const commonGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/common.gn');
    assert.equal(hasRemovedLineContaining(commonGn, 'enable_hevc_parser_and_hw_decoder = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_hevc_parser_and_hw_decoder = true'), true);
    assert.equal(hasRemovedLineContaining(commonGn, 'enable_vectorized_html_scanning = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_vectorized_html_scanning = true'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_printing = false'), true);
  });

  test('[CP-01-07] registers full mdpi–xxxhdpi app_banner.png and ic_app.png densities', () => {
    const shellGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/android/BUILD.gn');
    for (const asset of [
      '"java/res/drawable-hdpi/app_banner.png"',
      '"java/res/drawable-mdpi/app_banner.png"',
      '"java/res/drawable-xxhdpi/app_banner.png"',
      '"java/res/drawable-xxxhdpi/app_banner.png"',
      '"java/res/mipmap-xxxhdpi/ic_app.png"',
    ]) {
      assert.equal(hasAddedLineContaining(shellGn, asset), true, `Missing resource registration: ${asset}`);
    }
  });

  test('[CP-01-11] drops the Crashpad handler .so and its packaging entry from the APK', () => {
    const buildGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/BUILD.gn');
    // Crashpad is never initialized (patch 02), so the handler was a packaged
    // executable nothing launches, and the unreferenced crash Java classes
    // stay unpackaged too.
    assert.equal(
      hasRemovedLineContaining(buildGn, 'loadable_modules = [ "$root_out_dir/libchrome_crashpad_handler.so" ]'),
      true
    );
    assert.equal(
      hasRemovedLineContaining(buildGn, '"//components/crash/core/app:chrome_crashpad_handler_named_as_so"'),
      true
    );
    assert.equal(hasRemovedLineContaining(buildGn, '"//components/crash/android:java"'), true);
    assert.equal(
      hasRemovedLineContaining(buildGn, '"//third_party/android_deps:google_play_services_ads_identifier_java"'),
      true
    );
    // Bundled roots are staged into the APK like the modular template does;
    // the monolithic target previously shipped none.
    assert.equal(hasAddedLineContaining(buildGn, 'copy("copy_cobalt_ssl_certificates")'), true);
    assert.equal(hasAddedLineContaining(buildGn, '"ssl/certs/$_cert_file"'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'loadable_modules'), false);
  });

  test('[CP-01-10] enables BackupRefPtr and keeps the HSTS preload list in common.gn', () => {
    const commonGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/common.gn');
    assert.equal(hasRemovedLineContaining(commonGn, 'enable_backup_ref_ptr_support = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_backup_ref_ptr_support = true'), true);
    // Support alone compiles the protection in but leaves
    // PartitionAllocBackupRefPtr defaulting to off, so both go on together.
    assert.equal(hasRemovedLineContaining(commonGn, 'enable_backup_ref_ptr_feature_flag = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_backup_ref_ptr_feature_flag = true'), true);
    assert.equal(hasRemovedLineContaining(commonGn, 'include_transport_security_state_preload_list = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'include_transport_security_state_preload_list = true'), true);
  });

  test('[CP-01-08] links libaaudio into libchrobalt when android_ndk_api_level >= 26', () => {
    const buildGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/android/BUILD.gn');
    assert.equal(hasContextLineContaining(buildGn, 'sources = [ "cobalt_library_loader.cc" ]'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'if (android_ndk_api_level >= 26) {'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'libs = [ "aaudio" ]'), true);
  });

  test('[CP-01-09] enables clear and encrypted platform Dolby Vision demuxing on top of HEVC', () => {
    const commonGn = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/build/configs/common.gn');
    assert.equal(hasRemovedLineContaining(commonGn, 'enable_platform_dolby_vision = false'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_platform_dolby_vision = true'), true);
    assert.equal(hasAddedLineContaining(commonGn, 'enable_platform_encrypted_dolby_vision = true'), true);
    // Dolby Vision profiles 4/5/7/8 decode over HEVC, so the parser must stay on.
    assert.equal(hasAddedLineContaining(commonGn, 'enable_hevc_parser_and_hw_decoder = true'), true);
  });

  test('[CP-01-10] disables the recvmmsg QUIC multi-packet path on Android', () => {
    // Cobalt enables recvmmsg()-based multi-packet QUIC reads for Android,
    // but recvmmsg() is denied (EACCES) to sideloaded apps on Android 12, so
    // every QUIC attempt dies in InternalReadMultiplePackets and Chromium
    // falls back to TCP. Keep Android on the classic recvmsg path.
    const netBuildGn = getFileDiff(loadPatch(PATCH_NAME), 'net/BUILD.gn');
    assert.equal(
      hasRemovedLineContaining(
        netBuildGn,
        'enable_multi_packets_per_call_quic_optimizations = is_cobalt && (is_starboard || is_android)'
      ),
      true
    );
    assert.equal(hasAddedLineContaining(netBuildGn, 'enable_multi_packets_per_call_quic_optimizations = false'), true);
  });
});
