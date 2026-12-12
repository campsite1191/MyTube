import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { abortPendingDeArrowRequests } from '../../mods/features/dearrow.ts';
import {
  adjustOverlayEnrichmentSuppression,
  enrichShortsPlayerOverlay,
  extractShortsMetadataFromReel,
  formatShortsUploadedAt,
  formatShortsViewCount,
} from '../../mods/transforms/shorts-overlay.ts';
import { waitFor } from '../helpers/wait.ts';

function makeReelPayload(
  videoId: string,
  views: string,
  timestamp: string,
  title = 'Cool Short'
): Record<string, unknown> {
  return {
    overlay: {
      reelPlayerOverlayRenderer: {
        reelPlayerHeaderSupportedRenderers: {
          reelPlayerHeaderRenderer: {
            reelTitleText: { runs: [{ text: title }] },
            timestampText: { simpleText: timestamp },
            channelTitleText: { runs: [{ text: '@Creator' }] },
          },
        },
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
                              title: '385K',
                              onTap: {
                                innertubeCommand: {
                                  likeEndpoint: { target: { videoId } },
                                },
                              },
                            },
                          },
                          toggledButtonViewModel: {
                            buttonViewModel: {
                              iconName: 'HEART',
                              title: '385K',
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
              {
                reelActionBarButtonViewModel: {
                  buttonViewModel: {
                    buttonViewModel: { iconName: 'COMMENT', title: '6,238' },
                  },
                },
              },
            ],
          },
        },
      },
    },
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            structuredDescriptionContentRenderer: {
              items: [
                {
                  videoDescriptionHeaderRenderer: {
                    views: { simpleText: views },
                    publishDate: { simpleText: 'Published on Nov 20, 2026' },
                  },
                },
              ],
            },
          },
        },
      },
    ],
    __videoId: videoId,
  };
}

/** Returns the first action-bar Like button's view model, asserting it exists. */
function readLikeButtonViewModel(payload: Record<string, unknown>): { onTap: { innertubeCommand: unknown } } {
  const buttonViewModels = (
    payload['overlay'] as {
      reelPlayerOverlayRenderer: {
        buttonBar: {
          reelActionBarViewModel: {
            buttonViewModels: Array<{
              reelActionBarButtonViewModel: {
                buttonViewModel: {
                  likeButtonViewModel: {
                    toggleButtonViewModel: {
                      toggleButtonViewModel: {
                        defaultButtonViewModel: { buttonViewModel: { onTap: { innertubeCommand: unknown } } };
                      };
                    };
                  };
                };
              };
            }>;
          };
        };
      };
    }
  ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel.buttonViewModels;
  const firstButton = buttonViewModels[0];
  assert.ok(firstButton);
  return firstButton.reelActionBarButtonViewModel.buttonViewModel.likeButtonViewModel.toggleButtonViewModel
    .toggleButtonViewModel.defaultButtonViewModel.buttonViewModel;
}

function readReelTitleRuns(payload: Record<string, unknown>): Array<{ text: string }> {
  const header = (
    payload['overlay'] as {
      reelPlayerOverlayRenderer: {
        reelPlayerHeaderSupportedRenderers: {
          reelPlayerHeaderRenderer: { reelTitleText: { runs: Array<{ text: string }> } };
        };
      };
    }
  ).reelPlayerOverlayRenderer.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer;
  return header.reelTitleText.runs;
}

function makeReelPayloadNoMeta(videoId: string, title = 'Cool Short', withDislike = false): Record<string, unknown> {
  const likeButton = {
    reelActionBarButtonViewModel: {
      buttonViewModel: {
        likeButtonViewModel: {
          toggleButtonViewModel: {
            toggleButtonViewModel: {
              defaultButtonViewModel: {
                buttonViewModel: {
                  iconName: 'EMPTY_HEART',
                  title: '385K',
                  onTap: { innertubeCommand: { likeEndpoint: { target: { videoId } } } },
                },
              },
              toggledButtonViewModel: { buttonViewModel: { iconName: 'HEART', title: '385K' } },
            },
          },
        },
      },
    },
  };
  const dislikeButton = {
    reelActionBarButtonViewModel: {
      buttonViewModel: {
        buttonViewModel: { iconName: 'DISLIKE', accessibilityText: 'Dislike' },
      },
    },
  };
  return {
    overlay: {
      reelPlayerOverlayRenderer: {
        reelPlayerHeaderSupportedRenderers: {
          reelPlayerHeaderRenderer: {
            reelTitleText: { runs: [{ text: title }] },
            channelTitleText: { runs: [{ text: '@Creator' }] },
          },
        },
        buttonBar: {
          reelActionBarViewModel: {
            buttonViewModels: [
              likeButton,
              ...(withDislike ? [dislikeButton] : []),
              {
                reelActionBarButtonViewModel: {
                  buttonViewModel: { buttonViewModel: { iconName: 'COMMENT', title: '6,238' } },
                },
              },
            ],
          },
        },
      },
    },
  };
}

function makeReelPayloadNoLikeButton(
  videoId: string,
  views: string,
  timestamp: string,
  title = 'Cool Short'
): Record<string, unknown> {
  const payload = makeReelPayload(videoId, views, timestamp, title);
  const bar = (
    payload['overlay'] as {
      reelPlayerOverlayRenderer: {
        buttonBar: { reelActionBarViewModel: { buttonViewModels: Array<Record<string, unknown>> } };
      };
    }
  ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel;
  bar.buttonViewModels = bar.buttonViewModels.filter((button) => {
    const inner = (button as { reelActionBarButtonViewModel?: { buttonViewModel?: { likeButtonViewModel?: unknown } } })
      .reelActionBarButtonViewModel?.buttonViewModel;
    return !inner?.likeButtonViewModel;
  });
  return payload;
}

function makeReelPayloadNoButtonBar(
  videoId: string,
  views: string,
  timestamp: string,
  title = 'Cool Short'
): Record<string, unknown> {
  const payload = makeReelPayload(videoId, views, timestamp, title);
  const renderer = (
    payload['overlay'] as {
      reelPlayerOverlayRenderer: Record<string, unknown>;
    }
  ).reelPlayerOverlayRenderer;
  delete renderer['buttonBar'];
  return payload;
}

/**
 * Installs a fetch mock returning DeArrow branding for one videoId. The reel
 * title is fetched on demand (async), so tests wait for the payload title to
 * change instead of reading a cache.
 */
function mockReelDeArrowFetch(
  videoId: string,
  branding: {
    titles?: Array<{ title: string; votes: number }>;
    thumbnails?: Array<{ timestamp: number; votes: number }>;
  }
): () => void {
  abortPendingDeArrowRequests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (): Promise<Response> =>
    new Response(JSON.stringify({ [videoId]: branding }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof globalThis.fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

/** Polls the payload's first title run until it equals `expected` (or times out). */
async function waitForReelTitle(payload: Record<string, unknown>, expected: string, timeoutMs = 5000): Promise<void> {
  await waitFor(
    () => {
      const runs = readReelTitleRuns(payload);
      return runs.length > 0 && runs[0]?.text === expected;
    },
    { timeoutMs, intervalMs: 5, message: `reel title "${expected}"` }
  );
}

describe('shorts-overlay', () => {
  test('formats view counts and upload timestamps cleanly', () => {
    assert.equal(formatShortsViewCount(null), null);
    assert.equal(formatShortsViewCount('12,318,166 views'), '12.3M views');
    assert.equal(formatShortsViewCount('842 views'), '842 views');
    assert.equal(formatShortsViewCount('1 view'), '1 view');
    assert.equal(formatShortsViewCount('93M views'), '93M views');
    assert.equal(formatShortsViewCount('No views'), 'No views');
    assert.equal(formatShortsViewCount(''), null);

    assert.equal(formatShortsUploadedAt(null, null), null);
    assert.equal(formatShortsUploadedAt('   ', null), null);
    assert.equal(formatShortsUploadedAt('1 day ago', 'Published on Nov 20, 2026'), '1 day ago');
    assert.equal(formatShortsUploadedAt('', 'Published on Nov 20, 2026'), 'Nov 20, 2026');
    assert.equal(formatShortsUploadedAt('', ''), null);
  });

  test('enriches a captured real TV reel overlay fixture (tv-shorts-reel-overlay.json)', () => {
    // Captured on-device via a temporary diag build (see fixtures README):
    // the exact TV reelPlayerOverlayRenderer shape the transform reads —
    // buttonBar.reelActionBarViewModel + header reelTitleText. The desktop
    // web shape (playerOverlayViewModel.actionBar, no reelTitleText)
    // diverges, which is why this capture had to happen on the TV.
    const root = path.resolve(import.meta.dirname, '..', '..');
    const fixture = JSON.parse(
      fs.readFileSync(path.join(root, 'tests', 'fixtures', 'tv-shorts-reel-overlay.json'), 'utf8')
    ) as Array<Record<string, unknown>>;
    const overlay = fixture[0];
    assert.ok(overlay);
    const payload = { overlay: { reelPlayerOverlayRenderer: JSON.parse(JSON.stringify(overlay)) as unknown } };
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    const runs = readReelTitleRuns(payload);
    assert.match(runs[0]?.text ?? '', /^Isko phone dekhne ka chaska/);
    const likeVm = readLikeButtonViewModel(payload);
    assert.ok(likeVm.onTap);
  });

  test('extractShortsMetadataFromReel and enrichShortsPlayerOverlay append metadata idempotently', () => {
    const payload = makeReelPayload('WjCH5JUNzao', '12,318,166 views', '1 day ago', 'Can I Beat Magnus?');
    assert.equal(extractShortsMetadataFromReel(payload), '12.3M views • 1 day ago');

    assert.equal(enrichShortsPlayerOverlay(payload), true);
    const hdr = (
      payload['overlay'] as {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { reelTitleText: { runs: Array<{ text: string }> } };
          };
          buttonBar: {
            reelActionBarViewModel: {
              buttonViewModels: Array<{
                reelActionBarButtonViewModel?: {
                  buttonViewModel?: { buttonViewModel?: { iconName?: string; accessibilityText?: string } };
                };
              }>;
            };
          };
        };
      }
    ).reelPlayerOverlayRenderer;

    assert.deepEqual(hdr.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer.reelTitleText.runs, [
      { text: 'Can I Beat Magnus?' },
      { text: '\n12.3M views • 1 day ago' },
    ]);
    assert.equal(hdr.buttonBar.reelActionBarViewModel.buttonViewModels.length, 3);
    assert.equal(
      hdr.buttonBar.reelActionBarViewModel.buttonViewModels[1]?.reelActionBarButtonViewModel?.buttonViewModel
        ?.buttonViewModel?.iconName,
      'DISLIKE'
    );
    const likeToggleModel = (
      payload['overlay'] as {
        reelPlayerOverlayRenderer: {
          buttonBar: {
            reelActionBarViewModel: {
              buttonViewModels: Array<{
                reelActionBarButtonViewModel?: {
                  buttonViewModel?: {
                    likeButtonViewModel?: {
                      toggleButtonViewModel?: {
                        toggleButtonViewModel?: {
                          defaultButtonViewModel?: { buttonViewModel?: { title?: string } };
                          toggledButtonViewModel?: { buttonViewModel?: { title?: string } };
                        };
                      };
                    };
                  };
                };
              }>;
            };
          };
        };
      }
    ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel.buttonViewModels[0]?.reelActionBarButtonViewModel
      ?.buttonViewModel?.likeButtonViewModel?.toggleButtonViewModel?.toggleButtonViewModel;
    assert.equal('title' in (likeToggleModel?.defaultButtonViewModel?.buttonViewModel ?? {}), false);
    assert.equal('title' in (likeToggleModel?.toggledButtonViewModel?.buttonViewModel ?? {}), false);

    // Second call is idempotent.
    assert.equal(enrichShortsPlayerOverlay(payload), false);
    assert.equal(hdr.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer.reelTitleText.runs.length, 2);
    assert.equal(hdr.buttonBar.reelActionBarViewModel.buttonViewModels.length, 3);

    // Supports simpleText titles and factoid views.
    const simplePayload: Record<string, unknown> = {
      overlay: {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: {
              reelTitleText: { simpleText: 'Simple Title' },
              timestampText: { simpleText: '3 hours ago' },
            },
          },
        },
      },
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [
                  {
                    videoDescriptionHeaderRenderer: {
                      factoid: [
                        { factoidRenderer: { label: { simpleText: 'Views' }, value: { simpleText: '4,500' } } },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    };
    assert.equal(enrichShortsPlayerOverlay(simplePayload), true);
    const simpleHdr = (
      simplePayload['overlay'] as {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { reelTitleText: { simpleText?: string; runs?: Array<{ text: string }> } };
          };
        };
      }
    ).reelPlayerOverlayRenderer.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer;
    assert.equal(simpleHdr.reelTitleText.simpleText, undefined);
    assert.deepEqual(simpleHdr.reelTitleText.runs, [{ text: 'Simple Title' }, { text: '\n4.5K views • 3 hours ago' }]);
  });

  test('enrichShortsPlayerOverlay removes the Gemini Ask button from the action bar', () => {
    const payload = makeReelPayload('askVid1', '1,000 views', '1 day ago');
    type BarButton = {
      reelActionBarButtonViewModel?: {
        buttonViewModel?: { buttonViewModel?: { iconName?: string; accessibilityText?: string } };
      };
    };
    const bar = (
      payload['overlay'] as {
        reelPlayerOverlayRenderer: { buttonBar: { reelActionBarViewModel: { buttonViewModels: BarButton[] } } };
      }
    ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel;
    // Ask by label, Ask by icon, and lookalikes that must stay — including
    // one with no icon at all, which must not match on its label alone.
    bar.buttonViewModels.push(
      {
        reelActionBarButtonViewModel: {
          buttonViewModel: { buttonViewModel: { iconName: 'SPARKLE', accessibilityText: 'Ask' } },
        },
      },
      {
        reelActionBarButtonViewModel: {
          buttonViewModel: { buttonViewModel: { iconName: 'GEMINI_SPARKLE', accessibilityText: 'Ask Gemini' } },
        },
      },
      {
        reelActionBarButtonViewModel: {
          buttonViewModel: { buttonViewModel: { iconName: 'COMMENT', accessibilityText: 'Ask the creator' } },
        },
      },
      {
        reelActionBarButtonViewModel: {
          buttonViewModel: { buttonViewModel: { accessibilityText: 'Share' } },
        },
      }
    );

    assert.equal(enrichShortsPlayerOverlay(payload), true);
    const labels = bar.buttonViewModels.map(
      (btn) =>
        btn.reelActionBarButtonViewModel?.buttonViewModel?.buttonViewModel?.accessibilityText ??
        btn.reelActionBarButtonViewModel?.buttonViewModel?.buttonViewModel?.iconName
    );
    // Both Ask buttons are gone, the Dislike button is still spliced after
    // Like, and the lookalike buttons survive.
    assert.deepEqual(labels, [undefined, 'Dislike', 'COMMENT', 'Ask the creator', 'Share']);
    assert.equal(bar.buttonViewModels.length, 5);

    // Second call is idempotent: nothing left to remove, no duplicate Dislike.
    assert.equal(enrichShortsPlayerOverlay(payload), false);
    assert.equal(bar.buttonViewModels.length, 5);

    // An Ask button before Like shifts the Dislike insert position back.
    const beforePayload = makeReelPayload('askVid2', '2,000 views', '2 days ago');
    const beforeBar = (
      beforePayload['overlay'] as {
        reelPlayerOverlayRenderer: { buttonBar: { reelActionBarViewModel: { buttonViewModels: BarButton[] } } };
      }
    ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel;
    beforeBar.buttonViewModels.unshift({
      reelActionBarButtonViewModel: {
        buttonViewModel: { buttonViewModel: { iconName: 'SPARKLE', accessibilityText: 'Ask' } },
      },
    });
    assert.equal(enrichShortsPlayerOverlay(beforePayload), true);
    const beforeLabels = beforeBar.buttonViewModels.map(
      (btn) =>
        btn.reelActionBarButtonViewModel?.buttonViewModel?.buttonViewModel?.accessibilityText ??
        btn.reelActionBarButtonViewModel?.buttonViewModel?.buttonViewModel?.iconName
    );
    assert.deepEqual(beforeLabels, [undefined, 'Dislike', 'COMMENT']);
    assert.equal(beforeBar.buttonViewModels.length, 3);
  });

  test('covers helper fallbacks, engagementPanel/action-bar edge cases, and suppression guard', () => {
    assert.equal(extractShortsMetadataFromReel(null), null);
    assert.equal(
      extractShortsMetadataFromReel({
        engagementPanels: [
          {
            engagementPanelSectionListRenderer: {
              content: { structuredDescriptionContentRenderer: { items: [{ unrelated: {} }] } },
            },
          },
        ],
      }),
      null
    );
    assert.equal(
      extractShortsMetadataFromReel({
        engagementPanels: [
          { engagementPanelSectionListRenderer: { content: { structuredDescriptionContentRenderer: {} } } },
          {
            engagementPanelSectionListRenderer: {
              content: {
                structuredDescriptionContentRenderer: {
                  items: [null, { videoDescriptionHeaderRenderer: {} }],
                },
              },
            },
          },
        ],
      }),
      null
    );
    assert.equal(
      extractShortsMetadataFromReel({
        engagementPanels: [
          {
            engagementPanelSectionListRenderer: {
              content: {
                structuredDescriptionContentRenderer: {
                  items: [
                    {
                      videoDescriptionHeaderRenderer: {
                        factoid: [
                          { other: {} },
                          { factoidRenderer: { label: { simpleText: 'Likes' }, value: { simpleText: '5' } } },
                          { factoidRenderer: { label: { simpleText: 'Views' }, value: {} } },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      }),
      null
    );

    const authOverlayPayload: Record<string, unknown> = {
      overlay: {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: {
              timestampText: { simpleText: '' },
            },
          },
          buttonBar: {
            reelActionBarViewModel: {
              buttonViewModels: [
                null,
                {
                  reelActionBarButtonViewModel: {
                    buttonViewModel: {
                      likeButtonViewModel: {
                        toggleButtonViewModel: {
                          toggleButtonViewModel: {
                            defaultButtonViewModel: {
                              buttonViewModel: {
                                title: '99',
                                onTap: {
                                  innertubeCommand: {
                                    authDeterminedCommand: {
                                      authenticatedCommand: {
                                        likeEndpoint: { target: { videoId: 'authShort01' } },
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
                  },
                },
              ],
            },
          },
        },
      },
    };
    assert.equal(enrichShortsPlayerOverlay(authOverlayPayload), true);
    assert.equal(enrichShortsPlayerOverlay({ overlay: { reelPlayerOverlayRenderer: {} } }), false);
    assert.equal(
      enrichShortsPlayerOverlay({
        ...makeReelPayload('noTitle0001', '500 views', '1 day ago'),
        overlay: {
          reelPlayerOverlayRenderer: {
            reelPlayerHeaderSupportedRenderers: {
              reelPlayerHeaderRenderer: {
                timestampText: { simpleText: '1 day ago' },
              },
            },
          },
        },
      }),
      false
    );

    const rawHeaderPayload = makeReelPayload('titleless1', '500 views', '1 day ago');
    (
      rawHeaderPayload as {
        overlay: {
          reelPlayerOverlayRenderer: {
            reelPlayerHeaderSupportedRenderers: {
              reelPlayerHeaderRenderer: { reelTitleText: Record<string, unknown> };
            };
          };
        };
      }
    ).overlay.reelPlayerOverlayRenderer.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer.reelTitleText = {
      accessibility: { accessibilityData: { label: 'Short accessible title' } },
    };
    assert.equal(enrichShortsPlayerOverlay(rawHeaderPayload), true);

    adjustOverlayEnrichmentSuppression(1);
    try {
      assert.equal(enrichShortsPlayerOverlay(makeReelPayload('suppressed1', '500 views', '1 day ago')), false);
    } finally {
      adjustOverlayEnrichmentSuppression(-1);
    }
  });

  test('enrichShortsPlayerOverlay replaces the reel title with the DeArrow title fetched on demand', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
      thumbnails: [{ timestamp: 4, votes: 3 }],
    });
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The metadata line is appended synchronously; the DeArrow title
      // replaces only the first run when the async fetch resolves.
      await waitForReelTitle(payload, 'Calm Short Title');
      assert.deepEqual(readReelTitleRuns(payload), [
        { text: 'Calm Short Title' },
        { text: '\n12.3M views • 1 day ago' },
      ]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay keeps the original reel title when DeArrow has no title for it', async () => {
    abortPendingDeArrowRequests();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof globalThis.fetch;
    try {
      const payload = makeReelPayload('noTitle0001', '500 views', '1 day ago', 'Original Short Title');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The 404 resolves to empty, so the title is never rewritten.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(readReelTitleRuns(payload), [
        { text: 'Original Short Title' },
        { text: '\n500 views • 1 day ago' },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay does not replace the reel title when the DeArrow title already matches', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', { titles: [{ title: 'Same Title', votes: 5 }] });
    try {
      const payload = makeReelPayload('reelVid0001', '500 views', '1 day ago', 'Same Title');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Same Title');
      assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Same Title' }, { text: '\n500 views • 1 day ago' }]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay does not replace the reel title when DeArrow only has a thumbnail', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', { thumbnails: [{ timestamp: 4, votes: 3 }] });
    try {
      const payload = makeReelPayload('reelVid0001', '500 views', '1 day ago', 'Original Title');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // No title in the branding, so the payload title is never rewritten;
      // wait briefly for the fetch to settle, then confirm it is unchanged.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay replaces the reel title even when there is no reel metadata', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', { titles: [{ title: 'Calm Title', votes: 5 }] });
    try {
      const payload = makeReelPayloadNoMeta('reelVid0001', 'CLICKBAIT Title');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Title');
      assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Calm Title' }]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay returns the action-bar result when there is no reel metadata and no cached title', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayloadNoMeta('noMetaSh001', 'Original Title');
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }]);
  });

  test('enrichShortsPlayerOverlay returns false when nothing changes and there is no reel metadata', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayloadNoMeta('noMetaSh001', 'Original Title', true);
    assert.equal(enrichShortsPlayerOverlay(payload), false);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }]);
  });

  test('enrichShortsPlayerOverlay keeps the title when the reel has no videoId', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayloadNoLikeButton('noVidShort1', '500 views', '1 day ago', 'Original Title');
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
  });

  test('enrichShortsPlayerOverlay keeps the title when the reel has no action-bar buttons', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayloadNoButtonBar('noBarShort1', '500 views', '1 day ago', 'Original Title');
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
  });

  test('enrichShortsPlayerOverlay keeps the title when the reel videoId is not a valid YouTube id', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayload('not-a-valid-id', '500 views', '1 day ago', 'Original Title');
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
  });

  test('enrichShortsPlayerOverlay resolves the reel videoId from an auth-determined like target', async () => {
    const restore = mockReelDeArrowFetch('authShort01', { titles: [{ title: 'Auth DeArrow Title', votes: 5 }] });
    try {
      const payload = makeReelPayload('authShort01', '500 views', '1 day ago', 'Original Auth Title');
      const likeBtn = readLikeButtonViewModel(payload);
      likeBtn.onTap.innertubeCommand = {
        authDeterminedCommand: {
          authenticatedCommand: { likeEndpoint: { target: { videoId: 'authShort01' } } },
        },
      };
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The action-bar side must find the same Like button through the
      // shared lookup: a Dislike button is inserted after Like and the Like
      // count title is lifted. If the two lookups ever diverge, either this
      // or the DeArrow title replacement below fails.
      const barButtons = (
        payload['overlay'] as {
          reelPlayerOverlayRenderer: {
            buttonBar: {
              reelActionBarViewModel: {
                buttonViewModels: Array<{
                  reelActionBarButtonViewModel?: {
                    buttonViewModel?: { buttonViewModel?: { iconName?: string } };
                  };
                }>;
              };
            };
          };
        }
      ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel.buttonViewModels;
      assert.equal(barButtons.length, 3);
      assert.equal(barButtons[1]?.reelActionBarButtonViewModel?.buttonViewModel?.buttonViewModel?.iconName, 'DISLIKE');
      assert.equal('title' in likeBtn, false);
      await waitForReelTitle(payload, 'Auth DeArrow Title');
      assert.deepEqual(readReelTitleRuns(payload), [
        { text: 'Auth DeArrow Title' },
        { text: '\n500 views • 1 day ago' },
      ]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay keeps the title when an action-bar button is malformed', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayload('malformed1', '500 views', '1 day ago', 'Original Title');
    const bar = (
      payload['overlay'] as {
        reelPlayerOverlayRenderer: {
          buttonBar: { reelActionBarViewModel: { buttonViewModels: Array<Record<string, unknown>> } };
        };
      }
    ).reelPlayerOverlayRenderer.buttonBar.reelActionBarViewModel;
    bar.buttonViewModels = [{}, ...bar.buttonViewModels];
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
  });

  test('enrichShortsPlayerOverlay keeps the title when the like endpoint has no videoId', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayload('noTargetVid1', '500 views', '1 day ago', 'Original Title');
    const likeBtn = readLikeButtonViewModel(payload);
    likeBtn.onTap.innertubeCommand = { likeEndpoint: { target: {} } };
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: 'Original Title' }, { text: '\n500 views • 1 day ago' }]);
  });

  test('enrichShortsPlayerOverlay returns the action-bar result for an empty reel title with no cached title', () => {
    abortPendingDeArrowRequests();
    const payload = makeReelPayload('emptyTitle1', '500 views', '1 day ago', '');
    // Empty title text short-circuits before the metadata append, so only the
    // action-bar (Dislike) change counts.
    assert.equal(enrichShortsPlayerOverlay(payload), true);
    assert.deepEqual(readReelTitleRuns(payload), [{ text: '' }]);
  });

  // --- Mounted-DOM reel title tests (cover findReelTitleElement,
  // updateMountedReelTitle, and the observeDom fallback) ---

  type MockTitleEl = { textContent: string };
  type MockHeaderEl = {
    querySelector: (sel: string) => MockTitleEl | null;
    querySelectorAll: (sel: string) => MockTitleEl[];
  };
  type MockOverlayEl = { querySelector: (sel: string) => MockHeaderEl | null };

  function makeMockReelDom(opts: {
    originalTitle: string;
    metaLine?: string;
    useIdomkey?: boolean;
    extraCandidates?: MockTitleEl[];
  }): { titleEl: MockTitleEl; headerEl: MockHeaderEl; overlayEl: MockOverlayEl } {
    const titleEl: MockTitleEl = { textContent: opts.originalTitle + (opts.metaLine ?? '') };
    const headerEl: MockHeaderEl = {
      querySelector: (sel: string) => {
        if (opts.useIdomkey !== false && sel.includes('[idomkey="MV7Ztb"]')) return titleEl;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('yt-formatted-string')) return [...(opts.extraCandidates ?? []), titleEl];
        return [];
      },
    };
    const overlayEl: MockOverlayEl = {
      querySelector: (sel: string) => (sel === 'ytlr-reel-player-header-renderer' ? headerEl : null),
    };
    return { titleEl, headerEl, overlayEl };
  }

  function installMockDocument(overlayEl: MockOverlayEl | null): {
    doc: Record<string, unknown>;
    setOverlay: (el: MockOverlayEl | null) => void;
    restore: () => void;
  } {
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    let current: MockOverlayEl | null = overlayEl;
    const doc: Record<string, unknown> = {
      querySelector: (sel: string) => (sel === 'ytlr-reel-player-overlay-renderer' ? current : null),
      body: {},
      documentElement: {},
    };
    globals['document'] = doc;
    return {
      doc,
      setOverlay: (el: MockOverlayEl | null) => {
        current = el;
      },
      restore: () => {
        if (prevDocument === undefined) delete globals['document'];
        else globals['document'] = prevDocument;
      },
    };
  }

  function installMockMutationObserver(): {
    fireAll: () => void;
    disconnectCount: () => number;
    restore: () => void;
  } {
    const globals = globalThis as Record<string, unknown>;
    const prevObserver = globals['MutationObserver'];
    const callbacks: MutationCallback[] = [];
    let disconnectCount = 0;
    class MockMutationObserver {
      constructor(cb: MutationCallback) {
        callbacks.push(cb);
      }
      observe(): void {}
      disconnect(): void {
        disconnectCount++;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }
    globals['MutationObserver'] = MockMutationObserver;
    return {
      fireAll: () => {
        for (const cb of [...callbacks]) cb([], MockMutationObserver as unknown as MutationObserver);
      },
      disconnectCount: () => disconnectCount,
      restore: () => {
        if (prevObserver === undefined) delete globals['MutationObserver'];
        else globals['MutationObserver'] = prevObserver;
      },
    };
  }

  test('enrichShortsPlayerOverlay updates the mounted reel title via the idomkey selector and preserves the metadata line', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      // The mounted DOM title keeps its appended metadata line.
      assert.equal(titleEl.textContent, 'Calm Short Title\n12.3M views • 1 day ago');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay falls back to text-match when the idomkey title slot is missing', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const channelEl: MockTitleEl = { textContent: '@Creator' };
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
      useIdomkey: false,
      extraCandidates: [channelEl],
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      // The text-match fallback picks the title (not the channel sibling).
      assert.equal(titleEl.textContent, 'Calm Short Title\n12.3M views • 1 day ago');
      assert.equal(channelEl.textContent, '@Creator');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay waits for the overlay to mount and then updates the reel title', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const mockDoc = installMockDocument(null);
    const mockObserver = installMockMutationObserver();
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The payload title updates (setReelTitle) even though the overlay is
      // not mounted; the DOM title is still the original.
      await waitForReelTitle(payload, 'Calm Short Title');
      assert.equal(titleEl.textContent, 'CLICKBAIT Short Title!!\n12.3M views • 1 day ago');
      // The overlay mounts later; the MutationObserver fires and the DOM
      // title is updated.
      mockDoc.setOverlay(overlayEl);
      mockObserver.fireAll();
      assert.equal(titleEl.textContent, 'Calm Short Title\n12.3M views • 1 day ago');
    } finally {
      mockObserver.restore();
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay disconnects the reel-title observer after the mutation cap when the title never matches', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const mockDoc = installMockDocument(null);
    const mockObserver = installMockMutationObserver();
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The payload title updates when the fetch resolves; the overlay is
      // not mounted, so the observer is armed and waiting.
      await waitForReelTitle(payload, 'Calm Short Title');
      // The overlay never mounts: mutations keep the observer alive until
      // the cap, then it disconnects.
      for (let i = 0; i < 99; i++) {
        mockObserver.fireAll();
      }
      assert.equal(mockObserver.disconnectCount(), 0);
      mockObserver.fireAll();
      assert.equal(mockObserver.disconnectCount(), 1);
    } finally {
      mockObserver.restore();
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay does not update a mounted title for a swiped-away Short', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // Swipe to another Short before the DeArrow fetch resolves; the
      // currentReelVideoId guard must stop the stale title from landing.
      const otherPayload = makeReelPayload('otherVid002', '500 views', '1 day ago', 'Other Short');
      // (No DeArrow mock for otherVid002; its fetch resolves without that
      // videoId in the map, so it returns empty.)
      assert.equal(enrichShortsPlayerOverlay(otherPayload), true);
      // Let the stale fetch resolve; the guard must leave both the payload
      // title and the mounted DOM title untouched.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(readReelTitleRuns(payload), [
        { text: 'CLICKBAIT Short Title!!' },
        { text: '\n12.3M views • 1 day ago' },
      ]);
      assert.equal(titleEl.textContent, 'CLICKBAIT Short Title!!\n12.3M views • 1 day ago');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  // --- setReelTitle branch tests ---

  function readTitleObj(payload: Record<string, unknown>): Record<string, unknown> {
    return (
      payload['overlay'] as {
        reelPlayerOverlayRenderer: {
          reelPlayerHeaderSupportedRenderers: {
            reelPlayerHeaderRenderer: { reelTitleText: Record<string, unknown> };
          };
        };
      }
    ).reelPlayerOverlayRenderer.reelPlayerHeaderSupportedRenderers.reelPlayerHeaderRenderer.reelTitleText;
  }

  test('enrichShortsPlayerOverlay rewrites a simpleText reel title when there is no metadata to append', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'New Simple Title', votes: 5 }],
    });
    try {
      const payload = makeReelPayloadNoMeta('reelVid0001', 'Original Simple');
      readTitleObj(payload)['runs'] = undefined;
      (readTitleObj(payload) as { simpleText: string }).simpleText = 'Original Simple';
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if ((readTitleObj(payload)['simpleText'] as string | undefined) === 'New Simple Title') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(readTitleObj(payload)['simpleText'], 'New Simple Title');
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay replaces a non-record first title run in place', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'New Title', votes: 5 }],
    });
    try {
      const payload = makeReelPayload('reelVid0001', '500 views', '1 day ago', 'Original Title');
      const titleObj = readTitleObj(payload);
      titleObj['runs'] = ['not-a-record'];
      (titleObj as { content: string }).content = 'Original Content Title';
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const runs = titleObj['runs'] as Array<{ text?: string }>;
        if (runs.length > 0 && runs[0]?.text === 'New Title') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.deepEqual((titleObj['runs'] as Array<unknown>)[0], { text: 'New Title' });
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay creates a runs array for a content-only reel title', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'New Content Title', votes: 5 }],
    });
    try {
      const payload = makeReelPayload('reelVid0001', '500 views', '1 day ago', 'Original Title');
      const titleObj = readTitleObj(payload);
      delete titleObj['runs'];
      (titleObj as { content: string }).content = 'Original Content Title';
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (Array.isArray(titleObj['runs']) && titleObj['runs'].length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.deepEqual(titleObj['runs'], [{ text: 'New Content Title' }]);
    } finally {
      restore();
      abortPendingDeArrowRequests();
    }
  });

  // --- Mounted-DOM edge branches ---

  test('enrichShortsPlayerOverlay handles an overlay without a header renderer', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const overlayNoHeader: MockOverlayEl = {
      querySelector: (_sel: string) => null,
    };
    const mockDoc = installMockDocument(overlayNoHeader);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The payload title still updates; there is simply no DOM title to write.
      await waitForReelTitle(payload, 'Calm Short Title');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay leaves the DOM title alone when no formatted string matches the original', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const channelEl: MockTitleEl = { textContent: '@Creator' };
    const otherEl: MockTitleEl = { textContent: 'Some Other Text' };
    const nullTextEl: MockTitleEl = { textContent: null as unknown as string };
    const headerNoMatch: MockHeaderEl = {
      querySelector: (_sel: string) => null,
      querySelectorAll: (sel: string) => {
        if (sel.includes('yt-formatted-string')) return [channelEl, otherEl, nullTextEl];
        return [];
      },
    };
    const overlayEl: MockOverlayEl = {
      querySelector: (sel: string) => (sel === 'ytlr-reel-player-header-renderer' ? headerNoMatch : null),
    };
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      assert.equal(channelEl.textContent, '@Creator');
      assert.equal(otherEl.textContent, 'Some Other Text');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay leaves the DOM title alone when its first line is not the original title', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'A Different Short',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      // The mounted title belongs to another Short; it must not be overwritten.
      assert.equal(titleEl.textContent, 'A Different Short\n12.3M views • 1 day ago');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay treats an already-updated mounted title as done', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Same Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'Same Title',
      metaLine: '\n500 views • 1 day ago',
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '500 views', '1 day ago', 'Same Title');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // waitForReelTitle would return immediately here (the payload title
      // is already 'Same Title'), so wait for the fetch to settle instead;
      // the mounted update must run and find the text already equal.
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The DeArrow title already matches, so the mounted text is already
      // the new text; the update is a no-op that returns true.
      assert.equal(titleEl.textContent, 'Same Title\n500 views • 1 day ago');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay does not update the mounted title if the user swipes while waiting for the overlay', async () => {
    // A unique videoId: earlier tests leave 'reelVid0001' in the in-flight
    // dedup set if their fetch is still settling, which would swallow this
    // test's fetch.
    const restore = mockReelDeArrowFetch('swipeWait01', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const mockDoc = installMockDocument(null);
    const mockObserver = installMockMutationObserver();
    try {
      const payload = makeReelPayload('swipeWait01', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      // Swipe away before the overlay mounts; the observer callback must
      // refuse the stale videoId.
      const otherPayload = makeReelPayload('otherVid002', '500 views', '1 day ago', 'Other Short');
      assert.equal(enrichShortsPlayerOverlay(otherPayload), true);
      mockDoc.setOverlay(overlayEl);
      mockObserver.fireAll();
      assert.equal(titleEl.textContent, 'CLICKBAIT Short Title!!\n12.3M views • 1 day ago');
    } finally {
      mockObserver.restore();
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay observes documentElement when document.body is absent', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
      metaLine: '\n12.3M views • 1 day ago',
    });
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    let current: MockOverlayEl | null = null;
    globals['document'] = {
      querySelector: (sel: string) => (sel === 'ytlr-reel-player-overlay-renderer' ? current : null),
      body: null,
      documentElement: {},
    };
    const mockObserver = installMockMutationObserver();
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      current = overlayEl;
      mockObserver.fireAll();
      assert.equal(titleEl.textContent, 'Calm Short Title\n12.3M views • 1 day ago');
    } finally {
      mockObserver.restore();
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay handles a mounted title element with null text', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const nullTextEl: MockTitleEl = { textContent: null as unknown as string };
    const headerEl: MockHeaderEl = {
      querySelector: (sel: string) => (sel.includes('[idomkey="MV7Ztb"]') ? nullTextEl : null),
      querySelectorAll: (_sel: string) => [],
    };
    const overlayEl: MockOverlayEl = {
      querySelector: (sel: string) => (sel === 'ytlr-reel-player-header-renderer' ? headerEl : null),
    };
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      // A null-text title element cannot be matched, so the DOM is untouched.
      assert.equal(nullTextEl.textContent, null);
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay updates a mounted title that has no metadata line', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const { titleEl, overlayEl } = makeMockReelDom({
      originalTitle: 'CLICKBAIT Short Title!!',
    });
    const mockDoc = installMockDocument(overlayEl);
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      await waitForReelTitle(payload, 'Calm Short Title');
      assert.equal(titleEl.textContent, 'Calm Short Title');
    } finally {
      mockDoc.restore();
      restore();
      abortPendingDeArrowRequests();
    }
  });

  test('enrichShortsPlayerOverlay gives up waiting when the document has no root to observe', async () => {
    const restore = mockReelDeArrowFetch('reelVid0001', {
      titles: [{ title: 'Calm Short Title', votes: 5 }],
    });
    const globals = globalThis as Record<string, unknown>;
    const prevDocument = globals['document'];
    globals['document'] = {
      querySelector: (_sel: string) => null,
      body: null,
      documentElement: null,
    };
    try {
      const payload = makeReelPayload('reelVid0001', '12,318,166 views', '1 day ago', 'CLICKBAIT Short Title!!');
      assert.equal(enrichShortsPlayerOverlay(payload), true);
      // The payload title still updates; there is simply no root to observe.
      await waitForReelTitle(payload, 'Calm Short Title');
    } finally {
      if (prevDocument === undefined) delete globals['document'];
      else globals['document'] = prevDocument;
      restore();
      abortPendingDeArrowRequests();
    }
  });
});
