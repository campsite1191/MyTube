import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { discoverRuntimeModFiles, verifyCoverageSummary } from '../helpers/coverage-verifier.ts';
import { findOwningModule } from '../helpers/module-layout.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');

function extractRunBlocks(yamlContent: string): Array<{ line: number; body: string }> {
  const lines = yamlContent.split('\n');
  const blocks: Array<{ line: number; body: string }> = [];
  let i = 0;

  while (i < lines.length) {
    const lineText = lines[i] ?? '';
    const match = lineText.match(/^(\s*)(?:-\s*)?run:\s*(.*)$/);
    if (!match) {
      i++;
      continue;
    }

    const baseIndent = match[1]?.length ?? 0;
    const inlineValue = (match[2] ?? '').trim();
    if (inlineValue !== '|' && inlineValue !== '>') {
      blocks.push({ line: i + 1, body: inlineValue });
      i++;
      continue;
    }

    const bodyLines: string[] = [];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (next.trim() === '') {
        bodyLines.push('');
        i++;
        continue;
      }
      const nextIndent = next.search(/\S/);
      if (nextIndent <= baseIndent) break;
      bodyLines.push(next);
      i++;
    }
    blocks.push({ line: i + 1, body: bodyLines.join('\n') });
  }

  return blocks;
}

/** Every job of a workflow: job id → its YAML text (from `jobs:` on). */
function workflowJobs(yml: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const lines = yml.split('\n');
  const start = lines.findIndex((line) => /^jobs:$/.test(line));
  assert.notEqual(start, -1, 'workflow must declare jobs');

  let current: string | null = null;
  let body: string[] = [];
  const flush = (): void => {
    if (current !== null) jobs.set(current, body.join('\n'));
    body = [];
  };
  for (const line of lines.slice(start + 1)) {
    const match = line.match(/^ {2}([a-z][a-z0-9-]*):\s*$/);
    if (match) {
      flush();
      current = match[1] ?? null;
      continue;
    }
    if (current !== null) body.push(line);
  }
  flush();
  return jobs;
}

const MOD_SUBDIRS = ['core', 'features', 'transforms', 'ui', 'utils'] as const;

function collectModTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectModTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isRuntimeSpecifierClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.startsWith('type ') || trimmed.startsWith('type{')) return false;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return false;
    const parts = inner
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    return parts.some((part) => !part.startsWith('type '));
  }
  return true;
}

function extractRelativeImports(source: string): Array<{ specifier: string; isRuntime: boolean }> {
  const imports: Array<{ specifier: string; isRuntime: boolean }> = [];
  const stmtRe = /^[ \t]*(?:(import|export)\s+([\s\S]*?)\s+from\s+['"](\.[^'"]+)['"]|import\s+['"](\.[^'"]+)['"])/gm;
  for (const match of source.matchAll(stmtRe)) {
    if (match[4]) {
      imports.push({ specifier: match[4], isRuntime: true });
      continue;
    }
    const clause = match[2] ?? '';
    const specifier = match[3] ?? '';
    imports.push({ specifier, isRuntime: isRuntimeSpecifierClause(clause) });
  }
  return imports;
}

function findRuntimeCycles(nodes: readonly string[], adjacency: Map<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (v: string): void => {
    const vIdx = index++;
    indices.set(v, vIdx);
    lowlinks.set(v, vIdx);
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        const vLow = lowlinks.get(v) ?? 0;
        const wLow = lowlinks.get(w) ?? 0;
        if (wLow < vLow) lowlinks.set(v, wLow);
      } else if (onStack.has(w)) {
        const vLow = lowlinks.get(v) ?? 0;
        const wIdx = indices.get(w) ?? 0;
        if (wIdx < vLow) lowlinks.set(v, wIdx);
      }
    }

    if ((lowlinks.get(v) ?? 0) === vIdx) {
      const scc: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop();
        if (member !== undefined) {
          onStack.delete(member);
          scc.push(member);
        }
      } while (member !== undefined && member !== v);

      if (scc.length > 1 || (scc.length === 1 && adjacency.get(v)?.has(v))) {
        cycles.push(scc);
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles;
}

describe('Repository, CI workflow & module invariants', () => {
  test('[M6] CI workflows reference actions by version tag, keep the keystore out of third-party jobs, avoid npx --yes and raw input interpolation, pin retry cobalt_sha, and set monotonic version_code', () => {
    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const workflowFiles = fs
      .readdirSync(workflowsDir)
      .filter((f) => f.endsWith('.yml'))
      .sort();

    // `owner/action@ref`: a ref is required, and it must not be a commit SHA.
    // The repository references actions by version tag (or, where an action
    // publishes none, by branch); a 40-char hex ref is a pin and is rejected.
    const ACTION_REF = /^[^@\s]+@([^@\s]+)$/;
    const SHA_REF = /^[0-9a-f]{40}$/i;
    const KEYSTORE_SECRET = 'secrets.ANDROID_KEYSTORE_BASE64';

    for (const file of workflowFiles) {
      const content = fs.readFileSync(path.join(workflowsDir, file), 'utf8');

      for (const match of content.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
        const ref = match[1] ?? '';
        const action = ACTION_REF.exec(ref);
        assert.ok(action, `${file}: action "${ref}" must be referenced as owner/action@ref`);
        assert.doesNotMatch(action[1] ?? '', SHA_REF, `${file}: action "${ref}" must not be pinned to a commit SHA`);
      }

      // The signing keystore may only be read by a job that runs no
      // third-party action, so a compromised action can never reach it.
      for (const [job, body] of workflowJobs(content)) {
        if (!body.includes(KEYSTORE_SECRET)) continue;
        for (const match of body.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
          const action = (match[1] ?? '').split('@')[0] ?? '';
          assert.ok(
            action.startsWith('actions/'),
            `${file}: job "${job}" holds the keystore but runs third-party action "${match[1]}"`
          );
        }
      }

      assert.equal(content.includes('npx --yes'), false, `${file} must not run unpinned npx --yes`);

      for (const block of extractRunBlocks(content)) {
        assert.doesNotMatch(
          block.body,
          /\$\{\{\s*inputs\./,
          `${file} line ${block.line}: must bind workflow inputs via env: instead of interpolating into run:`
        );
      }
    }

    const buildApkYml = fs.readFileSync(path.join(workflowsDir, 'build_apk.yml'), 'utf8');
    const retrySectionMatch = buildApkYml.match(/gh workflow run build_apk\.yml[\s\S]{0,400}/);
    assert.ok(retrySectionMatch, 'Expected Auto-Retry gh workflow run invocation in build_apk.yml');
    assert.match(retrySectionMatch[0], /-f\s+cobalt_sha=/, 'Auto-retry must pin cobalt_sha across retry attempts');

    const patch01 = fs.readFileSync(path.join(ROOT_DIR, 'patches', '01-build-and-packaging.patch'), 'utf8');
    const hotswapYml = fs.readFileSync(path.join(workflowsDir, 'hotswap_js.yml'), 'utf8');
    assert.equal(
      buildApkYml.includes('target_commitish:') || hotswapYml.includes('target_commitish:'),
      false,
      'Release steps should omit target_commitish so GITHUB_TOKEN tags HEAD instead of hitting 403 on older commits'
    );
    // Patch 01 seeds the placeholder version fields the workflows overwrite.
    // Each workflow must actually rewrite them: a build that kept the
    // placeholder would ship versionCode 1, and Android would refuse the
    // install as a downgrade.
    assert.match(patch01, /^\+ {2}version_code = "1"$/m, 'patch 01 must seed the version_code placeholder');
    assert.match(patch01, /^\+ {2}version_name = "1\.0\.0"$/m, 'patch 01 must seed the version_name placeholder');

    /** The single `sed -i` line in `yml` that rewrites `field`. */
    const sedLineFor = (yml: string, field: string): string => {
      const matches = yml.split('\n').filter((line) => line.includes('sed -i') && line.includes(field));
      assert.equal(matches.length, 1, `expected exactly one sed line rewriting ${field}`);
      return matches[0] ?? '';
    };
    const versionCodeSed = sedLineFor(buildApkYml, 'version_code');
    assert.ok(versionCodeSed.includes('version_code = \\"1\\"'), 'build must start from the version_code placeholder');
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      versionCodeSed.includes('version_code = \\"${BUILD_NUMBER}\\"'),
      'build_apk.yml must rewrite version_code to the reserved r-number'
    );
    const versionNameSed = sedLineFor(buildApkYml, 'version_name');
    assert.ok(
      versionNameSed.includes('version_name = \\"1.0.0\\"'),
      'build must start from the version_name placeholder'
    );
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      versionNameSed.includes('version_name = \\"1.0.0.${VERSION_SUFFIX}\\"'),
      'build_apk.yml must rewrite version_name to the reserved r-number'
    );
    assert.match(
      hotswapYml,
      /python3 scripts\/set_apk_version\.py bump base\.apk "\$BUILD_NUMBER"/,
      'hotswap_js.yml must bump the released APK to the reserved r-number'
    );
  });

  test('[M7] upstream cobalt ref stays dynamic: verify-patches resolves 27.lts.stable HEAD and nothing defaults to a pinned SHA', () => {
    const verifyScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'verify-patches.py'), 'utf8');
    assert.equal(
      /^\s*default="[0-9a-f]{40}"/m.test(verifyScript),
      false,
      'verify-patches.py must not default to a hardcoded commit SHA'
    );
    assert.match(
      verifyScript,
      /ls-remote/,
      'verify-patches.py must resolve the upstream HEAD at run time via git ls-remote'
    );

    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const buildApkLines = fs.readFileSync(path.join(workflowsDir, 'build_apk.yml'), 'utf8').split('\n');
    const keyIndex = buildApkLines.findIndex((line) => /^ {6}cobalt_sha:$/.test(line));
    assert.ok(keyIndex >= 0, 'build_apk.yml must declare a cobalt_sha input');
    let workflowDefault = '';
    for (const line of buildApkLines.slice(keyIndex + 1)) {
      if (/^ {6}\S/.test(line)) break; // next input key at the same indent level
      const defaultMatch = line.match(/^ {8}default:\s*(\S*)/);
      if (defaultMatch) {
        workflowDefault = (defaultMatch[1] ?? '').replace(/^['"]|['"]$/g, '');
        break;
      }
    }
    assert.equal(
      workflowDefault,
      '',
      'build_apk.yml must resolve the cobalt ref at run time, never default to a pinned SHA'
    );

    const lintPatchesYml = fs.readFileSync(path.join(workflowsDir, 'lint_patches.yml'), 'utf8');
    assert.match(
      lintPatchesYml,
      /run: python3? scripts\/verify-patches\.py\s*$/m,
      'lint_patches.yml must run verify-patches.py without overriding the resolved ref'
    );
  });

  test('[M8] release workflows share one r-number sequence: shared concurrency group, allocate-before-build, no publish-time recompute', () => {
    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const buildApk = fs.readFileSync(path.join(workflowsDir, 'build_apk.yml'), 'utf8');
    const hotswap = fs.readFileSync(path.join(workflowsDir, 'hotswap_js.yml'), 'utf8');

    /** Text of one `jobs.<id>:` block, up to the next job key. */
    const jobSection = (yml: string, job: string): string => {
      const start = yml.indexOf(`\n  ${job}:`);
      assert.notEqual(start, -1, `expected a ${job} job`);
      const rest = yml.slice(start + 1);
      const next = rest.search(/\n {2}[a-z][a-z-]*:\n/);
      return next === -1 ? rest : rest.slice(0, next);
    };

    // Overlapping runs could both reserve the same r-number, so both
    // workflows must sit in one concurrency group and must queue rather
    // than cancel a run that is already allocating or building.
    const groupOf = (yml: string): string => yml.match(/^concurrency:\n {2}group: (\S+)$/m)?.[1] ?? '';
    assert.notEqual(groupOf(buildApk), '', 'build_apk.yml must declare a concurrency group');
    assert.equal(groupOf(hotswap), groupOf(buildApk), 'release workflows must share one concurrency group');
    for (const yml of [buildApk, hotswap]) {
      assert.match(
        yml,
        /^concurrency:\n {2}group: .+\n {2}cancel-in-progress: false$/m,
        'release runs must queue, never cancel in progress'
      );
    }

    // Both workflows reserve from the identical formula: max published -r + 1.
    for (const [name, yml] of [
      ['build_apk.yml', buildApk],
      ['hotswap_js.yml', hotswap],
    ] as const) {
      assert.ok(yml.includes('capture("-r(?<n>[0-9]+)$")'), `${name} must reserve via the shared r-number formula`);
      assert.ok(yml.includes('BUILD_NUMBER=$((BUILD_NUMBER + 1))'), `${name} must increment the shared r-number`);
    }

    // Full builds bake the reserved number before compiling, and publishing
    // consumes it instead of allocating a second time at release time.
    assert.ok(
      jobSection(buildApk, 'build').includes('needs: [check-upstream, allocate'),
      'build must wait for the reservation (and the fingerprint job)'
    );
    assert.ok(
      buildApk.includes(`BUILD_NUMBER: \${{ needs.allocate.outputs.build_number }}`),
      'build steps must bind the reservation via env'
    );
    assert.ok(
      buildApk.includes(`s/version_code = \\"1\\"/version_code = \\"\${BUILD_NUMBER}\\"/`),
      'versionCode must come from the reserved r-number'
    );
    assert.ok(
      buildApk.includes(`s/version_name = \\"1.0.0\\"/version_name = \\"1.0.0.\${VERSION_SUFFIX}\\"/`),
      'versionName must be baked from the reserved r-number'
    );
    assert.ok(
      buildApk.includes(`Cobalt-\${PLATFORM}-\${BUILD_TYPE}-\${STAMP}-r\${BUILD_NUMBER}.apk`),
      'artifact name must carry the reserved r-number'
    );
    const buildRelease = jobSection(buildApk, 'release');
    assert.equal(buildRelease.includes('gh release list'), false, 'publish must not recompute the r-number');
    assert.ok(
      buildRelease.includes('needs.allocate.outputs.build_number'),
      'publish must consume the reserved r-number'
    );

    // Hotswaps bump the base manifest before the artifact is uploaded (the
    // release job only re-signs what it downloads), then publish consumes
    // the same reservation for the name, tag and notes.
    assert.ok(
      hotswap.includes(`build_number: \${{ needs.allocate.outputs.build_number }}`),
      'hotswap must expose its reservation (allocated by the allocate job) as a job output'
    );
    // The reservation is recorded outside the release list, so pruning or a
    // manual release deletion cannot move the sequence backwards.
    for (const [name, yml] of [
      ['build_apk.yml', buildApk],
      ['hotswap_js.yml', hotswap],
    ] as const) {
      assert.ok(yml.includes('git/matching-refs/tags/rseq-'), `${name} must read the rseq high-water tags`);
      assert.ok(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell expansion in the workflow, not a JS template.
        yml.includes('-f "ref=refs/tags/rseq-${BUILD_NUMBER}"'),
        `${name} must record the reserved number as an rseq tag`
      );
      assert.ok(yml.includes('git/refs'), `${name} must record the high-water tag through the API`);
    }
    const bumpAt = hotswap.indexOf('python3 scripts/set_apk_version.py bump base.apk "$BUILD_NUMBER"');
    assert.notEqual(bumpAt, -1, 'hotswap must bump the base manifest in place');
    assert.ok(
      bumpAt < hotswap.indexOf('- name: Upload Unsigned APK Artifact'),
      'version bump must happen before the APK is uploaded'
    );
    assert.ok(
      hotswap.includes(`Cobalt-\${PLATFORM}-\${BUILD_TYPE}-js-\${STAMP}-r\${BUILD_NUMBER}.apk`),
      'hotswap artifact name must carry the reserved r-number'
    );
    const hotswapRelease = jobSection(hotswap, 'release');
    assert.equal(hotswapRelease.includes('gh release list'), false, 'publish must not recompute the r-number');
    assert.ok(
      hotswapRelease.includes('needs.hotswap.outputs.build_number'),
      'publish must consume the reserved r-number'
    );
  });

  test('[M9] qa builds inline the userscript source map for DevTools; gold builds stay map-free', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.match(
      pkg.scripts?.['build:js:sourcemap'] ?? '',
      /--sourcemap=inline\b/,
      'package.json must expose a sourcemap build that inlines the map into userscript.js'
    );
    assert.match(
      pkg.scripts?.['build:js:sourcemap'] ?? '',
      /--keep-names\b/,
      'qa builds must keep function/class names for readable profiler and heap views'
    );
    assert.equal(
      (pkg.scripts?.['build:js'] ?? '').includes('--sourcemap'),
      false,
      'gold builds must stay minified and map-free'
    );
    assert.equal(
      (pkg.scripts?.['build:js'] ?? '').includes('--keep-names'),
      false,
      'gold builds must not carry qa-only name preservation'
    );

    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    // The map must be inline: only userscript.js reaches APK assets, so an
    // external .map could never be loaded on-device. Only qa gets it.
    const qaConditional =
      /if \[ "\$BUILD_TYPE" = "qa" \]; then\n\s+npm run build:js:sourcemap\n\s+else\n\s+npm run build:js\n\s+fi/;
    for (const file of ['build_apk.yml', 'hotswap_js.yml']) {
      const workflow = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
      assert.match(workflow, qaConditional, `${file} must select the inline sourcemap bundle for qa builds only`);
      assert.equal(
        workflow.includes("inputs.build_type || 'gold'"),
        true,
        `${file} must derive BUILD_TYPE from the build_type input`
      );
    }
  });

  test('[L4] repository does not track package-lock.json and workflows install with --no-package-lock', () => {
    assert.equal(fs.existsSync(path.join(ROOT_DIR, 'package-lock.json')), false);
    assert.equal(fs.existsSync(path.join(ROOT_DIR, 'mods', 'package-lock.json')), false);
    const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
    assert.equal(gitignore.includes('package-lock.json'), true);

    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    for (const wf of ['lint_js.yml', 'build_apk.yml', 'hotswap_js.yml']) {
      const yml = fs.readFileSync(path.join(workflowsDir, wf), 'utf8');
      assert.equal(yml.includes('npm --prefix') && yml.includes(' ci '), false, `${wf} should not use npm ci`);
      assert.equal(yml.includes('--no-package-lock'), true, `${wf} must pass --no-package-lock`);
    }

    const keepAliveYml = fs.readFileSync(path.join(workflowsDir, 'keep_ccache_alive.yml'), 'utf8');
    assert.equal(keepAliveYml.includes("cron: '17 3 */3 * *'"), true);
  });

  test('[L4] shares one ccache lineage across gold and qa builds', () => {
    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const buildApk = fs.readFileSync(path.join(workflowsDir, 'build_apk.yml'), 'utf8');
    const keepAlive = fs.readFileSync(path.join(workflowsDir, 'keep_ccache_alive.yml'), 'utf8');

    // qa and gold differ by the global ENABLE_BUILDFLAG_COBALT_IS_RELEASE_BUILD
    // define, so direct-mode hashes are type-local. One shared lineage still
    // wins: preprocessor-mode hits cover most of the other type's objects
    // (77.6% on the first qa build), and each type keeps direct hits for its
    // own objects without two multi-GB caches competing for the repo limit.
    const keyMatches = buildApk.match(/key: ccache-\$\{\{ env\.PLATFORM \}\}-\$\{\{ github\.run_id \}\}/g) ?? [];
    assert.equal(keyMatches.length, 2, 'restore and save must use the same shared key');
    assert.match(
      buildApk,
      /restore-keys: \|\n\s+ccache-\$\{\{ env\.PLATFORM \}\}-/,
      'build_apk.yml must restore the shared lineage'
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
    assert.equal(buildApk.includes('ccache-${{ env.BUILD_TYPE }}-'), false, 'ccache must not be keyed by build type');
    assert.equal(buildApk.includes('ccache-legacy-'), false, 'the legacy bridge must be gone');
    assert.equal(buildApk.includes('steps.restore_ccache.outputs.cache-matched-key'), false);
    assert.match(buildApk, /CCACHE_MAXSIZE=0/, 'ccache must not cap its own size');
    assert.match(buildApk, /CCACHE_COMPRESSLEVEL=19/, 'ccache must use max compression');
    assert.match(buildApk, /continue-on-error: true/, 'a cache save failure must not block publishing');

    assert.equal(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      keepAlive.includes('key: ccache-${{ env.PLATFORM }}-keepalive-${{ github.run_id }}'),
      true,
      'keepalive must refresh the shared lineage'
    );
    assert.equal(keepAlive.includes('matrix.build_type'), false, 'keepalive must not split by build type');
  });

  test('[L4] scheduled builds are gold; qa is manual-only', () => {
    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const buildApk = fs.readFileSync(path.join(workflowsDir, 'build_apk.yml'), 'utf8');

    assert.equal(buildApk.includes("cron: '0 8 * * 5'"), true, 'build_apk.yml must keep the weekly schedule');
    assert.equal(
      buildApk.includes(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
        "BUILD_TYPE: ${{ (github.event_name == 'schedule' && 'gold') || inputs.build_type || 'gold' }}"
      ),
      true,
      'scheduled runs must force gold; qa must be manual-only'
    );
    assert.equal(buildApk.includes("default: 'gold'"), true, 'the manual build_type default must stay gold');
  });

  test('mirrors every runtime module under mods/ 1:1 with tests/ bidirectionally', () => {
    const modsDir = path.join(ROOT_DIR, 'mods');
    const testsDir = path.join(ROOT_DIR, 'tests');
    assert.equal(fs.existsSync(path.join(modsDir, 'index.ts')), true, 'Missing mods/index.ts');
    assert.equal(fs.existsSync(path.join(testsDir, 'index.test.ts')), true, 'Missing tests/index.test.ts');

    const rootTestFiles = fs
      .readdirSync(testsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(rootTestFiles, ['index.test.ts']);

    for (const subdir of MOD_SUBDIRS) {
      const modFiles = fs
        .readdirSync(path.join(modsDir, subdir))
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
        .sort();
      const testFiles = fs
        .readdirSync(path.join(testsDir, subdir))
        .filter((f) => f.endsWith('.test.ts'))
        .sort();
      const moduleBaseNames = modFiles.map((file) => path.basename(file, '.ts'));

      for (const file of modFiles) {
        const expectedTest = path.join(testsDir, subdir, `${path.basename(file, '.ts')}.test.ts`);
        assert.equal(fs.existsSync(expectedTest), true, `Missing 1:1 test file: ${expectedTest}`);
      }
      for (const testFile of testFiles) {
        const baseName = testFile.slice(0, -'.test.ts'.length);
        // Extra test files may split a module by concern (`sponsorblock-actions.test.ts`),
        // but every test file must still be owned by a real runtime module.
        assert.notEqual(
          findOwningModule(baseName, moduleBaseNames),
          null,
          `Orphaned unit test without runtime module: ${testFile}`
        );
      }
    }
  });

  test('enforces zero runtime import cycles and strict utils/core layer boundaries in mods/', () => {
    const modsDir = path.join(ROOT_DIR, 'mods');
    const allModFiles = collectModTsFiles(modsDir);
    const runtimeFiles = allModFiles.filter(
      (filePath) => !filePath.endsWith('.d.ts') && !path.relative(modsDir, filePath).startsWith(`types${path.sep}`)
    );
    const runtimeSet = new Set(runtimeFiles);
    const adjacency = new Map<string, Set<string>>();

    for (const filePath of allModFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(ROOT_DIR, filePath);

      if (!runtimeSet.has(filePath)) continue;

      const relFromMods = path.relative(modsDir, filePath).split(path.sep).join('/');
      const sourceLayer = relFromMods.split('/')[0] ?? '';
      const edges = new Set<string>();
      adjacency.set(filePath, edges);

      for (const { specifier, isRuntime } of extractRelativeImports(content)) {
        const resolved = path.resolve(path.dirname(filePath), specifier);
        if (isRuntime && runtimeSet.has(resolved)) {
          edges.add(resolved);
        }

        const targetRel = path.relative(modsDir, resolved).split(path.sep).join('/');
        const targetLayer = targetRel.split('/')[0] ?? '';
        if (sourceLayer === 'utils') {
          assert.ok(
            targetLayer === 'utils' || targetLayer === 'types',
            `Layer violation in ${relPath}: utils may only import utils or types (found ${specifier})`
          );
        } else if (sourceLayer === 'core') {
          assert.ok(
            targetLayer === 'core' || targetLayer === 'utils' || targetLayer === 'types',
            `Layer violation in ${relPath}: core may only import core, utils, or types (found ${specifier})`
          );
        }
      }
    }

    const cycles = findRuntimeCycles(runtimeFiles, adjacency).map((cycle) =>
      cycle.map((filePath) => path.relative(ROOT_DIR, filePath))
    );
    assert.deepEqual(cycles, [], `Detected runtime import cycle(s): ${JSON.stringify(cycles)}`);
  });

  test('coverage verifier enforces 100% line, branch, function coverage and runtime file completeness, and is wired into lint and CI', () => {
    const runtimeFiles = discoverRuntimeModFiles(ROOT_DIR);
    assert.ok(runtimeFiles.includes('mods/index.ts'));
    assert.equal(
      runtimeFiles.some(
        (f) => f.includes('node_modules/') || f.includes('/dist/') || f.includes('/types/') || f.endsWith('.d.ts')
      ),
      false
    );

    assert.equal(verifyCoverageSummary([], []).length, 1);

    const completeSummary = [
      {
        path: path.join(ROOT_DIR, 'mods', 'index.ts'),
        totalLineCount: 10,
        coveredLineCount: 10,
        totalBranchCount: 4,
        coveredBranchCount: 4,
        totalFunctionCount: 2,
        coveredFunctionCount: 2,
      },
    ];
    assert.deepEqual(verifyCoverageSummary(completeSummary, ['mods/index.ts'], ROOT_DIR), []);

    const missingFileErrors = verifyCoverageSummary(
      completeSummary,
      ['mods/index.ts', 'mods/core/missing.ts'],
      ROOT_DIR
    );
    assert.match(missingFileErrors[0] ?? '', /Missing coverage report.*mods\/core\/missing\.ts/);

    const partialErrors = verifyCoverageSummary(
      [
        {
          path: 'mods/index.ts',
          totalLineCount: 10,
          coveredLineCount: 9,
          totalBranchCount: 4,
          coveredBranchCount: 3,
          totalFunctionCount: 2,
          coveredFunctionCount: 1,
          lines: [{ line: 5, count: 0 }],
          branches: [{ line: 6, count: 0 }],
          functions: [{ name: 'boot', line: 2, count: 0 }],
        },
      ],
      ['mods/index.ts'],
      ROOT_DIR
    );
    assert.equal(partialErrors.length, 3);
    assert.match(partialErrors[0] ?? '', /line coverage 9\/10.*lines: 5/);
    assert.match(partialErrors[1] ?? '', /branch coverage 3\/4.*lines: 6/);
    assert.match(partialErrors[2] ?? '', /function coverage 1\/2.*boot@2/);

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.ok(pkg.scripts?.['lint:coverage'], 'package.json must define lint:coverage');
    assert.ok(pkg.scripts?.['lint']?.includes('lint:coverage'), 'package.json lint script must invoke lint:coverage');

    for (const wf of ['lint_js.yml', 'build_apk.yml', 'hotswap_js.yml']) {
      const yml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', wf), 'utf8');
      assert.ok(yml.includes('npm run lint:coverage'), `${wf} must enforce npm run lint:coverage`);
    }
  });

  test('guards the bundle size budget and installs the pinned Python tooling', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      bundleSizeBudgetBytes?: number;
      scripts?: Record<string, string>;
    };
    // The bundle is mmapped and parsed at document-start on a TV, so its size
    // is a startup cost: the budget must exist and lint must enforce it.
    assert.equal(
      Number.isInteger(pkg.bundleSizeBudgetBytes),
      true,
      'package.json must declare an integer bundleSizeBudgetBytes'
    );
    assert.ok((pkg.bundleSizeBudgetBytes ?? 0) > 0, 'bundleSizeBudgetBytes must be positive');
    assert.ok(pkg.scripts?.['lint:bundle-size'], 'package.json must define lint:bundle-size');
    assert.ok(
      pkg.scripts?.['lint']?.includes('lint:bundle-size'),
      'package.json lint script must enforce the bundle size budget'
    );

    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const lintJs = fs.readFileSync(path.join(workflowsDir, 'lint_js.yml'), 'utf8');
    assert.ok(
      lintJs.includes('node scripts/check-bundle-size.mjs'),
      'lint_js.yml must enforce the bundle size budget in CI'
    );

    // verify-patches.py imports jinja2, so the pinned requirements file is
    // what a fresh machine and CI both install from.
    const requirements = fs.readFileSync(path.join(ROOT_DIR, 'requirements.txt'), 'utf8');
    assert.match(requirements, /^jinja2==\d+\.\d+\.\d+$/m, 'requirements.txt must pin jinja2');
    const lintPatches = fs.readFileSync(path.join(workflowsDir, 'lint_patches.yml'), 'utf8');
    assert.ok(
      lintPatches.includes('pip install --retries 5 --timeout 30 --quiet -r requirements.txt'),
      'lint_patches.yml must install the pinned Python tooling from requirements.txt'
    );
  });

  test('the device smoke test verifies every feature the build installs, on a 2160p profile', () => {
    const smokeYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'smoke_test.yml'), 'utf8');

    // The 4K profile is not optional: the app targets 2160p, so a run on a
    // 1080p image would never exercise it. It is also the only profile tested;
    // a second one doubles the runtime for a resolution the app does not target.
    assert.match(smokeYml, /^ {10}profile: tv_4k$/m, 'smoke_test.yml must run the tv_4k (2160p) profile');
    assert.equal(smokeYml.includes('tv_1080p'), false, 'smoke_test.yml must not run a 1080p profile');

    // The feature list is generated from the install tables, never copied into
    // the workflow: a feature added without a log line must fail the run rather
    // than go untested.
    assert.ok(
      smokeYml.includes('node scripts/list-features.mjs > smoke/features.txt'),
      'smoke_test.yml must generate the expected feature list from the build'
    );
    assert.ok(smokeYml.includes('smoke/features.txt'), 'smoke_test.yml must pass the feature list to the smoke check');

    // The run tests this commit's bundle, not the default branch's: a
    // workflow_run run checks out the default branch unless it is pinned.
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      smokeYml.includes('ref: ${{ github.event.workflow_run.head_sha || github.sha }}'),
      'smoke_test.yml must test the triggering commit'
    );

    // The harness is built from its checked-in sources with this commit's
    // bundle, because no release APK can be installed on any TV image at API
    // 31+ (the release is armeabi-v7a).
    assert.ok(smokeYml.includes('python3 scripts/build_smoke_apk.py'), 'smoke_test.yml must build the harness APK');
    assert.ok(
      smokeYml.includes('--bundle mods/dist/userscript.js'),
      'the harness must embed the bundle this run built'
    );
    assert.ok(
      smokeYml.includes('HARNESS_PACKAGE: dev.cobalt.mytube.smoke'),
      'the harness package must be the smoke target'
    );
    // The emulator action runs `script` one line at a time, each line in a
    // shell of its own: a loop or an `if` split across lines ends in "end of
    // file unexpected", and a variable set on one line is gone on the next.
    // The script must therefore be the one command that starts the runner.
    assert.match(
      smokeYml,
      /^ {10}script: python3 scripts\/run_smoke\.py$/m,
      'the emulator script must be a single command'
    );
    assert.equal(smokeYml.includes('DEADLINE='), false, 'the emulator script must keep no shell state');

    const runSmoke = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'run_smoke.py'), 'utf8');
    assert.ok(
      runSmoke.includes('"am", "start", "-n", f"{args.package}/.SmokeActivity"'),
      'the runner must start the harness activity by name, not by tapping a launcher'
    );
    // AOSP TV images ship no WebView provider, and the harness cannot work
    // around that; the run must say so instead of a missing marker.
    assert.ok(
      runSmoke.includes('[MyTube] harness webview=missing'),
      'the runner must name a TV image without a WebView provider'
    );
    assert.ok(
      runSmoke.includes('scripts/smoke-check.mjs'),
      'the runner must run the checked-in smoke check rather than reimplement it'
    );
    // Without this the job log says only that the marker never appeared: the
    // reason lives in logcat, which until now only the artifact carried.
    assert.ok(runSmoke.includes('def print_context'), 'the runner must print the log lines that explain a failure');
    // The bundle is built for Chromium 138, so the image's WebView has to be
    // at least that new: API 31's system WebView is Chromium ~10x, cannot
    // parse the bundle, and the run then ends with no marker at all.
    const modsPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'mods', 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.match(
      modsPkg.scripts?.['build'] ?? '',
      /--target=chrome138/,
      'mods/package.json must name the Chromium the bundle targets'
    );
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      smokeYml.includes("API_LEVEL: ${{ inputs.api_level || '36' }}"),
      'the smoke image must be new enough for the bundle it runs'
    );
    // No TV image has both: google-tv stops at API 33 (Chromium ~11x) and
    // android-tv at API 36 ships no WebView provider, so the run uses the
    // google_apis image at the same 2160p profile.
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      smokeYml.includes("IMAGE_TARGET: ${{ inputs.target || 'google_apis' }}"),
      "the default image must be the one with a WebView at the bundle's Chromium"
    );
    assert.ok(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not a JS template.
      smokeYml.includes("IMAGE_ARCH: ${{ inputs.arch || 'x86_64' }}"),
      'the google_apis image at API 36 is x86_64 only'
    );
    assert.ok(smokeYml.includes("default: '36'"), "the API level input must default to the bundle's Chromium");
    // The harness carries no native code, so the ABI is only about which
    // system image exists: the google_apis image at API 36 is x86_64 only.
    assert.ok(smokeYml.includes('arch: ${{ env.IMAGE_ARCH }}'), 'the image ABI must be selectable with the target');

    // What the harness runs is a plain WebView over the real TV page, so the
    // one thing it cannot be is the Cobalt shell; the sources must say what
    // they load and how the bundle reaches the page.
    const harnessDir = path.join(ROOT_DIR, 'tests', 'smoke', 'harness');
    const manifest = fs.readFileSync(path.join(harnessDir, 'AndroidManifest.xml'), 'utf8');
    assert.ok(
      manifest.includes('android:minSdkVersion="31"'),
      'the harness must run at the API level the app requires'
    );
    assert.ok(manifest.includes('android.permission.INTERNET'), 'the harness must be able to load the TV page');
    assert.ok(manifest.includes('android:exported="true"'), 'the harness activity must be startable with adb');

    const activity = fs.readFileSync(
      path.join(harnessDir, 'dev', 'cobalt', 'mytube', 'smoke', 'SmokeActivity.java'),
      'utf8'
    );
    assert.ok(activity.includes('"userscript.js"'), 'the harness must load the bundle from assets');
    assert.ok(activity.includes('onConsoleMessage'), 'the harness must forward the bundle console to logcat');
    assert.ok(activity.includes('evaluateJavascript'), 'the harness must inject the bundle into the page');
    assert.ok(
      activity.includes('getDefaultUserAgent'),
      "the harness must log the WebView's Chromium, so a too-old one is named"
    );
    assert.ok(activity.includes('harness injected='), 'the harness must log whether the bundle evaluated at all');
    assert.ok(activity.includes('https://www.youtube.com/tv'), 'the harness must load the page the userscript hooks');

    // The install table itself must be non-empty and expose one name per install,
    // since both the log lines and the smoke check are keyed on it.
    const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'mods', 'index.ts'), 'utf8');
    assert.match(
      indexSrc,
      /export const INSTALLED_FEATURES: readonly string\[\] = \[\.\.\.SYNC_INSTALLS, \.\.\.DEFERRED_INSTALLS\]/,
      'mods/index.ts must export the install table the smoke test verifies'
    );
    // Every install logs its outcome, which is what makes per-feature
    // verification possible at all.
    assert.match(indexSrc, /`\[MyTube\] feature \$\{install\.name\}=ok`/, 'a successful install must log ok');
    assert.match(indexSrc, /`\[MyTube\] feature \$\{install\.name\}=failed`/, 'a failed install must log failed');
  });

  test('every literal t() call names a key that exists in EN_TRANSLATIONS', () => {
    // `t()` renders an unknown key as itself, so a typo ships as raw copy
    // instead of failing: `sponsorblock.toast.skipped` (singular) would put
    // "sponsorblock.toast.skipped" on screen. The signature takes `string`
    // because the segment labels are built from a template, so the literal
    // call sites are checked here instead.
    const translationsSrc = fs.readFileSync(path.join(ROOT_DIR, 'mods', 'core', 'i18n.ts'), 'utf8');
    const knownKeys = new Set(
      Array.from(translationsSrc.matchAll(/^ {2}'([A-Za-z0-9_.]+)':/gm), (match) => match[1] ?? '')
    );
    assert.ok(knownKeys.size > 0, 'EN_TRANSLATIONS must declare keys');

    const callSiteRe = /(?<![.\w])t\('([^'\\]+)'/g;
    const unknown: string[] = [];
    let literals = 0;
    for (const file of collectModTsFiles(path.join(ROOT_DIR, 'mods'))) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(callSiteRe)) {
        literals++;
        const key = match[1] ?? '';
        if (!knownKeys.has(key)) {
          unknown.push(`${path.relative(ROOT_DIR, file)}: ${key}`);
        }
      }
    }

    assert.deepEqual(unknown, [], `t() called with unknown translation key(s): ${unknown.join(', ')}`);
    // Guard the guard: the scan must keep finding the call sites, or a change
    // to how `t` is imported would silently make this test vacuous.
    assert.ok(literals >= 15, `expected to find the literal t() call sites, found ${literals}`);
  });
});
