/**
 * TEMPORARY diagnostic reporter: POSTs JSON to a laptop-side listener so
 * TV-side state (payload shapes, identity extraction, prompt delivery) is
 * visible during development — gold logcat does not surface page console
 * output. Remove this module and its call sites once the diagnostics they
 * feed are resolved.
 */
const DIAG_URL = 'http://192.168.1.132:8797/diag';

/** Fire-and-forget diagnostic report; failures are silent by design. */
export function diagReport(kind: string, data: unknown): void {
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
