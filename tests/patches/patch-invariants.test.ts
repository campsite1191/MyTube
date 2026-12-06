import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  getFileDiff,
  hasAddedLineContaining,
  hasContextLineContaining,
  hasRemovedLineContaining,
  loadAllPatches,
  PATCHES_DIR,
} from '../helpers/patch-parser.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
const PATCH_TESTS_DIR = import.meta.dirname;

const EXPECTED_PATCH_NAMES = [
  '01-build-and-packaging.patch',
  '02-privacy-and-telemetry.patch',
  '03-browser-features.patch',
  '04-userscript-and-csp.patch',
  '05-android-manifest-and-res.patch',
  '06-android-activity-and-lifecycle.patch',
  '07-runtime-flags-and-cache.patch',
  '08-starboard-and-media.patch',
];

describe('Cobalt patch overlay global invariants (CP-INV-01..07 & exclusions; rationale in the private MySpecs repo)', () => {
  test('[CP-INV-01] lint_patches.yml and package.json wire scripts/verify-patches.py with strict zero-offset check', () => {
    const verifierPath = path.join(ROOT_DIR, 'scripts', 'verify-patches.py');
    assert.equal(fs.existsSync(verifierPath), true, 'Missing scripts/verify-patches.py');
    const verifierSrc = fs.readFileSync(verifierPath, 'utf8');
    assert.equal(
      verifierSrc.includes('--unidiff-zero'),
      true,
      'verify-patches.py must enforce git apply --unidiff-zero (zero hunk offset)'
    );

    const lintPatchesYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'lint_patches.yml'), 'utf8');
    assert.equal(
      lintPatchesYml.includes('scripts/verify-patches.py'),
      true,
      'lint_patches.yml must execute scripts/verify-patches.py'
    );

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.equal(
      pkg.scripts?.['test:patches:upstream']?.includes('scripts/verify-patches.py'),
      true,
      'package.json must expose test:patches:upstream running scripts/verify-patches.py'
    );
  });

  test('[CP-INV-02] enforces strict single-owner file rule across all patches (zero shared target files)', () => {
    const patches = loadAllPatches();
    const ownerByTarget = new Map<string, string>();
    const collisions: string[] = [];

    for (const patch of patches) {
      assert.ok(patch.files.size > 0, `${patch.fileName} must patch at least one file`);
      for (const [targetPath, fileDiff] of patch.files) {
        assert.ok(fileDiff.hunks.length > 0, `${patch.fileName}: "${targetPath}" has zero hunks`);
        const existingOwner = ownerByTarget.get(targetPath);
        if (existingOwner) {
          collisions.push(`${targetPath} touched by both ${existingOwner} and ${patch.fileName}`);
        } else {
          ownerByTarget.set(targetPath, patch.fileName);
        }
      }
    }

    assert.deepEqual(collisions, [], `Cross-patch file ownership violation(s): ${collisions.join('; ')}`);
    assert.equal(ownerByTarget.size, 27, 'Expected exactly 27 disjoint upstream files across 01–08');
  });

  test('[CP-INV-03] enforces contiguous 01–08 patch numbering and bidirectional 1:1 test mirror in tests/patches/', () => {
    const patchFiles = fs
      .readdirSync(PATCHES_DIR)
      .filter((f) => f.endsWith('.patch'))
      .sort();
    assert.deepEqual(patchFiles, EXPECTED_PATCH_NAMES);

    const testFiles = fs
      .readdirSync(PATCH_TESTS_DIR)
      .filter((f) => f.endsWith('.test.ts') && f !== 'patch-invariants.test.ts')
      .sort();
    const expectedTests = EXPECTED_PATCH_NAMES.map((p) => p.replace(/\.patch$/, '.test.ts'));
    assert.deepEqual(testFiles, expectedTests);
  });

  test('[CP-INV-04] excludes fragile directory/target deletion patches such as legacy patches/15', () => {
    assert.equal(fs.existsSync(path.join(PATCHES_DIR, '15-strip-telemetry-crashpad-and-apk-bloat.patch')), false);
  });

  test('[CP-INV-05] preserves build_apk.yml sed placeholders for version_code, version_name, and signing SHA-256', () => {
    const patches = loadAllPatches();
    const patch01 = patches.find((p) => p.fileName === '01-build-and-packaging.patch');
    const patch06 = patches.find((p) => p.fileName === '06-android-activity-and-lifecycle.patch');
    assert.ok(patch01 && patch06);

    const buildGn = getFileDiff(patch01, 'cobalt/android/BUILD.gn');
    assert.equal(hasAddedLineContaining(buildGn, 'version_code = "1"'), true);
    assert.equal(hasAddedLineContaining(buildGn, 'version_name = "1.0.0"'), true);

    const activity = getFileDiff(patch06, 'cobalt/android/apk/app/src/main/java/dev/cobalt/coat/CobaltActivity.java');
    assert.equal(hasAddedLineContaining(activity, '"__BUILD_TIME_SHA256__"'), true);
  });

  test('[CP-INV-06] patches contain no consumer TV brand or personal identifiers', () => {
    const bannedPatterns = [/hisense/i, /campsite1191/i];
    for (const patch of loadAllPatches()) {
      for (const re of bannedPatterns) {
        assert.doesNotMatch(
          patch.raw,
          re,
          `${patch.fileName} must not contain brand or personal identifier matching ${re}`
        );
      }
    }
  });

  test('[CP-INV-07] preserves protected baselines and excludes all rejected overrides across every patch', () => {
    const patches = loadAllPatches();
    const allTargets = new Set<string>();

    // CodecThreadImprovements, TrivialOptimizations, and SkipFlushOnDecoderTeardown
    // were approved for enablement on Dec 6, 2026; patch 08 tests/verifier pin them on.
    const forbiddenAddedTokens = [
      'keystore_path =',
      'kEvictMemoryCacheOnCriticalMemoryPressure',
      'kDefaultForceGpuMemAvailableMb[] = "80"',
      'constexpr int kVideoBufferBudget4KHdr =',
      'CobaltBypassMojoForMedia',
      'kMediaBypassMojoForMedia',
      'ForceFlushAudioTrackDuringReset',
      'ForceFlushDecoderDuringReset',
      'ForceResetAudioDecoder',
      'ReleaseVideoFramesAfterAudioStarts',
      'kMediaEnableFlushDuringSeek',
      'kMediaEnableResetAudioDecoder',
      'kMediaFlushAudioTrackDuringSeek',
      'kMediaIgnoreStaleRenderedFramesAfterSeek',
      'kCobaltBypassResourceLoadScheduler.name);',
      'kCobaltBypassHTMLPreloadScanner.name);',
      // Removed Dec 6, 2026: keep these four defaults behind upstream gates.
      'js_flags.push_back(v8_switches::kMinorMs);',
      'js_flags.push_back(v8_switches::kFlushBytecode);',
      'enable_features.emplace_back(kAreaBasedVideoBufferBudgetFeature);',
      'cmd_line, switches::kAllowCriticalMemoryPressureHandlingInForeground);',
    ];

    for (const patch of patches) {
      for (const [targetPath, fileDiff] of patch.files) {
        allTargets.add(targetPath);
        for (const token of forbiddenAddedTokens) {
          assert.equal(
            hasAddedLineContaining(fileDiff, token),
            false,
            `${patch.fileName} (${targetPath}) must not add excluded override: ${token}`
          );
        }
        assert.equal(
          hasRemovedLineContaining(fileDiff, 'features::kSmallerInterestArea.name'),
          false,
          `${patch.fileName} (${targetPath}) must not remove kSmallerInterestArea`
        );
      }
    }

    for (const excludedTarget of [
      'media/audio/BUILD.gn',
      'media/gpu/BUILD.gn',
      'media/base/media_switches.cc',
      'media/base/starboard/experimental_features.h',
    ]) {
      assert.equal(
        allTargets.has(excludedTarget),
        false,
        `Excluded target file must not be patched: ${excludedTarget}`
      );
    }

    // Patch 08 restores the AAudio pull-sink default (MySpecs D1, decided Dec 3, 2026):
    // the NDK audio mode must default to kPullSink, not kDisabled.
    const patch08 = patches.find((p) => p.fileName === '08-starboard-and-media.patch');
    assert.ok(patch08);
    const audioFactory = getFileDiff(patch08, 'starboard/android/shared/player_components_factory.cc');
    assert.equal(hasAddedLineContaining(audioFactory, '.value_or(static_cast<int>(NdkAudioMode::kPullSink)));'), true);
    assert.equal(
      hasRemovedLineContaining(audioFactory, '.value_or(static_cast<int>(NdkAudioMode::kDisabled)));'),
      true
    );

    const patch07 = patches.find((p) => p.fileName === '07-runtime-flags-and-cache.patch');
    assert.ok(patch07);
    const flagMap = getFileDiff(patch07, 'cobalt/android/androidtv_flag_map.cc');
    assert.equal(
      hasContextLineContaining(flagMap, 'constexpr char kDefaultMaxOldSpaceSizeMb[] = "512";') ||
        !hasRemovedLineContaining(flagMap, 'kDefaultMaxOldSpaceSizeMb'),
      true
    );
    assert.equal(hasRemovedLineContaining(flagMap, 'kDefaultForceGpuMemAvailableMb'), false);

    const switchDefaults = getFileDiff(patch07, 'cobalt/app/cobalt_switch_defaults_android.cc');
    assert.equal(hasAddedLineContaining(switchDefaults, '"--no-decommit-pooled-pages"'), true);
  });
});
