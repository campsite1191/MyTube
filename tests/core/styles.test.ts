import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  clearInjectedStyles,
  ensureInjectedStyles,
  injectCss,
  installStyleSheetGuard,
} from '../../mods/core/styles.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

/** A stand-in `CSSStyleSheet` that records the CSS it was given. */
class MockSheet {
  cssText = '';
  replaceSync(css: string): void {
    this.cssText = css;
  }
}

/** A stand-in document whose sheet list the test can inspect and edit. */
function makeDocument(adopted: unknown[]): Record<string, unknown> {
  return {
    adoptedStyleSheets: adopted,
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ textContent: '' }),
  };
}

describe('injectCss', () => {
  test('handles missing document, unsupported Constructable Stylesheets, and adoptedStyleSheets injection', (t) => {
    const globals = globalThis as { document?: unknown; CSSStyleSheet?: unknown };
    preserveGlobals(t, ['document', 'CSSStyleSheet'], clearInjectedStyles);

    delete globals.document;
    assert.doesNotThrow(() => injectCss('body{}'));

    const doc = makeDocument([]);
    const adopted = (): unknown[] => doc['adoptedStyleSheets'] as unknown[];
    globals.document = doc;
    globals.CSSStyleSheet = class {
      replaceSync(): void {
        throw new Error('unsupported');
      }
    };
    assert.doesNotThrow(() => injectCss('body{}'));
    assert.equal(adopted().length, 0);

    const syncedCss: string[] = [];
    globals.CSSStyleSheet = class extends MockSheet {
      override replaceSync(css: string): void {
        syncedCss.push(css);
        super.replaceSync(css);
      }
    };
    injectCss('.tt-rule{display:none}');
    assert.deepEqual(syncedCss, ['.tt-rule{display:none}']);
    assert.equal(adopted().length, 1);

    // Subsequent calls append a dedicated CSSStyleSheet without re-parsing previously injected rules.
    injectCss('.tt-second{color:red}');
    assert.deepEqual(syncedCss, ['.tt-rule{display:none}', '.tt-second{color:red}']);
    assert.equal(adopted().length, 2);
  });

  test('[L1] removes dead trusted-types createElement wrapper and unreachable style-element fallback', () => {
    const modsDir = path.resolve(process.cwd(), 'mods');
    assert.equal(fs.existsSync(path.join(modsDir, 'core', 'trusted-types.ts')), false);
    const indexSrc = fs.readFileSync(path.join(modsDir, 'index.ts'), 'utf8');
    assert.equal(indexSrc.includes('trusted-types'), false);
    assert.equal(injectCss.length, 1);
  });
});

describe('ensureInjectedStyles', () => {
  test('re-appends only the missing sheets, keeps the page sheets in place, and never throws', (t) => {
    const globals = globalThis as { document?: unknown; CSSStyleSheet?: unknown };
    preserveGlobals(t, ['document', 'CSSStyleSheet'], clearInjectedStyles);

    // No document, no sheets, and a document without a sheet list: all silent no-ops.
    clearInjectedStyles();
    assert.doesNotThrow(() => ensureInjectedStyles());
    globals.document = makeDocument([]);
    assert.doesNotThrow(() => ensureInjectedStyles());
    delete (globals.document as Record<string, unknown>)['adoptedStyleSheets'];
    assert.doesNotThrow(() => ensureInjectedStyles());

    globals.CSSStyleSheet = MockSheet;
    const pageSheet = new MockSheet();
    const doc = makeDocument([pageSheet]);
    globals.document = doc;

    injectCss('.tt-first{color:red}');
    injectCss('.tt-second{color:blue}');
    const sheets = (): unknown[] => doc['adoptedStyleSheets'] as unknown[];
    const [first, second] = sheets().slice(1);
    assert.equal(sheets().length, 3);

    // A document whose sheet list disappeared entirely: nothing to append to.
    const sheetsBefore = doc['adoptedStyleSheets'];
    doc['adoptedStyleSheets'] = undefined;
    assert.doesNotThrow(() => ensureInjectedStyles());
    assert.equal(doc['adoptedStyleSheets'], undefined);
    doc['adoptedStyleSheets'] = sheetsBefore;

    // Nothing is missing: the list is left exactly as it was, not rebuilt.
    const before = doc['adoptedStyleSheets'];
    ensureInjectedStyles();
    assert.equal(doc['adoptedStyleSheets'], before);

    // The page drops both sheets: they come back after its own, in injection order.
    doc['adoptedStyleSheets'] = [pageSheet];
    ensureInjectedStyles();
    assert.deepEqual(doc['adoptedStyleSheets'], [pageSheet, first, second]);

    // Only the second is missing: it is appended and the first stays where it was.
    doc['adoptedStyleSheets'] = [pageSheet, first];
    ensureInjectedStyles();
    assert.deepEqual(doc['adoptedStyleSheets'], [pageSheet, first, second]);

    // A document that refuses its sheet list keeps what it holds instead of throwing.
    const refused: unknown[] = [pageSheet];
    Object.defineProperty(doc, 'adoptedStyleSheets', {
      configurable: true,
      get: () => refused,
      set: () => {
        throw new Error('read-only');
      },
    });
    assert.doesNotThrow(() => ensureInjectedStyles());
    assert.deepEqual(refused, [pageSheet]);
  });
});

describe('installStyleSheetGuard', () => {
  test('restores the sheets at install and on every navigation, and uninstall stops the re-checks', (t) => {
    const globals = globalThis as { document?: unknown; CSSStyleSheet?: unknown; window?: unknown };
    preserveGlobals(t, ['document', 'CSSStyleSheet', 'window'], clearInjectedStyles);

    const sections = new Map<string, Set<() => void>>();
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: (type: string, fn: () => void) => {
        const set = sections.get(type) ?? new Set<() => void>();
        sections.set(type, set);
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => sections.get(type)?.delete(fn),
      history: { pushState: () => {}, replaceState: () => {} },
    };
    const fireNavigation = (): void => {
      for (const fn of [...(sections.get('hashchange') ?? [])]) fn();
    };

    const pageSheet = new MockSheet();
    const doc = makeDocument([pageSheet]);
    globals['document'] = doc;
    globals['CSSStyleSheet'] = MockSheet;

    injectCss('.tt-count{color:red}');
    const countSheet = (doc['adoptedStyleSheets'] as unknown[])[1];
    doc['adoptedStyleSheets'] = [pageSheet];

    // Installs onto a page that already lost the sheet: it is back immediately.
    const uninstall = installStyleSheetGuard();
    assert.deepEqual(doc['adoptedStyleSheets'], [pageSheet, countSheet]);

    // A navigation that drops it again puts it back; one without loss keeps the list as it is.
    doc['adoptedStyleSheets'] = [pageSheet];
    fireNavigation();
    assert.deepEqual(doc['adoptedStyleSheets'], [pageSheet, countSheet]);
    const intact = doc['adoptedStyleSheets'];
    fireNavigation();
    assert.equal(doc['adoptedStyleSheets'], intact);

    // After uninstall the router leaves: a later loss stays lost.
    uninstall();
    doc['adoptedStyleSheets'] = [pageSheet];
    fireNavigation();
    assert.deepEqual(doc['adoptedStyleSheets'], [pageSheet]);
    assert.equal(sections.get('hashchange')?.size ?? 0, 0);
  });
});
