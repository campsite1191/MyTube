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

function main(argv) {
  const [logPath, marker, packageName] = argv;
  if (!logPath || !marker || !packageName) {
    console.error('usage: node scripts/smoke-check.mjs <logcat-file> <startup-marker> <package>');
    return 2;
  }

  let log;
  try {
    log = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    console.error(`Smoke check FAILED: ${FAILURE_REASONS.unreadable} (${logPath}: ${error.message})`);
    return 2;
  }

  const result = checkLogcat(log, marker, packageName);
  if (result.ok) {
    console.log(`Smoke check passed: ${result.markerLine}`);
    console.log(`(${result.lines} logcat lines scanned)`);
    return 0;
  }

  console.error(`Smoke check FAILED: ${result.reason}`);
  console.error(`(${result.lines} logcat lines scanned, looking for ${JSON.stringify(marker)})`);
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
