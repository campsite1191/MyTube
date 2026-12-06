#!/usr/bin/env python3
"""Tier 2 Cobalt patch verifier against upstream youtube/cobalt (27.lts.stable, HEAD resolved at run time).

Enforces:
- CP-INV-01: Clean sequential git apply with strict zero hunk offset (--unidiff-zero)
- CP-INV-02: Strict single-owner file disjointness across 01–08 (27 unique files)
- Post-patch semantic invariants across all 8 domains (CP-01..CP-08) and exclusions (rationale in the private MySpecs repo)
"""

from __future__ import annotations

import argparse
import glob
import os
import subprocess
import sys
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
from jinja2 import Environment

EXPECTED_PATCHES = [
    "01-build-and-packaging.patch",
    "02-privacy-and-telemetry.patch",
    "03-browser-features.patch",
    "04-userscript-and-csp.patch",
    "05-android-manifest-and-res.patch",
    "06-android-activity-and-lifecycle.patch",
    "07-runtime-flags-and-cache.patch",
    "08-starboard-and-media.patch",
]


def read_text(tmpdir: str, rel_path: str) -> str:
    with open(os.path.join(tmpdir, rel_path), "r", encoding="utf-8") as f:
        return f.read()


def verify_patches(cobalt_ref: str) -> None:
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    patches = sorted(glob.glob(os.path.join(root_dir, "patches", "*.patch")))
    patch_names = [os.path.basename(p) for p in patches]
    assert patch_names == EXPECTED_PATCHES, (
        f"Expected patches {EXPECTED_PATCHES}, found {patch_names}"
    )

    owner_by_target: dict[str, str] = {}
    for patch_path in patches:
        pname = os.path.basename(patch_path)
        with open(patch_path, "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("+++ b/"):
                    rel = line[6:].strip()
                    assert rel not in owner_by_target, (
                        f"CP-INV-02 violation: {rel} touched by both "
                        f"{owner_by_target[rel]} and {pname}"
                    )
                    owner_by_target[rel] = pname

    assert len(owner_by_target) == 27, (
        f"Expected 27 disjoint target files, found {len(owner_by_target)}"
    )
    assert (
        "starboard/shared/starboard/player/decoded_audio_internal.cc"
        not in owner_by_target
    ), "SIMD must stay behind the experiment key; do not patch the compile-time default"

    base_url = f"https://raw.githubusercontent.com/youtube/cobalt/{cobalt_ref}/"
    with tempfile.TemporaryDirectory() as tmpdir:
        subprocess.run(["git", "init", "-q"], cwd=tmpdir, check=True)
        simd_source_path = (
            "starboard/shared/starboard/player/decoded_audio_internal.cc"
        )
        download_targets = set(owner_by_target) | {simd_source_path}
        for rel in sorted(download_targets):
            dest = os.path.join(tmpdir, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with urllib.request.urlopen(base_url + rel, timeout=30) as resp:
                data = resp.read()
            with open(dest, "wb") as out:
                out.write(data)

        for patch_path in patches:
            pname = os.path.basename(patch_path)
            proc = subprocess.run(
                ["git", "apply", "--unidiff-zero", "--verbose", patch_path],
                cwd=tmpdir,
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                sys.stderr.write(f"FAIL (CP-INV-01): {pname}\n{proc.stderr}\n")
                raise SystemExit(1)
            for err_line in proc.stderr.splitlines():
                if "offset" in err_line.lower() or "fuzz" in err_line.lower():
                    sys.stderr.write(
                        f"FAIL (CP-INV-01 non-zero hunk offset/fuzz): {pname}: {err_line}\n"
                    )
                    raise SystemExit(1)
            print(f"OK (zero-offset): {pname}")

        # Domain 01: Build & packaging
        build_gn = read_text(tmpdir, "cobalt/android/BUILD.gn")
        assert '"manifest_package=com.cobalt.mytube"' in build_gn
        assert "if (cobalt_is_release_build && !is_androidtv)" not in build_gn
        assert '"fonts/fonts.xml"' in build_gn
        assert '"apk/app/src/app/assets/userscript.js"' in build_gn
        assert 'aapt_locale_allowlist = [ "en-US" ]' in build_gn
        assert "keystore_path =" not in build_gn
        assert "if (android_ndk_api_level >= 26) {" in build_gn
        assert 'libs = [ "aaudio" ]' in build_gn

        args_gn = read_text(tmpdir, "cobalt/build/configs/android-arm/args.gn")
        assert "arm_version = 8" in args_gn
        assert 'arm_tune = "cortex-a73"' in args_gn
        assert "use_thin_lto = false" in args_gn
        assert "default_min_sdk_version = 31" in args_gn
        assert "android_ndk_api_level = 29" in args_gn
        assert "hisense" not in args_gn.lower()
        assert "tv cpu" not in args_gn.lower()

        common_gn = read_text(tmpdir, "cobalt/build/configs/common.gn")
        assert "enable_hevc_parser_and_hw_decoder = true" in common_gn
        assert "enable_platform_dolby_vision = true" in common_gn
        assert "enable_platform_dolby_vision = false" not in common_gn
        assert "enable_vectorized_html_scanning = true" in common_gn
        assert "enable_printing = false" in common_gn

        # Domain 02: Privacy & telemetry
        ad_id_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/coat/AdvertisingId.java"
        )
        assert "AdvertisingIdClient" not in ad_id_src
        assert "return true;" in ad_id_src

        delegate_src = read_text(tmpdir, "cobalt/app/cobalt_main_delegate.cc")
        assert "const bool initialize_crashpad = true;" not in delegate_src
        assert "const bool initialize_crashpad = false;" in delegate_src
        assert "crash_reporter::SetUploadConsent(false);" in delegate_src

        main_parts_src = read_text(tmpdir, "cobalt/browser/cobalt_browser_main_parts.cc")
        assert "->UpdateUploadPermissions(false);" in main_parts_src
        assert "->UpdateUploadPermissions(true);" not in main_parts_src

        provider_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_enabled_state_provider.cc"
        )
        assert "return false;" in provider_src

        metrics_client_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_metrics_service_client.cc"
        )
        assert "https://youtube.com/tv/uma" not in metrics_client_src

        # Domain 03: Browser features
        features_src = read_text(tmpdir, "cobalt/browser/features.cc")
        for enabled_feat in [
            'BASE_FEATURE(kDisableSplashScreen,\n             "DisableSplashScreen",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kEnableCobaltMemoryPressureEvaluator,\n             "EnableCobaltMemoryPressureEvaluator",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltSkipTrustedHeaderClient,\n             "CobaltSkipTrustedHeaderClient",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltFreezeOnBackground,\n             "CobaltFreezeOnBackground",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltStartupPreconnect,\n             "CobaltStartupPreconnect",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltFlushHttpServerPropertiesOnPause,\n             "CobaltFlushHttpServerPropertiesOnPause",\n             base::FEATURE_DISABLED_BY_DEFAULT);',
        ]:
            assert enabled_feat in features_src, f"Missing expected feature state:\n{enabled_feat}"

        # Domain 04: Userscript & CSP
        shell_src = read_text(tmpdir, "cobalt/shell/browser/shell.cc")
        assert "base::NoDestructor<std::u16string> kCachedUserScript" in shell_src
        assert 'OpenApkAsset("assets/userscript.js"' in shell_src

        csp_src = read_text(
            tmpdir, "third_party/blink/renderer/core/frame/csp/content_security_policy.cc"
        )
        assert 'host == "sponsor.ajay.app"' in csp_src
        assert 'host == "returnyoutubedislikeapi.com"' in csp_src
        assert 'host == "dearrow-thumb.ajay.app"' in csp_src

        # Domain 05: Manifest & colors
        colors_src = read_text(tmpdir, "cobalt/shell/android/java/res/values/colors.xml")
        assert "#0f0f0f" in colors_src

        manifest_tmpl_src = read_text(
            tmpdir, "cobalt/shell/android/shell_apk/AndroidManifest.xml.jinja2"
        )
        rendered = (
            Environment()
            .from_string(manifest_tmpl_src)
            .render(manifest_package="com.cobalt.mytube", build_type="gold")
            .lstrip()
        )
        root = ET.fromstring(rendered)
        ns = {"android": "http://schemas.android.com/apk/res/android"}
        app = root.find("application")
        assert app is not None
        assert app.attrib.get(f"{{{ns['android']}}}allowBackup") == "false"
        assert app.attrib.get(f"{{{ns['android']}}}debuggable") == "false"
        assert app.attrib.get(f"{{{ns['android']}}}extractNativeLibs") == "false"
        assert app.attrib.get(f"{{{ns['android']}}}usesCleartextTraffic") == "false"

        perms = {
            el.attrib.get(f"{{{ns['android']}}}name")
            for el in root.findall("uses-permission")
        }
        banned_perms = {
            "android.permission.CAMERA",
            "android.permission.ACCESS_COARSE_LOCATION",
            "android.permission.GET_ACCOUNTS",
            "android.permission.WRITE_EXTERNAL_STORAGE",
            "com.google.android.gms.permission.AD_ID",
        }
        assert not (perms & banned_perms), f"Banned permissions present: {perms & banned_perms}"
        schemes = {
            el.attrib.get(f"{{{ns['android']}}}scheme")
            for el in root.findall(".//intent-filter/data")
        }
        assert "http" not in schemes, f"Unexpected http scheme in deep-link filter: {schemes}"
        meta = {
            el.attrib.get(f"{{{ns['android']}}}name"): el.attrib.get(
                f"{{{ns['android']}}}value"
            )
            for el in app.findall(".//meta-data")
        }
        assert meta.get("cobalt.ENABLE_SPLASH_SCREEN") == "false"
        assert "cobalt.ENABLE_FEATURES" not in meta
        helper_services = [
            el
            for el in app.findall("service")
            if el.attrib.get(f"{{{ns['android']}}}name")
            == "org.chromium.content_shell_apk.ChildProcessLauncherTestHelperService"
        ]
        assert (
            helper_services
            and helper_services[0].attrib.get(f"{{{ns['android']}}}exported") == "false"
        )

        # Domain 06: Activity & lifecycle
        activity_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java"
        )
        on_create_slice = activity_src[
            activity_src.index("protected void onCreate(Bundle savedInstanceState)") :
        ]
        assert on_create_slice.index("verifyApkSignature()") < on_create_slice.index(
            "super.onCreate(savedInstanceState)"
        )
        assert "super.onNewIntent(intent);" in activity_src
        assert "KeyEvent.KEYCODE_VOLUME_MUTE" in activity_src

        exit_src = read_text(
            tmpdir, "cobalt/browser/h5vcc_system/h5vcc_system_impl_android.cc"
        )
        assert "UserOnExitStrategy::kClose" in exit_src
        assert "starboard_bridge->RequestStop(env, 0);" in exit_src

        # Domain 07: Runtime flags & cache (+ exclusions)
        flag_map_src = read_text(tmpdir, "cobalt/android/androidtv_flag_map.cc")
        assert "::switches::kDisableQuic" not in flag_map_src
        assert 'constexpr char kDefaultForceGpuMemAvailableMb[] = "64";' in flag_map_src
        assert 'constexpr char kDefaultMaxOldSpaceSizeMb[] = "512";' in flag_map_src
        assert "kDefaultImageDecodeCacheLimitMbs" not in flag_map_src
        assert "append_numeric_switch(flags::kLimitImageDecodeCacheSizeMb," in flag_map_src
        assert "flags::kCobaltBypassResourceLoadScheduler" in flag_map_src
        assert "flags::kCobaltBypassHtmlPreloadScanner" in flag_map_src

        # Removed Dec 6, 2026: MinorMS, bytecode flushing, area-based video
        # budget, and moderate memory pressure stay behind their upstream
        # experiment gates.
        assert (
            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {\n"
            "    js_flags.push_back(v8_switches::kMinorMs);"
        ) in flag_map_src
        assert (
            "  js_flags.push_back(v8_switches::kMinorMs);\n"
            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {"
        ) not in flag_map_src
        assert (
            "  } else {\n"
            "    js_flags.push_back(v8_switches::kFlushBytecode);\n"
            "  }"
        ) not in flag_map_src
        assert (
            "  enable_feature_if_set(flags::kAreaBasedVideoBufferBudget,\n"
            "                        kAreaBasedVideoBufferBudgetFeature);"
        ) in flag_map_src
        assert (
            "  enable_features.emplace_back(kAreaBasedVideoBufferBudgetFeature);"
            not in flag_map_src
        )
        assert (
            "  append_switch_if_set(\n"
            "      flags::kAllowCriticalMemoryPressureHandlingInForeground,\n"
            "      switches::kAllowCriticalMemoryPressureHandlingInForeground);"
        ) in flag_map_src
        assert (
            "  AppendSwitchIfAbsent(\n"
            "      cmd_line, switches::kAllowCriticalMemoryPressureHandlingInForeground);"
            not in flag_map_src
        )
        assert (
            "  enable_feature_if_set(\n"
            "      flags::kEnableModerateMemoryPressure,\n"
            "      base::features::kCobaltEnableModerateMemoryPressure.name);"
        ) in flag_map_src
        assert (
            "  enable_features.emplace_back(\n"
            "      base::features::kCobaltEnableModerateMemoryPressure.name);"
            not in flag_map_src
        )

        java_switches_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java"
        )
        assert "ENABLE_LOW_END_DEVICE_MODE" not in java_switches_src

        switch_defaults_src = read_text(
            tmpdir, "cobalt/app/cobalt_switch_defaults_android.cc"
        )
        assert '"--no-decommit-pooled-pages"' in switch_defaults_src
        assert "--no-concurrent-marking" not in switch_defaults_src
        assert "PreciseMemoryInfo" not in switch_defaults_src
        assert '{switches::kMaxHttpCacheSize, "67108864"}' in switch_defaults_src
        assert "features::kSmallerInterestArea.name" in switch_defaults_src

        # Domain 08: Starboard & media (+ exclusions)
        # AAudio pull sink is the default NDK audio mode (MySpecs D1, decided Dec 3, 2026).
        factory_src = read_text(tmpdir, "starboard/android/shared/player_components_factory.cc")
        assert ".value_or(static_cast<int>(NdkAudioMode::kPullSink)));" in factory_src
        assert ".value_or(static_cast<int>(NdkAudioMode::kDisabled)));" not in factory_src

        feature_cfg_src = read_text(tmpdir, "starboard/extension/feature_config.h")
        assert 'STARBOARD_FEATURE(kAreaBasedVideoBufferBudget,\n                  "AreaBasedVideoBufferBudget",\n                  false)' in feature_cfg_src
        assert 'STARBOARD_FEATURE(kEnableAv1StartupOptimization,\n                  "EnableAv1StartupOptimization",\n                  true)' in feature_cfg_src
        assert 'STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", true)' in feature_cfg_src
        assert 'STARBOARD_FEATURE(kForceFlushDecoderDuringReset,\n                  "ForceFlushDecoderDuringReset",\n                  false)' in feature_cfg_src
        assert 'STARBOARD_FEATURE(kReleaseVideoFramesAfterAudioStarts,\n                  "ReleaseVideoFramesAfterAudioStarts",\n                  false)' in feature_cfg_src

        exp_features_src = read_text(
            tmpdir, "starboard/shared/starboard/experimental_features.h"
        )
        assert 'kMediaEnableAv1StartupOptimization("Media.EnableAv1StartupOptimization",\n                                       true);' in exp_features_src
        assert '"Media.EnableSimdBasedAudioFormatSwitching", true);' in exp_features_src
        simd_src = read_text(tmpdir, simd_source_path)
        assert (
            "constexpr bool kIsSimdBasedAudioFormatSwitchingDefaultEnabled = false;"
            in simd_src
        ), "SIMD compile-time fallback must stay false so the experiment key can disable it"
        assert '"Media.SkipAudioResamplingOnUnchangedSampleRate",\n        true);' in exp_features_src
        assert 'kMediaNdkVideo("Media.NdkVideo",\n                                                            true);' in exp_features_src
        assert '"Media.EnableTrivialOptimizations", true);' in exp_features_src
        assert 'kMediaEnableCodecThreadImprovements("Media.EnableCodecThreadImprovements",\n                                        true);' in exp_features_src
        assert '"Media.SkipFlushOnDecoderTeardown", true);' in exp_features_src
        assert 'kMediaEnableFlushDuringSeek(\n    "Media.EnableFlushDuringSeek");' in exp_features_src

        print(f"All 8 patches (27 files) passed zero-offset apply & semantic invariants against {cobalt_ref}.")


def resolve_upstream_ref() -> str:
    """Resolve the current upstream branch HEAD. Deliberately unpinned: scheduled
    runs pick up new upstream changes, and drift surfaces as a CI failure to fix."""
    proc = subprocess.run(
        ["git", "ls-remote", "https://github.com/youtube/cobalt.git", "refs/heads/27.lts.stable"],
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    parts = proc.stdout.split()
    if not parts or len(parts[0]) != 40:
        raise SystemExit("Failed to resolve youtube/cobalt 27.lts.stable HEAD")
    return parts[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cobalt-ref",
        default=None,
        help="Upstream youtube/cobalt branch or commit SHA (default: resolve the current 27.lts.stable HEAD — nothing is pinned; upstream drift fails CI and gets fixed)",
    )
    args = parser.parse_args()
    verify_patches(args.cobalt_ref or resolve_upstream_ref())


if __name__ == "__main__":
    main()
