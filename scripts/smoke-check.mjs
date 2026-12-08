/**
 * Decides whether a logcat dump proves the userscript booted on the device.
 *
 * Split out of the workflow so the decision is readable, testable and the same
 * on every run. The workflow captures the log; this says pass or fail.
 *
 * Usage: node scripts/smoke-check.mjs <logcat-file> <startup-marker> <package>
 * Exit codes: 0 the marker was found, 1 it was not, 2 usage/IO error.
 */
import fs from 'node:fs';

/** Reasons a log can fail, in the order they are worth reporting. */
export const FAILURE_REASONS = {
  unreadable: 'the logcat file could not be read',
  empty: 'logcat captured nothing, so the app never started',
  crashed: 'the app process died during startup',
  missingMarker: 'the userscript startup marker never appeared',
};

/**
 * Scans a logcat dump for the evidence that the mod booted.
 *
 * @param {string} log - The captured logcat text.
 * @param {string} marker - The startup line the userscript logs, e.g. `[MyTube] userscript active`.
 * @param {string} packageName - The app's package, used to spot a crash.
 * @returns {{ ok: boolean, reason: string, markerLine: string | null, lines: number }}
 */
export function checkLogcat(log, marker, packageName) {
  const text = typeof log === 'string' ? log : '';
  const lines = text === '' ? [] : text.split('\n');

  if (text.trim() === '') {
    return { ok: false, reason: FAILURE_REASONS.empty, markerLine: null, lines: 0 };
  }

  const markerLine = lines.find((line) => line.includes(marker)) ?? null;
  if (markerLine !== null) {
    return { ok: true, reason: 'startup marker found', markerLine: markerLine.trim(), lines: lines.length };
  }

  // A crash is a more useful diagnosis than a missing marker, so it wins when
  // both are true: "it crashed" tells you where to look.
  const crashed = lines.some(
    (line) =>
      (line.includes('FATAL EXCEPTION') && line.includes(packageName)) ||
      line.includes(`Process ${packageName} has died`) ||
      line.includes(`Force finishing activity ${packageName}/`)
  );
  if (crashed) {
    return { ok: false, reason: FAILURE_REASONS.crashed, markerLine: null, lines: lines.length };
  }

  return { ok: false, reason: FAILURE_REASONS.missingMarker, markerLine: null, lines: lines.length };
}

/** Marker prefix the userscript logs for each feature install. */
export const FEATURE_LINE_PREFIX = '[MyTube] feature ';

/**
 * Parses the per-feature install reports out of a logcat dump.
 *
 * The userscript logs `[MyTube] feature <Name>=ok` after a successful install
 * and `=failed` when the install threw. A name can appear more than once (a
 * feature may be installed again after a reload); `failed` wins, because one
 * failure means the feature is not working.
 *
 * @param {string} log - The captured logcat text.
 * @returns {Map<string, 'ok' | 'failed'>} The last-seen state per feature.
 */
export function parseFeatureResults(log) {
  const results = new Map();
  const text = typeof log === 'string' ? log : '';
  for (const line of text.split('\n')) {
    const at = line.indexOf(FEATURE_LINE_PREFIX);
    if (at === -1) continue;
    const rest = line.slice(at + FEATURE_LINE_PREFIX.length);
    const match = /^([A-Za-z0-9_]+)=(ok|failed)\b/.exec(rest);
    if (!match) continue;
    const name = match[1];
    const state = match[2];
    if (results.get(name) === 'failed') continue;
    results.set(name, state);
  }
  return results;
}

/**
 * Compares the features that reported against the features this build installs.
 *
 * An empty `expected` list is a failure, not a pass: a build that installs
 * nothing would otherwise "verify" every feature vacuously.
 *
 * @param {string} log - The captured logcat text.
 * @param {readonly string[]} expected - Feature names from the build's install tables.
 * @returns {{ ok: boolean, reason: string, ok_: string[], failed: string[], missing: string[], unexpected: string[] }}
 */
export function checkFeatures(log, expected) {
  const names = Array.isArray(expected) ? expected.filter((n) => typeof n === 'string' && n !== '') : [];
  if (names.length === 0) {
    return {
      ok: false,
      reason: 'no expected features were given, so nothing was verified',
      passed: [],
      failed: [],
      missing: [],
      unexpected: [],
    };
  }

  const results = parseFeatureResults(log);
  const passed = [];
  const failed = [];
  const missing = [];
  for (const name of names) {
    const state = results.get(name);
    if (state === 'ok') passed.push(name);
    else if (state === 'failed') failed.push(name);
    else missing.push(name);
  }
  const expectedSet = new Set(names);
  const unexpected = [...results.keys()].filter((name) => !expectedSet.has(name));

  if (failed.length > 0) {
    return {
      ok: false,
      reason: `feature(s) failed to install: ${failed.join(', ')}`,
      passed,
      failed,
      missing,
      unexpected,
    };
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `feature(s) never reported: ${missing.join(', ')}`,
      passed,
      failed,
      missing,
      unexpected,
    };
  }
  return {
    ok: true,
    reason: `${passed.length}/${names.length} features installed`,
    passed,
    failed,
    missing,
    unexpected,
  };
}

/** The lines worth printing when a run fails: crashes, then the app's own log lines. */
export function failureContext(log, packageName, limit = 40) {
  const lines = (typeof log === 'string' ? log : '').split('\n');
  const interesting = lines.filter(
    (line) =>
      line.includes(packageName) ||
      line.includes('FATAL EXCEPTION') ||
      line.includes('[MyTube]') ||
      line.includes('[Bootstrap]') ||
      line.includes('chromium') ||
      line.includes('console')
  );
  return interesting.slice(-limit);
}

/**
 * Reads the expected feature names: one per line, `#` comments and blanks
 * ignored. An unreadable file is an error, not an empty list — an empty list
 * would pass the feature check without verifying anything.
 */
function readExpectedFeatures(path) {
  const text = fs.readFileSync(path, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function main(argv) {
  const [logPath, marker, packageName, featuresPath] = argv;
  if (!logPath || !marker || !packageName) {
    console.error('usage: node scripts/smoke-check.mjs <logcat-file> <startup-marker> <package> [features-file]');
    return 2;
  }

  let log;
  try {
    log = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    console.error(`Smoke check FAILED: ${FAILURE_REASONS.unreadable} (${logPath}: ${error.message})`);
    return 2;
  }

  let expected = [];
  if (featuresPath) {
    try {
      expected = readExpectedFeatures(featuresPath);
    } catch (error) {
      console.error(`Smoke check FAILED: cannot read features file (${featuresPath}: ${error.message})`);
      return 2;
    }
  }

  const startup = checkLogcat(log, marker, packageName);
  const features = expected.length > 0 ? checkFeatures(log, expected) : null;

  const failures = [];
  if (!startup.ok) failures.push(`startup: ${startup.reason}`);
  if (features && !features.ok) failures.push(`features: ${features.reason}`);

  if (failures.length === 0) {
    console.log(`Smoke check passed: ${startup.markerLine}`);
    if (features) {
      console.log(`Features: ${features.reason}`);
      for (const name of features.passed) console.log(`  ok      ${name}`);
    }
    if (features && features.unexpected.length > 0) {
      console.log(`Note: also reported, not in this build's table: ${features.unexpected.join(', ')}`);
    }
    console.log(`(${startup.lines} logcat lines scanned)`);
    return 0;
  }

  for (const failure of failures) console.error(`Smoke check FAILED: ${failure}`);
  if (features) {
    for (const name of features.failed) console.error(`  failed  ${name}`);
    for (const name of features.missing) console.error(`  missing ${name}`);
  }
  console.error(`(${startup.lines} logcat lines scanned)`);
  const context = failureContext(log, packageName);
  if (context.length > 0) {
    console.error('\nRelevant log lines:');
    for (const line of context) console.error(`  ${line}`);
  }
  return 1;
}

if (process.argv[1]?.endsWith('smoke-check.mjs')) {
  process.exit(main(process.argv.slice(2)));
}
