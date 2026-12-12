import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { extractShortsVideoIdFromRoute, getActiveShortsVideoId } from '../../mods/core/lifecycle.ts';
import type { QualityControllablePlayer } from '../../mods/features/preferred-video-quality.ts';
import {
  applyPreferredQualityToPlayer,
  attachPreferredQualityController,
  installPreferredVideoQuality,
  parseResolutionHeight,
  seedPreferredAudioStorage,
  seedPreferredQualityStorage,
  selectPlaybackQuality,
} from '../../mods/features/preferred-video-quality.ts';
import type { YtPlayerState, YtQualityData } from '../../mods/types/yttv.ts';
import { preserveGlobals } from '../helpers/sandbox.ts';

interface MockPlayerOptions {
  availableQualities?: YtQualityData[];
  currentQuality?: string;
  playerState?: YtPlayerState;
  videoId?: string;
  throwOnSet?: boolean;
  /**
   * Models a player whose addEventListener ignores the options bag (a custom
   * player-API event system rather than DOM EventTarget semantics): the
   * signal is neither checked nor honored, so only an explicit
   * removeEventListener detaches.
   */
  ignoreSignal?: boolean;
}

function createMockMedia(options: MockPlayerOptions = {}): {
  player: QualityControllablePlayer;
  appliedRanges: Array<[string, string]>;
  setState: (state: YtPlayerState) => void;
  setAvailableQualities: (qualities: YtQualityData[]) => void;
  setCurrentQuality: (quality: string) => void;
  setVideoId: (videoId: string) => void;
  playerListenerCount: () => number;
} {
  let currentState: YtPlayerState = options.playerState ?? {};
  let currentQuality = options.currentQuality ?? 'unknown';
  let currentVideoId = options.videoId;
  let availableQualities = options.availableQualities ?? [
    { quality: 'hd2160', qualityLabel: '2160p' },
    { quality: 'hd1080', qualityLabel: '1080p' },
    { quality: 'hd720', qualityLabel: '720p' },
    { quality: 'large', qualityLabel: '480p' },
  ];

  const playerListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const appliedRanges: Array<[string, string]> = [];

  const bindListeners = (map: Map<string, Set<EventListenerOrEventListenerObject>>) => ({
    add(type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) {
      const signal = typeof opts === 'object' && !options.ignoreSignal ? opts.signal : undefined;
      if (signal?.aborted) return;
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(listener);
      signal?.addEventListener('abort', () => set?.delete(listener), { once: true });
    },
    remove(type: string, listener: EventListenerOrEventListenerObject) {
      map.get(type)?.delete(listener);
    },
    emit(type: string) {
      const set = map.get(type);
      if (!set) return;
      const event = new Event(type);
      for (const listener of [...set]) {
        if (typeof listener === 'function') listener(event);
        else listener.handleEvent(event);
      }
    },
  });

  const pBus = bindListeners(playerListeners);

  const player: QualityControllablePlayer = {
    addEventListener: pBus.add,
    removeEventListener: pBus.remove,
    getPlayerStateObject: () => currentState,
    getVideoData: currentVideoId ? () => ({ video_id: currentVideoId }) : undefined,
    getPlaybackQuality: () => currentQuality,
    getAvailableQualityData: () => availableQualities,
    setPlaybackQualityRange(minQuality, maxQuality) {
      if (options.throwOnSet) {
        throw new Error('Player quality range unavailable');
      }
      appliedRanges.push([minQuality, maxQuality]);
      currentQuality = maxQuality;
    },
  };

  return {
    player,
    appliedRanges,
    setState(state) {
      currentState = state;
      pBus.emit('onStateChange');
    },
    setAvailableQualities(qualities) {
      availableQualities = qualities;
    },
    setCurrentQuality(quality) {
      currentQuality = quality;
    },
    setVideoId(videoId) {
      currentVideoId = videoId;
    },
    playerListenerCount: () => playerListeners.get('onStateChange')?.size ?? 0,
  };
}

describe('extractShortsVideoIdFromRoute', () => {
  test('extracts Shorts ids from hash and pathname routes and rejects non-Shorts routes', () => {
    assert.equal(extractShortsVideoIdFromRoute('#/shorts/abc123'), 'abc123');
    assert.equal(extractShortsVideoIdFromRoute('#/shorts/abc123?x=1'), 'abc123');
    assert.equal(extractShortsVideoIdFromRoute('/shorts/abc123'), 'abc123');
    assert.equal(extractShortsVideoIdFromRoute('/shorts/abc123/'), 'abc123');
    assert.equal(extractShortsVideoIdFromRoute('#/watch?v=abc123'), null);
    assert.equal(extractShortsVideoIdFromRoute('#/shorts/'), null);
    assert.equal(extractShortsVideoIdFromRoute('#/'), null);
    assert.equal(extractShortsVideoIdFromRoute(''), null);
    assert.equal(extractShortsVideoIdFromRoute(null), null);
    assert.equal(extractShortsVideoIdFromRoute(undefined), null);
    assert.equal(extractShortsVideoIdFromRoute(42 as unknown as string), null);
  });
});

describe('getActiveShortsVideoId', () => {
  test('reads Shorts ids from the hash, falls back to the pathname, and tolerates a missing location', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window']);

    globals['window'] = { location: { hash: '#/shorts/abc123', pathname: '' } };
    assert.equal(getActiveShortsVideoId(), 'abc123');
    globals['window'] = { location: { hash: '', pathname: '/shorts/def456' } };
    assert.equal(getActiveShortsVideoId(), 'def456');
    globals['window'] = { location: { hash: '#/watch?v=x', pathname: '' } };
    assert.equal(getActiveShortsVideoId(), null);
    globals['window'] = {};
    assert.equal(getActiveShortsVideoId(), null);
    delete globals['window'];
    assert.equal(getActiveShortsVideoId(), null);
  });
});

describe('parseResolutionHeight', () => {
  test('parses numeric resolution labels and rejects non-numeric inputs', () => {
    assert.equal(parseResolutionHeight('2160p'), 2160);
    assert.equal(parseResolutionHeight('1080p60'), 1080);
    assert.equal(parseResolutionHeight('720p HDR'), 720);
    assert.equal(parseResolutionHeight('auto'), 0);
    assert.equal(parseResolutionHeight(''), 0);
    assert.equal(parseResolutionHeight(null), 0);
    assert.equal(parseResolutionHeight(undefined), 0);
  });
});

describe('selectPlaybackQuality', () => {
  const standardQualities: YtQualityData[] = [
    { quality: 'hd2160', qualityLabel: '2160p' },
    { quality: 'hd1080', qualityLabel: '1080p' },
    { quality: 'hd720', qualityLabel: '720p' },
    { quality: 'large', qualityLabel: '480p' },
  ];

  test('falls back to hd2160 (4K) when available qualities are missing or unlabeled', () => {
    assert.equal(selectPlaybackQuality([]), 'hd2160');
    assert.equal(selectPlaybackQuality(null), 'hd2160');
    assert.equal(selectPlaybackQuality([{ quality: 'auto', qualityLabel: 'Auto' }]), 'hd2160');
  });

  test('selects the topmost offered tier up to 4K and never overshoots to 8K', () => {
    assert.equal(selectPlaybackQuality(standardQualities), 'hd2160');

    // A 4K tier wins over the 8K one the TV cannot show, whatever the list order.
    const mixedQualities: YtQualityData[] = [
      { quality: 'hd1080', qualityLabel: '1080p' },
      { quality: 'highres', qualityLabel: '4320p' },
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd720', qualityLabel: '720p' },
    ];
    assert.equal(selectPlaybackQuality(mixedQualities), 'hd2160');

    // Only tiers above 4K on offer: the lowest of them is taken rather than nothing.
    assert.equal(
      selectPlaybackQuality([
        { quality: 'hd2880', qualityLabel: '2880p' },
        { quality: 'highres', qualityLabel: '4320p' },
      ]),
      'hd2880'
    );

    // A video that only has a small tier is locked to that tier, not to a higher guess.
    assert.equal(selectPlaybackQuality([{ quality: 'small', qualityLabel: '240p' }]), 'small');
    // An unlabeled entry is not a concrete resolution and does not become the pick.
    assert.equal(
      selectPlaybackQuality([
        { quality: '', qualityLabel: '4320p' },
        { quality: 'hd720', qualityLabel: '720p' },
      ]),
      'hd720'
    );
    // An 8K entry without a usable id is skipped, not locked.
    assert.equal(selectPlaybackQuality([{ quality: '', qualityLabel: '4320p' }]), 'hd2160');
  });

  test('keeps the first offered tier when heights tie (30p vs 60p labels)', () => {
    // YouTube's offered order decides same-height variants; the lock does
    // not re-rank fps labels at the topmost height.
    assert.equal(
      selectPlaybackQuality([
        { quality: 'hd2160', qualityLabel: '2160p30' },
        { quality: 'hd2160p60', qualityLabel: '2160p60' },
        { quality: 'hd1080', qualityLabel: '1080p' },
      ]),
      'hd2160'
    );
    assert.equal(
      selectPlaybackQuality([
        { quality: 'hd2160p60', qualityLabel: '2160p60' },
        { quality: 'hd2160', qualityLabel: '2160p30' },
        { quality: 'hd1080', qualityLabel: '1080p' },
      ]),
      'hd2160p60'
    );
  });
});

describe('seedPreferredQualityStorage', () => {
  test('seeds missing, expired, lower, or above-2160p yt-player-quality entries to 2160p without overwriting a valid 2160p entry', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['localStorage']);
    const store = new Map<string, string>();

    globals['localStorage'] = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    assert.equal(seedPreferredQualityStorage(), true);
    const seeded = JSON.parse(store.get('yt-player-quality') ?? '{}') as {
      data: string;
      expiration: number;
      creation: number;
    };
    assert.deepEqual(JSON.parse(seeded.data), { quality: 2160, previousQuality: 2160 });
    assert.ok(seeded.expiration > Date.now());

    // Valid 2160p entry should not be rewritten.
    assert.equal(seedPreferredQualityStorage(), false);

    // Lower 720p entry should be upgraded back to 2160p.
    store.set(
      'yt-player-quality',
      JSON.stringify({
        data: JSON.stringify({ quality: 720, previousQuality: 720 }),
        expiration: Date.now() + 100_000,
        creation: Date.now(),
      })
    );
    assert.equal(seedPreferredQualityStorage(), true);
    const upgraded = JSON.parse(store.get('yt-player-quality') ?? '{}') as { data: string };
    assert.deepEqual(JSON.parse(upgraded.data), { quality: 2160, previousQuality: 2160 });

    // A stored 4320p entry is reseeded too: the lock never selects above
    // 2160p when a <=4K tier exists, so preserving 4320 only starts an 8K
    // decode the lock then has to undo.
    store.set(
      'yt-player-quality',
      JSON.stringify({
        data: JSON.stringify({ quality: 4320, previousQuality: 4320 }),
        expiration: Date.now() + 100_000,
        creation: Date.now(),
      })
    );
    assert.equal(seedPreferredQualityStorage(), true);
    const reseeded = JSON.parse(store.get('yt-player-quality') ?? '{}') as { data: string };
    assert.deepEqual(JSON.parse(reseeded.data), { quality: 2160, previousQuality: 2160 });

    // An entry with a valid expiration but no creation is malformed and re-seeded.
    store.set(
      'yt-player-quality',
      JSON.stringify({
        data: JSON.stringify({ quality: 2160, previousQuality: 2160 }),
        expiration: Date.now() + 100_000,
      })
    );
    assert.equal(seedPreferredQualityStorage(), true);

    // An entry with a valid envelope but a malformed JSON-string payload is re-seeded.
    store.set(
      'yt-player-quality',
      JSON.stringify({
        data: '{"quality":',
        expiration: Date.now() + 100_000,
        creation: Date.now(),
      })
    );
    assert.equal(seedPreferredQualityStorage(), true);

    // Corrupted JSON & throwing localStorage paths fail gracefully.
    store.set('yt-player-quality', '{broken-json');
    assert.equal(seedPreferredQualityStorage(), true);

    Object.defineProperty(globals, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    assert.equal(seedPreferredQualityStorage(), false);
    delete globals['localStorage'];

    globals['localStorage'] = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    assert.equal(seedPreferredQualityStorage(), false);
  });
});

describe('seedPreferredAudioStorage', () => {
  test('seeds missing, expired, or invalid yt-player-drc-pref entries to 0 without overwriting valid 0/1 entries', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['localStorage']);
    const store = new Map<string, string>();

    delete globals['localStorage'];
    assert.equal(seedPreferredAudioStorage(), false);

    globals['localStorage'] = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    assert.equal(seedPreferredAudioStorage(), true);
    const seeded = JSON.parse(store.get('yt-player-drc-pref') ?? '{}') as {
      data: string;
      expiration: number;
      creation: number;
    };
    assert.equal(seeded.data, '0');
    assert.ok(seeded.expiration > Date.now());

    // Valid '0' and '1' (or numeric 1) entries are preserved.
    assert.equal(seedPreferredAudioStorage(), false);
    const now = Date.now();
    store.set('yt-player-drc-pref', JSON.stringify({ data: '1', expiration: now + 100_000, creation: now }));
    assert.equal(seedPreferredAudioStorage(), false);
    store.set('yt-player-drc-pref', JSON.stringify({ data: 1, expiration: now + 100_000, creation: now }));
    assert.equal(seedPreferredAudioStorage(), false);

    for (const raw of [
      '{broken-json',
      JSON.stringify('not-record'),
      JSON.stringify({ expiration: now - 10, creation: now, data: '1' }),
      JSON.stringify({ expiration: now + 10_000, creation: now + 60_000, data: '1' }),
      JSON.stringify({ expiration: now + 10_000, creation: now, data: '2' }),
    ]) {
      store.set('yt-player-drc-pref', raw);
      assert.equal(seedPreferredAudioStorage(), true);
      assert.equal((JSON.parse(store.get('yt-player-drc-pref') ?? '{}') as { data: string }).data, '0');
    }

    globals['localStorage'] = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    assert.equal(seedPreferredAudioStorage(), false);
  });
});

describe('applyPreferredQualityToPlayer', () => {
  test('applies selected quality range, pins at target only before playback starts, and catches player exceptions cleanly', () => {
    const { player, appliedRanges } = createMockMedia();
    assert.equal(applyPreferredQualityToPlayer(player), true);
    assert.deepEqual(appliedRanges, [['hd2160', 'hd2160']]);

    // Second call sees currentQuality === 'hd2160' with unknown playback
    // state and skips setPlaybackQualityRange.
    assert.equal(applyPreferredQualityToPlayer(player), true);
    assert.deepEqual(appliedRanges, [['hd2160', 'hd2160']]);

    // Already at target while still buffering (will play, not yet playing):
    // pin anyway so later ABR drift cannot move away from the target.
    const bufferingMock = createMockMedia({
      currentQuality: 'hd2160',
      playerState: { isOrWillBePlaying: true, isPlaying: false },
    });
    assert.equal(applyPreferredQualityToPlayer(bufferingMock.player), true);
    assert.deepEqual(bufferingMock.appliedRanges, [['hd2160', 'hd2160']]);

    // Already at target and actually playing: skip the redundant range set,
    // which would reload the MSE source and seek to 0.
    const playingMock = createMockMedia({
      currentQuality: 'hd2160',
      playerState: { isOrWillBePlaying: true, isPlaying: true },
    });
    assert.equal(applyPreferredQualityToPlayer(playingMock.player), true);
    assert.deepEqual(playingMock.appliedRanges, []);

    // No state getter at all: treated as unknown state, skip like before.
    const noStateMock = createMockMedia({ currentQuality: 'hd2160' });
    delete noStateMock.player.getPlayerStateObject;
    assert.equal(applyPreferredQualityToPlayer(noStateMock.player), true);
    assert.deepEqual(noStateMock.appliedRanges, []);

    const throwingMock = createMockMedia({ throwOnSet: true });
    assert.equal(applyPreferredQualityToPlayer(throwingMock.player), false);
  });
});

describe('attachPreferredQualityController', () => {
  test('locks once when playback starts with populated qualities and ignores subsequent state changes', () => {
    const mock = createMockMedia({ availableQualities: [], playerState: { isOrWillBePlaying: false } });
    const controller = attachPreferredQualityController(mock.player);

    assert.equal(mock.playerListenerCount(), 1);

    // Empty quality list and single-entry Auto placeholder keep controller armed without firing premature highres fallback.
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    mock.setAvailableQualities([{ quality: 'auto', qualityLabel: 'Auto' }]);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, []);
    assert.equal(mock.playerListenerCount(), 1);

    // Watch-to-Watch stale video_id guard prevents locking Video B using Video A's active stream.
    const scopedMock = createMockMedia({
      videoId: 'oldVidA',
      currentQuality: 'hd1080',
      availableQualities: [{ quality: 'hd1080', qualityLabel: '1080p' }],
      playerState: { isPlaying: true },
    });
    attachPreferredQualityController(scopedMock.player, undefined, 'newVidB');
    assert.equal(scopedMock.appliedRanges.length, 0);
    assert.equal(scopedMock.playerListenerCount(), 1);
    scopedMock.setVideoId('newVidB');
    scopedMock.setAvailableQualities([
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd1080', qualityLabel: '1080p' },
    ]);
    scopedMock.setState({ isPlaying: true });
    assert.deepEqual(scopedMock.appliedRanges, [['hd2160', 'hd2160']]);
    assert.equal(scopedMock.playerListenerCount(), 0);

    // Once qualities arrive and player isOrWillBePlaying, locks and stays
    // armed pre-playback so a ladder growth could still upgrade the pin.
    mock.setAvailableQualities([
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd1080', qualityLabel: '1080p' },
    ]);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [['hd2160', 'hd2160']]);
    assert.equal(mock.playerListenerCount(), 1);

    // The first playing transition closes the upgrade window and detaches;
    // subsequent transitions do not re-trigger setPlaybackQualityRange.
    mock.setState({ isPlaying: false });
    mock.setState({ isPlaying: true });
    assert.equal(mock.playerListenerCount(), 0);
    controller.handleStateChange();
    assert.equal(mock.appliedRanges.length, 1);

    controller.dispose();
  });

  test('upgrades a partial-list pin when the ladder grows before playback starts, on pause events too', () => {
    const mock = createMockMedia({
      availableQualities: [
        { quality: 'hd720', qualityLabel: '720p' },
        { quality: 'hd1080', qualityLabel: '1080p' },
      ],
      playerState: { isOrWillBePlaying: true, isPlaying: false },
    });
    const controller = attachPreferredQualityController(mock.player);
    // Partial list pins 1080p but stays armed while pre-playback.
    assert.deepEqual(mock.appliedRanges, [['hd1080', 'hd1080']]);
    assert.equal(mock.playerListenerCount(), 1);

    // Ladder grows; a pause event (neither will-play nor playing) upgrades the pin.
    mock.setAvailableQualities([
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd1080', qualityLabel: '1080p' },
      { quality: 'hd720', qualityLabel: '720p' },
    ]);
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [
      ['hd1080', 'hd1080'],
      ['hd2160', 'hd2160'],
    ]);
    assert.equal(mock.playerListenerCount(), 1);

    // Same list again: no re-apply.
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    assert.equal(mock.appliedRanges.length, 2);

    // First playing event closes the window and disposes.
    mock.setState({ isPlaying: true });
    assert.equal(mock.playerListenerCount(), 0);
    controller.dispose();
  });

  test('does not upgrade a partial-list pin after playback has started', () => {
    const mock = createMockMedia({
      availableQualities: [
        { quality: 'hd720', qualityLabel: '720p' },
        { quality: 'hd1080', qualityLabel: '1080p' },
      ],
      playerState: { isOrWillBePlaying: true, isPlaying: false },
    });
    attachPreferredQualityController(mock.player);
    assert.deepEqual(mock.appliedRanges, [['hd1080', 'hd1080']]);

    mock.setState({ isPlaying: true });
    assert.equal(mock.playerListenerCount(), 0);

    // Ladder growth noticed only after playback started never re-pins
    // (re-applying mid-playback would reload and seek to 0).
    mock.setAvailableQualities([
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd1080', qualityLabel: '1080p' },
    ]);
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [['hd1080', 'hd1080']]);
  });

  test('stays armed when a lone concrete tier already matches the current quality, then locks on the full list', () => {
    // Auto-start at 720p reports only that tier first: locking it would pin
    // 720p for the session, so the controller must stay armed instead.
    const mock = createMockMedia({
      currentQuality: 'hd720',
      availableQualities: [{ quality: 'hd720', qualityLabel: '720p' }],
      playerState: { isPlaying: true },
    });
    const controller = attachPreferredQualityController(mock.player);
    assert.deepEqual(mock.appliedRanges, []);
    assert.equal(mock.playerListenerCount(), 1);

    mock.setAvailableQualities([
      { quality: 'hd2160', qualityLabel: '2160p' },
      { quality: 'hd1080', qualityLabel: '1080p' },
      { quality: 'hd720', qualityLabel: '720p' },
    ]);
    mock.setState({ isPlaying: true });
    assert.deepEqual(mock.appliedRanges, [['hd2160', 'hd2160']]);
    assert.equal(mock.playerListenerCount(), 0);
    controller.dispose();

    // Even when the lone tier differs from current quality (e.g. auto-start
    // reports only 720p so far), locking it would pin the partial list: the
    // controller stays armed regardless of whether the lone tier matches.
    const bareMock = createMockMedia({
      currentQuality: 'auto',
      availableQualities: [{ quality: 'hd720', qualityLabel: '720p' }],
      playerState: { isPlaying: true },
    });
    const barePlayer: QualityControllablePlayer = { ...bareMock.player };
    delete barePlayer.getPlaybackQuality;
    attachPreferredQualityController(barePlayer);
    assert.deepEqual(bareMock.appliedRanges, []);

    // A getter returning undefined yields no concrete tiers: stays armed.
    const undefMock = createMockMedia({ playerState: { isPlaying: true } });
    attachPreferredQualityController({ ...undefMock.player, getAvailableQualityData: () => undefined });
    assert.deepEqual(undefMock.appliedRanges, []);

    // No quality getter at all: nothing sound to lock onto, stays armed
    // rather than blind-locking the hd2160 fallback.
    const noGetterMock = createMockMedia({
      availableQualities: [{ quality: 'hd720', qualityLabel: '720p' }],
      playerState: { isPlaying: true },
    });
    const noGetterPlayer: QualityControllablePlayer = { ...noGetterMock.player };
    delete noGetterPlayer.getAvailableQualityData;
    attachPreferredQualityController(noGetterPlayer);
    assert.deepEqual(noGetterMock.appliedRanges, []);
  });

  test('throwing player getters at attach do not skip arming the lock', () => {
    // getPlayerStateObject throws during the initial check: the safe-call
    // guard treats it as missing state, the listener is still armed, and a
    // later healthy state change locks.
    const mock = createMockMedia({
      availableQualities: [
        { quality: 'hd2160', qualityLabel: '2160p' },
        { quality: 'hd1080', qualityLabel: '1080p' },
      ],
      playerState: { isPlaying: true },
    });
    const throwingStatePlayer: QualityControllablePlayer = {
      ...mock.player,
      getPlayerStateObject: () => {
        throw new Error('player rebuilding');
      },
    };
    assert.doesNotThrow(() => attachPreferredQualityController(throwingStatePlayer));
    assert.equal(mock.playerListenerCount(), 1);
    assert.deepEqual(mock.appliedRanges, []);
    throwingStatePlayer.getPlayerStateObject = () => ({ isPlaying: true });
    mock.setState({ isPlaying: true });
    assert.deepEqual(mock.appliedRanges, [['hd2160', 'hd2160']]);

    // getAvailableQualityData throws on the initial check: the catch logs
    // and the finally still registers the listener for the retry.
    const mock2 = createMockMedia({ playerState: { isPlaying: true } });
    let failGetter = true;
    const throwingListPlayer: QualityControllablePlayer = {
      ...mock2.player,
      getAvailableQualityData: () => {
        if (failGetter) throw new Error('list not ready');
        return [
          { quality: 'hd2160', qualityLabel: '2160p' },
          { quality: 'hd1080', qualityLabel: '1080p' },
        ];
      },
    };
    assert.doesNotThrow(() => attachPreferredQualityController(throwingListPlayer));
    assert.equal(mock2.playerListenerCount(), 1);
    failGetter = false;
    mock2.setState({ isPlaying: true });
    assert.deepEqual(mock2.appliedRanges, [['hd2160', 'hd2160']]);

    // No getPlayerStateObject at all: safe-call yields undefined, no lock.
    const noStateMock = createMockMedia({ playerState: { isPlaying: true } });
    const noStatePlayer: QualityControllablePlayer = { ...noStateMock.player };
    delete noStatePlayer.getPlayerStateObject;
    assert.doesNotThrow(() => attachPreferredQualityController(noStatePlayer));
    assert.deepEqual(noStateMock.appliedRanges, []);

    // A quality entry whose getter throws during the initial synchronous
    // check: attach's catch logs it, the finally still arms the listener,
    // and a later healthy state change locks.
    const mock3 = createMockMedia({ playerState: { isPlaying: true } });
    let badEntry = true;
    const badEntryPlayer: QualityControllablePlayer = {
      ...mock3.player,
      getAvailableQualityData: () => {
        if (!badEntry) {
          return [
            { quality: 'hd2160', qualityLabel: '2160p' },
            { quality: 'hd1080', qualityLabel: '1080p' },
          ];
        }
        return [
          {
            get quality() {
              throw new Error('entry rebuilding');
            },
            qualityLabel: '2160p',
          },
        ] as unknown as YtQualityData[];
      },
    };
    assert.doesNotThrow(() => attachPreferredQualityController(badEntryPlayer));
    assert.equal(mock3.playerListenerCount(), 1);
    badEntry = false;
    mock3.setState({ isPlaying: true });
    assert.deepEqual(mock3.appliedRanges, [['hd2160', 'hd2160']]);
  });

  test('getAvailableQualityData throwing on a later state change stays armed and does not escape the handler', () => {
    const mock = createMockMedia({ playerState: { isOrWillBePlaying: false, isPlaying: false } });
    let failMode: 'throw' | 'null' | null = null;
    const player: QualityControllablePlayer = {
      ...mock.player,
      getAvailableQualityData: () => {
        if (failMode === 'throw') throw new Error('player rebuilding');
        if (failMode === 'null') return null;
        return mock.player.getAvailableQualityData?.();
      },
    };
    const controller = attachPreferredQualityController(player);
    assert.equal(mock.playerListenerCount(), 1);

    failMode = 'throw';
    assert.doesNotThrow(() => mock.setState({ isPlaying: true }));
    assert.deepEqual(mock.appliedRanges, []);
    assert.equal(mock.playerListenerCount(), 1);

    // A null (not just throwing) quality list also stays armed.
    failMode = 'null';
    assert.doesNotThrow(() => mock.setState({ isPlaying: true }));
    assert.deepEqual(mock.appliedRanges, []);
    assert.equal(mock.playerListenerCount(), 1);

    failMode = null;
    mock.setState({ isPlaying: true });
    assert.deepEqual(mock.appliedRanges, [['hd2160', 'hd2160']]);
    controller.dispose();
  });

  test('disposes listener cleanly when Watch session AbortSignal aborts before lock', () => {
    const abortController = new AbortController();
    const mock = createMockMedia({ playerState: { isOrWillBePlaying: false } });
    attachPreferredQualityController(mock.player, abortController.signal);
    assert.equal(mock.playerListenerCount(), 1);

    abortController.abort();
    assert.equal(mock.playerListenerCount(), 0);

    mock.setState({ isOrWillBePlaying: true });
    assert.deepEqual(mock.appliedRanges, []);
  });

  test('dispose detaches via removeEventListener when the player ignores the AbortSignal option', () => {
    // The player element's `onStateChange` is a custom player-API event, not
    // a DOM event: the explicit removeEventListener in dispose() is the only
    // guaranteed detach if the player's addEventListener ignores the signal
    // option, so dispose() must not rely on signal-scoping alone.
    const mock = createMockMedia({ ignoreSignal: true, playerState: { isOrWillBePlaying: false } });
    const controller = attachPreferredQualityController(mock.player);
    assert.equal(mock.playerListenerCount(), 1);

    controller.dispose();
    assert.equal(mock.playerListenerCount(), 0);

    // Same guarantee on the Watch-session abort path: the session signal
    // aborts the controller, and dispose() still detaches explicitly.
    const abortController = new AbortController();
    const sessionMock = createMockMedia({ ignoreSignal: true, playerState: { isOrWillBePlaying: false } });
    attachPreferredQualityController(sessionMock.player, abortController.signal);
    assert.equal(sessionMock.playerListenerCount(), 1);
    abortController.abort();
    assert.equal(sessionMock.playerListenerCount(), 0);
  });

  test('installPreferredVideoQuality seeds storage and locks quality once per Watch video and per Short', (t) => {
    const globals = globalThis as Record<string, unknown>;
    preserveGlobals(t, ['window', 'document', 'localStorage']);
    const winListeners = new Map<string, Set<() => void>>();
    const store = new Map<string, string>();
    const fakeLocation = { hash: '#/', search: '', pathname: '' };

    const mock = createMockMedia({ playerState: { isOrWillBePlaying: false } });
    globals['localStorage'] = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    globals['window'] = {
      location: fakeLocation,
      addEventListener: (type: string, fn: () => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
    };
    globals['document'] = {
      body: {},
      documentElement: {},
      querySelector: (selector: string) => (selector === '.html5-video-player' ? mock.player : null),
    };

    const emitHashChange = (hash: string) => {
      fakeLocation.hash = hash;
      for (const fn of winListeners.get('hashchange') ?? []) fn();
    };

    const uninstallPreferredQuality = installPreferredVideoQuality();
    t.after(uninstallPreferredQuality);
    assert.ok(store.get('yt-player-quality')?.includes('2160'));

    // Home inline previews must remain untouched.
    assert.equal(mock.playerListenerCount(), 0);

    // Shorts lock quality once per short, like Watch videos.
    emitHashChange('#/shorts/abc123');
    assert.equal(mock.playerListenerCount(), 1);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [['hd2160', 'hd2160']]);
    // Pre-playback pin stays armed for a possible ladder-growth upgrade.
    assert.equal(mock.playerListenerCount(), 1);

    // Re-emitting the same Shorts route does not re-attach a second controller.
    emitHashChange('#/shorts/abc123');
    assert.equal(mock.playerListenerCount(), 1);

    // Swiping to the next short starts a fresh lock.
    mock.setCurrentQuality('large');
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    emitHashChange('#/shorts/def456');
    assert.equal(mock.playerListenerCount(), 1);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
    ]);
    assert.equal(mock.playerListenerCount(), 1);

    // A hash-less Shorts route falls back to the pathname.
    mock.setCurrentQuality('large');
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    fakeLocation.hash = '';
    fakeLocation.pathname = '/shorts/path123';
    for (const fn of winListeners.get('hashchange') ?? []) fn();
    assert.equal(mock.playerListenerCount(), 1);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
    ]);
    assert.equal(mock.playerListenerCount(), 1);
    fakeLocation.pathname = '';

    // Watch session attaches and locks once before playback presents.
    mock.setCurrentQuality('large');
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    emitHashChange('#/watch?v=first123');
    assert.equal(mock.playerListenerCount(), 1);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
    ]);
    assert.equal(mock.playerListenerCount(), 1);

    // Switching to another Watch video starts a fresh Watch lock.
    mock.setCurrentQuality('large');
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    emitHashChange('#/watch?v=next456');
    assert.equal(mock.playerListenerCount(), 1);
    mock.setState({ isOrWillBePlaying: true, isPlaying: false });
    assert.deepEqual(mock.appliedRanges, [
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
      ['hd2160', 'hd2160'],
    ]);
    assert.equal(mock.playerListenerCount(), 1);

    emitHashChange('#/');
    assert.equal(mock.playerListenerCount(), 0);

    // Cover repeat-install NOOP, missing localStorage, malformed stored quality, lowestAboveTarget selection, and post-dispose applyQuality.
    assert.equal(typeof installPreferredVideoQuality(), 'function');

    // Uninstalling while a Shorts controller is armed aborts it.
    mock.setCurrentQuality('large');
    mock.setState({ isOrWillBePlaying: false, isPlaying: false });
    emitHashChange('#/shorts/last789');
    assert.equal(mock.playerListenerCount(), 1);
    uninstallPreferredQuality();
    assert.equal(mock.playerListenerCount(), 0);

    delete globals['localStorage'];
    assert.equal(seedPreferredQualityStorage(), false);

    const now = Date.now();
    for (const raw of [
      JSON.stringify('not-record'),
      JSON.stringify({ expiration: now - 10, creation: now }),
      JSON.stringify({ expiration: now + 10_000, creation: now - 3_000_000_000 }),
      JSON.stringify({ expiration: now + 10_000, creation: now, data: '123' }),
      JSON.stringify({ expiration: now + 10_000, creation: now, data: { quality: 'bad' } }),
    ]) {
      store.set('yt-player-quality', raw);
      globals['localStorage'] = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      };
      assert.equal(seedPreferredQualityStorage(), true);
    }

    assert.equal(
      selectPlaybackQuality([
        { quality: '', qualityLabel: '1080p' },
        { quality: 'hd4320', qualityLabel: '4320p' },
      ]),
      'hd4320'
    );
    assert.equal(applyPreferredQualityToPlayer({ addEventListener: () => {} }), false);

    const ctrl = attachPreferredQualityController(mock.player);
    ctrl.dispose();
    assert.equal(ctrl.applyQuality(), false);
  });
});
