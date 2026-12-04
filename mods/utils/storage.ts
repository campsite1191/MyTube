/** `localStorage` when it exists and is readable, `null` otherwise (e.g. restricted contexts). */
export function getLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}
