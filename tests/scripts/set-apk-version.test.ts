import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'set_apk_version.py');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'android-manifest.bin');
const MANIFEST = 'AndroidManifest.xml';

interface CentralRecord {
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  method: number;
}

function runScript(args: string[]): string {
  return execFileSync('python3', [SCRIPT, ...args], { encoding: 'utf8' });
}

function expectFailure(args: string[]): number {
  try {
    runScript(args);
  } catch (error) {
    const failure = error as { status?: number };
    assert.equal(failure.status, 1, `expected exit 1 from ${args.join(' ')}`);
    return failure.status ?? 1;
  }
  assert.fail(`expected ${args.join(' ')} to fail`);
}

/** Minimal zip writer: local headers, central directory, EOCD; no descriptors. */
function buildZip(entries: { name: string; data: Buffer; store: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const payload = entry.store ? entry.data : deflateRawSync(entry.data);
    const method = entry.store ? 0 : 8;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, payload);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += 30 + name.length + payload.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

/** Central-directory snapshot: content identity and layout of every entry. */
function readCentral(apk: Buffer): Map<string, CentralRecord> {
  const eocd = apk.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.notEqual(eocd, -1, 'zip EOCD missing');
  let pos = apk.readUInt32LE(eocd + 16);
  const records = new Map<string, CentralRecord>();
  while (pos + 46 <= apk.length && apk.readUInt32LE(pos) === 0x02014b50) {
    const nameLen = apk.readUInt16LE(pos + 28);
    const extraLen = apk.readUInt16LE(pos + 30);
    const commentLen = apk.readUInt16LE(pos + 32);
    const name = apk.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    records.set(name, {
      crc: apk.readUInt32LE(pos + 16),
      csize: apk.readUInt32LE(pos + 20),
      usize: apk.readUInt32LE(pos + 24),
      offset: apk.readUInt32LE(pos + 42),
      method: apk.readUInt16LE(pos + 10),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return records;
}

/** Absolute end offset of an entry's payload, from its local header. */
function localSpan(apk: Buffer, offset: number): { dataEnd: number; csize: number } {
  const nameLen = apk.readUInt16LE(offset + 26);
  const extraLen = apk.readUInt16LE(offset + 28);
  const csize = apk.readUInt32LE(offset + 18);
  return { dataEnd: offset + 30 + nameLen + extraLen + csize, csize };
}

/** Import the Python helper and evaluate fit_version_name() directly. */
function fitVersionName(name: string, buildNumber: number): { fitted: string; changed: boolean } {
  const scriptsDir = path.join(ROOT, 'scripts');
  const code =
    `import sys; sys.path.insert(0, ${JSON.stringify(scriptsDir)}); ` +
    `import set_apk_version as m; print(*m.fit_version_name(${JSON.stringify(name)}, ${buildNumber}))`;
  const [fitted = '', changed = 'False'] = execFileSync('python3', ['-c', code], {
    encoding: 'utf8',
  })
    .trim()
    .split(' ');
  return { fitted, changed: changed === 'True' };
}

function makeApk(dir: string, file: string): string {
  const manifest = fs.readFileSync(FIXTURE);
  const apk = path.join(dir, file);
  fs.writeFileSync(
    apk,
    buildZip([
      { name: MANIFEST, data: manifest, store: false },
      { name: 'resources.arsc', data: Buffer.alloc(128, 1), store: true },
      { name: 'lib/armeabi-v7a/libfake.so', data: Buffer.alloc(4096, 2), store: true },
      { name: 'assets/userscript.js', data: Buffer.from('// userscript'), store: true },
    ])
  );
  return apk;
}

describe('scripts/set_apk_version.py', () => {
  test('bumps versionCode/versionName in place without moving any other zip entry', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'set-apk-version-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const apk = makeApk(dir, 'bump.apk');

    assert.equal(runScript(['show', apk]), 'version_code=61\nversion_name=1.0.61\n');
    const beforeBuf = fs.readFileSync(apk);
    const before = readCentral(beforeBuf);

    const output = runScript(['bump', apk, '64']);
    assert.match(output, /version_code: 61 -> 64/);
    assert.match(output, /version_name: 1\.0\.61 -> 1\.0\.64/);

    const afterBuf = fs.readFileSync(apk);
    const after = readCentral(afterBuf);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
    for (const [name, record] of after) {
      const previous = before.get(name);
      assert.ok(previous, `${name} existed before the bump`);
      if (name === MANIFEST) {
        assert.equal(record.offset, previous.offset, 'manifest must keep its zip offset');
        assert.notEqual(record.crc, previous.crc, 'manifest content must have changed');
        assert.equal(record.usize, previous.usize, 'manifest length must not change');
        // The payload may be re-sized only if the local extra field absorbs
        // the difference: the absolute end offset must not move, or every
        // later entry (and the .so page alignment) would shift.
        const beforeSpan = localSpan(beforeBuf, previous.offset);
        const afterSpan = localSpan(afterBuf, record.offset);
        assert.equal(afterSpan.dataEnd, beforeSpan.dataEnd, 'manifest payload must end at its original offset');
        assert.equal(afterSpan.csize, record.csize, 'local and central csize must agree');
      } else {
        assert.deepEqual(record, previous, `${name} must be byte-identical after the bump`);
      }
    }
    assert.equal(runScript(['show', apk]), 'version_code=64\nversion_name=1.0.64\n');
  });

  test('fits versionName across every shipped scheme: legacy 1.0.n, r-number 1.0.0.000n, placeholder', () => {
    // Legacy bases baked by the run-number era.
    assert.deepEqual(fitVersionName('1.0.61', 64), { fitted: '1.0.64', changed: true });
    assert.deepEqual(fitVersionName('1.0.61', 99), { fitted: '1.0.99', changed: true });
    // Shared r-number era: 4-digit zero-padded suffix.
    assert.deepEqual(fitVersionName('1.0.0.0064', 65), { fitted: '1.0.0.0065', changed: true });
    assert.deepEqual(fitVersionName('1.0.0.0007', 64), { fitted: '1.0.0.0064', changed: true });
    // Too wide for the base: keep the name (only versionCode moves).
    assert.deepEqual(fitVersionName('1.0.61', 1000), { fitted: '1.0.61', changed: false });
    assert.deepEqual(fitVersionName('1.0.0.0064', 10000), { fitted: '1.0.0.0064', changed: false });
    // The raw patch placeholder cannot hold a real build number either.
    assert.deepEqual(fitVersionName('1.0.0', 64), { fitted: '1.0.0', changed: false });
    // Non-numeric names are never rewritten.
    assert.deepEqual(fitVersionName('1.0.61-beta', 64), { fitted: '1.0.61-beta', changed: false });
  });

  test('keeps the base versionName when the number cannot fit its width, still bumping the code', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'set-apk-version-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const apk = makeApk(dir, 'wide.apk');

    const output = runScript(['bump', apk, '1000']);
    assert.match(output, /version_code: 61 -> 1000/);
    assert.match(output, /version_name: kept '1\.0\.61'/);
    assert.equal(runScript(['show', apk]), 'version_code=1000\nversion_name=1.0.61\n');
  });

  test('refuses a build number that is not greater than the installed versionCode', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'set-apk-version-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const apk = makeApk(dir, 'stale.apk');
    expectFailure(['bump', apk, '61']);
    expectFailure(['bump', apk, '60']);
    assert.equal(runScript(['show', apk]), 'version_code=61\nversion_name=1.0.61\n');
  });
});
