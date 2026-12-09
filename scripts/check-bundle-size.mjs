// Guards the shipped userscript's size against the budget in package.json
// (`bundleSizeBudgetBytes`). The bundle is mmapped and parsed at document-start
// on a TV, so growth costs startup time directly: the budget is a runaway
// guard, set well above the built size so a normal feature never trips it, and
// a CI failure here means something whole arrived (a dependency, a duplicate,
// a sourcemap), not that the bundle grew a few percent.
//
// Usage: node scripts/check-bundle-size.mjs [bundlePath]
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function fail(message) {
  console.error(message);
  process.exit(1);
}

const { bundleSizeBudgetBytes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (!Number.isInteger(bundleSizeBudgetBytes) || bundleSizeBudgetBytes <= 0) {
  fail('package.json: bundleSizeBudgetBytes must be a positive integer');
}

const bundlePath = path.resolve(process.argv[2] ?? path.join(ROOT, 'mods', 'dist', 'userscript.js'));
let size;
try {
  size = fs.statSync(bundlePath).size;
} catch {
  fail(`${path.relative(ROOT, bundlePath)} is missing; run \`npm run build:js\` first.`);
}

const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;
if (size > bundleSizeBudgetBytes) {
  fail(
    `Bundle is ${kib(size)} (${size} bytes), over the ${kib(bundleSizeBudgetBytes)} budget by ` +
      `${kib(size - bundleSizeBudgetBytes)}. Shrink the bundle, or raise bundleSizeBudgetBytes in ` +
      'package.json and say why.'
  );
}
console.log(`Bundle is ${kib(size)} (${size} bytes), within the ${kib(bundleSizeBudgetBytes)} budget.`);
