import fs from 'node:fs';
import path from 'node:path';

/** Built userscript the e2e harness executes (gitignored; produced by `npm run build:js`). */
export const BUNDLE_RELATIVE_PATH = 'mods/dist/userscript.js';

/** Directories under `mods/` that never hold runtime sources. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist']);

function collectTypeScriptFiles(directory: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) collectTypeScriptFiles(path.join(directory, entry.name), files);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

/** Newest modification time across the runtime sources under `mods/`, or 0 when there are none. */
export function newestSourceMtime(rootDir: string): number {
  let newest = 0;
  for (const file of collectTypeScriptFiles(path.join(rootDir, 'mods'))) {
    newest = Math.max(newest, fs.statSync(file).mtimeMs);
  }
  return newest;
}

/**
 * Why the built bundle cannot be trusted for this run, or `[]` when it exists
 * and is newer than every runtime source. The e2e tests execute the bundle, so
 * a missing one fails confusingly and a stale one is worse: the suite goes
 * green while testing code that no longer matches `mods/`.
 */
export function bundleProblems(rootDir: string): string[] {
  const bundlePath = path.join(rootDir, BUNDLE_RELATIVE_PATH);
  let bundleMtime: number;
  try {
    bundleMtime = fs.statSync(bundlePath).mtimeMs;
  } catch {
    return [`${BUNDLE_RELATIVE_PATH} is missing; run \`npm run build:js\` before testing.`];
  }
  if (bundleMtime < newestSourceMtime(rootDir)) {
    return [`${BUNDLE_RELATIVE_PATH} is older than the newest source under mods/; run \`npm run build:js\`.`];
  }
  return [];
}

/**
 * Reads the built bundle the e2e suite executes, refusing to run against a
 * missing or stale build so a green suite always reflects the current sources.
 *
 * @param rootDir - Repository root.
 * @returns The bundle's source text.
 */
export function readBundleSource(rootDir: string): string {
  const problems = bundleProblems(rootDir);
  if (problems.length > 0) throw new Error(problems.join(' '));
  return fs.readFileSync(path.join(rootDir, BUNDLE_RELATIVE_PATH), 'utf8');
}
