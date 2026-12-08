import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-bundle-size.mjs');
const BUDGET = (
  JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { bundleSizeBudgetBytes: number }
).bundleSizeBudgetBytes;

/** Writes a bundle of exactly `bytes` and returns its path. */
function makeBundle(dir: string, bytes: number): string {
  const bundle = path.join(dir, 'userscript.js');
  fs.writeFileSync(bundle, Buffer.alloc(bytes, 0x2f));
  return bundle;
}

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

describe('scripts/check-bundle-size.mjs', () => {
  test('declares a positive budget in package.json', () => {
    assert.equal(Number.isInteger(BUDGET), true, 'bundleSizeBudgetBytes must be an integer');
    assert.ok(BUDGET > 0, 'bundleSizeBudgetBytes must be positive');
  });

  test('passes at the budget and reports the size', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-size-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = run([makeBundle(dir, BUDGET)]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /within the .* budget/);
  });

  test('fails one byte over the budget, naming the overshoot', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-size-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = run([makeBundle(dir, BUDGET + 1)]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /over the .* budget by/);
    assert.match(result.stderr, /bundleSizeBudgetBytes/);
  });

  test('fails with the fix when the bundle has not been built', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-size-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = run([path.join(dir, 'missing.js')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is missing; run `npm run build:js` first/);
  });
});
