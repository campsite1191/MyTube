import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { discoverRuntimeModFiles, verifyCoverageSummary } from '../helpers/coverage-verifier.ts';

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

const MOD_SUBDIRS = ['core', 'features', 'transforms', 'ui', 'utils'] as const;
const MAX_MOD_FILE_LINES = 500;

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
  test('[M6] CI workflows use unpinned version/branch action refs, avoid npx --yes and raw input interpolation, pin retry cobalt_sha, and set monotonic version_code', () => {
    const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
    const workflowFiles = fs
      .readdirSync(workflowsDir)
      .filter((f) => f.endsWith('.yml'))
      .sort();

    for (const file of workflowFiles) {
      const content = fs.readFileSync(path.join(workflowsDir, file), 'utf8');

      const usesMatches = content.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm);
      for (const m of usesMatches) {
        const ref = m[1] ?? '';
        assert.doesNotMatch(
          ref,
          /@[0-9a-f]{40}$/i,
          `${file}: action "${ref}" must use latest version tag/branch instead of pinning a commit SHA`
        );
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
    const hasStaticVersionCodeOnly =
      patch01.includes('version_code = "1"') &&
      !buildApkYml.includes('version_code') &&
      !hotswapYml.includes('version_code');
    assert.equal(hasStaticVersionCodeOnly, false, 'APK builds must not ship a static version_code = "1"');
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
    assert.ok(buildApk.includes('needs: [check-upstream, allocate]'), 'build must wait for the reservation');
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
      hotswap.includes(`build_number: \${{ steps.allocate.outputs.build_number }}`),
      'hotswap must expose its reservation as a job output'
    );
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

      for (const file of modFiles) {
        const expectedTest = path.join(testsDir, subdir, `${path.basename(file, '.ts')}.test.ts`);
        assert.equal(fs.existsSync(expectedTest), true, `Missing 1:1 test file: ${expectedTest}`);
      }
      for (const testFile of testFiles) {
        const baseName = testFile.slice(0, -'.test.ts'.length);
        const expectedMod = path.join(modsDir, subdir, `${baseName}.ts`);
        assert.equal(fs.existsSync(expectedMod), true, `Orphaned unit test without runtime module: ${testFile}`);
      }
    }
  });

  test('enforces <= 500 lines per file, zero runtime import cycles, and strict utils/core layer boundaries in mods/', () => {
    const modsDir = path.join(ROOT_DIR, 'mods');
    const allModFiles = collectModTsFiles(modsDir);
    const runtimeFiles = allModFiles.filter(
      (filePath) => !filePath.endsWith('.d.ts') && !path.relative(modsDir, filePath).startsWith(`types${path.sep}`)
    );
    const runtimeSet = new Set(runtimeFiles);
    const adjacency = new Map<string, Set<string>>();

    for (const filePath of allModFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const lineCount = content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length;
      const relPath = path.relative(ROOT_DIR, filePath);
      assert.ok(
        lineCount <= MAX_MOD_FILE_LINES,
        `${relPath} has ${lineCount} lines, exceeding max ${MAX_MOD_FILE_LINES}`
      );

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
});
