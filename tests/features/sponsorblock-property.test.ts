import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SponsorBlockSegment } from '../../mods/features/sponsorblock.ts';
import {
  computeSha256HexPrefix,
  installSponsorBlock,
  onSponsorBlockSegmentsReady,
} from '../../mods/features/sponsorblock.ts';
// fast-check lives in mods/node_modules (no node_modules at the repo root),
// so tests reach it by relative path instead of a bare specifier.
import fc from '../../mods/node_modules/fast-check/lib/fast-check.js';
import { waitFor } from '../helpers/wait.ts';

describe('property: SponsorBlock per-videoId buckets', () => {
  type SbVideo = 'vidA' | 'vidB' | 'vidC';
  type SbOp =
    | { kind: 'queue'; video: SbVideo }
    | { kind: 'resolve'; video: SbVideo }
    | { kind: 'navigate'; video: SbVideo | null };

  const sbVideoArb: fc.Arbitrary<SbVideo> = fc.constantFrom('vidA', 'vidB', 'vidC');
  const sbOpArb: fc.Arbitrary<SbOp> = fc.oneof(
    fc.record({ kind: fc.constant('queue'), video: sbVideoArb }),
    fc.record({ kind: fc.constant('resolve'), video: sbVideoArb }),
    fc.record({
      kind: fc.constant('navigate'),
      video: fc.oneof(sbVideoArb, fc.constant(null)),
    })
  );

  interface SbFiring {
    segs: SponsorBlockSegment[];
    expected: SponsorBlockSegment[] | undefined;
    whileCurrent: boolean;
  }
  interface SbRegistration {
    id: number;
    video: SbVideo;
    firings: SbFiring[];
  }

  async function runSponsorBlockSequence(ops: SbOp[]): Promise<void> {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];
    const prevFetch = globals['fetch'];
    const prevCssStyleSheet = globals['CSSStyleSheet'];
    const prevMutationObserver = globals['MutationObserver'];

    const winListeners = new Map<string, Set<() => void>>();
    const fakeLocation = { hash: '#/', search: '' };
    const videoEl = {
      duration: 200,
      addEventListener: () => {},
    };

    const resolvers = new Map<string, (resp: Response) => void>();
    let fetchCalls = 0;

    globals['CSSStyleSheet'] = class {
      cssText = '';
      replaceSync(text: string): void {
        this.cssText = text;
      }
    };
    globals['MutationObserver'] = class {
      observe(): void {}
      disconnect(): void {}
    };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      adoptedStyleSheets: [],
      createElement: () => ({
        classList: { add: () => {} },
        style: { display: '', setProperty: () => {} },
        children: [],
        append: () => {},
        replaceChildren: () => {},
        remove: () => {},
      }),
      querySelector: (sel: string) => (sel === 'video' ? videoEl : null),
    };
    globals['fetch'] = ((url: unknown, init?: { signal?: AbortSignal }) => {
      fetchCalls++;
      const key = String(url);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        resolvers.set(key, resolve);
      });
    }) as typeof fetch;

    // Model state: mirrors what the bucketed implementation promises.
    let current: SbVideo | null = null;
    let expectedFetchCalls = 0;
    let resolveCount = 0;
    const pendingFetch = new Map<SbVideo, (resp: Response) => void>();
    const lastResolved = new Map<SbVideo, SponsorBlockSegment[]>();
    let loaded: { video: SbVideo; segments: SponsorBlockSegment[] } | null = null;
    const live = new Set<number>();
    let nextRegId = 0;
    const regs: SbRegistration[] = [];

    const flushAsync = async (): Promise<void> => {
      await new Promise<void>((r) => setTimeout(r, 0));
      await new Promise<void>((r) => setTimeout(r, 0));
    };
    const fireHashchange = (): void => {
      for (const fn of [...(winListeners.get('hashchange') ?? [])]) fn();
    };
    const snapshotFirings = (): Map<number, number> => new Map(regs.map((r) => [r.id, r.firings.length]));
    const assertFiringsDelta = (before: Map<number, number>, allowed: Set<number>): void => {
      for (const reg of regs) {
        const delta = reg.firings.length - (before.get(reg.id) ?? 0);
        assert.ok(delta >= 0, `listener ${reg.id} lost firings`);
        assert.ok(delta <= 1, `listener ${reg.id} for ${reg.video} fired more than once in one op`);
        if (delta > 0) {
          assert.ok(allowed.has(reg.id), `listener ${reg.id} for ${reg.video} fired unexpectedly`);
        }
      }
    };
    const checkInvariants = (): void => {
      for (const reg of regs) {
        assert.ok(reg.firings.length <= 1, `listener ${reg.id} for ${reg.video} fired ${reg.firings.length} times`);
        for (const firing of reg.firings) {
          assert.equal(firing.whileCurrent, true, `listener for ${reg.video} fired while another video was active`);
          assert.deepEqual(firing.segs, firing.expected, `listener for ${reg.video} got the wrong segments`);
          for (const seg of firing.segs) {
            assert.ok(
              seg.UUID.startsWith(`seg-${reg.video}-`),
              `listener for ${reg.video} got foreign segment ${seg.UUID}`
            );
          }
        }
      }
    };

    const uninstallSponsorBlock = installSponsorBlock();
    try {
      for (const op of ops) {
        const before = snapshotFirings();
        if (op.kind === 'queue') {
          const id = nextRegId++;
          const reg: SbRegistration = { id, video: op.video, firings: [] };
          regs.push(reg);
          const callback = (segs: readonly SponsorBlockSegment[]): void => {
            reg.firings.push({
              segs: [...segs],
              expected: lastResolved.get(op.video),
              whileCurrent: current === op.video,
            });
          };
          if (loaded?.video === op.video) {
            // Immediate-hit path: fires synchronously, never enters a bucket.
            onSponsorBlockSegmentsReady(op.video, callback);
          } else {
            onSponsorBlockSegmentsReady(op.video, callback);
            live.add(id);
          }
          assertFiringsDelta(before, new Set([id]));
        } else if (op.kind === 'resolve') {
          // Capture the video up front: TS 7 narrows the loop variable `op` to
          // `never` after the await below, so later uses must go through this alias.
          const video = op.video;
          const resolve = pendingFetch.get(video);
          if (resolve && current === video) {
            pendingFetch.delete(video);
            const segments: SponsorBlockSegment[] = [
              // actionType is set explicitly: fetchSponsorBlockSegments re-derives it,
              // so the delivered segments must deep-equal this exact shape.
              { UUID: `seg-${video}-${resolveCount++}`, category: 'sponsor', actionType: 'skip', segment: [10, 30] },
            ];
            lastResolved.set(video, segments);
            loaded = { video, segments };
            const liveForVideo: SbRegistration[] = regs.filter((r) => live.has(r.id) && r.video === video);
            resolve(
              new Response(JSON.stringify([{ videoID: video, segments }]), {
                status: 200,
              })
            );
            await flushAsync();
            // Every live listener for this video must fire exactly once, now.
            for (const reg of liveForVideo) {
              assert.equal(reg.firings.length, 1, `live listener ${reg.id} for ${video} must fire on resolve`);
              live.delete(reg.id);
            }
            assertFiringsDelta(before, new Set(liveForVideo.map((r) => r.id)));
          }
          // No pending fetch, or video not current: resolving is a no-op.
        } else {
          // navigate
          if (op.video === current) {
            fakeLocation.hash = op.video ? `#/watch?v=${op.video}` : '#/';
            fireHashchange();
            // Same video (or still off Watch): no new session, no new fetch.
          } else if (op.video === null) {
            const leaving = current;
            fakeLocation.hash = '#/';
            fireHashchange();
            current = null;
            loaded = null;
            pendingFetch.clear();
            // Only the session being left drops its bucket; other videos' buckets survive.
            for (const id of [...live]) {
              if (regs.find((r) => r.id === id)?.video === leaving) live.delete(id);
            }
          } else {
            current = op.video;
            loaded = null;
            pendingFetch.clear();
            // A new session drops every other video's bucket; this video's survives.
            for (const id of [...live]) {
              if (regs.find((r) => r.id === id)?.video !== op.video) live.delete(id);
            }
            fakeLocation.hash = `#/watch?v=${op.video}`;
            fireHashchange();
            expectedFetchCalls++;
            await waitFor(() => fetchCalls === expectedFetchCalls, {
              intervalMs: 1,
              message: `fetch for ${op.video}`,
            });
            const prefix = await computeSha256HexPrefix(op.video, 4);
            const entry = [...resolvers.entries()].find(([u]) => u.includes(prefix));
            assert.ok(entry, `fetch for ${op.video} must be issued`);
            pendingFetch.set(op.video, entry[1]);
          }
          assertFiringsDelta(before, new Set());
        }
        checkInvariants();
      }
    } finally {
      // Drain pending onVideo flushes while this run's fake document is still installed.
      await flushAsync();
      uninstallSponsorBlock();
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      globals['fetch'] = prevFetch;
      if (prevCssStyleSheet === undefined) delete globals['CSSStyleSheet'];
      else globals['CSSStyleSheet'] = prevCssStyleSheet;
      if (prevMutationObserver === undefined) delete globals['MutationObserver'];
      else globals['MutationObserver'] = prevMutationObserver;
    }
  }

  test('random queue/resolve/navigate interleavings never cross-deliver segments', async () => {
    await fc.assert(fc.asyncProperty(fc.array(sbOpArb, { minLength: 3, maxLength: 12 }), runSponsorBlockSequence), {
      seed: 20261203,
      numRuns: 50,
    });
  });
});
