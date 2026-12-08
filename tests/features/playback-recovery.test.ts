import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  installPlaybackRecovery,
  selectLowerQuality,
  selectRecoveryAction,
  shouldAttemptRecovery,
} from '../../mods/features/playback-recovery.ts';
import type { YtQualityData } from '../../mods/types/yttv.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

const TIERS: YtQualityData[] = [
  { quality: 'q2160', qualityLabel: '2160p' },
  { quality: 'q1440', qualityLabel: '1440p' },
  { quality: 'q1080', qualityLabel: '1080p' },
  { quality: 'q720', qualityLabel: '720p' },
];

describe('shouldAttemptRecovery', () => {
  test('refuses paused, ended, short and near-end playback, and allows live streams', () => {
    assert.equal(shouldAttemptRecovery(null), false);
    assert.equal(shouldAttemptRecovery(undefined), false);

    assert.equal(shouldAttemptRecovery({ paused: true, currentTime: 300, duration: 600 }), false);
    assert.equal(shouldAttemptRecovery({ ended: true, currentTime: 300, duration: 600 }), false);
    assert.equal(shouldAttemptRecovery({ currentTime: Number.NaN, duration: 600 }), false);

    // A video that never got past its first minute is broken, not stuck.
    assert.equal(shouldAttemptRecovery({ currentTime: 59.9, duration: 600 }), false);
    assert.equal(shouldAttemptRecovery({ currentTime: 60, duration: 600 }), true);

    // The last seconds are the tail YouTube never delivers: reloading there restarts the video.
    assert.equal(shouldAttemptRecovery({ currentTime: 597.5, duration: 600 }), false);
    assert.equal(shouldAttemptRecovery({ currentTime: 596, duration: 600 }), true);

    // A live stream reports no finite duration, so it has no tail to protect.
    assert.equal(shouldAttemptRecovery({ currentTime: 5000, duration: Number.POSITIVE_INFINITY }), true);
    assert.equal(shouldAttemptRecovery({ currentTime: 5000, duration: 0 }), true);
  });
});

describe('selectRecoveryAction', () => {
  test('walks one rung per fault and stops when both are spent', () => {
    assert.equal(selectRecoveryAction('stall', { nudgeApplied: false, qualityDropped: false }), 'nudge');
    assert.equal(selectRecoveryAction('stall', { nudgeApplied: true, qualityDropped: false }), 'drop-quality');
    assert.equal(selectRecoveryAction('stall', { nudgeApplied: true, qualityDropped: true }), 'none');

    // A fatal error is not a stuck segment, so it starts with the quality drop.
    assert.equal(selectRecoveryAction('error', { nudgeApplied: false, qualityDropped: false }), 'drop-quality');
    assert.equal(selectRecoveryAction('error', { nudgeApplied: false, qualityDropped: true }), 'none');
  });
});

describe('selectLowerQuality', () => {
  test('drops exactly one tier below the active quality, or below the best on offer', () => {
    assert.equal(selectLowerQuality(TIERS, 'q2160'), 'q1440');
    assert.equal(selectLowerQuality(TIERS, 'q1080'), 'q720');
    assert.equal(selectLowerQuality(TIERS, 'q720'), null);

    // No reported current quality (or an unknown one): the highest offered is the reference.
    assert.equal(selectLowerQuality(TIERS, undefined), 'q1440');
    assert.equal(selectLowerQuality(TIERS, null), 'q1440');
    assert.equal(selectLowerQuality(TIERS, ''), 'q1440');
    assert.equal(selectLowerQuality(TIERS, 'gone'), 'q1440');

    // Nothing lower, or nothing usable at all.
    assert.equal(selectLowerQuality([{ quality: 'q2160', qualityLabel: '2160p' }], 'q2160'), null);
    assert.equal(selectLowerQuality([], 'q2160'), null);
    assert.equal(selectLowerQuality(null, 'q2160'), null);
    assert.equal(
      selectLowerQuality([
        { quality: '', qualityLabel: '1080p' },
        { quality: 'auto', qualityLabel: 'Auto' },
      ]),
      null
    );
  });
});

describe('installPlaybackRecovery Watch session lifecycle', () => {
  test('nudges once on a stall, drops quality once on a fatal error, then leaves the video alone', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document']);

    t.mock.timers.enable({ apis: ['setTimeout'] });

    type Listener = (ev: unknown) => void;
    interface ListenerOptions {
      once?: boolean;
      signal?: AbortSignal;
    }

    const winListeners = new Map<string, Set<Listener>>();
    const videoListeners = new Map<string, Set<Listener>>();

    const addTo = (
      map: Map<string, Set<Listener>>,
      type: string,
      fn: Listener,
      opts?: boolean | ListenerOptions
    ): void => {
      const options = typeof opts === 'object' ? opts : undefined;
      if (options?.signal?.aborted) return;
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      const wrapped: Listener = options?.once
        ? (ev: unknown) => {
            set?.delete(wrapped);
            fn(ev);
          }
        : fn;
      set.add(wrapped);
      options?.signal?.addEventListener('abort', () => set?.delete(wrapped), { once: true });
    };

    const video = {
      paused: false,
      ended: false,
      currentTime: 300,
      duration: 600,
      addEventListener: (type: string, fn: Listener, opts?: boolean | ListenerOptions) =>
        addTo(videoListeners, type, fn, opts),
      dispatch: (type: string) => {
        for (const fn of [...(videoListeners.get(type) ?? [])]) fn({ type });
      },
      listenerCount: (type: string) => videoListeners.get(type)?.size ?? 0,
    };

    const player = {
      currentQuality: 'q2160',
      ranges: [] as Array<[string, string]>,
      getPlaybackQuality: () => player.currentQuality,
      getAvailableQualityData: () => TIERS,
      setPlaybackQualityRange: (min: string, max: string) => {
        player.ranges.push([min, max]);
        player.currentQuality = max;
      },
    };

    let playerElement: unknown = player;

    const fakeLocation = { hash: '#/', search: '' };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: Listener) => addTo(winListeners, type, fn),
    };
    globals['document'] = {
      querySelector: (selector: string) => {
        if (selector === 'video') return video;
        if (selector === '.html5-video-player') return playerElement;
        return null;
      },
    };

    const enterWatch = (videoId: string): void => {
      fakeLocation.hash = `#/watch?v=${videoId}`;
      for (const fn of [...(winListeners.get('hashchange') ?? [])]) fn({ type: 'hashchange' });
    };
    const leaveWatch = (): void => {
      fakeLocation.hash = '#/';
      for (const fn of [...(winListeners.get('hashchange') ?? [])]) fn({ type: 'hashchange' });
    };

    const uninstall = installPlaybackRecovery();
    try {
      // Nothing is bound outside a Watch session (a preview or a stuck Short is not worth a seek).
      assert.equal(video.listenerCount('error'), 0);

      enterWatch('vidA');
      assert.equal(video.listenerCount('error'), 1);

      // A stall arms one 20s watchdog; a second stall signal does not arm a second.
      video.dispatch('stalled');
      video.dispatch('waiting');
      t.mock.timers.tick(20_000);
      assert.equal(video.currentTime, 300.5);
      assert.deepEqual(player.ranges, []);

      // Progress (here a seek) drops a pending watchdog before it fires.
      video.dispatch('stalled');
      video.dispatch('seeking');
      t.mock.timers.tick(20_000);
      assert.equal(video.currentTime, 300.5);

      // A fatal error takes the ladder's second rung: exactly one tier down.
      video.dispatch('error');
      assert.deepEqual(player.ranges, [['q1440', 'q1440']]);

      // Both rungs spent: a further fault changes nothing.
      video.currentTime = 400;
      video.dispatch('error');
      video.dispatch('stalled');
      t.mock.timers.tick(20_000);
      assert.equal(player.ranges.length, 1);
      assert.equal(video.currentTime, 400);

      // Guards: paused, first minute, and the last seconds are left alone.
      video.paused = true;
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);
      video.paused = false;
      video.currentTime = 30;
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);
      video.currentTime = 598;
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);

      // A live stream has no tail, so it stays eligible (the rungs are still spent).
      video.currentTime = 5000;
      video.duration = Number.POSITIVE_INFINITY;
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);

      // A missing player element spends the rung without a quality drop.
      video.duration = 600;
      video.currentTime = 300;
      playerElement = null;
      enterWatch('vidB');
      assert.equal(video.listenerCount('error'), 1);
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);
      playerElement = player;
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);

      // A player that cannot be ranged is skipped the same way.
      playerElement = {};
      enterWatch('vidC');
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);

      // Nothing lower on offer: no drop.
      playerElement = {
        getPlaybackQuality: () => 'q2160',
        getAvailableQualityData: () => [{ quality: 'q2160', qualityLabel: '2160p' }],
        setPlaybackQualityRange: (min: string, max: string) => player.ranges.push([min, max]),
      };
      enterWatch('vidD');
      video.dispatch('error');
      assert.equal(player.ranges.length, 1);

      // A throwing player is logged, never retried.
      const prevWarn = console.warn;
      const warnings: unknown[][] = [];
      console.warn = (...args: unknown[]) => {
        warnings.push(args);
      };
      playerElement = {
        getPlaybackQuality: () => 'q2160',
        getAvailableQualityData: () => TIERS,
        setPlaybackQualityRange: () => {
          throw new Error('range unavailable');
        },
      };
      enterWatch('vidE');
      try {
        video.dispatch('error');
      } finally {
        console.warn = prevWarn;
      }
      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0]?.[0]), /Failed to drop quality/);

      // A new video starts with both rungs available again.
      playerElement = player;
      player.currentQuality = 'q2160';
      enterWatch('vidF');
      video.dispatch('error');
      assert.deepEqual(player.ranges, [
        ['q1440', 'q1440'],
        ['q1440', 'q1440'],
      ]);

      // Leaving Watch tears the session listeners down.
      leaveWatch();
      assert.equal(video.listenerCount('error'), 0);

      // Idempotent second install returns NOOP without throwing.
      installPlaybackRecovery()();
    } finally {
      uninstall();
    }

    // Without a document, or without a window, install is a no-op.
    delete globals['document'];
    assert.equal(typeof installPlaybackRecovery(), 'function');
    globals['document'] = {};
    delete globals['window'];
    assert.equal(typeof installPlaybackRecovery(), 'function');
  });
});
