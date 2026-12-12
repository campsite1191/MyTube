#!/usr/bin/env python3
"""Tier 2 Cobalt patch verifier against upstream youtube/cobalt (27.lts.stable, HEAD resolved at run time).

Enforces:
- CP-INV-01: Clean sequential git apply with strict zero hunk offset (--unidiff-zero)
- CP-INV-02: Strict single-owner file disjointness across 01–08 (34 unique files)
- Post-patch semantic invariants across all 8 domains (CP-01..CP-08) and exclusions (rationale in the private MySpecs repo)

Every check raises on failure through `require`, never a bare `assert`: these
checks validate files fetched from upstream, and `python -O` would silently
strip `assert` statements and turn the whole verifier into a no-op.
"""

from __future__ import annotations

import argparse
import glob
import os
import re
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


class PatchVerificationError(RuntimeError):
    """An upstream file no longer matches what a patch and its invariants expect."""


def require(condition: object, message: str) -> None:
    """Fail with `message` unless `condition` is truthy.

    Deliberately not an `assert`: `assert` disappears under `python -O`, which
    would let the verifier pass while checking nothing. Note the trade-off:
    `assert` evaluates its message only on failure, a function argument is
    always evaluated, so a message must be safe to build on the success path.
    """
    if not condition:
        raise PatchVerificationError(message)


def read_text(tmpdir: str, rel_path: str) -> str:
    with open(os.path.join(tmpdir, rel_path), "r", encoding="utf-8") as f:
        return f.read()


def verify_patches(cobalt_ref: str) -> None:
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    patches = sorted(glob.glob(os.path.join(root_dir, "patches", "*.patch")))
    patch_names = [os.path.basename(p) for p in patches]
    require(patch_names == EXPECTED_PATCHES, f"Expected patches {EXPECTED_PATCHES}, found {patch_names}")

    owner_by_target: dict[str, str] = {}
    for patch_path in patches:
        pname = os.path.basename(patch_path)
        with open(patch_path, "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("+++ b/"):
                    rel = line[6:].strip()
                    # `.get`: unlike assert, a require() message is evaluated
                    # eagerly, so it must not raise when the check passes.
                    require(
                        rel not in owner_by_target,
                        f"CP-INV-02 violation: {rel} touched by both "
                        f"{owner_by_target.get(rel)} and {pname}",
                    )
                    owner_by_target[rel] = pname

    require(len(owner_by_target) == 34, f"Expected 34 disjoint target files, found {len(owner_by_target)}")
    require("starboard/shared/starboard/player/decoded_audio_internal.cc"
        not in owner_by_target, "SIMD must stay behind the experiment key; do not patch the compile-time default")

    base_url = f"https://raw.githubusercontent.com/youtube/cobalt/{cobalt_ref}/"
    with tempfile.TemporaryDirectory() as tmpdir:
        subprocess.run(["git", "init", "-q"], cwd=tmpdir, check=True)
        simd_source_path = (
            "starboard/shared/starboard/player/decoded_audio_internal.cc"
        )
        download_targets = set(owner_by_target) | {simd_source_path, "starboard/content/ssl/certs.gni"}
        for rel in sorted(download_targets):
            dest = os.path.join(tmpdir, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with urllib.request.urlopen(base_url + rel, timeout=30) as resp:
                data = resp.read()
            with open(dest, "wb") as out:
                out.write(data)

        for patch_path in patches:
            pname = os.path.basename(patch_path)
            # Zero-offset check first (non-mutating): offsets/fuzz are
            # reported on stderr even with --check.
            proc = subprocess.run(
                ["git", "apply", "--check", "--unidiff-zero", "--verbose", patch_path],
                cwd=tmpdir,
                capture_output=True,
                text=True,
                check=False,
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
            # Plain apply is what the build workflow runs; zero mode alone
            # accepts hunks (e.g. no trailing context) that plain git apply
            # rejects. Apply for real so semantic checks see the result.
            proc = subprocess.run(
                ["git", "apply", patch_path],
                cwd=tmpdir,
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode != 0:
                sys.stderr.write(f"FAIL (CP-INV-01 plain apply): {pname}\n{proc.stderr}\n")
                raise SystemExit(1)
            print(f"OK (zero-offset): {pname}")

        # Domain 01: Build & packaging
        build_gn = read_text(tmpdir, "cobalt/android/BUILD.gn")
        require('"manifest_package=com.cobalt.mytube"' in build_gn, 'expected: \'"manifest_package=com.cobalt.mytube"\' in build_gn')
        require("if (cobalt_is_release_build && !is_androidtv)" not in build_gn, 'expected: "if (cobalt_is_release_build && !is_androidtv)" not in build_gn')
        require('"fonts/fonts.xml"' in build_gn, 'expected: \'"fonts/fonts.xml"\' in build_gn')
        require('"apk/app/src/app/assets/userscript.js"' in build_gn, 'expected: \'"apk/app/src/app/assets/userscript.js"\' in build_gn')
        require('aapt_locale_allowlist = [ "en-US" ]' in build_gn, 'expected: \'aapt_locale_allowlist = [ "en-US" ]\' in build_gn')
        require("keystore_path =" not in build_gn, 'expected: "keystore_path =" not in build_gn')
        # Crashpad is never initialized (domain 02), so its handler — a packaged
        # executable nothing launches — is dropped from the APK: no
        # loadable_modules entry, and no dependency on the handler target.
        require(
            "loadable_modules" not in build_gn,
            'expected: "loadable_modules" not in build_gn',
        )
        require(
            "chrome_crashpad_handler_named_as_so" not in build_gn,
            'expected: "chrome_crashpad_handler_named_as_so" not in build_gn',
        )
        require(
            "google_play_services_ads_identifier_java" not in build_gn,
            'expected: "google_play_services_ads_identifier_java" not in build_gn',
        )
        require(
            '"copy_cobalt_ssl_certificates"' in build_gn or 'copy_cobalt_ssl_certificates' in build_gn,
            'expected: copy_cobalt_ssl_certificates staging in build_gn',
        )
        require(
            '"ssl/certs/$_cert_file"' in build_gn,
            'expected: "ssl/certs/$_cert_file" destination in build_gn',
        )
        certs_gni = read_text(tmpdir, "starboard/content/ssl/certs.gni")
        cert_entries = re.findall(r'"//starboard/content/ssl/certs/([^"]+)"', certs_gni)
        require(len(cert_entries) >= 100, f"expected >=100 staged network_certs, found {len(cert_entries)}")
        require(
            len(set(cert_entries)) == len(cert_entries),
            "expected unique network_cert basenames (staged paths flatten by basename)",
        )
        require("if (android_ndk_api_level >= 26) {" in build_gn, 'expected: "if (android_ndk_api_level >= 26) {" in build_gn')
        require('libs = [ "aaudio" ]' in build_gn, 'expected: \'libs = [ "aaudio" ]\' in build_gn')

        args_gn = read_text(tmpdir, "cobalt/build/configs/android-arm/args.gn")
        require("arm_version = 8" in args_gn, 'expected: "arm_version = 8" in args_gn')
        require('arm_tune = "cortex-a73"' in args_gn, 'expected: \'arm_tune = "cortex-a73"\' in args_gn')
        require("use_thin_lto = true" in args_gn, 'expected: "use_thin_lto = true" in args_gn')
        require("toolchain_supports_rust_thin_lto = false" in args_gn, 'expected: "toolchain_supports_rust_thin_lto = false" in args_gn')
        require("default_min_sdk_version = 31" in args_gn, 'expected: "default_min_sdk_version = 31" in args_gn')
        require("android_ndk_api_level = 29" in args_gn, 'expected: "android_ndk_api_level = 29" in args_gn')
        require(
            "enable_multi_packets_per_call_quic_optimizations = false" in args_gn,
            'expected: "enable_multi_packets_per_call_quic_optimizations = false" in args_gn (args.gn overrides the net/BUILD.gn default)',
        )
        require("hisense" not in args_gn.lower(), 'expected: "hisense" not in args_gn.lower()')
        require("tv cpu" not in args_gn.lower(), 'expected: "tv cpu" not in args_gn.lower()')

        # arm64 mirrors the SDK floor/sysroot (no ARMv8-32 tuning or ThinLTO caps).
        args64_gn = read_text(tmpdir, "cobalt/build/configs/android-arm64/args.gn")
        require('target_cpu = "arm64"' in args64_gn, 'expected: \'target_cpu = "arm64"\' in args64_gn')
        require("default_min_sdk_version = 31" in args64_gn, 'expected: "default_min_sdk_version = 31" in args64_gn')
        require('default_target_sdk_version = "31"' in args64_gn, 'expected: \'default_target_sdk_version = "31"\' in args64_gn')
        require("android_ndk_api_level = 29" in args64_gn, 'expected: "android_ndk_api_level = 29" in args64_gn')
        require(
            "enable_multi_packets_per_call_quic_optimizations = false" in args64_gn,
            'expected: "enable_multi_packets_per_call_quic_optimizations = false" in args64_gn',
        )
        require("hisense" not in args64_gn.lower(), 'expected: "hisense" not in args64_gn.lower()')

        common_gn = read_text(tmpdir, "cobalt/build/configs/common.gn")
        require("enable_hevc_parser_and_hw_decoder = true" in common_gn, 'expected: "enable_hevc_parser_and_hw_decoder = true" in common_gn')
        require("enable_av1_decoder = true" in common_gn, 'expected: "enable_av1_decoder = true" in common_gn')
        # recvmmsg() is denied (EACCES) to sideloaded apps on Android 12, which
        # kills every QUIC attempt through the multi-packet read path; keep
        # Android on the classic recvmsg path (Starboard keeps recvmmsg).
        net_build_gn = read_text(tmpdir, "net/BUILD.gn")
        require("enable_multi_packets_per_call_quic_optimizations = false" in net_build_gn, 'expected: "enable_multi_packets_per_call_quic_optimizations = false" in net_build_gn')
        require("enable_multi_packets_per_call_quic_optimizations = is_cobalt && (is_starboard || is_android)" not in net_build_gn, 'expected: multi-packet QUIC optimization no longer enabled for Android in net_build_gn')
        require("enable_platform_dolby_vision = true" in common_gn, 'expected: "enable_platform_dolby_vision = true" in common_gn')
        require("enable_platform_dolby_vision = false" not in common_gn, 'expected: "enable_platform_dolby_vision = false" not in common_gn')
        require("enable_platform_encrypted_dolby_vision = true" in common_gn, 'expected: "enable_platform_encrypted_dolby_vision = true" in common_gn')
        require("enable_vectorized_html_scanning = true" in common_gn, 'expected: "enable_vectorized_html_scanning = true" in common_gn')
        require("enable_printing = false" in common_gn, 'expected: "enable_printing = false" in common_gn')
        # Hardening traded for APK size: BackupRefPtr needs both flags (support
        # compiles it in, the feature flag is what enables it at runtime), and
        # the HSTS preload list upgrades known hosts before the first response.
        require("enable_backup_ref_ptr_support = true" in common_gn, 'expected: "enable_backup_ref_ptr_support = true" in common_gn')
        require(
            "enable_backup_ref_ptr_feature_flag = true" in common_gn,
            'expected: "enable_backup_ref_ptr_feature_flag = true" in common_gn',
        )
        require(
            "include_transport_security_state_preload_list = true" in common_gn,
            'expected: "include_transport_security_state_preload_list = true" in common_gn',
        )

        # Domain 02: Privacy & telemetry
        ad_id_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/coat/AdvertisingId.java"
        )
        require("AdvertisingIdClient" not in ad_id_src, 'expected: "AdvertisingIdClient" not in ad_id_src')
        require("return true;" in ad_id_src, 'expected: "return true;" in ad_id_src')

        delegate_src = read_text(tmpdir, "cobalt/app/cobalt_main_delegate.cc")
        # Crashpad is not initialized at all, so the switch that used to guard
        # its setup and the native-stability reader it fed are gone rather than
        # left behind a false constant. The one call that still matters —
        # upload consent — runs unconditionally and stays reachable.
        require("initialize_crashpad" not in delegate_src, 'expected: "initialize_crashpad" not in delegate_src')
        require("crash_reporter::InitializeCrashpad(" not in delegate_src, 'expected: "crash_reporter::InitializeCrashpad(" not in delegate_src')
        require("CobaltCrashReporterClient::Create();" not in delegate_src, 'expected: "CobaltCrashReporterClient::Create();" not in delegate_src')
        require("ReadNativeStabilityReports" not in delegate_src, 'expected: "ReadNativeStabilityReports" not in delegate_src')
        require("crash_reporter::SetUploadConsent(true);" not in delegate_src, 'expected: "crash_reporter::SetUploadConsent(true);" not in delegate_src')
        require("crash_reporter::SetUploadConsent(false);" in delegate_src, 'expected: "crash_reporter::SetUploadConsent(false);" in delegate_src')

        main_parts_src = read_text(tmpdir, "cobalt/browser/cobalt_browser_main_parts.cc")
        require("->UpdateUploadPermissions(false);" in main_parts_src, 'expected: "->UpdateUploadPermissions(false);" in main_parts_src')
        require("->UpdateUploadPermissions(true);" not in main_parts_src, 'expected: "->UpdateUploadPermissions(true);" not in main_parts_src')

        provider_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_enabled_state_provider.cc"
        )
        require("return false;" in provider_src, 'expected: "return false;" in provider_src')

        metrics_client_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_metrics_service_client.cc"
        )
        require("https://youtube.com/tv/uma" not in metrics_client_src, 'expected: "https://youtube.com/tv/uma" not in metrics_client_src')
        require("FileMetricsProvider periodic reader is never registered" in metrics_client_src, 'expected: "FileMetricsProvider periodic reader is never registered" in metrics_client_src')
        require("features::kCobaltStabilityMetricsDeduplication)) {" not in metrics_client_src, 'expected: "features::kCobaltStabilityMetricsDeduplication)) {" not in metrics_client_src')
        # The periodic start methods and their declarations are excised, not
        # just stubbed: nothing may reference the idle-refresh machinery.
        require("StartIdleRefreshTimer" not in metrics_client_src, 'expected: "StartIdleRefreshTimer" not in metrics_client_src')
        require("void CobaltMetricsServiceClient::StartMemoryMetricsLogger" not in metrics_client_src, 'expected: "void CobaltMetricsServiceClient::StartMemoryMetricsLogger" not in metrics_client_src')
        require("void CobaltMetricsServiceClient::StartCpuMetricsLogger" not in metrics_client_src, 'expected: "void CobaltMetricsServiceClient::StartCpuMetricsLogger" not in metrics_client_src')
        client_header_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_metrics_service_client.h"
        )
        require("StartIdleRefreshTimer" not in client_header_src, 'expected: "StartIdleRefreshTimer" not in client_header_src')
        require("idle_refresh_timer_" not in client_header_src, 'expected: "idle_refresh_timer_" not in client_header_src')
        require("min_idle_refresh_interval_" not in client_header_src, 'expected: "min_idle_refresh_interval_" not in client_header_src')
        uploader_header_src = read_text(
            tmpdir, "cobalt/browser/metrics/cobalt_metrics_log_uploader.h"
        )
        require("metrics_listener_" not in uploader_header_src, 'expected: "metrics_listener_" not in uploader_header_src')
        require("SetMetricsListener" not in uploader_header_src, 'expected: "SetMetricsListener" not in uploader_header_src')
        require("FilterBrowserMetricsFiles" not in metrics_client_src, 'expected: "FilterBrowserMetricsFiles" not in metrics_client_src')
        require("void CobaltMetricsServiceClient::OnApplicationNotIdleInternal() {" not in metrics_client_src, 'expected: "void CobaltMetricsServiceClient::OnApplicationNotIdleInternal() {" not in metrics_client_src')
        require("kMinIdleRefreshInterval" not in client_header_src, 'expected: "kMinIdleRefreshInterval" not in client_header_src')

        # Domain 03: Browser features
        features_src = read_text(tmpdir, "cobalt/browser/features.cc")
        for enabled_feat in [
            'BASE_FEATURE(kCobaltSkipTrustedHeaderClient,\n             "CobaltSkipTrustedHeaderClient",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltFreezeOnBackground,\n             "CobaltFreezeOnBackground",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltStartupPreconnect,\n             "CobaltStartupPreconnect",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
            'BASE_FEATURE(kCobaltFlushHttpServerPropertiesOnPause,\n             "CobaltFlushHttpServerPropertiesOnPause",\n             base::FEATURE_ENABLED_BY_DEFAULT);',
        ]:
            require(enabled_feat in features_src, f"Missing expected feature state:\n{enabled_feat}")
        # The splash screen is disabled by the manifest meta-data (domain 05),
        # which makes the activity append --enable-features=DisableSplashScreen.
        # The feature default keeps upstream's value so one knob owns it.
        require((
            'BASE_FEATURE(kDisableSplashScreen,\n'
            '             "DisableSplashScreen",\n'
            '             base::FEATURE_DISABLED_BY_DEFAULT);'
        ) in features_src, 'expected: kDisableSplashScreen to keep its upstream default (the manifest owns it)')
        # The memory-pressure evaluator stays off: it polls memory and reacts to
        # pressure, which is not a cost we take on a 32-bit device.
        require((
            'BASE_FEATURE(kEnableCobaltMemoryPressureEvaluator,\n'
            '             "EnableCobaltMemoryPressureEvaluator",\n'
            '             base::FEATURE_DISABLED_BY_DEFAULT);'
        ) in features_src, 'expected: kEnableCobaltMemoryPressureEvaluator to keep its disabled default')

        # Domain 04: Userscript & CSP
        shell_src = read_text(tmpdir, "cobalt/shell/browser/shell.cc")
        require("base::NoDestructor<std::u16string> kCachedUserScript" in shell_src, 'expected: "base::NoDestructor<std::u16string> kCachedUserScript" in shell_src')
        require('OpenApkAsset("assets/userscript.js"' in shell_src, 'expected: \'OpenApkAsset("assets/userscript.js"\' in shell_src')

        csp_src = read_text(
            tmpdir, "third_party/blink/renderer/core/frame/csp/content_security_policy.cc"
        )
        # Slice assertions: the four hosts must sit inside the https gate
        # block, paired to their directives (apis + AiSList mirror under
        # ConnectSrc, thumbnail host under ImgSrc), before the default
        # CSPCheckResult handling — presence anywhere in the file would
        # also pass if the block landed in a dead spot.
        # The userscript's AiSList refresh fetches its block/warn lists from
        # the jsDelivr GitHub mirror, so that origin must be allowed as well
        # or the AI badges never populate.
        sponsor_idx = csp_src.index('host == "sponsor.ajay.app"')
        csp_block_start = csp_src.rindex('if (url.ProtocolIs("https"))', 0, sponsor_idx)
        csp_block_end = csp_src.index("CSPCheckResult result", sponsor_idx)
        csp_block = csp_src[csp_block_start:csp_block_end]
        for expected_host in (
            'host == "sponsor.ajay.app"',
            'host == "returnyoutubedislikeapi.com"',
            'host == "cdn.jsdelivr.net"',
            'host == "dearrow-thumb.ajay.app"',
        ):
            require(expected_host in csp_block, f"expected: {expected_host} inside the CSP userscript block")
        require(
            csp_block.index("CSPDirectiveName::ConnectSrc") < csp_block.index('host == "sponsor.ajay.app"'),
            "expected: sponsor/ryd/jsDelivr hosts paired under ConnectSrc",
        )
        require(
            csp_block.index("CSPDirectiveName::ImgSrc") < csp_block.index('host == "dearrow-thumb.ajay.app"'),
            "expected: dearrow-thumb host paired under ImgSrc",
        )
        require(
            csp_block.index('host == "cdn.jsdelivr.net"') < csp_block.index("CSPDirectiveName::ImgSrc"),
            "expected: jsDelivr host stays under ConnectSrc, not ImgSrc",
        )

        # Domain 05: Manifest & colors
        colors_src = read_text(tmpdir, "cobalt/shell/android/java/res/values/colors.xml")
        require("#0f0f0f" in colors_src, 'expected: "#0f0f0f" in colors_src')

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
        ns = {"android": "http://schemas.android.com/apk/res/android", "tools": "http://schemas.android.com/tools"}
        app = root.find("application")
        if app is None:
            # An explicit branch rather than require(): it narrows the type for
            # mypy as well as failing at run time.
            raise PatchVerificationError("rendered manifest has no <application> element")
        require(app.attrib.get(f"{{{ns['android']}}}allowBackup") == "false", 'expected: app.attrib.get(f"{{{ns[\'android\']}}}allowBackup") == "false"')
        require(app.attrib.get(f"{{{ns['android']}}}debuggable") == "false", 'expected: app.attrib.get(f"{{{ns[\'android\']}}}debuggable") == "false"')
        require(app.attrib.get(f"{{{ns['android']}}}extractNativeLibs") == "false", 'expected: app.attrib.get(f"{{{ns[\'android\']}}}extractNativeLibs") == "false"')
        require(app.attrib.get(f"{{{ns['android']}}}usesCleartextTraffic") == "false", 'expected: app.attrib.get(f"{{{ns[\'android\']}}}usesCleartextTraffic") == "false"')

        # tools:node="remove" entries are merger instructions, not requests.
        perms = {
            el.attrib.get(f"{{{ns['android']}}}name")
            for el in root.findall("uses-permission")
            if el.attrib.get(f"{{{ns['tools']}}}node") != "remove"
        }
        require(
            any(
                el.attrib.get(f"{{{ns['android']}}}name") == "com.google.android.gms.permission.AD_ID"
                and el.attrib.get(f"{{{ns['tools']}}}node") == "remove"
                for el in root.findall("uses-permission")
            ),
            'expected: AD_ID uses-permission carries tools:node="remove"',
        )
        banned_perms = {
            "android.permission.CAMERA",
            "android.permission.ACCESS_COARSE_LOCATION",
            "android.permission.GET_ACCOUNTS",
            "android.permission.WRITE_EXTERNAL_STORAGE",
            "com.google.android.gms.permission.AD_ID",
        }
        require(not (perms & banned_perms), f"Banned permissions present: {perms & banned_perms}")
        schemes = {
            el.attrib.get(f"{{{ns['android']}}}scheme")
            for el in root.findall(".//intent-filter/data")
        }
        require("http" not in schemes, f"Unexpected http scheme in deep-link filter: {schemes}")
        meta = {
            el.attrib.get(f"{{{ns['android']}}}name"): el.attrib.get(
                f"{{{ns['android']}}}value"
            )
            for el in app.findall(".//meta-data")
        }
        require(meta.get("cobalt.ENABLE_SPLASH_SCREEN") == "false", 'expected: meta.get("cobalt.ENABLE_SPLASH_SCREEN") == "false"')
        require("cobalt.ENABLE_FEATURES" not in meta, 'expected: "cobalt.ENABLE_FEATURES" not in meta')
        helper_services = [
            el
            for el in app.findall("service")
            if el.attrib.get(f"{{{ns['android']}}}name")
            == "org.chromium.content_shell_apk.ChildProcessLauncherTestHelperService"
        ]
        require(helper_services
            and helper_services[0].attrib.get(f"{{{ns['android']}}}exported") == "false", 'expected: helper_services\n            and helper_services[0].attrib.get(f"{{{ns[\'android\']}}}exported") == "false"')

        # Domain 06: Activity & lifecycle
        activity_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java"
        )
        on_create_slice = activity_src[
            activity_src.index("protected void onCreate(Bundle savedInstanceState)") :
        ]
        require(on_create_slice.index("verifyApkSignature()") < on_create_slice.index(
            "super.onCreate(savedInstanceState)"
        ), 'expected: on_create_slice.index("verifyApkSignature()") < on_create_slice.index(\n            "super.onCreate(savedInstanceState)"\n        )')
        # BaseCobaltActivity.onNewIntent() already dispatches the deep link, so
        # CobaltActivity's override must dispatch it itself and not call super
        # (that would dispatch it twice).
        require("super.onNewIntent(intent);" not in activity_src, 'expected: "super.onNewIntent(intent);" not in activity_src')
        require("bridge.handleDeepLink(deepLink);" in activity_src, 'expected: "bridge.handleDeepLink(deepLink);" in activity_src')
        require("KeyEvent.KEYCODE_VOLUME_MUTE" in activity_src, 'expected: "KeyEvent.KEYCODE_VOLUME_MUTE" in activity_src')
        # qa is an official build but not a release build. DevTools origin
        # allowance must follow isReleaseBuild(), not isDevelopmentBuild().
        require("if (!isReleaseBuild())" in activity_src, 'expected: "if (!isReleaseBuild())" in activity_src')
        require('if (isDevelopmentBuild()) {\n'
            '      args.add("--remote-allow-origins'
            not in activity_src, 'expected: \'if (isDevelopmentBuild()) {\\n\'\n            \'      args.add("--remote-allow-origins\'\n            not in activity_src')
        require('args.add("--remote-allow-origins=https://chrome-devtools-frontend.appspot.com");'
            in activity_src, 'expected: \'args.add("--remote-allow-origins=https://chrome-devtools-frontend.appspot.com");\'\n            in activity_src')

        exit_src = read_text(
            tmpdir, "cobalt/browser/h5vcc_system/h5vcc_system_impl_android.cc"
        )
        require("UserOnExitStrategy::kClose" in exit_src, 'expected: "UserOnExitStrategy::kClose" in exit_src')
        require("starboard_bridge->RequestStop(env, 0);" in exit_src, 'expected: "starboard_bridge->RequestStop(env, 0);" in exit_src')

        # Domain 07: Runtime flags & cache (+ exclusions)
        flag_map_src = read_text(tmpdir, "cobalt/android/androidtv_flag_map.cc")
        require("::switches::kDisableQuic" not in flag_map_src, 'expected: "::switches::kDisableQuic" not in flag_map_src')
        require('constexpr char kDefaultForceGpuMemAvailableMb[] = "64";' in flag_map_src, 'expected: \'constexpr char kDefaultForceGpuMemAvailableMb[] = "64";\' in flag_map_src')
        require('constexpr char kDefaultMaxOldSpaceSizeMb[] = "512";' in flag_map_src, 'expected: \'constexpr char kDefaultMaxOldSpaceSizeMb[] = "512";\' in flag_map_src')
        require("kDefaultImageDecodeCacheLimitMbs" not in flag_map_src, 'expected: "kDefaultImageDecodeCacheLimitMbs" not in flag_map_src')
        require("append_numeric_switch(flags::kLimitImageDecodeCacheSizeMb," in flag_map_src, 'expected: "append_numeric_switch(flags::kLimitImageDecodeCacheSizeMb," in flag_map_src')
        require("flags::kCobaltBypassResourceLoadScheduler" in flag_map_src, 'expected: "flags::kCobaltBypassResourceLoadScheduler" in flag_map_src')
        require("flags::kCobaltBypassHtmlPreloadScanner" in flag_map_src, 'expected: "flags::kCobaltBypassHtmlPreloadScanner" in flag_map_src')
        require("kEnableAv1StartupOptimizationFeature" not in flag_map_src, 'expected: "kEnableAv1StartupOptimizationFeature" not in flag_map_src')

        # Removed Dec 6, 2026: MinorMS, bytecode flushing, area-based video
        # budget, and moderate memory pressure stay behind their upstream
        # experiment gates.
        require((
            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {\n"
            "    js_flags.push_back(v8_switches::kMinorMs);"
        ) in flag_map_src, 'expected: (\n            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {\\n"\n            "    js_flags.push_back(v8_switches::kMinorMs);"\n        ) in flag_map_src')
        require((
            "  js_flags.push_back(v8_switches::kMinorMs);\n"
            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {"
        ) not in flag_map_src, 'expected: (\n            "  js_flags.push_back(v8_switches::kMinorMs);\\n"\n            "  if (flag_map.Has(flags::kUseMinorMsForMinorGc)) {"\n        ) not in flag_map_src')
        require((
            "  } else {\n"
            "    js_flags.push_back(v8_switches::kFlushBytecode);\n"
            "  }"
        ) not in flag_map_src, 'expected: (\n            "  } else {\\n"\n            "    js_flags.push_back(v8_switches::kFlushBytecode);\\n"\n            "  }"\n        ) not in flag_map_src')
        require((
            "  enable_feature_if_set(flags::kAreaBasedVideoBufferBudget,\n"
            "                        kAreaBasedVideoBufferBudgetFeature);"
        ) in flag_map_src, 'expected: (\n            "  enable_feature_if_set(flags::kAreaBasedVideoBufferBudget,\\n"\n            "                        kAreaBasedVideoBufferBudgetFeature);"\n        ) in flag_map_src')
        require("  enable_features.emplace_back(kAreaBasedVideoBufferBudgetFeature);"
            not in flag_map_src, 'expected: "  enable_features.emplace_back(kAreaBasedVideoBufferBudgetFeature);"\n            not in flag_map_src')
        require((
            "  append_switch_if_set(\n"
            "      flags::kAllowCriticalMemoryPressureHandlingInForeground,\n"
            "      switches::kAllowCriticalMemoryPressureHandlingInForeground);"
        ) in flag_map_src, 'expected: (\n            "  append_switch_if_set(\\n"\n            "      flags::kAllowCriticalMemoryPressureHandlingInForeground,\\n"\n            "      switches::kAllowCriticalMemoryPressureHandlingInForeground);"\n        ) in flag_map_src')
        require("  AppendSwitchIfAbsent(\n"
            "      cmd_line, switches::kAllowCriticalMemoryPressureHandlingInForeground);"
            not in flag_map_src, 'expected: "  AppendSwitchIfAbsent(\\n"\n            "      cmd_line, switches::kAllowCriticalMemoryPressureHandlingInForeground);"\n            not in flag_map_src')
        require((
            "  enable_feature_if_set(\n"
            "      flags::kEnableModerateMemoryPressure,\n"
            "      base::features::kCobaltEnableModerateMemoryPressure.name);"
        ) in flag_map_src, 'expected: (\n            "  enable_feature_if_set(\\n"\n            "      flags::kEnableModerateMemoryPressure,\\n"\n            "      base::features::kCobaltEnableModerateMemoryPressure.name);"\n        ) in flag_map_src')
        require("  enable_features.emplace_back(\n"
            "      base::features::kCobaltEnableModerateMemoryPressure.name);"
            not in flag_map_src, 'expected: "  enable_features.emplace_back(\\n"\n            "      base::features::kCobaltEnableModerateMemoryPressure.name);"\n            not in flag_map_src')

        java_switches_src = read_text(
            tmpdir, "cobalt/android/apk/app/src/main/java/dev/cobalt/util/JavaSwitches.java"
        )
        require("ENABLE_LOW_END_DEVICE_MODE" not in java_switches_src, 'expected: "ENABLE_LOW_END_DEVICE_MODE" not in java_switches_src')
        # The opt-out key went with the switch it opted out of; leaving the
        # constant behind would forward a key nothing consumes.
        require("DISABLE_LOW_END_DEVICE_MODE" not in java_switches_src, 'expected: "DISABLE_LOW_END_DEVICE_MODE" not in java_switches_src')
        # The rest of the pre-native setup survives the removal: the 720p UI
        # switch is still applied.
        require("DisplaySwitches.FORCE_DEVICE_SCALE_FACTOR" in java_switches_src, 'expected: the 720p UI switch to remain in JavaSwitches')

        # The upstream Robolectric suite still has to compile and pass against
        # the trimmed JavaSwitches: no removed key, no forced-switch expectation.
        java_switches_test_src = read_text(
            tmpdir,
            "cobalt/android/apk/app/src/test/java/dev/cobalt/util/JavaSwitchesTest.java",
        )
        require("DISABLE_LOW_END_DEVICE_MODE" not in java_switches_test_src, 'expected: "DISABLE_LOW_END_DEVICE_MODE" not in java_switches_test_src')
        require('"--enable-low-end-device-mode"' not in java_switches_test_src, 'expected: no forced low-end switch expectation in JavaSwitchesTest')

        switch_defaults_src = read_text(
            tmpdir, "cobalt/app/cobalt_switch_defaults_android.cc"
        )
        require('"--no-decommit-pooled-pages"' in switch_defaults_src, 'expected: \'"--no-decommit-pooled-pages"\' in switch_defaults_src')
        require("--no-concurrent-marking" not in switch_defaults_src, 'expected: "--no-concurrent-marking" not in switch_defaults_src')
        require("PreciseMemoryInfo" not in switch_defaults_src, 'expected: "PreciseMemoryInfo" not in switch_defaults_src')
        require('{switches::kMaxHttpCacheSize, "67108864"}' in switch_defaults_src, 'expected: \'{switches::kMaxHttpCacheSize, "67108864"}\' in switch_defaults_src')
        require(
            switch_defaults_src.count("kMaxHttpCacheSize") == 1,
            "expected exactly one kMaxHttpCacheSize entry (duplicates would make the winner ambiguous)",
        )
        require("features::kSmallerInterestArea.name" in switch_defaults_src, 'expected: "features::kSmallerInterestArea.name" in switch_defaults_src')
        # Encrypted DV is on at build time, so keep both runtime gates on:
        # encrypted DV is allowed, and clear DV remains playable in MSE.
        # Slice-pinned to the ENABLE list: presence in the file would also
        # pass if a future rebase landed them in kDisableFeatures instead.
        enable_start = switch_defaults_src.index("{::switches::kEnableFeatures,")
        disable_start = switch_defaults_src.index("{::switches::kDisableFeatures,", enable_start)
        enable_block = switch_defaults_src[enable_start:disable_start]
        disable_block = switch_defaults_src[disable_start:]
        for dv_feature in (
            "media::kPlatformEncryptedDolbyVision.name",
            "media::kAllowClearDolbyVisionInMseWhenPlatformEncryptedDvEnabled.name",
        ):
            require(dv_feature in enable_block, f"expected: {dv_feature} in the kEnableFeatures block")
            require(dv_feature not in disable_block, f"expected: {dv_feature} not in the kDisableFeatures block")

        # Domain 08: Starboard & media (+ exclusions)
        # Permanent diagnostic: name the failing host in the TLS handshake
        # error log (error-path only, zero cost when handshakes succeed), so
        # cert-verification failures are identifiable from logcat alone —
        # the shell BrowserMainParts never starts a NetLog from switches.
        ssl_src = read_text(tmpdir, "net/socket/ssl_client_socket_impl.cc")
        require('", host " << host_and_port_.ToString()' in ssl_src, 'expected: \'", host " << host_and_port_.ToString()\' in ssl_src')
        # AAudio pull sink is the default NDK audio mode (MySpecs D1, decided Dec 3, 2026).
        factory_src = read_text(tmpdir, "starboard/android/shared/player_components_factory.cc")
        require(".value_or(static_cast<int>(NdkAudioMode::kPullSink)));" in factory_src, 'expected: ".value_or(static_cast<int>(NdkAudioMode::kPullSink)));" in factory_src')
        require(".value_or(static_cast<int>(NdkAudioMode::kDisabled)));" not in factory_src, 'expected: ".value_or(static_cast<int>(NdkAudioMode::kDisabled)));" not in factory_src')

        # The TV advertises HEVC Main10 HDR10/HDR10+, Dolby Vision, VP9, and
        # AV1 HDR profiles; recognize all of them as HDR-capable.
        codec_util_src = read_text(
            tmpdir,
            "cobalt/android/apk/app/src/main/java/dev/cobalt/media/MediaCodecUtil.java",
        )
        require('HEVC_MIME_TYPE = "video/hevc"' in codec_util_src, 'expected: \'HEVC_MIME_TYPE = "video/hevc"\' in codec_util_src')
        require('DOLBY_VISION_MIME_TYPE = "video/dolby-vision"' in codec_util_src, 'expected: \'DOLBY_VISION_MIME_TYPE = "video/dolby-vision"\' in codec_util_src')
        require("CodecProfileLevel.HEVCProfileMain10HDR10" in codec_util_src, 'expected: "CodecProfileLevel.HEVCProfileMain10HDR10" in codec_util_src')
        require("CodecProfileLevel.HEVCProfileMain10HDR10Plus" in codec_util_src, 'expected: "CodecProfileLevel.HEVCProfileMain10HDR10Plus" in codec_util_src')
        require("CodecProfileLevel.VP9Profile2HDR10Plus" in codec_util_src, 'expected: "CodecProfileLevel.VP9Profile2HDR10Plus" in codec_util_src')
        require("CodecProfileLevel.VP9Profile3HDR10Plus" in codec_util_src, 'expected: "CodecProfileLevel.VP9Profile3HDR10Plus" in codec_util_src')
        require("CodecProfileLevel.AV1ProfileMain10HDR10Plus" in codec_util_src, 'expected: "CodecProfileLevel.AV1ProfileMain10HDR10Plus" in codec_util_src')

        # DV and HDR10+ displays both use PQ (SMPTE ST 2084).
        caps_src = read_text(
            tmpdir, "starboard/android/shared/media_capabilities_cache.cc"
        )
        for hdr_type in ("HDR_TYPE_DOLBY_VISION", "HDR_TYPE_HDR10_PLUS"):
            require((
                f"        case {hdr_type}:\n"
                "          supported_transfer_ids.insert(kSbMediaTransferIdSmpteSt2084);\n"
                "          continue;"
            ) in caps_src, 'expected: (\n                f"        case {hdr_type}:\\n"\n                "          supported_transfer_ids.insert(kSbMediaTransferIdSmpteSt2084);\\n"\n                "          continue;"\n            ) in caps_src')

        # SbPlayerBridge reads the media-layer key, so its default must be true
        # there as well as in the Starboard-layer header.
        media_exp_features_src = read_text(
            tmpdir, "media/base/starboard/experimental_features.h"
        )
        require((
            'inline constexpr ExperimentalFeatureKey<bool> kMediaEnableTrivialOptimizations(\n'
            '    "Media.EnableTrivialOptimizations", true);'
        ) in media_exp_features_src, 'expected: (\n            \'inline constexpr ExperimentalFeatureKey<bool> kMediaEnableTrivialOptimizations(\\n\'\n            \'    "Media.EnableTrivialOptimizations", true);\'\n        ) in media_exp_features_src')

        feature_cfg_src = read_text(tmpdir, "starboard/extension/feature_config.h")
        require('STARBOARD_FEATURE(kAreaBasedVideoBufferBudget,\n                  "AreaBasedVideoBufferBudget",\n                  false)' in feature_cfg_src, 'expected: \'STARBOARD_FEATURE(kAreaBasedVideoBufferBudget,\\n                  "AreaBasedVideoBufferBudget",\\n                  false)\' in feature_cfg_src')
        # AV1 startup is enabled only through Media.EnableAv1StartupOptimization.
        require('STARBOARD_FEATURE(kEnableAv1StartupOptimization,\n                  "EnableAv1StartupOptimization",\n                  false)' in feature_cfg_src, 'expected: \'STARBOARD_FEATURE(kEnableAv1StartupOptimization,\\n                  "EnableAv1StartupOptimization",\\n                  false)\' in feature_cfg_src')
        require('STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", true)' in feature_cfg_src, 'expected: \'STARBOARD_FEATURE(kEnableExoPlayer, "EnableExoPlayer", true)\' in feature_cfg_src')
        # No C++ consumer reads kLimitH264MaxVideoSizeTo1080p upstream, and
        # YouTube's H264 ladder already tops out at 1080p, so the flip was
        # dead weight: the upstream false default stays.
        require((
            'STARBOARD_FEATURE(kLimitH264MaxVideoSizeTo1080p,\n'
            '                  "LimitH264MaxVideoSizeTo1080p",\n'
            '                  false)'
        ) in feature_cfg_src, 'expected: kLimitH264MaxVideoSizeTo1080p to keep its upstream false default')
        require('STARBOARD_FEATURE(kForceFlushDecoderDuringReset,\n                  "ForceFlushDecoderDuringReset",\n                  false)' in feature_cfg_src, 'expected: \'STARBOARD_FEATURE(kForceFlushDecoderDuringReset,\\n                  "ForceFlushDecoderDuringReset",\\n                  false)\' in feature_cfg_src')
        require('STARBOARD_FEATURE(kReleaseVideoFramesAfterAudioStarts,\n                  "ReleaseVideoFramesAfterAudioStarts",\n                  false)' in feature_cfg_src, 'expected: \'STARBOARD_FEATURE(kReleaseVideoFramesAfterAudioStarts,\\n                  "ReleaseVideoFramesAfterAudioStarts",\\n                  false)\' in feature_cfg_src')

        exp_features_src = read_text(
            tmpdir, "starboard/shared/starboard/experimental_features.h"
        )
        require('kMediaEnableAv1StartupOptimization("Media.EnableAv1StartupOptimization",\n                                       true);' in exp_features_src, 'expected: \'kMediaEnableAv1StartupOptimization("Media.EnableAv1StartupOptimization",\\n                                       true);\' in exp_features_src')
        require('"Media.EnableSimdBasedAudioFormatSwitching", true);' in exp_features_src, 'expected: \'"Media.EnableSimdBasedAudioFormatSwitching", true);\' in exp_features_src')
        simd_src = read_text(tmpdir, simd_source_path)
        require("constexpr bool kIsSimdBasedAudioFormatSwitchingDefaultEnabled = false;"
            in simd_src, "SIMD compile-time fallback must stay false so the experiment key can disable it")
        require('"Media.SkipAudioResamplingOnUnchangedSampleRate",\n        true);' in exp_features_src, 'expected: \'"Media.SkipAudioResamplingOnUnchangedSampleRate",\\n        true);\' in exp_features_src')
        require('kMediaNdkVideo("Media.NdkVideo",\n                                                            true);' in exp_features_src, 'expected: \'kMediaNdkVideo("Media.NdkVideo",\\n                                                            true);\' in exp_features_src')
        require('"Media.EnableTrivialOptimizations", true);' in exp_features_src, 'expected: \'"Media.EnableTrivialOptimizations", true);\' in exp_features_src')
        require('kMediaEnableCodecThreadImprovements("Media.EnableCodecThreadImprovements",\n                                        true);' in exp_features_src, 'expected: \'kMediaEnableCodecThreadImprovements("Media.EnableCodecThreadImprovements",\\n                                        true);\' in exp_features_src')
        require('"Media.SkipFlushOnDecoderTeardown", true);' in exp_features_src, 'expected: \'"Media.SkipFlushOnDecoderTeardown", true);\' in exp_features_src')
        require('kMediaEnableFlushDuringSeek(\n    "Media.EnableFlushDuringSeek");' in exp_features_src, 'expected: \'kMediaEnableFlushDuringSeek(\\n    "Media.EnableFlushDuringSeek");\' in exp_features_src')

        print(f"All 8 patches (34 files) passed zero-offset apply & semantic invariants against {cobalt_ref}.")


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
    try:
        verify_patches(args.cobalt_ref or resolve_upstream_ref())
    except PatchVerificationError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
