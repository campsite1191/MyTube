#!/usr/bin/env python3
"""Drive the TV emulator: install the harness, wait for the bundle, judge it.

This runs inside the emulator action, whose `script` is executed one line at a
time, each line in a shell of its own: a variable set on one line is gone on
the next, and a `while` on one line never meets its `done`. That is why the
workflow passes this one command, and why every step that needs state (the
poll, the deadline, the screenshot) lives here instead of in YAML.

Exit codes: 0 every install reported ok, 1 the run failed, 2 usage error.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_TIMEOUT_SECONDS = 240
DEFAULT_POLL_SECONDS = 5
DEFAULT_PACKAGE = "dev.cobalt.mytube.smoke"
DEFAULT_MARKER = "[MyTube] userscript active"
WEBVIEW_MISSING = "[MyTube] harness webview=missing"
BUNDLE_MISSING = "[MyTube] harness bundle=missing"
PAGE_PREFIX = "[MyTube] harness page="
CONTEXT_KEYS = (
    "[MyTube]",
    "[Bootstrap]",
    "chromium",
    "console",
    "Uncaught",
    "SyntaxError",
    "TypeError",
)
CONTEXT_LINES = 40


class SmokeRunError(RuntimeError):
    """The device run failed; the message says what the device was doing."""


def adb(*args: str) -> subprocess.CompletedProcess[bytes]:
    """Runs adb, keeping its output so a failure can name what it printed."""
    command = ["adb", *args]
    print("+ " + " ".join(command), flush=True)
    return subprocess.run(command, check=False, capture_output=True)


def adb_text(*args: str, what: str) -> str:
    """Runs adb and returns its output, or fails naming the step and its output."""
    process = adb(*args)
    if process.returncode != 0:
        output = (process.stdout + process.stderr).decode("utf-8", "replace").strip()
        raise SmokeRunError(f"{what} failed (exit {process.returncode}):\n{output}")
    return process.stdout.decode("utf-8", "replace").strip()


def dump_logcat(log: Path) -> str:
    """Writes `adb logcat -d` to the log file and returns it.

    A failed dump is not an error by itself: the emulator is judged on the log
    it produced, and the file is what a failure artifact carries.
    """
    process = adb("logcat", "-d")
    text = process.stdout.decode("utf-8", "replace")
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(text, encoding="utf-8")
    return text


def is_running(package: str) -> bool:
    """Whether the harness process still exists, which `pidof` reports by exit code."""
    return adb("shell", "pidof", package).returncode == 0


def wait_for_marker(package: str, marker: str, log: Path, timeout: float, poll: float) -> str:
    """Polls logcat until the marker shows, the process dies, or time is up.

    The bundle hooks the page, waits for the DOM and for first paint, then runs
    its deferred installs, so the marker arrives a few seconds after the
    activity starts - but not on a fixed schedule, which is why this polls.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        text = dump_logcat(log)
        # The harness names its own failures, so a broken APK or a TV image
        # with no WebView provider ends the wait at once instead of after the
        # whole timeout.
        if marker in text or WEBVIEW_MISSING in text or BUNDLE_MISSING in text:
            return text
        if not is_running(package):
            print("Harness process is gone; it exited before the marker.", flush=True)
            # The crash itself lands a moment after the process disappears,
            # so read the log again instead of keeping the dump that raced it.
            time.sleep(poll)
            text = dump_logcat(log)
            time.sleep(poll)
            return dump_logcat(log)
        time.sleep(poll)
    return dump_logcat(log)


def screenshot(path: Path) -> None:
    """Saves a picture of the TV, so a failure shows what was on screen."""
    process = adb("exec-out", "screencap", "-p")
    if process.returncode == 0 and process.stdout:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(process.stdout)
        print(f"Screenshot: {path}", flush=True)


def print_context(text: str) -> None:
    """Prints the log lines that explain a failure.

    Without this the job log says only that the marker never appeared: the
    reason (a bundle the WebView cannot parse, a page that never loaded, a
    feature that threw) lives in logcat, which until now only the artifact
    carried.
    """
    lines = [
        line for line in text.splitlines() if any(key in line for key in CONTEXT_KEYS)
    ][-CONTEXT_LINES:]
    if not lines:
        return
    print("Relevant log lines:", flush=True)
    for line in lines:
        print(f"  {line}", flush=True)


def name_device_failures(text: str, image_target: str) -> None:
    """Fails on the two things only the device can show, and prints the page.

    A missing WebView provider is the one failure the harness cannot work
    around, so it is named here instead of surfacing as a missing marker.
    """
    if BUNDLE_MISSING in text:
        print_context(text)
        raise SmokeRunError(
            "the harness APK carries no userscript asset, so the build is wrong: "
            "check the --bundle path passed to scripts/build_smoke_apk.py"
        )
    if WEBVIEW_MISSING in text:
        print_context(text)
        raise SmokeRunError(
            f"the {image_target} image ships no WebView provider, so the harness "
            "cannot run: use a target that ships one (google-tv), or a google_apis image"
        )
    for line in text.splitlines():
        if PAGE_PREFIX in line:
            print(f"Tested page: {line.split(PAGE_PREFIX, 1)[1].strip()}", flush=True)


def check_features(log: Path, marker: str, package: str, features: str) -> int:
    """Runs the checked-in smoke check, so the assertions stay one implementation."""
    command = ["node", "scripts/smoke-check.mjs", str(log), marker, package]
    if features:
        command.append(features)
    print("+ " + " ".join(command), flush=True)
    return subprocess.run(command, check=False).returncode


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Install the smoke harness on the running emulator and judge its log."
    )
    parser.add_argument("--apk", default="smoke/harness.apk", help="harness APK to install")
    parser.add_argument("--package", default=os.environ.get("HARNESS_PACKAGE", DEFAULT_PACKAGE))
    parser.add_argument("--marker", default=os.environ.get("STARTUP_MARKER", DEFAULT_MARKER))
    parser.add_argument("--log", default=os.environ.get("LOG_FILE", "smoke/logcat.txt"))
    parser.add_argument("--screenshot", default="smoke/screen.png", help="picture to save")
    parser.add_argument(
        "--features",
        default="smoke/features.txt",
        help="expected feature names; empty to check only the marker",
    )
    parser.add_argument(
        "--image-target",
        default=os.environ.get("IMAGE_TARGET", "TV"),
        help="system image target, named when it ships no WebView",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"seconds to wait for the marker (default: {DEFAULT_TIMEOUT_SECONDS})",
    )
    parser.add_argument(
        "--poll",
        type=float,
        default=DEFAULT_POLL_SECONDS,
        help=f"seconds between logcat dumps (default: {DEFAULT_POLL_SECONDS})",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.timeout <= 0 or args.poll <= 0:
        print("FAIL: --timeout and --poll must be positive", file=sys.stderr)
        return 2
    log = Path(args.log)
    try:
        adb_text("install", "-r", args.apk, what=f"installing {args.apk}")
        adb("logcat", "-c")
        adb_text(
            "shell", "am", "start", "-n", f"{args.package}/.SmokeActivity", what="starting the harness"
        )
        text = wait_for_marker(args.package, args.marker, log, args.timeout, args.poll)
        screenshot(Path(args.screenshot))
        name_device_failures(text, args.image_target)
        if args.marker not in text:
            print_context(text)
            raise SmokeRunError(f"{args.marker} never appeared in {log}")
        return check_features(log, args.marker, args.package, args.features)
    except SmokeRunError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
