import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  checkFeatures,
  checkLogcat,
  FAILURE_REASONS,
  failureContext,
  parseFeatureResults,
} from '../../scripts/smoke-check.mjs';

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

describe('smoke check: per-feature installs', () => {
  const ALL = ['InnertubeInterceptor', 'Clock', 'SponsorBlock'];

  function featureLog(entries: Array<[string, 'ok' | 'failed']>): string {
    return entries.map(([name, state]) => line('chromium', `[MyTube] feature ${name}=${state}`)).join('\n');
  }

  test('parses one state per feature from the log', () => {
    const log = featureLog([
      ['Clock', 'ok'],
      ['SponsorBlock', 'failed'],
    ]);
    const results = parseFeatureResults(log);
    assert.equal(results.get('Clock'), 'ok');
    assert.equal(results.get('SponsorBlock'), 'failed');
    assert.equal(results.get('InnertubeInterceptor'), undefined);
  });

  test('a feature that reported both states ends up failed', () => {
    // A reload can reinstall a feature; one failure means it is not working.
    const log = featureLog([
      ['Clock', 'ok'],
      ['Clock', 'failed'],
      ['Clock', 'ok'],
    ]);
    assert.equal(parseFeatureResults(log).get('Clock'), 'failed');
  });

  test('passes when every expected feature reported ok', () => {
    const log = featureLog([
      ['InnertubeInterceptor', 'ok'],
      ['Clock', 'ok'],
      ['SponsorBlock', 'ok'],
    ]);
    const result = checkFeatures(log, ALL);
    assert.equal(result.ok, true);
    assert.deepEqual(result.passed, ALL);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.missing, []);
    assert.match(result.reason, /3\/3 features installed/);
  });

  test('names the features that failed to install', () => {
    const log = featureLog([
      ['InnertubeInterceptor', 'ok'],
      ['Clock', 'ok'],
      ['SponsorBlock', 'failed'],
    ]);
    const result = checkFeatures(log, ALL);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failed, ['SponsorBlock']);
    assert.match(result.reason, /failed to install: SponsorBlock/);
  });

  test('names the features that never reported at all', () => {
    // This is the YouTube-changed case: an install silently stops running.
    const log = featureLog([['InnertubeInterceptor', 'ok']]);
    const result = checkFeatures(log, ALL);
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, ['Clock', 'SponsorBlock']);
    assert.match(result.reason, /never reported: Clock, SponsorBlock/);
  });

  test('an empty expected list fails instead of verifying nothing', () => {
    const result = checkFeatures(featureLog([['Clock', 'ok']]), []);
    assert.equal(result.ok, false);
    assert.match(result.reason, /nothing was verified/);
  });

  test('reports features that are not in the build table without failing', () => {
    const log = featureLog([
      ['InnertubeInterceptor', 'ok'],
      ['Clock', 'ok'],
      ['SponsorBlock', 'ok'],
      ['SomethingFromANewerBuild', 'ok'],
    ]);
    const result = checkFeatures(log, ALL);
    assert.equal(result.ok, true);
    assert.deepEqual(result.unexpected, ['SomethingFromANewerBuild']);
  });

  test('ignores malformed feature lines', () => {
    const log = [
      line('chromium', '[MyTube] feature Clock'),
      line('chromium', '[MyTube] feature =ok'),
      line('chromium', '[MyTube] feature Clock=maybe'),
      line('chromium', '[MyTube] feature Clock=ok'),
    ].join('\n');
    const results = parseFeatureResults(log);
    assert.equal(results.size, 1);
    assert.equal(results.get('Clock'), 'ok');
  });
});

describe('smoke check: CLI feature verification', () => {
  const script = path.resolve(import.meta.dirname, '..', '..', 'scripts', 'smoke-check.mjs');
  const listScript = path.resolve(import.meta.dirname, '..', '..', 'scripts', 'list-features.mjs');

  function run(args: string[]): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('node', [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
    }
  }

  test('list-features prints the install table the build actually has', () => {
    const names = execFileSync('node', [listScript], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(names.length >= 15, `expected the install table, got ${names.length} names`);
    assert.ok(names.includes('InnertubeInterceptor'), 'the interceptor must be in the table');
    assert.ok(names.includes('Clock'), 'the clock must be in the table');
    // Every name is a bare identifier, so it round-trips through the log format.
    for (const name of names) assert.match(name, /^[A-Za-z0-9_]+$/);
  });

  test('exits 0 only when the startup marker and every feature are present', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'logcat.txt');
    const features = path.join(dir, 'features.txt');
    fs.writeFileSync(features, 'Clock\nSponsorBlock\n');
    fs.writeFileSync(
      log,
      [
        line('chromium', '[MyTube] userscript active (20 installs)'),
        line('chromium', '[MyTube] feature Clock=ok'),
        line('chromium', '[MyTube] feature SponsorBlock=ok'),
      ].join('\n')
    );

    const result = run([log, MARKER, PACKAGE, features]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Features: 2\/2 features installed/);
    assert.match(result.stdout, /ok {6}Clock/);
  });

  test('exits 1 and names the feature that failed', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'logcat.txt');
    const features = path.join(dir, 'features.txt');
    fs.writeFileSync(features, 'Clock\nSponsorBlock\n');
    fs.writeFileSync(
      log,
      [
        line('chromium', '[MyTube] userscript active (20 installs)'),
        line('chromium', '[MyTube] feature Clock=ok'),
        line('chromium', '[MyTube] feature SponsorBlock=failed'),
      ].join('\n')
    );

    const result = run([log, MARKER, PACKAGE, features]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /features: feature\(s\) failed to install: SponsorBlock/);
    assert.match(result.stderr, /failed {2}SponsorBlock/);
  });

  test('comments and blank lines in the features file are ignored', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, 'logcat.txt');
    const features = path.join(dir, 'features.txt');
    fs.writeFileSync(features, '# the features\n\nClock\n');
    fs.writeFileSync(
      log,
      [line('chromium', '[MyTube] userscript active (1 installs)'), line('chromium', '[MyTube] feature Clock=ok')].join(
        '\n'
      )
    );

    assert.equal(run([log, MARKER, PACKAGE, features]).status, 0);
  });

  test('exits 2 when the features file is unreadable', () => {
    assert.equal(run(['/dev/null', MARKER, PACKAGE, '/nonexistent/features.txt']).status, 2);
  });
});
