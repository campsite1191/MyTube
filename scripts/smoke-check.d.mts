/**
 * Types for `scripts/smoke-check.mjs`, which the smoke-test assertions import
 * directly. The script is plain ESM so the workflow can run it with `node`
 * without a build step; this declaration is what makes it typed for tests.
 */

/** The result of scanning a logcat dump. */
export interface LogcatCheckResult {
  /** True when the startup marker was found. */
  ok: boolean;
  /** A short human-readable reason, printed by the CLI and asserted in tests. */
  reason: string;
  /** The logcat line containing the marker, trimmed, or null. */
  markerLine: string | null;
  /** How many lines were scanned. */
  lines: number;
}

/** The fixed failure reasons, so tests assert against names rather than prose. */
export declare const FAILURE_REASONS: {
  readonly unreadable: string;
  readonly empty: string;
  readonly crashed: string;
  readonly missingMarker: string;
};

/**
 * Scans a logcat dump for the evidence that the userscript booted.
 *
 * @param log - The captured logcat text; a non-string (an empty read) is
 *   reported as "nothing captured" rather than throwing.
 * @param marker - The startup line the userscript logs.
 * @param packageName - The app's package, used to spot a crash.
 */
export declare function checkLogcat(log: string | null | undefined, marker: string, packageName: string): LogcatCheckResult;

/**
 * The lines worth printing when a run fails: crashes, then the app's own lines.
 *
 * @param log - The captured logcat text.
 * @param packageName - The app's package.
 * @param limit - How many trailing lines to keep.
 */
export declare function failureContext(log: string, packageName: string, limit?: number): string[];

/** Marker prefix the userscript logs for each feature install. */
export declare const FEATURE_LINE_PREFIX: string;

/**
 * Parses the per-feature install reports out of a logcat dump. A name that
 * reported both states ends up `failed`, because one failure means broken.
 *
 * @param log - The captured logcat text.
 */
export declare function parseFeatureResults(log: string | null | undefined): Map<string, 'ok' | 'failed'>;

/** The outcome of comparing reported features against the build's install table. */
export interface FeatureCheckResult {
  /** True only when every expected feature reported `ok`. */
  ok: boolean;
  /** A short reason, printed by the CLI and asserted in tests. */
  reason: string;
  /** Features that reported `ok`. */
  passed: string[];
  /** Features that reported `failed`. */
  failed: string[];
  /** Features that never reported at all. */
  missing: string[];
  /** Features that reported but are not in this build's table. */
  unexpected: string[];
}

/**
 * Compares the features that reported against the features this build
 * installs. An empty `expected` list fails rather than passing vacuously.
 *
 * @param log - The captured logcat text.
 * @param expected - Feature names from the build's install tables.
 */
export declare function checkFeatures(log: string | null | undefined, expected: readonly string[]): FeatureCheckResult;
