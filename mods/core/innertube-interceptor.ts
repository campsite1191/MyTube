/**
 * Intercepts YouTube TV's InnerTube traffic so payloads can be transformed
 * in place: incoming JSON is rewritten synchronously (via `JSON.parse`,
 * `Response.json()`, and `_yttv`-scoped parsers), and outgoing playback
 * requests get `isInlinePlaybackNoAd` forced on. Install is one-shot and
 * uninstall restores every global this module still owns — patches another
 * layer added on top of ours are left running. External addon APIs
 * (SponsorBlock, Return YouTube Dislike) are never transformed: they are
 * matched by exact hostname, not by substring.
 */
import { isObjectLike, readRecordPath } from '../utils/type-guards.ts';
import { NOOP } from './lifecycle.ts';
import { whenYttvReady } from './yttv-bridge.ts';

// Hosts whose JSON must pass through untouched: their payloads are not
// InnerTube responses, so transforming them would corrupt addon data.
const EXTERNAL_JSON_HOSTS = ['sponsor.ajay.app', 'returnyoutubedislikeapi.com'] as const;

// Ad-beacon hosts (DoubleClick / AdSense / AdServices). Kabuki fires these
// beacons even though payload ads are stripped; on networks whose DNS
// sinkholes them (e.g. NextDNS blockpage IPs) every beacon becomes a
// CERT_AUTHORITY_INVALID (-202) TLS failure in logcat. Blocking them at the
// fetch/XHR/beacon layer avoids the doomed handshakes entirely and behaves
// identically on every network. Exact-host and dot-suffix matching only, so
// lookalikes (`evil-doubleclick.net`, `doubleclick.net.evil.com`) pass.
const AD_BEACON_HOSTS = new Set(['doubleclick.net', 'googlesyndication.com', 'googleadservices.com']);
const AD_BEACON_HOST_SUFFIXES = ['.doubleclick.net', '.googlesyndication.com', '.googleadservices.com'] as const;

/** Whether a URL targets an ad-beacon host (see AD_BEACON_HOSTS). */
export function isAdBeaconUrl(url: string): boolean {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname;
    return AD_BEACON_HOSTS.has(hostname) || AD_BEACON_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
  } catch {
    return false;
  }
}

/** The URL string of a fetch/sendBeacon resource, or '' when it has none. */
function resourceUrlOf(resource: unknown): string {
  if (typeof resource === 'string') return resource;
  if (typeof URL !== 'undefined' && resource instanceof URL) return resource.href;
  if (typeof Request !== 'undefined' && resource instanceof Request) return resource.url;
  return '';
}

// Tracks parsers this module wrapped, mapping each wrapper back to the
// parser it replaced. A double install (or a re-wrapped `_yttv` parser) then
// unwraps first so transforms never stack, uninstall can restore only the
// parsers still owned here, and a re-install after uninstall wraps fresh
// instead of mistaking a native parser for one already wrapped.
const wrappedJsonParsers = new WeakMap<typeof JSON.parse, typeof JSON.parse>();
const rawJsonParse: typeof JSON.parse = JSON.parse;
// Manual flag (not createInstaller): this installer is parameterized by the
// payload transform, and a re-install after uninstall must bind the NEW
// transform — a shared createInstaller closure would capture the first one.
let interceptorInstalled = false;

/**
 * Whether a response URL belongs to an external addon host. Only the parsed
 * hostname counts: lookalike hosts (`sponsor.ajay.app.evil.com`) and URLs
 * that merely embed the name are transformed like any InnerTube payload.
 * An unparseable URL (such as the empty `Response.url` of a locally
 * constructed response) is not exempt.
 */
function isExternalJsonUrl(url: string): boolean {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname;
    return EXTERNAL_JSON_HOSTS.some((host) => host === hostname);
  } catch {
    return false;
  }
}

/**
 * Forces `isInlinePlaybackNoAd` on an outgoing playback request body so
 * inline playback skips ads. Returns the patched body, or `null` when the
 * body has no playback context, is already patched, or is not JSON.
 *
 * @param rawBody - The request body string to inspect.
 * @returns Patched body JSON, or `null` to leave the body untouched.
 */
export function patchPlaybackContextBody(rawBody: string): string | null {
  if (!rawBody.includes('contentPlaybackContext')) return null;
  try {
    const body = rawJsonParse(rawBody);
    const contentCtx = readRecordPath(body, 'playbackContext', 'contentPlaybackContext');
    if (!contentCtx || contentCtx['isInlinePlaybackNoAd']) return null;
    contentCtx['isInlinePlaybackNoAd'] = true;
    return JSON.stringify(body);
  } catch (e) {
    console.error('[InnertubeInterceptor] Failed to patch request body:', e);
    return null;
  }
}

/**
 * Wraps `JSON.parse` so every parsed object (not arrays or primitives) runs
 * through `transformPayload`. The original parser is used for the actual
 * parse, so revivers and error behaviour are unchanged. A parser this module
 * wrapped earlier is unwrapped first (via `wrappedJsonParsers`), so repeated
 * syncs and re-installs never stack transforms on one another.
 */
function wrapJsonParseFn(
  origParse: typeof JSON.parse,
  transformPayload: (payload: unknown) => unknown
): typeof JSON.parse {
  const targetParse = wrappedJsonParsers.get(origParse) ?? origParse;
  const wrappedParse = function (
    this: unknown,
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown
  ): unknown {
    const parsed = targetParse.call(this, text, reviver);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return transformPayload(parsed);
    }
    return parsed;
  } as typeof JSON.parse;
  wrappedJsonParsers.set(wrappedParse, targetParse);
  return wrappedParse;
}

/**
 * Applies the payload transform to YouTube TV's own JSON parsers and turns
 * on previews-with-sound once `_yttv` exists. Safe to call before `_yttv`
 * initializes (no-op); `installInnertubeInterceptor` re-runs it via
 * `whenYttvReady`.
 *
 * @param transformPayload - Applied to each parsed InnerTube payload object.
 */
export function syncYttvPreviewAndJson(transformPayload: (payload: unknown) => unknown): void {
  if (typeof window === 'undefined' || !window._yttv) return;
  for (const entry of Object.values(window._yttv)) {
    if (entry instanceof Map && entry.has('ENABLE_PREVIEWS_WITH_SOUND')) {
      entry.set('ENABLE_PREVIEWS_WITH_SOUND', true);
    }
    if (isObjectLike(entry) && isObjectLike(entry['JSON']) && typeof entry['JSON']['parse'] === 'function') {
      entry['JSON']['parse'] = wrapJsonParseFn(entry['JSON']['parse'] as typeof JSON.parse, transformPayload);
    }
  }
}

/**
 * Unwraps every `_yttv`-scoped parser this module wrapped (uninstall), so a
 * later re-install wraps fresh instead of inheriting the previous
 * install's transform. A parser someone else wrapped on top of ours is left
 * alone — only parsers still recorded in `wrappedJsonParsers` are restored.
 */
function restoreYttvJsonParsers(): void {
  if (typeof window === 'undefined' || !window._yttv) return;
  for (const entry of Object.values(window._yttv)) {
    if (isObjectLike(entry) && isObjectLike(entry['JSON']) && typeof entry['JSON']['parse'] === 'function') {
      const original = wrappedJsonParsers.get(entry['JSON']['parse'] as typeof JSON.parse);
      if (original !== undefined) entry['JSON']['parse'] = original;
    }
  }
}

/**
 * Installs the full interceptor (global `JSON.parse`, `Response.json()`,
 * `fetch()`/`XMLHttpRequest` outgoing bodies, and `_yttv` parsers once the
 * runtime is ready). One-shot: a second call returns `NOOP` while installed.
 *
 * @param transformPayload - Applied to each parsed InnerTube payload object.
 * @returns Uninstall function restoring every global still patched by this
 * install (and cancelling a pending `_yttv` sync); idempotent.
 */
export function installInnertubeInterceptor(transformPayload: (payload: unknown) => unknown): () => void {
  if (interceptorInstalled) return NOOP;
  interceptorInstalled = true;
  const stack = new DisposableStack();
  try {
    // 1. Wrap JSON.parse so XHR, Response.text(), and inline XSSI-stripped payloads transform synchronously.
    const prevJsonParse = JSON.parse;
    JSON.parse = wrapJsonParseFn(prevJsonParse, transformPayload);
    stack.defer(() => {
      // Only undo a parser this install still owns: a foreign patch that
      // replaced or wrapped ours keeps running untouched.
      const original = wrappedJsonParsers.get(JSON.parse);
      if (original !== undefined) JSON.parse = original;
    });

    // 2. Intercept Response.json() (native V8 JSON path that bypasses JSON.parse).
    // External addon hosts are exempted: their responses are not InnerTube
    // payloads and must not be transformed.
    if (typeof Response !== 'undefined' && typeof Response.prototype?.json === 'function') {
      const origResponseJson = Response.prototype.json;
      const patchedResponseJson = async function (this: Response) {
        const data: unknown = await origResponseJson.call(this);
        if (isExternalJsonUrl(this.url)) return data;
        return transformPayload(data);
      } as typeof Response.prototype.json;
      Response.prototype.json = patchedResponseJson;
      stack.defer(() => {
        if (Response.prototype.json === patchedResponseJson) Response.prototype.json = origResponseJson;
      });
    }

    // 3. Intercept fetch() & XMLHttpRequest.send() for outgoing playbackContext modifications.
    // Only string bodies are inspected; the body is re-serialized only when
    // patchPlaybackContextBody actually changed it.
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
      const targetWindow = window;
      const origFetch = targetWindow.fetch;
      /**
       * A Request only carries a playback body worth reading when it is an
       * InnerTube POST: any other Request (a stream, a GET, an image) is
       * passed straight through, so its body is never buffered.
       */
      const isPatchableRequest = (candidate: unknown): candidate is Request =>
        typeof Request !== 'undefined' &&
        candidate instanceof Request &&
        candidate.method === 'POST' &&
        candidate.url.includes('/youtubei/v1/');
      const patchedFetch: typeof targetWindow.fetch = (resource, init) => {
        if (isAdBeaconUrl(resourceUrlOf(resource))) {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (init && typeof init.body === 'string') {
          const patchedBody = patchPlaybackContextBody(init.body);
          if (patchedBody !== null) {
            return origFetch.call(targetWindow, resource, { ...init, body: patchedBody });
          }
          return origFetch.call(targetWindow, resource, init);
        }
        // A Request carries its own body, which the string check above never
        // sees: one passed as the URL with no init.body of its own. The text is
        // read from a clone, so the original stays usable, and any read or
        // clone failure passes the call through.
        const request = init?.body === undefined && isPatchableRequest(resource) ? resource : null;
        if (!request) return origFetch.call(targetWindow, resource, init);
        let clone: Request;
        try {
          clone = request.clone();
        } catch {
          return origFetch.call(targetWindow, resource, init);
        }
        // The catch covers only the body read: a patched fetch that rejects
        // must not be sent a second time by the fallback below.
        return clone
          .text()
          .catch(() => null)
          .then((text) => {
            if (text === null) return origFetch.call(targetWindow, resource, init);
            const patchedBody = patchPlaybackContextBody(text);
            if (patchedBody === null) return origFetch.call(targetWindow, resource, init);
            const rebuilt = new Request(request, { body: patchedBody });
            return origFetch.call(targetWindow, new Request(rebuilt, init));
          });
      };
      targetWindow.fetch = patchedFetch;
      stack.defer(() => {
        if (targetWindow.fetch === patchedFetch) targetWindow.fetch = origFetch;
      });

      // sendBeacon(adBeacon) reports failure (false) without sending: beacons
      // are fire-and-forget, so callers already tolerate a false return.
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const origSendBeacon = navigator.sendBeacon.bind(navigator);
        const patchedSendBeacon: typeof navigator.sendBeacon = (url, data) =>
          isAdBeaconUrl(resourceUrlOf(url)) ? false : origSendBeacon(url, data);
        navigator.sendBeacon = patchedSendBeacon;
        stack.defer(() => {
          if (navigator.sendBeacon === patchedSendBeacon) navigator.sendBeacon = origSendBeacon;
        });
      }
    }

    if (typeof XMLHttpRequest !== 'undefined' && typeof XMLHttpRequest.prototype?.send === 'function') {
      const xhrProto = XMLHttpRequest.prototype;
      const origXhrSend = xhrProto.send;
      const origXhrOpen = xhrProto.open;
      // send() alone cannot see the URL, so open() records it per instance.
      const xhrUrls = new WeakMap<XMLHttpRequest, string>();
      const patchedXhrOpen = function (this: XMLHttpRequest, ...args: [string, string | URL, ...unknown[]]): void {
        xhrUrls.set(this, resourceUrlOf(args[1]));
        origXhrOpen.apply(this, args as Parameters<typeof origXhrOpen>);
      } as typeof origXhrOpen;
      xhrProto.open = patchedXhrOpen;
      stack.defer(() => {
        if (xhrProto.open === patchedXhrOpen) xhrProto.open = origXhrOpen;
      });
      const patchedXhrSend = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
        if (isAdBeaconUrl(xhrUrls.get(this) ?? '')) {
          // Network-complete failure without touching the wire: readyState
          // DONE plus an async error event, like a failed connection.
          queueMicrotask(() => {
            this.dispatchEvent(new ProgressEvent('error'));
          });
          return;
        }
        if (typeof body === 'string') {
          const patchedBody = patchPlaybackContextBody(body);
          if (patchedBody !== null) {
            origXhrSend.call(this, patchedBody);
            return;
          }
        }
        origXhrSend.call(this, body);
      };
      xhrProto.send = patchedXhrSend;
      stack.defer(() => {
        if (xhrProto.send === patchedXhrSend) xhrProto.send = origXhrSend;
      });
    }

    // Ad pixels load via <img src> (new Image().src = beacon), bypassing
    // fetch/XHR entirely: swallow ad-beacon assignments at the IDL setter so
    // the pixel never loads. setAttribute('src') bypasses the setter and is
    // out of scope (the GPT pixel path uses the property).
    if (typeof HTMLImageElement !== 'undefined') {
      const imgProto = HTMLImageElement.prototype;
      const srcDesc = Object.getOwnPropertyDescriptor(imgProto, 'src');
      if (srcDesc?.set) {
        const origSrcSet = srcDesc.set;
        const patchedSrcSet = function (this: HTMLImageElement, value: string): void {
          if (isAdBeaconUrl(value)) return;
          origSrcSet.call(this, value);
        };
        Object.defineProperty(imgProto, 'src', { ...srcDesc, configurable: true, set: patchedSrcSet });
        stack.defer(() => {
          if (Object.getOwnPropertyDescriptor(imgProto, 'src')?.set === patchedSrcSet) {
            Object.defineProperty(imgProto, 'src', srcDesc);
          }
        });
      }
    }

    // 4. Sync feature flags & _yttv-scoped JSON.parse once YouTube TV runtime initializes.
    stack.defer(restoreYttvJsonParsers);
    // Deferred last so dispose (LIFO) unsubscribes first: once uninstalled,
    // a late `_yttv` initialization can no longer re-wrap any parser.
    stack.defer(whenYttvReady(() => syncYttvPreviewAndJson(transformPayload)));

    return () => {
      stack.dispose();
      interceptorInstalled = false;
    };
  } catch (error) {
    stack.dispose();
    interceptorInstalled = false;
    throw error;
  }
}
