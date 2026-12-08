/**
 * Prints the feature names this build installs, one per line, so the device
 * smoke test verifies the features the code actually has rather than a list
 * copied into the workflow.
 *
 * Importing `mods/index.ts` is safe outside a browser: `bootstrapMods()`
 * returns immediately when there is no `window`, so no install runs.
 *
 * Usage: node scripts/list-features.mjs [--json]
 */
import { INSTALLED_FEATURES } from '../mods/index.ts';

const asJson = process.argv.includes('--json');
if (asJson) {
  console.log(JSON.stringify(INSTALLED_FEATURES, null, 2));
} else {
  for (const name of INSTALLED_FEATURES) console.log(name);
}
