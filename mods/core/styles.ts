/**
 * Injects addon CSS into the page via Constructable Stylesheets
 * (`document.adoptedStyleSheets`), so each call appends a sheet without
 * re-parsing rules already injected by earlier calls.
 *
 * Every sheet is kept, so the guard below can put back any the page drops:
 * YouTube TV rebuilds its own sheet list as it navigates, and a lost sheet
 * leaves its feature unstyled — the vote counts with no label, the clock
 * with no type — until the page reloads.
 */
import { onNavigation } from './lifecycle.ts';

/** Every sheet `injectCss` has appended, in injection order. */
const injectedSheets: CSSStyleSheet[] = [];

/**
 * Appends a `CSSStyleSheet` onto `document.adoptedStyleSheets` without re-parsing prior rules.
 * No-ops cleanly outside DOM environments or when Constructable Stylesheets are unsupported.
 */
export function injectCss(cssText: string): void {
  if (typeof document === 'undefined') return;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    injectedSheets.push(sheet);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    // Minimal DOM mocks without Constructable Stylesheets support ignore stylesheet injection.
  }
}

/**
 * Re-appends every injected sheet the document no longer carries, after the
 * page's own sheets and in injection order, so a sheet the page dropped
 * cannot leave its rules missing. No-ops without a document, without a
 * sheet list, or when every sheet is still there.
 */
export function ensureInjectedStyles(): void {
  if (typeof document === 'undefined' || injectedSheets.length === 0) return;
  const current = document.adoptedStyleSheets;
  if (!current) return;
  const missing = injectedSheets.filter((sheet) => !current.includes(sheet));
  if (missing.length === 0) return;
  try {
    document.adoptedStyleSheets = [...current, ...missing];
  } catch {
    // A document that refuses its sheet list keeps the sheets it already holds.
  }
}

/** Keeps the injected sheets on the page across navigations. Uninstall stops the re-checks. */
export function installStyleSheetGuard(): () => void {
  ensureInjectedStyles();
  return onNavigation(ensureInjectedStyles);
}

/** Drops every recorded sheet (tests; the page keeps them for its whole life). */
export function clearInjectedStyles(): void {
  injectedSheets.length = 0;
}
