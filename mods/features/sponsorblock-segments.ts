/**
 * Shape validation for SponsorBlock API data. The response from
 * `sponsor.ajay.app` is untrusted remote input, so every segment is narrowed
 * to a well-formed record — a finite, non-negative `[start, end]` range with
 * string identity fields — before it reaches the render or seek paths.
 * Anything else is dropped at the fetch boundary instead of flowing into
 * CSS geometry (`left: NaN%`) or auto-skip seeks.
 */
import { isRecord } from '../utils/type-guards.ts';
import type { SponsorBlockSegment } from './sponsorblock.ts';

/**
 * Type guard for one raw segment of a `skipSegments` response entry.
 * Rejects non-records, missing/non-string `UUID` or `category`, a
 * non-string `actionType`, and segments that are not a two-element array of
 * finite, non-negative numbers with `end >= start`.
 */
export function isValidSegment(raw: unknown): raw is SponsorBlockSegment {
  if (!isRecord(raw)) return false;
  const { UUID, category, actionType, segment } = raw;
  if (typeof UUID !== 'string' || typeof category !== 'string') return false;
  if (actionType !== undefined && typeof actionType !== 'string') return false;
  if (!Array.isArray(segment) || segment.length !== 2) return false;
  const [start, end] = segment;
  if (typeof start !== 'number' || typeof end !== 'number') return false;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (start < 0 || end < start) return false;
  return true;
}
