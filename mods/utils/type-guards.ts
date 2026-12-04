/**
 * Narrows an unknown value to a plain non-array object record.
 */
/**
 * Runtime type guards for untyped InnerTube JSON. The response payloads are
 * `unknown` by the time they reach the mods, so every read goes through these
 * narrows instead of trusting a cast — a shape change on YouTube's side then
 * degrades to a missing value rather than a thrown TypeError mid-render.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Narrows an unknown value to an indexable object or function (such as `_yttv` module constructors).
 */
export function isObjectLike(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function') && !Array.isArray(value);
}

/**
 * Traverses nested plain-record keys and returns the final object record, or `null` if any hop misses.
 */
export function readRecordPath(root: unknown, ...keys: string[]): Record<string, unknown> | null {
  let current: unknown = root;
  for (const key of keys) {
    if (!isRecord(current)) return null;
    current = current[key];
  }
  return isRecord(current) ? current : null;
}
