import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  formatPlaybackSpeedLabel,
  getActivePlaybackSpeed,
  setPlaybackSpeed,
  speedSettings,
} from '../../mods/ui/speed-ui.ts';

interface ModalItem {
  compactLinkRenderer?: {
    title?: { simpleText?: string };
    serviceEndpoint?: {
      commandExecutorCommand?: {
        commands?: Array<{ customAction?: { action?: string; parameters?: string } }>;
      };
    };
  };
}

describe('speed-ui', () => {
  test('setPlaybackSpeed validates 0.25x-3x range, avoids redundant writes, and speedSettings builds 12 options', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];

    let rateWrites = 0;
    let playbackRateValue = 1;
    const fakeVideo = {
      get playbackRate() {
        return playbackRateValue;
      },
      set playbackRate(val: number) {
        rateWrites++;
        playbackRateValue = val;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const resolvedCmds: unknown[] = [];
    globals['window'] = {
      location: { hash: '#/', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        router: {
          instance: {
            resolveCommand: (cmd: unknown) => {
              resolvedCmds.push(cmd);
              return true;
            },
          },
        },
      },
    };
    globals['document'] = {
      querySelector: (sel: string) => (sel === 'video' ? fakeVideo : null),
    };

    t.after(() => {
      setPlaybackSpeed(1);
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
    });

    // Rejects invalid or >3x speeds
    setPlaybackSpeed(0);
    setPlaybackSpeed(-1);
    setPlaybackSpeed(Number.NaN);
    setPlaybackSpeed(3.25);
    assert.equal(rateWrites, 0);

    // Selecting 1x when already 1 avoids redundant playbackRate write
    setPlaybackSpeed(1);
    assert.equal(rateWrites, 0);

    // Highlights 2x in the 12-item modal list
    setPlaybackSpeed(2);
    assert.equal(playbackRateValue, 2);
    assert.equal(rateWrites, 1);

    speedSettings();
    const lastCmd = resolvedCmds.at(-1) as {
      openPopupAction?: {
        uniqueId?: string;
        popup?: {
          overlaySectionRenderer?: {
            overlay?: {
              overlayTwoPanelRenderer?: {
                actionPanel?: {
                  overlayPanelRenderer?: {
                    header?: {
                      overlayPanelHeaderRenderer?: {
                        title?: { simpleText?: string };
                      };
                    };
                    content?: {
                      overlayPanelItemListRenderer?: {
                        items?: ModalItem[];
                        selectedIndex?: number;
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
    };

    assert.equal(lastCmd.openPopupAction?.uniqueId, 'tt-speed');
    const panel =
      lastCmd.openPopupAction?.popup?.overlaySectionRenderer?.overlay?.overlayTwoPanelRenderer?.actionPanel
        ?.overlayPanelRenderer;
    assert.equal(panel?.header?.overlayPanelHeaderRenderer?.title?.simpleText, 'Playback speed');
    const list = panel?.content?.overlayPanelItemListRenderer;
    assert.equal(list?.items?.length, 12);
    assert.equal(list?.selectedIndex, 7);
    assert.equal(list?.items?.[3]?.compactLinkRenderer?.title?.simpleText, 'Normal');
    assert.equal(list?.items?.[7]?.compactLinkRenderer?.title?.simpleText, '2x');
    assert.equal(
      list?.items?.[7]?.compactLinkRenderer?.serviceEndpoint?.commandExecutorCommand?.commands?.[1]?.customAction
        ?.parameters,
      '2'
    );
    assert.equal(list?.items?.[11]?.compactLinkRenderer?.title?.simpleText, '3x');
    assert.equal(
      list?.items?.[11]?.compactLinkRenderer?.serviceEndpoint?.commandExecutorCommand?.commands?.[1]?.customAction
        ?.parameters,
      '3'
    );

    // 3x applies like any other picker speed
    setPlaybackSpeed(3);
    assert.equal(playbackRateValue, 3);
    assert.equal(rateWrites, 2);
  });

  test('getActivePlaybackSpeed and formatPlaybackSpeedLabel reflect the active video without carryover', (t) => {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals['window'];
    const prevDocument = globals['document'];

    let playbackRateValue = 1;
    const fakeVideo = {
      get playbackRate() {
        return playbackRateValue;
      },
      set playbackRate(val: number) {
        playbackRateValue = val;
      },
    };

    const resolvedCmds: unknown[] = [];
    globals['window'] = {
      location: { hash: '#/watch?v=speedVid1', search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      _yttv: {
        router: {
          instance: {
            resolveCommand: (cmd: unknown) => {
              resolvedCmds.push(cmd);
              return true;
            },
          },
        },
      },
    };
    globals['document'] = {
      querySelector: (sel: string) => (sel === 'video' ? fakeVideo : null),
    };

    t.after(() => {
      if (prevWindow === undefined) delete globals['window'];
      else globals['window'] = prevWindow;
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
    });

    assert.equal(getActivePlaybackSpeed(), 1);
    assert.equal(formatPlaybackSpeedLabel(), 'Normal');

    setPlaybackSpeed(1.25);
    assert.equal(playbackRateValue, 1.25);
    assert.equal(getActivePlaybackSpeed(), 1.25);
    assert.equal(formatPlaybackSpeedLabel(), '1.25x');

    speedSettings();
    const lastCmd = resolvedCmds.at(-1) as {
      openPopupAction?: {
        popup?: {
          overlaySectionRenderer?: {
            overlay?: {
              overlayTwoPanelRenderer?: {
                actionPanel?: {
                  overlayPanelRenderer?: {
                    content?: {
                      overlayPanelItemListRenderer?: {
                        selectedIndex?: number;
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
    };
    // 0.25x(0), 0.5x(1), 0.75x(2), Normal(3), 1.25x(4)
    assert.equal(
      lastCmd.openPopupAction?.popup?.overlaySectionRenderer?.overlay?.overlayTwoPanelRenderer?.actionPanel
        ?.overlayPanelRenderer?.content?.overlayPanelItemListRenderer?.selectedIndex,
      4
    );

    // Simulate switching to a new video that resets playbackRate to 1 — no carryover
    playbackRateValue = 1;
    assert.equal(getActivePlaybackSpeed(), 1);
    assert.equal(formatPlaybackSpeedLabel(), 'Normal');

    // Missing video element falls back cleanly to Normal (1x)
    const subtitleEl = { isConnected: true, textContent: 'Normal' };
    globals['document'] = {
      activeElement: {
        querySelector: (sel: string) => (sel.includes('yt-formatted-string + div') ? subtitleEl : null),
      },
      querySelector: () => null,
    };
    assert.equal(getActivePlaybackSpeed(), 1);
    assert.equal(formatPlaybackSpeedLabel(), 'Normal');

    // speedSettings captures connected subtitle element via WeakRef and updates it on speed change.
    speedSettings();
    setPlaybackSpeed(1.5);
    assert.equal(subtitleEl.textContent, '1.5x');
    assert.equal(formatPlaybackSpeedLabel(Number.NaN), 'Normal');

    delete globals['document'];
    assert.doesNotThrow(() => speedSettings());
  });
});
