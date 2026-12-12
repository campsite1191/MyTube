# Captured TV fixtures

Real payload/DOM shapes captured from `youtube.com/tv` (leanback web app,
the same client Cobalt hosts) over CDP with a desktop Chrome session.
Tests consume these instead of hand-modeled shapes so upstream shape
changes fail in CI, not on the TV.

| File | Source | Used by |
| --- | --- | --- |
| `tv-transport-renderers.json` | `/youtubei/v1/next` response, all `transportControlsRenderer` copies | `tests/features/transport-controls.test.ts` |
| `tv-transport-dom.json` | Live DOM: transport-controls container children + `[idomkey="skipNext"]` ancestor chain + Next/Previous labelled buttons | reference for DOM-side removal work |
| `tv-search-lockups.json` | `/youtubei/v1/search` response lockups (fantasyAi channel first) | `tests/features/ai-slop.test.ts` |
| `tv-browse-lockups.json` | `/youtubei/v1/browse` response lockups (home feed pool) | `tests/features/ai-slop.test.ts` |
| `android-manifest.bin` | pre-existing manifest fixture | `tests/scripts/set-apk-version.test.ts` |

## Refreshing

Launch headed Chrome with the Cobalt TV user-agent
(`Mozilla/5.0 (Linux; Android 14; SmartTV; Android TV) ... Cobalt/26.10`),
guest-enter via the watch-route preset, then intercept
`/youtubei/v1/*` responses and extract the objects above. Signed-in
sessions return richer search/browse payloads; the guest session used
for the transport capture is sufficient for transport shapes.

Not yet captured: `playerOverlayRenderer` (desktop SABR `/next` does not
carry `timelyActionRenderers` the way Cobalt's MSE payload does — needs a
TV-side capture), and Shorts-shelf lockups from a channel page.
