import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import { bootHome, createE2EHarness, type MockElement } from '../helpers/e2e-harness.ts';
import { waitFor } from '../helpers/wait.ts';

describe('End-to-end userscript bundle lifecycle', () => {
  test('bootstraps at document-start and transforms Home feeds and Settings commands', async (t) => {
    const harness = createE2EHarness(t);
    const {
      sandbox,
      fakeWindow,
      fakeDocument,
      localStorageMap,
      fetchCalls,
      xhrCalls,
      resolvedCommands,
      executedActions,
      MockXMLHttpRequest,
    } = harness;
    const { clockEl, headEl, flagsMap, resolveHost } = await bootHome(harness);

    assert.equal(
      (fakeWindow['environment'] as { enable_memory_saving_mode?: boolean }).enable_memory_saving_mode,
      true
    );
    assert.equal(
      (
        fakeWindow['ytcfg'] as {
          data_: { EXPERIMENT_FLAGS: { web_l3_storyboard?: boolean; force_memory_saving_mode?: boolean } };
        }
      ).data_.EXPERIMENT_FLAGS.web_l3_storyboard,
      true
    );
    assert.equal(
      (
        fakeWindow['ytcfg'] as {
          data_: { EXPERIMENT_FLAGS: { force_memory_saving_mode?: boolean } };
        }
      ).data_.EXPERIMENT_FLAGS.force_memory_saving_mode,
      true
    );
    assert.equal(
      (fakeWindow['tectonicConfig'] as { featureSwitches: { enableHdStoryboardThumbnails?: boolean } }).featureSwitches
        .enableHdStoryboardThumbnails,
      true
    );

    // Clock & the baseline SponsorBlock/DeArrow preconnect hints should now be installed.
    assert.ok(clockEl, 'Clock element mounted after DOM ready');
    const preconnectHrefs = headEl.children
      .filter((c) => c.tagName === 'LINK' && c.rel === 'preconnect')
      .map((c) => c.href);
    assert.ok(preconnectHrefs.includes('https://sponsor.ajay.app'));
    assert.ok(preconnectHrefs.includes('https://dearrow-thumb.ajay.app'));

    assert.equal(flagsMap.get('ENABLE_PREVIEWS_WITH_SOUND'), true);
    assert.equal(executedActions.length, 0);
    assert.equal(resolvedCommands.length, 0);

    // disable-whos-watching should have pushed localStorage timestamps 7 days into the future.
    const updatedRecurring = JSON.parse(localStorageMap.get('yt.leanback.default::recurring_actions') || '{}');
    assert.ok(
      updatedRecurring.data.data['startup-screen-account-selector-with-guest'].lastFired > Date.now() + 5 * 86400_000
    );

    // 4. Test JSON.parse (Guide) and Response.prototype.json (Home Browse)
    const vmJson = sandbox['JSON'] as typeof JSON;
    const guideParsed = vmJson.parse(
      JSON.stringify({
        items: [
          {
            guideSectionRenderer: {
              items: [
                { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics_music' } } } },
                { guideEntryRenderer: { navigationEndpoint: { browseEndpoint: { browseId: 'FEtopics' } } } },
                { guideEntryRenderer: { navigationEndpoint: { searchEndpoint: {} } } },
              ],
            },
          },
        ],
      })
    ) as { items: Array<{ guideSectionRenderer: { items: unknown[] } }> };
    assert.equal('originalItems' in (guideParsed.items[0]?.guideSectionRenderer ?? {}), false);
    // 'FEtopics_music' is in default disabledSidebarContents; 'search' and 'FEtopics' remain ordered.
    assert.equal(guideParsed.items[0]?.guideSectionRenderer.items.length, 2);

    const browseRes = await (fakeWindow['fetch'] as typeof fetch)('https://www.youtube.com/youtubei/v1/browse', {
      body: JSON.stringify({ playbackContext: { contentPlaybackContext: { vis: 0 } } }),
    });
    const sentFetch = fetchCalls.find((c) => c.url.includes('/browse'));
    assert.equal(JSON.parse(sentFetch?.body || '{}').playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);

    const xhr = new (sandbox['XMLHttpRequest'] as typeof MockXMLHttpRequest)();
    xhr.send(JSON.stringify({ playbackContext: { contentPlaybackContext: { vis: 0 } } }));
    assert.equal(
      JSON.parse(String(xhrCalls[0]?.body)).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd,
      true
    );

    const browseJson = (await browseRes.json()) as {
      contents: {
        tvBrowseRenderer: {
          content: {
            tvSurfaceContentRenderer: {
              content: {
                sectionListRenderer: {
                  contents: Array<{
                    shelfRenderer: {
                      content: {
                        horizontalListRenderer: {
                          items: Array<{
                            tileRenderer: {
                              onFocusCommand: { startInlinePlaybackCommand?: unknown };
                              header: {
                                tileHeaderRenderer: {
                                  thumbnail: { thumbnails: Array<{ url: string }> };
                                };
                              };
                            };
                          }>;
                        };
                      };
                    };
                  }>;
                };
              };
            };
          };
        };
      };
    };
    const shelfItems =
      browseJson.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer.contents[0]
        ?.shelfRenderer.content.horizontalListRenderer.items;
    assert.equal(shelfItems?.length, 1);
    assert.ok(shelfItems?.[0]?.tileRenderer.onFocusCommand.startInlinePlaybackCommand);
    assert.equal(
      shelfItems?.[0]?.tileRenderer.header.tileHeaderRenderer.thumbnail.thumbnails[0]?.url,
      'https://i.ytimg.com/vi/homeVid1/hq720.jpg?v=1'
    );

    // T2: Exercise fetch -> clone().json() and Response.text() -> _yttv.JSON.parse() single-transform parity.
    const browseTextRes = await (fakeWindow['fetch'] as typeof fetch)('https://www.youtube.com/youtubei/v1/browse');
    const clonedBrowseJson = (await browseTextRes.clone().json()) as typeof browseJson;
    assert.equal(
      clonedBrowseJson.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer
        .contents[0]?.shelfRenderer.content.horizontalListRenderer.items[0]?.tileRenderer.header.tileHeaderRenderer
        .thumbnail.thumbnails.length,
      2
    );
    const yttvParsedFromText = (fakeWindow['_yttv'] as { yttvMod: { JSON: typeof JSON } }).yttvMod.JSON.parse(
      await browseTextRes.text()
    ) as typeof browseJson;
    const textShelfItems =
      yttvParsedFromText.contents.tvBrowseRenderer.content.tvSurfaceContentRenderer.content.sectionListRenderer
        .contents[0]?.shelfRenderer.content.horizontalListRenderer.items;
    assert.equal(textShelfItems?.length, 1);
    assert.equal(
      textShelfItems?.[0]?.tileRenderer.header.tileHeaderRenderer.thumbnail.thumbnails.length,
      2,
      'Response.text() -> _yttv JSON.parse transforms once without duplicate hq720 entries'
    );

    // 5. Test resolveCommand user actions (late host patching via action key, speed menu, captions auto-translate)
    resolvedCommands.length = 0;

    // Late-loaded _yttv command host (registered after startup) must still be patched via action key
    const lateResolvedCommands: unknown[] = [];
    const lateHost = {
      instance: {
        resolveCommand: (cmd: unknown) => {
          lateResolvedCommands.push(cmd);
          return true;
        },
      },
    };
    (fakeWindow['_yttv'] as Record<string, unknown>)['lateSettingsHost'] = lateHost;
    (fakeDocument['dispatchEvent'] as (e: { type: string; key?: string; keyCode?: number }) => void)({
      type: 'keydown',
      key: 'Enter',
      keyCode: 13,
    });
    lateHost.instance.resolveCommand({ customAction: { action: 'TT_SPEED_SETTINGS_SHOW', parameters: [] } });
    assert.equal(
      (lateResolvedCommands.at(-1) as { openPopupAction?: { uniqueId?: string } })?.openPopupAction?.uniqueId,
      'tt-speed'
    );

    // Non-string customAction must fall through cleanly rather than recursing infinitely.
    assert.doesNotThrow(() => resolveHost.instance.resolveCommand({ customAction: { action: 123 } }));

    const playbackCmd: {
      openPopupAction: {
        uniqueId: string;
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: {
                      overlayPanelItemListRenderer: {
                        items: Array<{
                          compactLinkRenderer: {
                            title?: { simpleText?: string; runs?: Array<{ text?: string }> };
                            icon: { iconType: string };
                            subtitle?: { simpleText: string };
                            serviceEndpoint?: {
                              signalAction?: { signal?: string; customAction?: { action?: string } };
                              getReportVideoFormEndpoint?: Record<string, unknown>;
                              sendFeedbackEndpoint?: Record<string, unknown>;
                            };
                          };
                        }>;
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
    } = {
      openPopupAction: {
        uniqueId: 'playback-settings',
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: {
                      overlayPanelItemListRenderer: {
                        items: [
                          {
                            compactLinkRenderer: {
                              title: { simpleText: 'Playback speed' },
                              icon: { iconType: 'SPEEDOMETER' },
                              subtitle: { simpleText: 'Normal' },
                            },
                          },
                          {
                            compactLinkRenderer: {
                              title: { simpleText: 'Report' },
                              icon: { iconType: 'FLAG' },
                              serviceEndpoint: { getReportVideoFormEndpoint: {} },
                            },
                          },
                          {
                            compactLinkRenderer: {
                              title: { simpleText: 'Send feedback' },
                              icon: { iconType: 'FEEDBACK' },
                              serviceEndpoint: { sendFeedbackEndpoint: {} },
                            },
                          },
                          {
                            compactLinkRenderer: {
                              title: { runs: [{ text: 'Stats for nerds' }] },
                              icon: { iconType: 'BUG_REPORT' },
                              serviceEndpoint: { signalAction: { signal: 'TOGGLE_VIDEO_INFO' } },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    resolveHost.instance.resolveCommand(playbackCmd);
    const playbackItems =
      playbackCmd.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel
        .overlayPanelRenderer.content.overlayPanelItemListRenderer.items;
    assert.equal(playbackItems.length, 2);
    assert.equal(playbackItems[0]?.compactLinkRenderer.subtitle?.simpleText, 'Normal');
    assert.equal(
      playbackItems[0]?.compactLinkRenderer.serviceEndpoint?.signalAction?.customAction?.action,
      'TT_SPEED_SETTINGS_SHOW'
    );
    assert.equal(playbackItems[1]?.compactLinkRenderer.icon?.iconType, 'BUG_REPORT');
  });

  test('projects Watch page overlays and clears them on navigation', async (t) => {
    const harness = createE2EHarness(t);
    const { context, fakeWindow, fakeLocation, observers, fetchCalls, createEl } = harness;
    const { bodyEl, clockEl, resolveHost } = await bootHome(harness);

    // 6. Navigate to watch page & mount player DOM -> verify Clock End Time, Remaining Time, RYD badges, SponsorBlock, Rewind
    const watchDefault = createEl('ytlr-watch-default');
    const progressBar = createEl('ytlr-progress-bar');
    const elapsedEl = createEl('span');
    elapsedEl.attributes['idomkey'] = 'elapsedTime';
    elapsedEl.textContent = '0:30';
    const durationEl = createEl('span');
    durationEl.attributes['idomkey'] = 'duration';
    durationEl.textContent = '2:00';
    progressBar.appendChild(elapsedEl);
    progressBar.appendChild(durationEl);

    const likeBtn = createEl('yt-button-container');
    likeBtn.attributes['idomkey'] = 'like-button';
    const dislikeBtn = createEl('yt-button-container');
    dislikeBtn.attributes['idomkey'] = 'dislike-button';

    const videoEl = createEl('video');
    videoEl.duration = 120;
    videoEl.currentTime = 30;
    videoEl.playbackRate = 1.25;
    videoEl.videoWidth = 1920;
    videoEl.videoHeight = 1080;
    videoEl.paused = false;
    videoEl.ended = false;
    videoEl.readyState = 4;
    videoEl.currentSrc = 'blob:e2eVid123';

    watchDefault.appendChild(progressBar);
    watchDefault.appendChild(likeBtn);
    watchDefault.appendChild(dislikeBtn);
    bodyEl.appendChild(watchDefault);
    bodyEl.appendChild(videoEl);

    fakeLocation.hash = '#/watch?v=e2eVid123';
    fakeLocation.href = 'https://www.youtube.com/tv#/watch?v=e2eVid123';
    (fakeWindow['dispatchEvent'] as (e: { type: string }) => void)({ type: 'hashchange' });
    vm.runInContext(
      `JSON.parse(${JSON.stringify(
        JSON.stringify({
          currentVideoEndpoint: { watchEndpoint: { videoId: 'e2eVid123' } },
          transportControls: {
            transportControlsRenderer: {
              actions: [{ button: { likeButtonRenderer: { likeCountText: { simpleText: '5K' } } } }],
            },
          },
        })
      )});`,
      context
    );
    for (const obs of observers.filter((o) => !o.disconnected)) obs.cb([], obs);

    await waitFor(
      () =>
        elapsedEl.dataset['ttRemaining'] === '-1:30' &&
        durationEl.textContent === '1.25x • 1080p • 2:00' &&
        Boolean(clockEl.children[0]?.children[1]?.textContent.startsWith('\u231B\uFE0E ')) &&
        likeBtn.dataset['ttCount'] === '5K' &&
        dislikeBtn.dataset['ttCount'] === '120' &&
        fetchCalls.some((c) => c.url.includes('sponsor.ajay.app/api/skipSegments')),
      { timeoutMs: 5000, message: 'Watch overlays to settle' }
    );

    assert.equal(elapsedEl.textContent, '0:30');
    assert.equal(elapsedEl.dataset['ttRemaining'], '-1:30');
    assert.equal(durationEl.textContent, '1.25x • 1080p • 2:00');
    assert.ok(clockEl.querySelectorAll('div').length >= 1);
    const endEl = clockEl.children[0]?.children[1];
    assert.ok(endEl?.textContent.startsWith('\u231B\uFE0E '), `Expected ⌛︎ HH:MM, got ${endEl?.textContent}`);
    assert.equal(likeBtn.dataset['ttCount'], '5K');
    assert.equal(dislikeBtn.dataset['ttCount'], '120');

    // Verify SponsorBlock fetched segments for e2eVid123
    assert.ok(fetchCalls.some((c) => c.url.includes('sponsor.ajay.app/api/skipSegments')));

    // Verify auto-translate popup pins English and Hindi via single resolveCommand hook
    const autoTranslatePopup = {
      openPopupAction: {
        uniqueId: 'CLIENT_OVERLAY_TYPE_CAPTIONS_AUTO_TRANSLATE',
        popup: {
          overlaySectionRenderer: {
            overlay: {
              overlayTwoPanelRenderer: {
                actionPanel: {
                  overlayPanelRenderer: {
                    content: {
                      overlayPanelItemListRenderer: {
                        items: [
                          { overlayMessageRenderer: { subtitle: { simpleText: 'Recommended languages' } } },
                          {
                            compactLinkRenderer: {
                              title: { simpleText: 'Spanish' },
                              serviceEndpoint: {
                                commandExecutorCommand: {
                                  commands: [
                                    {
                                      selectSubtitlesTrackCommand: {
                                        translationLanguage: { languageCode: 'es', languageName: 'Spanish' },
                                      },
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    resolveHost.instance.resolveCommand(autoTranslatePopup);
    const captionItems =
      autoTranslatePopup.openPopupAction.popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel
        .overlayPanelRenderer.content.overlayPanelItemListRenderer.items;
    assert.equal(captionItems.length, 2);

    // Verify Rewind on Pause (-5s after >= 30s pause)
    vm.runInContext('var __origDateNow = Date.now; var __fakeNow = 1000000; Date.now = () => __fakeNow;', context);
    videoEl.dispatchEvent({ type: 'pause' });
    vm.runInContext('__fakeNow += 35000;', context);
    videoEl.dispatchEvent({ type: 'play' });
    assert.equal(videoEl.currentTime, 25);
    vm.runInContext('Date.now = __origDateNow;', context);

    // Verify leaving watch page clears the clock end-time display cleanly and disconnects Watch observers
    fakeLocation.hash = '#/';
    fakeLocation.href = 'https://www.youtube.com/tv#/';
    (fakeWindow['dispatchEvent'] as (e: { type: string }) => void)({ type: 'hashchange' });
    assert.equal(endEl?.textContent, '');

    const watchTargets = new Set<unknown>([progressBar, watchDefault, videoEl]);
    const watchObservers = observers.filter((o) => watchTargets.has(o.target));
    assert.ok(watchObservers.length >= 1, 'Expected Watch session to register DOM observers');
    assert.equal(
      watchObservers.every((o) => o.disconnected),
      true,
      'All Watch DOM observers must disconnect cleanly on exit'
    );
  });

  test('[M1] cleans up Shorts observers when exiting WEB_PAGE_TYPE_SHORTS back to Home without hashchange', async (t) => {
    const { bundleSource, context, fakeWindow, fakeDocument, docRef, observers, createEl, flushMutations } =
      createE2EHarness(t);

    vm.runInContext(bundleSource, context);

    const htmlEl = createEl('html');
    const headEl = createEl('head');
    const bodyEl = createEl('body');
    htmlEl.appendChild(headEl);
    htmlEl.appendChild(bodyEl);
    docRef.root = htmlEl;
    fakeDocument['documentElement'] = htmlEl;
    fakeDocument['head'] = headEl;
    fakeDocument['body'] = bodyEl;
    fakeDocument['readyState'] = 'complete';
    fakeWindow['_yttv'] = {
      host: { instance: { resolveCommand: () => true } },
    };
    (fakeDocument['dispatchEvent'] as (e: { type: string }) => void)({ type: 'DOMContentLoaded' });
    await waitFor(
      () => Boolean((fakeDocument['getElementById'] as (id: string) => MockElement | null)('custom-clock')),
      { message: 'clock after DOMContentLoaded' }
    );

    const reelOverlay = createEl('ytlr-reel-player-overlay-renderer');
    const likeBtn = createEl('ytlr-toggle-button-view-model');
    const dislikeBtn = createEl('ytlr-reel-action-bar-button-view-model');
    dislikeBtn.setAttribute('aria-label', 'Dislike');
    reelOverlay.appendChild(likeBtn);
    reelOverlay.appendChild(dislikeBtn);
    bodyEl.appendChild(reelOverlay);

    // Enter Shorts on TV via WEB_PAGE_TYPE_SHORTS without changing location.hash (#/).
    bodyEl.classList.add('WEB_PAGE_TYPE_SHORTS');
    flushMutations();

    const reelPayload = {
      overlay: {
        reelPlayerOverlayRenderer: {
          buttonBar: {
            reelActionBarViewModel: {
              buttonViewModels: [
                {
                  reelActionBarButtonViewModel: {
                    buttonViewModel: {
                      likeButtonViewModel: {
                        toggleButtonViewModel: {
                          toggleButtonViewModel: {
                            defaultButtonViewModel: {
                              buttonViewModel: {
                                iconName: 'EMPTY_HEART',
                                title: '42K',
                                onTap: {
                                  innertubeCommand: {
                                    likeEndpoint: { target: { videoId: 'e2eShort111' } },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    };
    vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(reelPayload))});`, context);
    flushMutations();

    const reelObservers = observers.filter((o) => o.target === reelOverlay);
    assert.ok(reelObservers.length >= 1, 'Expected Shorts overlay observer to attach');

    // Return to Home by removing WEB_PAGE_TYPE_SHORTS without hashchange.
    bodyEl.classList.remove('WEB_PAGE_TYPE_SHORTS');
    flushMutations();

    assert.equal(
      reelObservers.every((o) => o.disconnected),
      true,
      'Shorts overlay observer must disconnect when WEB_PAGE_TYPE_SHORTS is removed'
    );
  });
});
