/**
 * Deadlines for the addon APIs the userscript calls directly. Every one of
 * those requests is best-effort enrichment, so a stalled connection must end
 * in a bounded failure instead of a pending request that only a navigation
 * would ever cancel. `fetch` rejects with a `TimeoutError` once the deadline
 * passes, and each caller's existing error path treats that as "no data".
 */

/** Deadline for the addon JSON APIs, which answer in well under a second. */
export const API_REQUEST_TIMEOUT_MS = 10_000;

/** Deadline for the AiSList downloads, which carry a whole blocklist each. */
export const LIST_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Bounds a request by `timeoutMs` while still honouring the caller's signal.
 * A navigation abort keeps its own reason, so callers that special-case
 * `AbortError` keep working, and a stalled request aborts with `TimeoutError`.
 *
 * @param signal - The caller's signal (usually a Watch session), if any.
 * @param timeoutMs - Deadline; defaults to the addon API budget.
 * @returns A signal that aborts when either the caller or the deadline does.
 */
export function withRequestTimeout(signal: AbortSignal | undefined, timeoutMs = API_REQUEST_TIMEOUT_MS): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
