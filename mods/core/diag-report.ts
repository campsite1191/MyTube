/**
 * TEMPORARY diagnostic reporter: surfaces JSON state inside the page itself
 * (a small overlay readable from TV screenshots) and also POSTs it to a
 * laptop-side listener when the network allows. Gold logcat does not
 * surface page console output, and HTTPS pages cannot fetch plain-HTTP
 * endpoints (mixed content), so the overlay is the reliable channel.
 * Remove this module and its call sites once the diagnostics they feed are
 * resolved.
 *
 * TEMPORARY capture extension (reel/formats/timely fixture capture):
 * `diagCapturePayloads` reduces interesting subtrees out of response
 * payloads and `diagCapture` rotates them through the overlay a chunk at a
 * time (`CAP <kind> <i>/<n> sum=<checksum>`), so screenshots can be OCR'd
 * and reassembled offline with per-chunk checksum verification.
 */
import { isRecord, readRecordPath } from '../utils/type-guards.ts';

const DIAG_URL = 'http://192.168.1.132:8797/diag';
const DIAG_EL_ID = 'tt-diag';
const MAX_DIAG_LINES = 6;
const diagLines: string[] = [];

function getDiagEl(): HTMLElement | null {
  try {
    if (typeof document === 'undefined') return null;
    let el = document.getElementById(DIAG_EL_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = DIAG_EL_ID;
      el.style.cssText =
        'position:fixed;left:8px;bottom:8px;z-index:2147483647;pointer-events:none;width:1240px;' +
        'background:#000;color:#ff0;font:17px monospace;white-space:pre;padding:6px 8px;';
      document.documentElement.appendChild(el);
    }
    return el;
  } catch {
    return null;
  }
}

function renderDiagOverlay(line: string): void {
  const el = getDiagEl();
  if (!el) return;
  diagLines.push(line);
  if (diagLines.length > MAX_DIAG_LINES) diagLines.shift();
  el.textContent = diagLines.join('\n');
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

// --- Chunked overlay capture (temporary; remove with this module) ---

const CAPTURE_LINE_CHARS = 110;
const CAPTURE_LINES_PER_CHUNK = 10;
const CAPTURE_ROTATE_MS = 6000;

interface ActiveCapture {
  kind: string;
  chunks: string[];
  index: number;
  checksum: number;
}

const captureQueue: ActiveCapture[] = [];
let activeCapture: ActiveCapture | null = null;
let captureTimer: ReturnType<typeof setInterval> | null = null;

function captureChecksum(text: string): number {
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    sum = (sum + text.charCodeAt(i) * (i + 1)) % 997;
  }
  return sum;
}

function renderCaptureText(text: string): void {
  const el = getDiagEl();
  if (el) el.textContent = text;
}

function showCaptureChunk(): void {
  const capture = activeCapture;
  if (!capture) return;
  if (capture.index >= capture.chunks.length) {
    renderCaptureText(`CAPDONE ${capture.kind} chunks=${capture.chunks.length} sum=${capture.checksum}`);
    activeCapture = null;
    advanceCapture();
    return;
  }
  renderCaptureText(
    `CAP ${capture.kind} ${capture.index + 1}/${capture.chunks.length} sum=${capture.checksum}\n${capture.chunks[capture.index]}`
  );
  capture.index++;
}

function advanceCapture(): void {
  activeCapture = captureQueue.shift() ?? null;
  if (!activeCapture) {
    if (captureTimer) {
      clearInterval(captureTimer);
      captureTimer = null;
    }
    return;
  }
  showCaptureChunk();
  if (activeCapture && !captureTimer) {
    captureTimer = setInterval(showCaptureChunk, CAPTURE_ROTATE_MS);
  }
}

let diagWs: WebSocket | null = null;

/**
 * Best-effort WebSocket exfiltration to the laptop capture listener: when
 * the platform allows ws:// to a private address from the secure TV page
 * context, captures arrive exact instead of via OCR. Any failure (mixed
 * content, PNA, no listener) silently falls back to overlay-only.
 */
function wsSendCapture(kind: string, text: string): void {
  try {
    if (!diagWs) {
      diagWs = new WebSocket('ws://192.168.1.132:8797');
      diagWs.onopen = () => {
        diagWs?.send(JSON.stringify({ kind, text }));
      };
      diagWs.onerror = () => {
        diagWs = null;
      };
      return;
    }
    if (diagWs.readyState === 1) {
      diagWs.send(JSON.stringify({ kind, text }));
    }
  } catch {
    diagWs = null;
  }
}

/** Queues a text capture for chunked overlay rotation; never throws. */
export function diagCapture(kind: string, text: string): void {
  wsSendCapture(kind, text);
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += CAPTURE_LINE_CHARS) {
    lines.push(text.slice(i, i + CAPTURE_LINE_CHARS));
  }
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += CAPTURE_LINES_PER_CHUNK) {
    chunks.push(lines.slice(i, i + CAPTURE_LINES_PER_CHUNK).join('\n'));
  }
  captureQueue.push({ kind, chunks, index: 0, checksum: captureChecksum(text) });
  if (!activeCapture) advanceCapture();
}

function findFirstValueByKey(node: unknown, key: string, depth: number): unknown {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const element of node) {
      const hit = findFirstValueByKey(element, key, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  const record = node as Record<string, unknown>;
  if (key in record) return record[key];
  for (const [childKey, value] of Object.entries(record)) {
    // Never touch frameworkUpdates: the pipeline deliberately avoids reading
    // entityBatchUpdate on browse payloads (getter may be expensive/hostile).
    if (childKey === 'frameworkUpdates') continue;
    const hit = findFirstValueByKey(value, key, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
}

function sanitizeForCapture(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((entry) => sanitizeForCapture(entry));
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'trackingParams' || key === 'clickTrackingParams') continue;
    out[key] = key === 'url' && typeof value === 'string' ? value.split('?')[0] : sanitizeForCapture(value);
  }
  return out;
}

const FORMAT_CAPTURE_KEYS = [
  'itag',
  'mimeType',
  'width',
  'height',
  'fps',
  'bitrate',
  'averageBitrate',
  'qualityLabel',
  'xtags',
  'audioTrack',
  'audioChannels',
  'approxDurationMs',
] as const;

/**
 * TEMPORARY capture hook: reduces reel-overlay / streaming-format / timely
 * subtrees out of response payloads for fixture capture. Never throws.
 */
export function diagCapturePayloads(r: Record<string, unknown>): void {
  try {
    const streamingData = readRecordPath(r, 'streamingData') ?? readRecordPath(r, 'playerResponse', 'streamingData');
    const adaptiveFormats = streamingData?.['adaptiveFormats'];
    if (Array.isArray(adaptiveFormats)) {
      const reduced = adaptiveFormats.map((format) => {
        const source = isRecord(format) ? format : {};
        const keep: Record<string, unknown> = {};
        for (const key of FORMAT_CAPTURE_KEYS) {
          if (key in source) keep[key] = source[key];
        }
        return keep;
      });
      diagCapture('formats', JSON.stringify({ adaptiveFormats: reduced }));
    }
    const overlay = findFirstValueByKey(r, 'reelPlayerOverlayRenderer', 0);
    if (overlay !== null && typeof overlay === 'object') {
      diagCapture('reel', JSON.stringify(sanitizeForCapture(overlay)));
    }
    const timely = findFirstValueByKey(r, 'timelyActionRenderers', 0);
    if (Array.isArray(timely)) {
      diagCapture('timely', JSON.stringify(sanitizeForCapture(timely)));
    }
  } catch {
    // Diagnostics must never break the observed payload transform.
  }
}
