import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getFileDiff, hasContextLineContaining, loadPatch } from '../helpers/patch-parser.ts';

const PATCH_NAME = '03-browser-features.patch';

function assertFeatureDefaultFlipped(featureIdentifier: string, expectedNewDefault: string): void {
  const featuresCc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/browser/features.cc');
  const matchingHunk = featuresCc.hunks.find((hunk) =>
    hunk.rawLines.some((line) => line.includes(`BASE_FEATURE(${featureIdentifier},`))
  );
  assert.ok(matchingHunk, `Expected hunk touching BASE_FEATURE(${featureIdentifier}, ...)`);
  assert.equal(
    matchingHunk.added.some((line) => line.includes(expectedNewDefault)),
    true,
    `Expected ${featureIdentifier} to be flipped to ${expectedNewDefault}`
  );
}

describe(PATCH_NAME, () => {
  test('owns solely cobalt/browser/features.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()], ['cobalt/browser/features.cc']);
  });

  test('[CP-03-01] leaves the splash-screen default to upstream: the manifest meta-data owns it', () => {
    // Patch 05 turns the splash off through cobalt.ENABLE_SPLASH_SCREEN, which
    // makes the activity append --enable-features=DisableSplashScreen. Flipping
    // the feature default here as well would be a second knob for one behaviour.
    const featuresCc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/browser/features.cc');
    const splashHunk = featuresCc.hunks.find((hunk) =>
      hunk.rawLines.some((line) => line.includes('BASE_FEATURE(kDisableSplashScreen,'))
    );
    assert.equal(splashHunk, undefined, 'kDisableSplashScreen must not be patched');
  });

  test('[CP-03-02] disables Android kEnablePictureInPicture by default', () => {
    assertFeatureDefaultFlipped('kEnablePictureInPicture', 'base::FEATURE_DISABLED_BY_DEFAULT');
  });

  test('[CP-03-03] disables hang-watcher thread dump, VAS metrics, and process-state summary samplers', () => {
    assertFeatureDefaultFlipped('kHangWatchRendererThreadDump', 'base::FEATURE_DISABLED_BY_DEFAULT');
    assertFeatureDefaultFlipped('kCobaltVirtualAddressSpaceMetrics', 'base::FEATURE_DISABLED_BY_DEFAULT');
    assertFeatureDefaultFlipped('kCobaltProcessStateSummary', 'base::FEATURE_DISABLED_BY_DEFAULT');
  });

  test("[CP-03-04] leaves kEnableCobaltMemoryPressureEvaluator at upstream's disabled default", () => {
    // The evaluator polls memory and reacts to pressure; on a 32-bit device that
    // is a cost we do not take on. It stays off, and the thresholds around it
    // stay untouched.
    const featuresCc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/browser/features.cc');
    const evaluatorHunk = featuresCc.hunks.find((hunk) =>
      hunk.rawLines.some((line) => line.includes('BASE_FEATURE(kEnableCobaltMemoryPressureEvaluator,'))
    );
    assert.equal(evaluatorHunk, undefined, 'kEnableCobaltMemoryPressureEvaluator must not be patched');
    assert.equal(hasContextLineContaining(featuresCc, '"moderate_fraction", 0.85'), false);
  });

  test('[CP-03-05] enables kCobaltStartupPreconnect and kCobaltFlushHttpServerPropertiesOnPause together', () => {
    assertFeatureDefaultFlipped('kCobaltStartupPreconnect', 'base::FEATURE_ENABLED_BY_DEFAULT');
    // Flushing on pause persists Alt-Svc and broken-QUIC marks before a
    // background kill; with --disable-quic removed (patch 07) that is what stops
    // a QUIC-hostile network from being re-probed on every cold start.
    assertFeatureDefaultFlipped('kCobaltFlushHttpServerPropertiesOnPause', 'base::FEATURE_ENABLED_BY_DEFAULT');
    const featuresCc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/browser/features.cc');
    const lastHunk = featuresCc.hunks.at(-1);
    assert.ok(lastHunk);
    assert.equal(
      lastHunk.added.length === 2 && lastHunk.removed.length === 2,
      true,
      'the two flips must share the hunk that follows kCobaltStartupPreconnect'
    );
  });

  test('[CP-03-06] enables kCobaltFreezeOnBackground by default', () => {
    assertFeatureDefaultFlipped('kCobaltFreezeOnBackground', 'base::FEATURE_ENABLED_BY_DEFAULT');
  });

  test('[CP-03-07] enables kCobaltSkipTrustedHeaderClient by default (preserved on 27.lts.stable)', () => {
    // Upstream enabled this by default on 27.lts in Dec 2026 (PR #13924: passes
    // client-hint headers once at startup instead of a TrustedURLLoaderHeaderClient
    // doing Browser UI-thread Mojo IPC round-trips on every HTTP request).
    // 27.lts.stable predates that change, so the patch flips it to keep the
    // shipped behavior and the verifier's Domain 03 end state.
    assertFeatureDefaultFlipped('kCobaltSkipTrustedHeaderClient', 'base::FEATURE_ENABLED_BY_DEFAULT');
  });
});
