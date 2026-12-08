import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run_smoke.py');
const PACKAGE = 'dev.cobalt.mytube.smoke';
const MARKER = '[MyTube] userscript active';

/** The logcat a working harness leaves: a page, every install, the marker. */
function logcat(features: string[]): string {
  return [
    '--------- beginning of main',
    'I/MyTube: [MyTube] harness page=https://www.youtube.com/tv',
    ...features.map((name) => `I/MyTube: [MyTube] feature ${name}=ok`),
    `I/MyTube: ${MARKER} (${features.length} installs)`,
  ].join('\n');
}

interface Device {
  /** Arguments for one run, pointed at this device's own files. */
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The logcat dump the run must write. */
  log: string;
  /** The picture the run must save. */
  picture: string;
}

/**
 * A stub `adb` on PATH, so the device run is testable without an emulator:
 * it answers the six calls the runner makes and nothing else.
 */
function makeDevice(
  dir: string,
  options: {
    dump: string;
    features: string[];
    running?: boolean;
    timeout?: string;
  }
): Device {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const logcatPath = path.join(dir, 'stub-logcat.txt');
  fs.writeFileSync(logcatPath, `${options.dump}\n`);
  const featuresPath = path.join(dir, 'features.txt');
  fs.writeFileSync(featuresPath, `${options.features.join('\n')}\n`);
  const adb = path.join(bin, 'adb');
  fs.writeFileSync(
    adb,
    [
      '#!/bin/sh',
      'case "$1 $2" in',
      '  "install -r") exit 0 ;;',
      '  "logcat -c") exit 0 ;;',
      '  "logcat -d") cat "$STUB_LOGCAT"; exit 0 ;;',
      '  "shell am") echo "Starting: Intent { cmp=$4 }"; exit 0 ;;',
      '  "shell pidof") exit "${STUB_RUNNING:-0}" ;;',
      '  "exec-out screencap") printf "\\211PNG\\r\\n\\032\\n"; exit 0 ;;',
      'esac',
      'echo "unexpected adb call: $*" >&2',
      'exit 2',
      '',
    ].join('\n')
  );
  fs.chmodSync(adb, 0o755);
  const log = path.join(dir, 'logcat.txt');
  const picture = path.join(dir, 'screen.png');
  return {
    args: [
      '--apk',
      path.join(dir, 'harness.apk'),
      '--package',
      PACKAGE,
      '--marker',
      MARKER,
      '--log',
      log,
      '--screenshot',
      picture,
      '--features',
      featuresPath,
      '--image-target',
      'google-tv',
      '--timeout',
      options.timeout ?? '5',
      '--poll',
      '0.1',
    ],
    env: {
      ...process.env,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      STUB_LOGCAT: logcatPath,
      STUB_RUNNING: options.running === false ? '1' : '0',
    },
    log,
    picture,
  };
}

function run(device: Device): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('python3', [SCRIPT, ...device.args], {
      cwd: ROOT,
      env: device.env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-smoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('scripts/run_smoke.py', () => {
  test('passes when the marker and every install show up, and keeps the evidence', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, {
      dump: logcat(['InnertubeInterceptor', 'Clock']),
      features: ['InnertubeInterceptor', 'Clock'],
    });

    const result = run(device);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\+ adb install -r .*harness\.apk/);
    assert.match(result.stdout, /\+ adb shell am start -n dev\.cobalt\.mytube\.smoke\/\.SmokeActivity/);
    assert.match(result.stdout, /Tested page: https:\/\/www\.youtube\.com\/tv/);
    assert.match(result.stdout, /Smoke check passed: I\/MyTube: \[MyTube\] userscript active/);
    assert.match(fs.readFileSync(device.log, 'utf8'), /feature Clock=ok/, 'the run must write the logcat');
    assert.equal(fs.readFileSync(device.picture).subarray(1, 4).toString('utf8'), 'PNG', 'a screenshot is saved');
  });

  test('fails naming the feature that reported failed', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, {
      dump: ['I/MyTube: [MyTube] feature Clock=failed', `I/MyTube: ${MARKER} (1 installs)`].join('\n'),
      features: ['Clock'],
    });

    const result = run(device);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Smoke check FAILED: features:/);
    assert.match(result.stderr, /failed {2}Clock/);
  });

  test('fails naming the image that ships no WebView provider', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, {
      dump: ['E/MyTube: [MyTube] harness webview=missing'].join('\n'),
      features: ['Clock'],
    });

    const result = run(device);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the google-tv image ships no WebView provider/);
    assert.match(result.stderr, /a target that ships one \(google-tv\)/);
  });

  test('fails naming a harness APK that carries no bundle', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, {
      dump: 'E/MyTube: [MyTube] harness bundle=missing',
      features: ['Clock'],
    });

    const result = run(device);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /carries no userscript asset/);
    assert.match(result.stderr, /scripts\/build_smoke_apk\.py/);
  });

  test('fails when the harness process exits before the marker', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, { dump: '--------- beginning of main', features: ['Clock'], running: false });

    const result = run(device);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Harness process is gone; it exited before the marker\./);
    assert.match(result.stderr, /never appeared/);
  });

  test('fails when the marker never appears while the process keeps running', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, {
      dump: [
        '--------- beginning of main',
        'I/chromium: [INFO:CONSOLE(1)] "Uncaught SyntaxError: Unexpected token", source: (1)',
      ].join('\n'),
      features: ['Clock'],
      timeout: '0.2',
    });

    const result = run(device);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /never appeared/);
    assert.doesNotMatch(result.stdout, /Harness process is gone/);
    // The reason a run has no marker lives in logcat, so it must reach the
    // job log rather than only the artifact.
    assert.match(result.stdout, /Relevant log lines:/);
    assert.match(result.stdout, /Uncaught SyntaxError/);
  });

  test('rejects a non-positive timeout or poll as a usage error', (t) => {
    const dir = tempDir(t);
    const device = makeDevice(dir, { dump: logcat(['Clock']), features: ['Clock'], timeout: '0' });

    const result = run(device);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--timeout and --poll must be positive/);
  });
});
