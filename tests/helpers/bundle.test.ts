import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { BUNDLE_RELATIVE_PATH, bundleProblems, newestSourceMtime, readBundleSource } from './bundle.ts';

/** A throwaway repository root with `mods/core` sources and an optional bundle. */
function makeRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'mods', 'core'), { recursive: true });
  fs.mkdirSync(path.join(root, 'mods', 'dist'), { recursive: true });
  return root;
}

function write(file: string, contents: string, mtimeSeconds: number): void {
  fs.writeFileSync(file, contents);
  fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
}

describe('bundle freshness guard', () => {
  test('reports a missing bundle so the e2e suite never runs against nothing', (t) => {
    const root = makeRoot(t);
    write(path.join(root, 'mods', 'core', 'a.ts'), 'export {};', 1_000);

    assert.deepEqual(bundleProblems(root), [
      `${BUNDLE_RELATIVE_PATH} is missing; run \`npm run build:js\` before testing.`,
    ]);
    assert.throws(() => readBundleSource(root), /is missing; run `npm run build:js`/);
  });

  test('reports a bundle older than the newest source, so edited code cannot pass silently', (t) => {
    const root = makeRoot(t);
    write(path.join(root, 'mods', 'dist', 'userscript.js'), 'bundle', 1_000);
    write(path.join(root, 'mods', 'core', 'a.ts'), 'export {};', 2_000);

    assert.deepEqual(bundleProblems(root), [
      `${BUNDLE_RELATIVE_PATH} is older than the newest source under mods/; run \`npm run build:js\`.`,
    ]);
    assert.throws(() => readBundleSource(root), /older than the newest source/);
  });

  test('accepts a bundle at least as new as every runtime source and ignores non-source directories', (t) => {
    const root = makeRoot(t);
    write(path.join(root, 'mods', 'core', 'a.ts'), 'export {};', 1_000);
    write(path.join(root, 'mods', 'dist', 'userscript.js'), 'bundle', 2_000);
    // Dependency and build directories are not runtime sources: a fresh
    // install must not look like a source edit.
    fs.mkdirSync(path.join(root, 'mods', 'node_modules'), { recursive: true });
    write(path.join(root, 'mods', 'node_modules', 'dep.ts'), 'export {};', 5_000);

    assert.equal(newestSourceMtime(root), 1_000_000);
    assert.deepEqual(bundleProblems(root), []);
    assert.equal(readBundleSource(root), 'bundle');
  });
});
