# Captured TV fixtures

Real payload/DOM shapes captured from `youtube.com/tv` (leanback web app,
the same client Cobalt hosts) over CDP with a desktop Chrome session.
Tests consume these instead of hand-modeled shapes so upstream shape
changes fail in CI, not on the TV.

| File | Source | Used by |
| --- | --- | --- |
| `tv-transport-renderers.json` | `/youtubei/v1/next` response, all `transportControlsRenderer` copies | `tests/features/transport-controls.test.ts` |
| `tv-transport-dom.json` | Live DOM: transport-controls container children + `[idomkey="skipNext"]` ancestor chain + Next/Previous labelled buttons | historical evidence for why DOM-side Prev/Next removal was abandoned (keep-buttons decision, 2026-12-12); not consumed by tests |
| `tv-search-lockups.json` | `/youtubei/v1/search` response lockups (fantasyAi channel first) | `tests/features/ai-slop.test.ts` |
| `tv-browse-lockups.json` | `/youtubei/v1/browse` response lockups (home feed pool) | `tests/features/ai-slop.test.ts` |
| `tv-browse-surface.json` | `tvSurfaceContentRenderer` from a browse response | `tests/transforms/innertube-response.test.ts` |
| `tv-player-formats.json` | Reduced `adaptiveFormats` (ranking fields only) from desktop watch `ytInitialPlayerResponse` | `tests/transforms/innertube-player.test.ts` |
| `tv-guide.json` | `/youtubei/v1/guide` response from youtube.com/tv (guest session), tracking params stripped | `tests/transforms/guide.test.ts` |
| `tv-cobalt-formats.json` | Cobalt TV `/player` response adaptiveFormats (reduced fields), captured on-device via temporary diag build | `tests/transforms/innertube-player.test.ts` |
| `tv-shorts-reel-overlay.json` | Cobalt TV `reelPlayerOverlayRenderer` (sanitized), captured on-device via temporary diag build | `tests/transforms/shorts-overlay.test.ts` |
| `tv-timely-actions.json` | Cobalt TV `timelyActionRenderers` (sanitized), captured on-device via temporary diag build | `tests/transforms/player-overlays.test.ts` |
| `android-manifest.bin` | pre-existing manifest fixture | `tests/scripts/set-apk-version.test.ts` |

## Refreshing

Launch headed Chrome with the Cobalt TV user-agent
(`Mozilla/5.0 (Linux; Android 14; SmartTV; Android TV) ... Cobalt/26.10`),
guest-enter via the watch-route preset, then intercept
`/youtubei/v1/*` responses and extract the objects above. Signed-in
sessions return richer search/browse payloads; the guest session used
for the transport capture is sufficient for transport shapes.

Pending captures:
- Signed-in guide payload (channel rows with thumbnails) — the guest
  guide is captured in `tv-guide.json`.
