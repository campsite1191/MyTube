import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'verify_apk.py');

interface ZipEntry {
  name: string;
  data: Buffer;
  store: boolean;
  /** Bytes of extra field to place in the local header, to move the payload. */
  extra?: number;
}

/**
 * Minimal zip writer. Entries are written in order, so a caller controls each
 * payload's absolute offset and therefore its alignment.
 */
function buildZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const extra = Buffer.alloc(entry.extra ?? 0, 0);
    const payload = entry.store ? entry.data : deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.store ? 0 : 8, 8);
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    locals.push(local, name, extra, payload);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.store ? 0 : 8, 10);
    central.writeUInt32LE(crc32(entry.data), 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name, extra]));
    offset += 30 + name.length + extra.length + payload.length;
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

/** Payload offsets of each entry, as the local headers report them. */
function payloadOffsets(apk: Buffer): Map<string, number> {
  const offsets = new Map<string, number>();
  const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // "PK\3\4"
  for (let at = apk.indexOf(signature); at !== -1; at = apk.indexOf(signature, at + 1)) {
    const nameLength = apk.readUInt16LE(at + 26);
    const extraLength = apk.readUInt16LE(at + 28);
    const name = apk.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    offsets.set(name, at + 30 + nameLength + extraLength);
  }
  return offsets;
}

/**
 * Pads each listed entry's local extra field so its payload starts on the
 * requested boundary, the way zipalign lays out stored entries. Entries are
 * processed in file order because padding one shifts every later payload.
 */
function alignPayloads(entries: ZipEntry[], rules: Record<string, number>): ZipEntry[] {
  const aligned = entries.map((entry) => ({ ...entry }));
  for (const [index, entry] of aligned.entries()) {
    const boundary = rules[entry.name];
    if (boundary === undefined) continue;
    const start = payloadOffsets(buildZip(aligned)).get(entry.name);
    assert.ok(start !== undefined, `${entry.name} must exist to be aligned`);
    const padding = (boundary - (start % boundary)) % boundary;
    aligned[index] = { ...entry, extra: (entry.extra ?? 0) + padding };
  }
  return aligned;
}

function makeApk(dir: string, entries: ZipEntry[]): string {
  const apk = path.join(dir, 'app.apk');
  fs.writeFileSync(apk, buildZip(entries));
  return apk;
}

function run(apk: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('python3', [SCRIPT, apk], { encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

/** A well-formed APK: stored userscript and .so, aligned resource table and library. */
function goodEntries(): ZipEntry[] {
  return alignPayloads(
    [
      { name: 'assets/userscript.js', data: Buffer.from('// userscript'), store: true },
      { name: 'resources.arsc', data: Buffer.alloc(128, 1), store: true },
      { name: 'lib/armeabi-v7a/libchrobalt.so', data: Buffer.alloc(1024, 2), store: true },
      { name: 'assets/ssl/certs/ca.pem', data: Buffer.alloc(64, 3), store: true },
    ],
    { 'resources.arsc': 4, 'lib/armeabi-v7a/libchrobalt.so': 4096 }
  );
}

describe('scripts/verify_apk.py', () => {
  test('accepts a signed APK whose stored entries are aligned', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = run(makeApk(dir, goodEntries()));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok: assets\/userscript\.js stored uncompressed/);
    assert.match(result.stdout, /ok: resources\.arsc stored uncompressed and 4-byte aligned/);
    assert.match(result.stdout, /ok: 1 \.so libraries stored uncompressed and 4096-byte aligned/);
    assert.match(result.stdout, /APK storage & page alignment checks passed/);
  });

  test('rejects an APK with no staged ssl certificates', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const entries = goodEntries().filter((e) => !e.name.startsWith('assets/ssl/certs/'));
    const result = run(makeApk(dir, entries));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no assets\/ssl\/certs\//);
  });

  test('rejects duplicate ssl certificate basenames', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const entries = [...goodEntries(), { name: 'assets/ssl/certs/sub/ca.pem', data: Buffer.alloc(64, 4), store: true }];
    const result = run(makeApk(dir, entries));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /duplicate assets\/ssl\/certs basenames/);
  });

  test('rejects a compressed userscript, which cannot be mmapped at startup', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const entries = goodEntries().map((entry) =>
      entry.name === 'assets/userscript.js' ? { ...entry, store: false } : entry
    );

    const result = run(makeApk(dir, entries));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /assets\/userscript\.js is not ZIP_STORED/);
  });

  test('rejects a native library that is stored but not 4096-byte aligned', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Reuse the aligned layout but shift the library by one byte.
    const entries = goodEntries().map((entry) =>
      entry.name === 'lib/armeabi-v7a/libchrobalt.so' ? { ...entry, extra: (entry.extra ?? 0) + 1 } : entry
    );

    const result = run(makeApk(dir, entries));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /libchrobalt\.so not 4096-byte aligned: offset \d+/);
  });

  test('rejects an APK with no native libraries or a missing resource table', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-apk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const noLibraries = run(
      makeApk(
        dir,
        alignPayloads(
          [
            { name: 'assets/userscript.js', data: Buffer.from('// userscript'), store: true },
            { name: 'resources.arsc', data: Buffer.alloc(128, 1), store: true },
          ],
          { 'resources.arsc': 4 }
        )
      )
    );
    assert.equal(noLibraries.status, 1);
    assert.match(noLibraries.stderr, /no \.so libraries found/);

    const noResources = run(
      makeApk(dir, [
        { name: 'assets/userscript.js', data: Buffer.from('// userscript'), store: true },
        { name: 'lib/armeabi-v7a/libchrobalt.so', data: Buffer.alloc(1024, 2), store: true },
      ])
    );
    assert.equal(noResources.status, 1);
    assert.match(noResources.stderr, /resources\.arsc missing/);
  });
});
