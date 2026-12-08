import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');
export const PATCHES_DIR = path.join(ROOT_DIR, 'patches');

interface ParsedHunk {
  header: string;
  added: string[];
  removed: string[];
  context: string[];
  rawLines: string[];
}

interface ParsedFileDiff {
  targetPath: string;
  hunks: ParsedHunk[];
  added: string[];
  removed: string[];
  context: string[];
}

interface ParsedPatch {
  fileName: string;
  raw: string;
  files: Map<string, ParsedFileDiff>;
}

function parseUnifiedPatch(fileName: string, raw: string): ParsedPatch {
  const files = new Map<string, ParsedFileDiff>();
  const lines = raw.split('\n');
  let currentFile: ParsedFileDiff | null = null;
  let currentHunk: ParsedHunk | null = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      currentHunk = null;
      continue;
    }
    if (line.startsWith('+++ b/')) {
      const targetPath = line.slice('+++ b/'.length).trim();
      assert.equal(files.has(targetPath), false, `${fileName}: duplicate diff section for target file "${targetPath}"`);
      currentFile = {
        targetPath,
        hunks: [],
        added: [],
        removed: [],
        context: [],
      };
      files.set(targetPath, currentFile);
      currentHunk = null;
      continue;
    }
    if (line.startsWith('@@ ')) {
      assert.ok(currentFile, `${fileName}: encountered hunk header before +++ b/ header: ${line}`);
      currentHunk = {
        header: line,
        added: [],
        removed: [],
        context: [],
        rawLines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }
    if (!currentFile || !currentHunk) {
      continue;
    }
    if (line.startsWith('+')) {
      const content = line.slice(1);
      currentHunk.added.push(content);
      currentHunk.rawLines.push(line);
      currentFile.added.push(content);
    } else if (line.startsWith('-')) {
      const content = line.slice(1);
      currentHunk.removed.push(content);
      currentHunk.rawLines.push(line);
      currentFile.removed.push(content);
    } else if (line.startsWith(' ')) {
      const content = line.slice(1);
      currentHunk.context.push(content);
      currentHunk.rawLines.push(line);
      currentFile.context.push(content);
    }
  }

  return { fileName, raw, files };
}

export function loadPatch(fileName: string): ParsedPatch {
  const fullPath = path.join(PATCHES_DIR, fileName);
  assert.equal(fs.existsSync(fullPath), true, `Expected patch file to exist: patches/${fileName}`);
  const raw = fs.readFileSync(fullPath, 'utf8');
  return parseUnifiedPatch(fileName, raw);
}

export function loadAllPatches(): ParsedPatch[] {
  const names = fs
    .readdirSync(PATCHES_DIR)
    .filter((f) => f.endsWith('.patch'))
    .sort();
  return names.map((name) => loadPatch(name));
}

export function getFileDiff(patch: ParsedPatch, targetPath: string): ParsedFileDiff {
  const diff = patch.files.get(targetPath);
  assert.ok(diff, `${patch.fileName}: missing expected diff for "${targetPath}"`);
  return diff;
}

export function hasAddedLineContaining(fileDiff: ParsedFileDiff, substring: string): boolean {
  return fileDiff.added.some((line) => line.includes(substring));
}

export function hasRemovedLineContaining(fileDiff: ParsedFileDiff, substring: string): boolean {
  return fileDiff.removed.some((line) => line.includes(substring));
}

export function hasContextLineContaining(fileDiff: ParsedFileDiff, substring: string): boolean {
  return fileDiff.context.some((line) => line.includes(substring));
}
