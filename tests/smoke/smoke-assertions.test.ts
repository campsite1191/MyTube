import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { checkLogcat, FAILURE_REASONS, failureContext } from '../../scripts/smoke-check.mjs';

const PACKAGE = 'com.cobalt.mytube';
const MARKER = '[MyTube] userscript active';

/** A logcat line in the shape `adb logcat` prints. */
function line(tag: string, message: string, level = 'I'): string {
  return `12-08 04:50:30.123  1234  1250 ${level} ${tag}: ${message}`;
}

describe('smoke check: startup marker', () => {
  test('passes when the marker is in the log', () => {
    const log = [
      line('ActivityManager', 'Start proc 1234:com.cobalt.mytube/u0a123 for activity'),
      line('chromium', '[MyTube] userscript active (19 installs)'),
      line('ActivityManager', 'Displayed com.cobalt.mytube/.MainActivity'),
    ].join('\n');

    const result = checkLogcat(log, MARKER, PACKAGE);
    assert.equal(result.ok, true);
    assert.equal(
      result.markerLine,
      '12-08 04:50:30.123  1234  1250 I chromium: [MyTube] userscript active (19 installs)'
    );
    assert.equal(result.lines, 3);
  });

  test('fails when the app ran but the userscript never booted', () => {
    const log = [
      line('ActivityManager', 'Start proc 1234:com.cobalt.mytube/u0a123 for activity'),
      line('chromium', 'JS injection for filename: assets/userscript.js (119999 UTF-16 chars)'),
      line('ActivityManager', 'Displayed com.cobalt.mytube/.MainActivity'),
    ].join('\n');

    const result = checkLogcat(log, MARKER, PACKAGE);
    assert.equal(result.ok, false);
    // The injection line alone is not proof: the bundle loaded but did not boot.
    assert.equal(result.reason, FAILURE_REASONS.missingMarker);
  });

  test('reports a crash in preference to a missing marker', () => {
    const log = [
      line('chromium', 'JS injection for filename: assets/userscript.js (119999 UTF-16 chars)'),
      line('AndroidRuntime', 'FATAL EXCEPTION: main Process: com.cobalt.mytube, PID: 1234', 'E'),
      line('AndroidRuntime', 'java.lang.RuntimeException: boom', 'E'),
    ].join('\n');

    const result = checkLogcat(log, MARKER, PACKAGE);
    assert.equal(result.ok, false);
    // "It crashed" is the more useful diagnosis than "the marker is absent".
    assert.equal(result.reason, FAILURE_REASONS.crashed);
  });

  test('spots the other two crash shapes logcat uses', () => {
    const died = `12-08 04:50:30.123  1234  1250 I ActivityManager: Process ${PACKAGE} has died: fg TOP`;
    assert.equal(checkLogcat(died, MARKER, PACKAGE).reason, FAILURE_REASONS.crashed);

    const finishing = `12-08 04:50:30.123  1234  1250 I ActivityManager: Force finishing activity ${PACKAGE}/dev.cobalt.app.MainActivity`;
    assert.equal(checkLogcat(finishing, MARKER, PACKAGE).reason, FAILURE_REASONS.crashed);
  });

  test('a crash line for a different package does not count', () => {
    const log = [
      line('AndroidRuntime', 'FATAL EXCEPTION: main Process: com.android.other, PID: 999', 'E'),
      line('chromium', '[MyTube] userscript active (19 installs)'),
    ].join('\n');
    assert.equal(checkLogcat(log, MARKER, PACKAGE).ok, true);
  });

  test('treats an empty capture as "never started", not as a missing marker', () => {
    assert.equal(checkLogcat('', MARKER, PACKAGE).reason, FAILURE_REASONS.empty);
    assert.equal(checkLogcat('   \n  \n', MARKER, PACKAGE).reason, FAILURE_REASONS.empty);
    assert.equal(checkLogcat(undefined, MARKER, PACKAGE).reason, FAILURE_REASONS.empty);
  });

  test('matches the marker anywhere in the line, whatever the tag', () => {
    const log = line('console', 'I/chromium: [MyTube] userscript active (19 installs)');
    assert.equal(checkLogcat(log, MARKER, PACKAGE).ok, true);
  });
});

describe('smoke check: failure context', () => {
  test('keeps only the lines worth reading, and only the tail of them', () => {
    const log = [
      line('ActivityManager', 'unrelated noise'),
      line('chromium', 'console message one'),
      line('AndroidRuntime', 'FATAL EXCEPTION: main Process: com.cobalt.mytube', 'E'),
      line('ActivityManager', 'more unrelated noise'),
    ].join('\n');

    const context = failureContext(log, PACKAGE);
    assert.equal(context.length, 2);
    assert.match(context[0] ?? '', /console message one/);
    assert.match(context[1] ?? '', /FATAL EXCEPTION/);
  });

  test('caps the number of lines it returns', () => {
    const log = Array.from({ length: 100 }, (_, i) => line('chromium', `[MyTube] line ${i}`)).join('\n');
    assert.equal(failureContext(log, PACKAGE, 10).length, 10);
  });
});

describe('smoke check: command line', () => {
  const script = path.resolve(import.meta.dirname, '..', '..', 'scripts', 'smoke-check.mjs');

  function run(args: string[]): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('node', [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
    }
  }

  test('exits 0 and prints the marker line on success', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'logcat.txt');
    fs.writeFileSync(log, line('chromium', '[MyTube] userscript active (19 installs)'));

    const result = run([log, MARKER, PACKAGE]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Smoke check passed/);
    assert.match(result.stdout, /userscript active/);
  });

  test('exits 1 and prints the reason plus context on failure', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'logcat.txt');
    fs.writeFileSync(log, line('chromium', 'no marker here'));

    const result = run([log, MARKER, PACKAGE]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Smoke check FAILED/);
    assert.match(result.stderr, /startup marker never appeared/);
    assert.match(result.stderr, /Relevant log lines:/);
  });

  test('exits 2 when the log file is missing or arguments are absent', () => {
    assert.equal(run(['/nonexistent/logcat.txt', MARKER, PACKAGE]).status, 2);
    assert.equal(run([]).status, 2);
  });
});
