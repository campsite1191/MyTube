import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  installInnertubeInterceptor,
  isAdBeaconUrl,
  patchPlaybackContextBody,
  syncYttvPreviewAndJson,
} from '../../mods/core/innertube-interceptor.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

describe('innertube-interceptor hooks', () => {
  test('installInnertubeInterceptor wraps JSON.parse, Response.json, fetch, XHR, and _yttv runtime cleanly', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'XMLHttpRequest'], () => {
      restore();
      Response.prototype.json = prevResponseJson;
    });
    const prevJsonParse = JSON.parse;
    const prevResponseJson = Response.prototype.json;

    const sentFetchRequests: Array<{ url: string; body?: string | undefined }> = [];
    const sentXhrBodies: unknown[] = [];
    const transformedInputs: unknown[] = [];

    class MockXhr {
      send(body?: unknown): void {
        sentXhrBodies.push(body);
      }
    }

    // Mimic native V8 Response.prototype.json (which does not go through window.JSON.parse).
    Response.prototype.json = async function (this: Response) {
      return prevJsonParse(await this.text());
    };

    const flagsMap = new Map<string, unknown>([['ENABLE_PREVIEWS_WITH_SOUND', false]]);
    const yttvParse = (s: string) => prevJsonParse(s);
    const fakeWindow: Record<string, unknown> = {
      fetch: async (resource: unknown, init?: { body?: string }) => {
        sentFetchRequests.push({ url: String(resource), body: init?.body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        flags: flagsMap,
        jsonMod: { JSON: { parse: yttvParse } },
        host: { instance: { resolveCommand: () => true } },
      },
    };
    globals['window'] = fakeWindow;
    globals['document'] = {
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: {},
    };
    globals['XMLHttpRequest'] = MockXhr;

    const transformStub = (payload: unknown): unknown => {
      transformedInputs.push(payload);
      if (payload && typeof payload === 'object') {
        (payload as Record<string, unknown>)['__transformed'] = true;
      }
      return payload;
    };

    const restore = installInnertubeInterceptor(transformStub);
    // Second install while active returns idempotent NOOP.
    installInnertubeInterceptor(transformStub)();

    // _yttv JSON wrapper & ENABLE_PREVIEWS_WITH_SOUND were synced synchronously when host was ready;
    // calling syncYttvPreviewAndJson a second time unwraps and re-wraps the original parser,
    // so transforms never stack on one another.
    syncYttvPreviewAndJson(transformStub);
    assert.equal(flagsMap.get('ENABLE_PREVIEWS_WITH_SOUND'), true);

    const wrappedYttvParse = (fakeWindow['_yttv'] as { jsonMod: { JSON: { parse: typeof JSON.parse } } }).jsonMod.JSON
      .parse;
    assert.deepEqual(wrappedYttvParse('[1,2]'), [1, 2]);
    assert.equal(wrappedYttvParse('null'), null);
    assert.equal(wrappedYttvParse('42'), 42);
    assert.deepEqual(wrappedYttvParse('{"kind":"yttv"}'), { kind: 'yttv', __transformed: true });

    assert.deepEqual(JSON.parse('[1,2]'), [1, 2]);
    assert.equal(JSON.parse('null'), null);
    assert.equal(JSON.parse('42'), 42);
    assert.deepEqual(JSON.parse('{"kind":"global"}'), { kind: 'global', __transformed: true });

    // Outgoing fetch & XHR playbackContext body patching + passthrough cases.
    await (fakeWindow['fetch'] as typeof fetch)('https://www.youtube.com/youtubei/v1/player', {
      body: JSON.stringify({ playbackContext: { contentPlaybackContext: { vis: 0 } } }),
    });
    await (fakeWindow['fetch'] as typeof fetch)('https://www.youtube.com/youtubei/v1/browse', {
      body: JSON.stringify({ context: {} }),
    });
    await (fakeWindow['fetch'] as typeof fetch)('https://www.youtube.com/youtubei/v1/guide');
    assert.equal(
      prevJsonParse(sentFetchRequests[0]?.body || '{}').playbackContext.contentPlaybackContext.isInlinePlaybackNoAd,
      true
    );
    assert.equal(prevJsonParse(sentFetchRequests[1]?.body || '{}').playbackContext, undefined);
    assert.equal(sentFetchRequests[2]?.body, undefined);

    const xhr = new MockXhr();
    xhr.send(JSON.stringify({ playbackContext: { contentPlaybackContext: { vis: 0 } } }));
    xhr.send('plain');
    xhr.send(null);
    assert.equal(
      prevJsonParse(String(sentXhrBodies[0])).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd,
      true
    );
    assert.equal(sentXhrBodies[1], 'plain');
    assert.equal(sentXhrBodies[2], null);

    // Response.prototype.json skips external hosts and transforms InnerTube payloads.
    const sbResp = new Response(JSON.stringify({ segmentCount: 3 }));
    Object.defineProperty(sbResp, 'url', { value: 'https://sponsor.ajay.app/api/branding' });
    assert.deepEqual(await sbResp.json(), { segmentCount: 3 });

    const rydResp = new Response(JSON.stringify({ likes: 10 }));
    Object.defineProperty(rydResp, 'url', { value: 'https://returnyoutubedislikeapi.com/votes' });
    assert.deepEqual(await rydResp.json(), { likes: 10 });

    const ytResp = new Response(JSON.stringify({ kind: 'yt', videoDetails: { videoId: 'v1' } }));
    assert.deepEqual(await ytResp.json(), { kind: 'yt', videoDetails: { videoId: 'v1' }, __transformed: true });
    assert.deepEqual(
      transformedInputs.map((item) => (item as { kind?: string }).kind),
      ['yttv', 'global', 'yt']
    );
  });

  test('covers patchPlaybackContextBody edge cases and missing global guards cleanly', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'XMLHttpRequest', 'Response'], () => {
      console.error = origError;
    });
    const origError = console.error;
    let errorLogs = 0;
    console.error = () => {
      errorLogs++;
    };

    assert.equal(patchPlaybackContextBody('no-context'), null);
    assert.equal(patchPlaybackContextBody('{"playbackContext":null}'), null);
    assert.equal(patchPlaybackContextBody('{"contentPlaybackContext":null}'), null);
    assert.equal(patchPlaybackContextBody('{"playbackContext":{"contentPlaybackContext":null}}'), null);
    assert.equal(
      patchPlaybackContextBody(
        JSON.stringify({ playbackContext: { contentPlaybackContext: { isInlinePlaybackNoAd: true } } })
      ),
      null
    );
    assert.equal(patchPlaybackContextBody('{"contentPlaybackContext":'), null);
    assert.equal(errorLogs, 1);

    globals['window'] = {};
    syncYttvPreviewAndJson((x) => x);
    delete globals['window'];
    syncYttvPreviewAndJson((x) => x);

    // Install & restore when Response, XMLHttpRequest, and window are absent.
    delete globals['Response'];
    delete globals['XMLHttpRequest'];
    const restoreMinimal = installInnertubeInterceptor((x) => x);
    restoreMinimal();
  });

  test('[H4] uninstall restores _yttv parsers and reinstall wraps every global again', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'XMLHttpRequest'], () => {
      JSON.parse = prevJsonParse;
      Response.prototype.json = prevResponseJson;
    });
    const prevJsonParse = JSON.parse;
    const prevResponseJson = Response.prototype.json;

    const nativeParse = JSON.parse;
    const yttvNativeParse = (text: string): unknown => nativeParse(text);
    const markTransform = (payload: unknown): unknown => {
      if (payload && typeof payload === 'object') (payload as Record<string, unknown>)['__wrapped'] = true;
      return payload;
    };

    class MockXhr {
      send(_body?: unknown): void {}
    }
    const originalFetch = async (): Promise<Response> => new Response('{}', { status: 200 });
    const fakeWindow: Record<string, unknown> = {
      fetch: originalFetch,
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        jsonMod: { JSON: { parse: yttvNativeParse } },
        host: { instance: { resolveCommand: () => true } },
      },
    };
    globals['window'] = fakeWindow;
    globals['XMLHttpRequest'] = MockXhr;
    const jsonMod = (fakeWindow['_yttv'] as { jsonMod: { JSON: { parse: typeof JSON.parse } } }).jsonMod;
    const originalXhrSend = MockXhr.prototype.send;

    // First install wraps the global parser and the _yttv-scoped parser.
    const restoreFirst = installInnertubeInterceptor(markTransform);
    const wrappedGlobal = JSON.parse;
    const wrappedYttv = jsonMod.JSON.parse;
    assert.notEqual(wrappedGlobal, nativeParse);
    assert.notEqual(wrappedYttv, yttvNativeParse);

    // Uninstall restores every patched global — including the _yttv-scoped
    // parser, which used to stay wrapped with the stale transform.
    restoreFirst();
    assert.equal(JSON.parse, nativeParse);
    assert.equal(jsonMod.JSON.parse, yttvNativeParse);
    assert.equal(fakeWindow['fetch'], originalFetch);
    assert.equal(MockXhr.prototype.send, originalXhrSend);

    // Reinstall must wrap fresh: the native parser is no longer mistaken for
    // one already wrapped, so the transform actually applies again.
    const restoreSecond = installInnertubeInterceptor(markTransform);
    assert.notEqual(JSON.parse, nativeParse);
    assert.notEqual(JSON.parse, wrappedGlobal);
    assert.notEqual(jsonMod.JSON.parse, yttvNativeParse);
    assert.notEqual(jsonMod.JSON.parse, wrappedYttv);
    assert.deepEqual(JSON.parse('{"k":1}'), { k: 1, __wrapped: true });
    assert.deepEqual(jsonMod.JSON.parse('{"k":2}'), { k: 2, __wrapped: true });
    restoreSecond();
    assert.equal(JSON.parse, nativeParse);
    assert.equal(jsonMod.JSON.parse, yttvNativeParse);
  });

  test('[H4] uninstalling before _yttv initializes cancels the pending runtime sync', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document'], () => {
      JSON.parse = prevJsonParse;
      Response.prototype.json = prevResponseJson;
    });
    const prevJsonParse = JSON.parse;
    const prevResponseJson = Response.prototype.json;

    const nativeParse = JSON.parse;
    const yttvNativeParse = (text: string): unknown => nativeParse(text);
    const fakeWindow: Record<string, unknown> = {
      fetch: async (): Promise<Response> => new Response('{}', { status: 200 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['window'] = fakeWindow;
    globals['document'] = { addEventListener: () => {}, removeEventListener: () => {}, documentElement: {} };

    const restore = installInnertubeInterceptor((payload) => payload);
    assert.notEqual(JSON.parse, nativeParse);
    restore();
    assert.equal(JSON.parse, nativeParse);

    // _yttv only appears after uninstall: the queued sync must never run, so
    // the _yttv-scoped parser stays untouched (no half-installed interceptor).
    fakeWindow['_yttv'] = {
      jsonMod: { JSON: { parse: yttvNativeParse } },
      host: { instance: { resolveCommand: () => true } },
    };
    await new Promise((resolve) => setTimeout(resolve, 300));
    const jsonMod = (fakeWindow['_yttv'] as { jsonMod: { JSON: { parse: typeof JSON.parse } } }).jsonMod;
    assert.equal(jsonMod.JSON.parse, yttvNativeParse);
  });

  test('[L3] uninstall leaves foreign patches layered over ours in place', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'XMLHttpRequest'], () => {
      JSON.parse = prevJsonParse;
      Response.prototype.json = prevResponseJson;
    });
    const prevJsonParse = JSON.parse;
    const prevResponseJson = Response.prototype.json;

    const nativeParse = JSON.parse;
    const yttvNativeParse = (text: string): unknown => nativeParse(text);

    class MockXhr {
      send(_body?: unknown): void {}
    }
    const originalFetch = async (): Promise<Response> => new Response('{}', { status: 200 });
    const fakeWindow: Record<string, unknown> = {
      fetch: originalFetch,
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        jsonMod: { JSON: { parse: yttvNativeParse } },
        host: { instance: { resolveCommand: () => true } },
      },
    };
    globals['window'] = fakeWindow;
    globals['XMLHttpRequest'] = MockXhr;
    const jsonMod = (fakeWindow['_yttv'] as { jsonMod: { JSON: { parse: typeof JSON.parse } } }).jsonMod;

    const restore = installInnertubeInterceptor((payload) => payload);

    // Another script replaces every patched global while we are installed.
    const foreignParse = (text: string): unknown => nativeParse(text);
    const foreignResponseJson = (async () => ({ foreign: true })) as unknown as typeof Response.prototype.json;
    const foreignFetch = async (): Promise<Response> => new Response('{}', { status: 200 });
    const foreignXhrSend = (_body?: unknown): void => {};
    JSON.parse = foreignParse as typeof JSON.parse;
    Response.prototype.json = foreignResponseJson;
    fakeWindow['fetch'] = foreignFetch;
    MockXhr.prototype.send = foreignXhrSend;
    jsonMod.JSON.parse = foreignParse as typeof JSON.parse;

    restore();

    // Uninstall must not clobber patches it no longer owns.
    assert.equal(JSON.parse, foreignParse);
    assert.equal(Response.prototype.json, foreignResponseJson);
    assert.equal(fakeWindow['fetch'], foreignFetch);
    assert.equal(MockXhr.prototype.send, foreignXhrSend);
    assert.equal(jsonMod.JSON.parse, foreignParse);
  });

  test('[M3] Response.json exempts external addon hosts by exact hostname only', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      JSON.parse = prevJsonParse;
      Response.prototype.json = prevResponseJson;
    });
    const prevJsonParse = JSON.parse;
    const prevResponseJson = Response.prototype.json;

    // No window/document: only JSON.parse and Response.json get patched and
    // the ready-watcher never starts, keeping this test about host matching.
    delete globals['window'];

    // Node's undici Response.json funnels through the global JSON.parse,
    // which the interceptor also patches; mimic V8's native JSON path (as
    // the first test does) so the hostname check alone decides exemption.
    Response.prototype.json = async function (this: Response) {
      return (prevJsonParse as (text: string) => unknown)(await this.text());
    } as typeof Response.prototype.json;

    const markTransform = (payload: unknown): unknown => {
      if (payload && typeof payload === 'object') (payload as Record<string, unknown>)['__transformed'] = true;
      return payload;
    };
    const restore = installInnertubeInterceptor(markTransform);
    try {
      const parsedVia = async (url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const resp = new Response(JSON.stringify(body));
        Object.defineProperty(resp, 'url', { value: url });
        return (await resp.json()) as Record<string, unknown>;
      };

      // Exact addon hostnames (URL-normalized, so case does not matter) stay untouched.
      assert.deepEqual(await parsedVia('https://sponsor.ajay.app/api/branding', { k: 'sb' }), { k: 'sb' });
      assert.deepEqual(await parsedVia('https://returnyoutubedislikeapi.com/votes', { k: 'ryd' }), { k: 'ryd' });
      assert.deepEqual(await parsedVia('https://SPONSOR.ajay.app/api', { k: 'upper' }), { k: 'upper' });

      // Lookalike hosts and URLs merely embedding the name are transformed.
      assert.deepEqual(await parsedVia('https://sponsor.ajay.app.evil.example/api', { k: 'lookalike' }), {
        k: 'lookalike',
        __transformed: true,
      });
      assert.deepEqual(await parsedVia('https://evil.example/?next=sponsor.ajay.app', { k: 'query' }), {
        k: 'query',
        __transformed: true,
      });

      // Unparseable URLs (including the empty Response.url) are transformed.
      assert.deepEqual(await parsedVia('not a url', { k: 'malformed' }), {
        k: 'malformed',
        __transformed: true,
      });
      assert.deepEqual(await new Response(JSON.stringify({ k: 'nourl' })).json(), {
        k: 'nourl',
        __transformed: true,
      });
    } finally {
      restore();
    }
  });
});

describe('innertube-interceptor Request bodies', () => {
  test('patches a body carried by a Request resource and passes other Request shapes through', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'Request', 'XMLHttpRequest']);

    class MockRequest {
      input: unknown;
      init?: { body?: unknown } | undefined;
      method = 'POST';
      url = 'https://www.youtube.com/youtubei/v1/player';
      constructor(input: unknown, init?: { body?: unknown } | undefined) {
        this.input = input;
        this.init = init;
      }
      clone(): MockRequest {
        return new MockRequest(this.input, this.init);
      }
      text(): Promise<string> {
        return Promise.resolve('{"playbackContext":{"contentPlaybackContext":{"isInlinePlaybackNoAd":false}}}');
      }
    }
    class PlainRequest extends MockRequest {
      override clone(): PlainRequest {
        return new PlainRequest(this.input, this.init);
      }
      override text(): Promise<string> {
        return Promise.resolve('{"playbackContext":{}}');
      }
    }
    class UnreadableRequest extends MockRequest {
      override clone(): UnreadableRequest {
        return new UnreadableRequest(this.input, this.init);
      }
      override text(): Promise<string> {
        return Promise.reject(new Error('unreadable'));
      }
    }
    class LockedRequest extends MockRequest {
      override clone(): LockedRequest {
        throw new Error('body already used');
      }
    }
    globals['Request'] = MockRequest;

    const bodies: unknown[] = [];
    let sentToReclaim = 0;
    globals['window'] = {
      fetch: (resource: unknown, init?: { body?: unknown }) => {
        if (String(resource) === 'https://reclaim') {
          sentToReclaim += 1;
          return Promise.reject(new Error('network down'));
        }
        bodies.push(init?.body ?? resource);
        return Promise.resolve({ ok: true });
      },
    };
    delete globals['XMLHttpRequest'];

    const uninstall = installInnertubeInterceptor(() => {});
    t.after(uninstall);
    const patchedFetch = (globals['window'] as { fetch: (resource: unknown, init?: unknown) => Promise<unknown> })
      .fetch;

    // A Request as init.body is not a shape fetch makes: it passes through untouched.
    const bodyRequest = new MockRequest('');
    await patchedFetch('https://x', { body: bodyRequest });
    assert.equal(bodies[0], bodyRequest);

    // A Request as the resource: the rebuilt Request is the call.
    await patchedFetch(new MockRequest('https://y'));
    const rebuiltResource = bodies[1] as MockRequest;
    assert.ok(rebuiltResource instanceof MockRequest);
    // The rebuilt Request is passed as the call, so the patched body is its
    // own input's body (what a real Request would stream).
    assert.match(String((rebuiltResource.input as MockRequest | undefined)?.init?.body), /isInlinePlaybackNoAd":true/);

    // Nothing to patch: the Request passes through as it was.
    const plain = new PlainRequest('https://z');
    await patchedFetch(plain);
    assert.equal(bodies[2], plain);

    // A string body that fails to parse passes through as it was.
    await patchedFetch('https://w', { body: '{"playbackContext":{"contentPlaybackContext":' });
    assert.equal(bodies[3], '{"playbackContext":{"contentPlaybackContext":');

    // An unreadable Request body passes the call through instead of breaking it.
    await patchedFetch(new UnreadableRequest('https://v'));
    assert.equal(bodies[4] instanceof UnreadableRequest, true);

    // A GET and a non-InnerTube POST are never read: the body stays untouched.
    const getRequest = new MockRequest('https://g');
    getRequest.method = 'GET';
    await patchedFetch(getRequest);
    assert.equal(bodies[5], getRequest);
    const otherPost = new MockRequest('https://o');
    otherPost.url = 'https://example.com/api';
    await patchedFetch(otherPost);
    assert.equal(bodies[6], otherPost);

    // A body that cannot be cloned (already used) passes the call through
    // instead of throwing out of fetch.
    const locked = new LockedRequest('https://l');
    await patchedFetch(locked);
    assert.equal(bodies[7], locked);

    // A patched fetch that rejects is sent once, not a second time by the
    // fallback: the catch only covers the body read.
    await assert.rejects(() => patchedFetch('https://reclaim', { body: new MockRequest('https://r') }));
    assert.equal(sentToReclaim, 1);
  });
});

describe('innertube-interceptor ad-beacon blocking', () => {
  test('isAdBeaconUrl matches ad hosts and rejects lookalikes', () => {
    assert.equal(isAdBeaconUrl('https://googleads.g.doubleclick.net/pagead'), true);
    assert.equal(isAdBeaconUrl('https://doubleclick.net/'), true);
    assert.equal(isAdBeaconUrl('https://tpc.googlesyndication.com/'), true);
    assert.equal(isAdBeaconUrl('https://www.googleadservices.com/'), true);
    assert.equal(isAdBeaconUrl('https://evil-doubleclick.net/'), false);
    assert.equal(isAdBeaconUrl('https://doubleclick.net.evil.com/'), false);
    assert.equal(isAdBeaconUrl('https://www.youtube.com/'), false);
    assert.equal(isAdBeaconUrl(''), false);
    assert.equal(isAdBeaconUrl('not a url'), false);
  });

  test('rolls back a partially installed interceptor when a later patch throws', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window'], () => {
      delete (globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'];
    });
    const origParse = JSON.parse;
    globals['window'] = {
      fetch: async () => new Response('{}', { status: 200 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    // A read-only sendBeacon makes the mid-install assignment throw.
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      value: () => true,
      writable: false,
      configurable: true,
    });

    assert.throws(() => installInnertubeInterceptor((payload) => payload), TypeError);
    assert.equal(JSON.parse, origParse, 'rollback restores JSON.parse');

    // The installed flag was reset: fixing writability lets a fresh install succeed.
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      value: () => true,
      writable: true,
      configurable: true,
    });
    const restore = installInnertubeInterceptor((payload) => payload);
    assert.notEqual(JSON.parse, origParse);
    restore();
    assert.equal(JSON.parse, origParse);
  });

  test('blocks ad-beacon fetch, sendBeacon, and XHR without touching the network', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'XMLHttpRequest', 'ProgressEvent'], () => {
      restore();
      delete (globalThis.navigator as unknown as Record<string, unknown>)['sendBeacon'];
    });

    const sentFetches: unknown[] = [];
    const origFetchFn = async (resource: unknown) => {
      sentFetches.push(resource);
      return new Response('{}', { status: 200 });
    };
    const beaconCalls: string[] = [];
    const origBeacon = (url: string | URL): boolean => {
      beaconCalls.push(String(url));
      return true;
    };
    const xhrSent: Array<{ url: string; body: unknown }> = [];
    const xhrErrors: string[] = [];
    class MockXhr {
      url = '';
      open(_method: string, url: string | URL): void {
        this.url = String(url);
      }
      send(body?: unknown): void {
        xhrSent.push({ url: this.url, body });
      }
      dispatchEvent(event: Event): boolean {
        xhrErrors.push(event.type);
        return true;
      }
    }

    const fakeWindow: Record<string, unknown> = {
      fetch: origFetchFn,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals['window'] = fakeWindow;
    globals['XMLHttpRequest'] = MockXhr;
    globals['ProgressEvent'] = class extends Event {};
    // Node's navigator global is getter-only; stub the method on the instance.
    Object.defineProperty(globalThis.navigator, 'sendBeacon', {
      value: origBeacon,
      writable: true,
      configurable: true,
    });

    const restore = installInnertubeInterceptor((payload) => payload);
    const patchedFetch = fakeWindow['fetch'] as typeof fetch;

    // fetch blocked for string, URL, and Request resources alike.
    await assert.rejects(() => patchedFetch('https://googleads.g.doubleclick.net/beacon'));
    await assert.rejects(() => patchedFetch(new URL('https://tpc.googlesyndication.com/x')));
    await assert.rejects(() => patchedFetch(new Request('https://www.googleadservices.com/ping')));
    assert.equal(sentFetches.length, 0);

    // Non-ad fetch passes through (including a resource with no URL string).
    await patchedFetch('https://www.youtube.com/youtubei/v1/browse');
    await patchedFetch({} as Request);
    assert.equal(sentFetches.length, 2);

    // sendBeacon: ad URLs report failure unsent; others go through.
    const sendBeacon = (globals['navigator'] as { sendBeacon: typeof navigator.sendBeacon }).sendBeacon;
    assert.equal(sendBeacon('https://googleads.g.doubleclick.net/beacon', 'x'), false);
    assert.equal(sendBeacon(new URL('https://doubleclick.net/b'), 'x'), false);
    assert.equal(sendBeacon('https://www.youtube.com/api/beacon', 'x'), true);
    assert.deepEqual(beaconCalls, ['https://www.youtube.com/api/beacon']);

    // XHR: ad URL opened then sent never reaches the transport and errors.
    const adXhr = new MockXhr();
    adXhr.open('POST', 'https://googleads.g.doubleclick.net/xhr');
    adXhr.send('payload');
    await Promise.resolve();
    assert.equal(xhrSent.length, 0);
    assert.deepEqual(xhrErrors, ['error']);

    const okXhr = new MockXhr();
    okXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    okXhr.send('body');
    assert.deepEqual(xhrSent, [{ url: 'https://www.youtube.com/youtubei/v1/player', body: 'body' }]);

    // XHR sent without open (no recorded URL) passes through untouched.
    const bareXhr = new MockXhr();
    bareXhr.send('bare');
    assert.equal(xhrSent.length, 2);

    restore();
    assert.equal(fakeWindow['fetch'], origFetchFn);
    // sendBeacon is restored to a bound wrapper around the original stub.
    const restoredBeacon = (globalThis.navigator as { sendBeacon: typeof navigator.sendBeacon }).sendBeacon;
    assert.equal(restoredBeacon('https://www.youtube.com/after-restore', 'x'), true);
    assert.equal(beaconCalls[beaconCalls.length - 1], 'https://www.youtube.com/after-restore');
    assert.equal(MockXhr.prototype.open.length >= 0, true);
  });

  test('swallows ad-beacon img src assignments and restores the setter', async (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'XMLHttpRequest', 'HTMLImageElement']);

    class FakeImg {
      #src = '';
      get src(): string {
        return this.#src;
      }
      set src(value: string) {
        this.#src = value;
      }
    }
    const origFetchFn = async () => new Response('ok', { status: 200 });
    globals['window'] = { fetch: origFetchFn, addEventListener: () => {}, removeEventListener: () => {} };
    globals['XMLHttpRequest'] = class {
      open(): void {}
      send(): void {}
    };
    globals['HTMLImageElement'] = FakeImg;

    const restore = installInnertubeInterceptor((payload) => payload);
    const img = new FakeImg();
    img.src = 'https://static.doubleclick.net/pixel.gif';
    assert.equal(img.src, '', 'ad pixel assignment is swallowed');
    img.src = 'https://i.ytimg.com/vi/x/hqdefault.jpg';
    assert.equal(img.src, 'https://i.ytimg.com/vi/x/hqdefault.jpg');
    restore();

    // Setter restored: ad assignments go through again after uninstall.
    const descAfter = Object.getOwnPropertyDescriptor(FakeImg.prototype, 'src');
    assert.equal(typeof descAfter?.set, 'function');
    img.src = 'https://static.doubleclick.net/after.gif';
    assert.equal(img.src, 'https://static.doubleclick.net/after.gif');

    // An HTMLImageElement without a src descriptor is skipped cleanly.
    class BareImg {}
    globals['HTMLImageElement'] = BareImg;
    const restoreBare = installInnertubeInterceptor((payload) => payload);
    restoreBare();
  });
});
