#!/usr/bin/env python3
"""Build and sign the WebView smoke harness APK.

The smoke test runs the built userscript on an Android TV emulator, and no
release APK can be installed there: the app is armeabi-v7a, no Android TV
system image at API 31 or later runs 32-bit ARM, and a second Cobalt build
fits neither the repository's 10 GB cache budget nor the 6-hour job cap. So
tests/smoke/harness, a plain WebView that injects the bundle at
document-start and forwards its console to logcat, is built here instead,
without Gradle, from the same bundle the release carries.

It needs a JDK (javac, keytool) and an Android SDK with build-tools and a
platform. The job that runs it holds no signing secret: the harness is signed
with a throwaway debug key generated here, which is all an emulator install
needs, since the release keystore check lives in the Cobalt activity this
harness does not contain.

Exit codes: 0 the APK was built, 1 a step failed, 2 usage error.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

BUNDLE_ASSET = "assets/userscript.js"
DEBUG_KEYSTORE_PASSWORD = "android"
DEBUG_KEY_ALIAS = "androiddebugkey"
# Everything the APK needs beyond the JDK comes from build-tools; javac and
# keytool come from the JDK itself.
BUILD_TOOLS = ("aapt2", "d8", "zipalign", "apksigner")


class SmokeApkError(RuntimeError):
    """A build step failed; the message says which tool failed and why."""


def run(command: list[str]) -> None:
    """Runs one tool, keeping its output for the error instead of the log."""
    print("+ " + " ".join(command), flush=True)
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    if result.returncode != 0:
        output = f"{result.stdout or ''}{result.stderr or ''}".strip()
        raise SmokeApkError(
            f"{Path(command[0]).name} failed (exit {result.returncode}):\n{output}"
        )


def tool(name: str, build_tools: Path | None) -> str:
    """Finds a tool in build-tools, then on PATH, or names what is missing."""
    if build_tools is not None:
        candidate = build_tools / name
        if candidate.is_file():
            return str(candidate)
    found = shutil.which(name)
    if found is None:
        raise SmokeApkError(
            f"{name} not found: install the Android SDK build-tools and a JDK"
        )
    return found


def resolve_sdk_root(explicit: str | None) -> Path:
    """The Android SDK root: the flag, then ANDROID_HOME, then ANDROID_SDK_ROOT."""
    root = explicit or os.environ.get("ANDROID_HOME") or os.environ.get(
        "ANDROID_SDK_ROOT", ""
    )
    if not root:
        raise SmokeApkError(
            "Android SDK not found: pass --sdk-root or set ANDROID_HOME"
        )
    path = Path(root)
    if not path.is_dir():
        raise SmokeApkError(f"Android SDK not found at {path}")
    return path


def newest_build_tools(sdk_root: Path, explicit: str | None) -> Path:
    """build-tools to use: the named version, else the newest one with aapt2."""
    base = sdk_root / "build-tools"
    if explicit:
        candidate = base / explicit
        if not (candidate / "aapt2").is_file():
            raise SmokeApkError(f"build-tools {explicit} not found under {base}")
        return candidate
    versions = [
        path for path in base.glob("*") if (path / "aapt2").is_file()
    ] if base.is_dir() else []
    if not versions:
        raise SmokeApkError(f"no build-tools with aapt2 under {base}")

    def version_key(path: Path) -> list[int]:
        return [int(part) if part.isdigit() else 0 for part in path.name.split(".")]

    return sorted(versions, key=version_key)[-1]


def newest_platform(sdk_root: Path, minimum: int) -> Path:
    """The newest platform jar at or above `minimum`, which javac compiles against."""
    base = sdk_root / "platforms"
    platforms: list[tuple[int, Path]] = []
    for path in base.glob("android-*") if base.is_dir() else []:
        suffix = path.name[len("android-") :].split("-")[0]
        if not suffix.isdigit():
            continue
        api = int(suffix)
        if api >= minimum and (path / "android.jar").is_file():
            platforms.append((api, path))
    if not platforms:
        raise SmokeApkError(f"no android.jar for API {minimum}+ under {base}")
    return max(platforms)[1]


def java_sources(harness: Path) -> list[Path]:
    """Every Java source under the harness, so an added class is compiled in."""
    sources = sorted(path for path in harness.rglob("*.java"))
    if not sources:
        raise SmokeApkError(f"no Java sources under {harness}")
    return sources


def add_entries(base: Path, destination: Path, entries: dict[str, Path]) -> None:
    """Copies an APK and appends stored entries: the dex and the bundle.

    Stored, not deflated: zipalign aligns the bundle and the dex the same way
    the release APK stores them, and a stored entry can be mapped, not copied.
    """
    with zipfile.ZipFile(base) as source, zipfile.ZipFile(
        destination, "w", zipfile.ZIP_DEFLATED
    ) as target:
        for info in source.infolist():
            target.writestr(info, source.read(info.filename))
        for name, path in entries.items():
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            target.writestr(info, path.read_bytes())


def build(args: argparse.Namespace) -> Path:
    """Builds, packages, aligns and signs the harness; returns the APK."""
    sdk_root = resolve_sdk_root(args.sdk_root)
    build_tools = newest_build_tools(sdk_root, args.build_tools)
    platform_jar = newest_platform(sdk_root, args.min_api) / "android.jar"
    harness = Path(args.harness)
    bundle = Path(args.bundle)
    manifest = harness / "AndroidManifest.xml"
    if not manifest.is_file():
        raise SmokeApkError(f"no AndroidManifest.xml under {harness}")
    if not bundle.is_file():
        raise SmokeApkError(f"no bundle at {bundle}: run `npm run build:js` first")

    javac = tool("javac", None)
    keytool = tool("keytool", None)
    aapt2 = tool("aapt2", build_tools)
    d8 = tool("d8", build_tools)
    zipalign = tool("zipalign", build_tools)
    apksigner = tool("apksigner", build_tools)

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    min_api = str(args.min_api)

    with tempfile.TemporaryDirectory(prefix="mytube-smoke-") as temporary:
        temp = Path(temporary)

        classes = temp / "classes"
        classes.mkdir()
        run(
            [
                javac,
                "--release",
                "17",
                "-Xlint:all",
                "-Werror",
                "-classpath",
                str(platform_jar),
                "-d",
                str(classes),
                *map(str, java_sources(harness)),
            ]
        )

        # A throwaway key: an emulator install needs a signature, and the
        # harness is never published.
        keystore = temp / "debug.keystore"
        run(
            [
                keytool,
                "-genkeypair",
                "-keystore",
                str(keystore),
                "-storepass",
                DEBUG_KEYSTORE_PASSWORD,
                "-keypass",
                DEBUG_KEYSTORE_PASSWORD,
                "-alias",
                DEBUG_KEY_ALIAS,
                "-keyalg",
                "RSA",
                "-keysize",
                "2048",
                "-validity",
                "10000",
                "-dname",
                "CN=Android Debug,O=Android,C=US",
            ]
        )

        unsigned = temp / "base.apk"
        run(
            [
                aapt2,
                "link",
                "-o",
                str(unsigned),
                "-I",
                str(platform_jar),
                "--manifest",
                str(manifest),
            ]
        )

        dex = temp / "dex"
        dex.mkdir()
        run(
            [
                d8,
                "--lib",
                str(platform_jar),
                "--min-api",
                min_api,
                "--output",
                str(dex),
                *map(str, classes.rglob("*.class")),
            ]
        )

        packaged = temp / "packaged.apk"
        add_entries(
            unsigned, packaged, {"classes.dex": dex / "classes.dex", BUNDLE_ASSET: bundle}
        )

        aligned = temp / "aligned.apk"
        run([zipalign, "-f", "4", str(packaged), str(aligned)])
        run(
            [
                apksigner,
                "sign",
                "--ks",
                str(keystore),
                "--ks-pass",
                f"pass:{DEBUG_KEYSTORE_PASSWORD}",
                "--key-pass",
                f"pass:{DEBUG_KEYSTORE_PASSWORD}",
                "--ks-key-alias",
                DEBUG_KEY_ALIAS,
                "--out",
                str(output),
                str(aligned),
            ]
        )
        run([apksigner, "verify", "--min-sdk-version", min_api, str(output)])

    return output


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build and sign the WebView smoke harness APK."
    )
    parser.add_argument(
        "--sdk-root", help="Android SDK root (default: ANDROID_HOME, then ANDROID_SDK_ROOT)"
    )
    parser.add_argument(
        "--build-tools", help="build-tools version to use (default: newest with aapt2)"
    )
    parser.add_argument(
        "--min-api",
        type=int,
        default=31,
        help="minimum Android API level, matching the app (default: 31)",
    )
    parser.add_argument(
        "--harness",
        default="tests/smoke/harness",
        help="harness source folder (default: tests/smoke/harness)",
    )
    parser.add_argument(
        "--bundle",
        default="mods/dist/userscript.js",
        help="built userscript to embed (default: mods/dist/userscript.js)",
    )
    parser.add_argument(
        "--output", default="smoke/harness.apk", help="APK to write"
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.min_api < 1:
        print("FAIL: --min-api must be positive", file=sys.stderr)
        return 2
    try:
        output = build(args)
        bundle = Path(args.bundle)
        print(
            f"Harness APK: {output} ({output.stat().st_size} bytes), "
            f"bundle: {bundle} ({bundle.stat().st_size} bytes)"
        )
        return 0
    except SmokeApkError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
