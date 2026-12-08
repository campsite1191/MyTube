/**
 * Injects addon CSS into the page via Constructable Stylesheets
 * (`document.adoptedStyleSheets`), so each call appends a sheet without
 * re-parsing rules already injected by earlier calls.
 */

/**
 * Appends a `CSSStyleSheet` onto `document.adoptedStyleSheets` without re-parsing prior rules.
 * No-ops cleanly outside DOM environments or when Constructable Stylesheets are unsupported.
 */
export function injectCss(cssText: string): void {
  if (typeof document === 'undefined') return;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    // Minimal DOM mocks without Constructable Stylesheets support ignore stylesheet injection.
  }
}
