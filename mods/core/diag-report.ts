/**
 * TEMPORARY diagnostic reporter: surfaces JSON state inside the page itself
 * (a small overlay readable from TV screenshots) and also POSTs it to a
 * laptop-side listener when the network allows. Gold logcat does not
 * surface page console output, and HTTPS pages cannot fetch plain-HTTP
 * endpoints (mixed content), so the overlay is the reliable channel.
 * Remove this module and its call sites once the diagnostics they feed are
 * resolved.
 */
const DIAG_URL = 'http://192.168.1.132:8797/diag';
const DIAG_EL_ID = 'tt-diag';
const MAX_DIAG_LINES = 6;
const diagLines: string[] = [];

function renderDiagOverlay(line: string): void {
  try {
    if (typeof document === 'undefined') return;
    diagLines.push(line);
    if (diagLines.length > MAX_DIAG_LINES) diagLines.shift();
    let el = document.getElementById(DIAG_EL_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = DIAG_EL_ID;
      el.style.cssText =
        'position:fixed;left:8px;bottom:8px;z-index:2147483647;pointer-events:none;max-width:1200px;' +
        'background:rgba(0,0,0,0.75);color:#ff0;font:12px monospace;white-space:pre-wrap;padding:4px 8px;';
      document.documentElement.appendChild(el);
    }
    el.textContent = diagLines.join('\n');
  } catch {
    // Diagnostics must never break the transport they observe (partial
    // document implementations may lack getElementById/appendChild).
  }
}

/** Fire-and-forget diagnostic report; failures are silent by design. */
export function diagReport(kind: string, data: unknown): void {
  try {
    renderDiagOverlay(`${kind}: ${JSON.stringify(data)?.slice(0, 1200) ?? 'undefined'}`);
  } catch {
    renderDiagOverlay(`${kind}: (unserializable)`);
  }
  try {
    void fetch(DIAG_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, data }),
      // Deadline-bounded like every other global fetch in mods/ (M11): a
      // dead listener must not leave a pending promise per report.
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  } catch {
    // fetch itself unavailable (very early boot): diagnostics must never
    // break the transport they observe.
  }
}

/**
 * Collects JSON paths (bounded count/depth) whose key matches `pattern`, or
 * whose string value matches it — enough to locate an elusive payload field
 * (e.g. the surviving native Next button) without dumping whole payloads.
 */
export function findKeyPaths(root: unknown, pattern: RegExp, maxPaths = 8): string[] {
  const paths: string[] = [];
  const visit = (node: unknown, path: string, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 8 || paths.length >= maxPaths) return;
    if (Array.isArray(node)) {
      node.forEach((value, index) => {
        visit(value, `${path}[${index}]`, depth + 1);
      });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (paths.length >= maxPaths) return;
      if (pattern.test(key) || (typeof value === 'string' && pattern.test(value))) {
        paths.push(`${path}.${key}`);
      }
      visit(value, `${path}.${key}`, depth + 1);
    }
  };
  visit(root, '$', 0);
  return paths;
}
