# MyTube — Specification

Status: living document. It states what the repo is for and what "done" means,
so code can be judged against it. Update it when the repo's goals, architecture,
or quality bars change.

## 1. Vision

A fast, reliable, clickbait-free YouTube TV experience on a low-RAM TV
(3 GB RAM), with no freezes, minimal jank, and features that stay out of the
way. MyTube is Ankit's personal Cobalt-based YouTube TV app: it takes
upstream Cobalt, trims it for the target device, and layers a userscript of
runtime modifications on top. The app must play video without interruption
above all else; every feature is secondary to uninterrupted playback.

## 2. Architecture

### 2.1 Two layers

- **Native patches (`patches/`, 14 files, `01`–`14`).** Modifications to
  Cobalt's C++ applied with `git apply` in numeric order against current
  `27.lts` HEAD at build time. They cover the build (GN / Cortex-A73
  tuning), startup and telemetry, media (seek, A/V sync, HDR, buffer
  budgets), platform flags, and hardening. Patches must apply against
  current `27.lts` HEAD, not a pinned older SHA — the build resolves the
  Cobalt SHA dynamically (`git ls-remote … refs/heads/27.lts`) unless a
  `cobalt_sha` workflow input pins one.
- **Userscript mods (`mods/`, TypeScript).** A single bundled userscript
  (esbuild, IIFE, `chrome138` target, minified) injected into the YouTube
  TV web app. Patch `04-bundle-local-userscript` bundles it locally.
  The mods transform YouTube TV's innertube responses and patch the player
  UI at runtime. They are the fast-iteration layer: a js-hotswap build can
  ship mods changes without a full native rebuild.

### 2.2 Release model

Releases are Cobalt APKs tagged `custom-android-arm-gold-<date>-r<N>`.
Two build kinds: **full** (native + JS) and **js-hotswap** (new JS on a
previous full base). The build workflow (`.github/workflows/build_apk.yml`)
skips a build when both the Cobalt SHA and the builder SHA are unchanged
since the last build. `hotswap_js.yml` builds JS-only updates.

### 2.3 Response-transform pipeline

`mods/core/innertube-interceptor.ts` intercepts innertube responses.
`mods/transforms/innertube-response.ts` runs
`transformInnertubeResponseSync`, which applies the transforms in order —
feed filtering, chapters, thumbnails, Shorts overlay, player overlays, and
the innertube-player rewrite — then the feature modules
(`features/dearrow.ts`, `features/sponsorblock.ts`,
`features/shorts-metadata.ts`, …) enrich the items, and the UI layer
(`mods/ui/`) renders player-bar info, overlays, and menus. The pipeline is
synchronous by design; anything asynchronous (network fetches) happens
outside it and updates the mounted DOM when it resolves.

### 2.4 Module layout

`mods/` is split by layer: `core/` (interceptor, lifecycle, player
observer, bridge), `features/` (one owner per feature), `transforms/`
(response rewrites), `ui/` (player UI), `utils/` (shared helpers),
`types/` (innertube / yttv types). Layer rules are enforced by test (see
§5): `utils` may import only `utils`/`types`; `core` may import only
`core`/`utils`/`types`; zero runtime import cycles.

## 3. Features

### 3.1 DeArrow — clickbait-free titles and thumbnails (`features/dearrow.ts`, `transforms/thumbnails.ts`)

Replaces clickbait titles and thumbnails with community-voted ones from
the DeArrow API (`sponsor.ajay.app`, thumbnails from
`dearrow-thumb.ajay.app`).

- **Fetch:** branding is fetched by SHA-256 hash prefix —
  `GET /api/branding/<first 4 chars of SHA-256(videoID)>` — and the
  videoId is matched in the returned map (same pattern as SponsorBlock).
- **Vote selection:** no sorting. One pass: skip negative-vote entries
  unless locked; a locked entry beats any unlocked entry regardless of
  votes; among the same locked-status, highest votes wins; ties go to the
  first entry (API order). An `original: true` winner means no replacement.
- **Thumbnail chain:** DeArrow → hq720 → hqdefault. The DeArrow thumbnail
  URL carries `&redirectUrl=<hq720>` so a failed render 307-redirects to
  hq720 server-side; the client-side error fallback then steps to
  hqdefault. `buildStackedTvBackground` stacks the same chain as CSS
  backgrounds.
- **Shorts:** DeArrow applies to Shorts tiles and lockups. DeArrow
  thumbnails for Shorts are vertical (the service screenshots the native
  frame with no scaling), so the tile keeps its own vertical dimensions
  and `redirectUrl` points at the tile's own `i.ytimg.com` thumbnail.
- **Reel title:** when a Short is opened, the reel title is replaced with
  the cached DeArrow title (in progress: being reworked to fetch on demand
  and update the mounted DOM — see §6; the exact reel-title DOM selector
  is unverified).

### 3.2 SponsorBlock (`features/sponsorblock.ts`)

Fetches skip / point-of-interest segments by SHA-256 hash prefix
(`computeSha256HexPrefix`, 4 chars), renders the segment bar and
highlight button, and injects timely skip actions. One owner for all
SponsorBlock code.

### 3.3 Shorts (`features/shorts-data.ts`, `features/shorts-metadata.ts`, `transforms/shorts-overlay.ts`)

- `shorts-data.ts`: fetches Shorts metadata via `reel_item_watch`
  (dedupes in-flight requests; no cache — see §6).
- `shorts-metadata.ts`: prefetches metadata for visible Shorts shelf
  tiles, lazily fetches off-screen tiles on focusin, and updates mounted
  tile DOM.
- `shorts-overlay.ts`: enriches the reel player overlay — replaces the
  reel title with the DeArrow title, appends views and upload time, and
  manages the action-bar stats (like/dislike counts via
  `features/return-youtube-dislike.ts`).

### 3.4 Thumbnails (`transforms/thumbnails.ts`)

One pipeline owns all thumbnail work: DeArrow prepend, hq720 upgrade,
stacked-background fallback, and the capture-phase error listener
(`installThumbnailErrorFallback`) that steps DeArrow → hq720 → hqdefault
→ null via `resolveFallbackThumbnailUrl`.

### 3.5 Player bar and transport (`features/player-bar-info.ts`, `features/transport-controls.ts`, `mods/ui/`)

Player-bar info (clock, video info) has one owner; transport controls
(prev/next, styles, renderer, video-id extraction) live in
`transport-controls.ts`. `ui/speed-ui.ts` and `ui/clock.ts` provide the
speed and clock UI; `ui/resolve-command.ts` patches the captions
auto-translate command.

### 3.6 Chapters (`transforms/chapters.ts`)

One owner for chapter handling (unified from the earlier split).

### 3.7 Return YouTube Dislike (`features/return-youtube-dislike.ts`)

Shows like/dislike counts on the Shorts action bar. It observes
`ytlr-reel-player-overlay-renderer` (MutationObserver) and guards
updates with the current Short's videoId so a swipe-away does not update
the wrong Short.

### 3.8 Subtitles, storyboard, and misc features

- `features/more-subtitles.ts`: auto-translate command patch; filters the
  auto-translate menu to English and Hindi.
- `features/hd-storyboard.ts`: forces L3 and full-animation storyboard
  flags.
- `features/disable-whos-watching.ts`: suppresses the startup
  "Who's watching" screen.
- `features/preferred-video-quality.ts`: preferred video quality
  selection.
- `features/rewind-on-pause.ts`: rewinds when playback pauses.
- `transforms/feed-filter.ts`, `transforms/guide.ts`,
  `transforms/previews.ts`, `transforms/long-press.ts`: feed filtering,
  guide/sidebar, video previews, long-press handling.
- `transforms/innertube-player.ts`: the innertube-player rewrite (runs on
  every video start — a freeze suspect, see §4).

## 4. Performance goals

### 4.1 The freeze — top priority

The app **must not freeze during video playback**. Currently it does:
r49 works; r52 and r55 both freeze. The regression window is the builder
commits (04bcee3, a903c71] plus the upstream Cobalt bump a71a19c →
81aa6aa. Top suspects, in order: the `innertube-player.ts` rewrite
(d7063af, runs on every video start), upstream #13803 decoder-size
rejection (tell: only high-res videos freeze; logcat
"doesn't support the frame size"), upstream #14027 frame-rate cap / EGL
swap interval, and the 5759276 JS rewrites with floating npm deps.
"Done" means: a release plays video without freezing on the target TV,
and the root cause is identified, not just worked around. The decisive
test (proposed, not yet run) is a JS-hotswap build at a903c71 on the r47
base, which splits JS vs native/upstream causes.

### 4.2 Speed goals

- **Fast startup and navigation.** Keep the bundle small (knip strips
  dead code; esbuild minifies) since parse time scales with size.
- **Minimal main-thread blocking.** The response transform is
  synchronous, so it must be cheap. Concrete levers (recorded as
  `TODO(perf)` in code):
  - Exit early per item — skip non-video tiles and already-processed
    items; don't walk the whole response tree when one section changed.
  - Defer off-screen work — DeArrow for off-screen tiles and Shorts
    metadata for off-screen tiles go to idle time, not the response
    transform.
  - Don't re-process — if the same feed is transformed twice
    (navigation/re-render), items must not be re-walked.
  - Batch DOM writes — mounted-DOM updates go through a single
    `requestAnimationFrame`, not one write per item.
  - Avoid allocations in hot paths — fewer object/array allocations
    means fewer GC pauses, which is what a user feels as stutter.
  - Profile before optimizing further — lightweight timing
    (`performance.now`) around each transform stage to find what's
    actually slow.
- **Network is the real latency.** DeArrow/SponsorBlock fetches are
  network-bound, not CPU-bound. Hence HTTP/3 QUIC (§6) and the
  hash-prefix fetch (smaller payloads).
- **Audio path.** AAudio (kPullSink) instead of AudioTrack, since the TV
  supports it (§6). AAudio falls back to AudioTrack gracefully if sink
  creation fails.

### 4.3 Hardware

Video decode (MediaCodec) and rendering/compositing are already
hardware-accelerated — that is the GPU's job here. GPU compute is NOT a
goal for data structures: the data is dozens of items, and the cost of
moving it to the GPU exceeds the compute saved. Cobalt's JS environment
does not meaningfully expose GPU compute anyway.

## 5. Quality bars

Enforced by the Lint & Bundle JS workflow (`.github/workflows/lint_js.yml`,
runs on push to main when `mods/`, `tests/`, or config changes) and by
`tests/integration/repo-invariants.test.ts`:

- **Typecheck** (`npm run typecheck`): zero TypeScript errors.
- **Knip** (`lint:knip`): no dead files, exports, or types.
- **Biome** (`lint:biome`): format and lint clean (lineWidth 120, 2-space
  indent, single quotes).
- **Build** (`build:js`): the esbuild bundle builds.
- **Tests + 100% coverage** (`lint:coverage`): node test runner with
  `--test-coverage-lines=100 --test-coverage-branches=100
  --test-coverage-functions=100` over `mods/**/*.ts`, verified by
  `tests/helpers/coverage-verifier.ts`. Every new/changed branch needs a
  test.
- **Invariant rules:** every `mods/<subdir>/*.ts` needs a 1:1 test file
  (`tests/<subdir>/<name>.test.ts`) and vice versa; max 500 lines per
  mods file (except `.d.ts` and `types/`); layer rules (§2.4); zero
  runtime import cycles.
- **Patch workflow:** `lint_patches.yml` checks patches; patches apply in
  numeric order against current `27.lts` HEAD.
- **Push convention:** multi-file changes go in a single approval/commit
  via `push_files` where possible (deletions need their own approval).
  A `Lint & Bundle JS` monitor checks every push and fixes failures.

## 6. Current initiatives

| Initiative | What "done" means | Status |
|---|---|---|
| Freeze investigation (§4.1) | Root cause identified; a release plays video without freezing on the TV | Open — top priority; suspects ranked, decisive test proposed |
| AAudio switch (patch 10) | `NdkAudioMode::kPullSink` is the default in `player_components_factory.cc`; [H1] test flipped; patch 10 applies cleanly after patch 06 | Staged, verified (`git apply --check` pass; invariants 10/10) |
| QUIC / HTTP3 (patch 06) | `--disable-quic` removed from `ExpandAndroidTvFlags`; [P10] test flipped; patch 06 applies cleanly | Staged, verified |
| LRU cache removal | `createLruCache`, `deArrowCache`, `shortsMetadataCache` gone; no cache reintroduced; all tests updated; typecheck + 100% coverage green | In progress (JS agent) |
| Reel title rework | Reel title works without the cache: fetch DeArrow branding on demand when a reel opens and update the mounted title DOM; dedupes in-flight fetches | In progress (JS agent); DOM selector unverified |
| Lint workflow fixes | `Lint & Bundle JS` green on main (typecheck, knip, biome, build, 100% coverage) | In progress; typecheck fixed (2e5b76d), coverage/tests being fixed |
| Performance TODOs | `TODO(perf)` comments in code at the sites listed in §4.2 | Being added in the combined commit |

## 7. Non-goals / constraints

- **Do not break existing behavior when consolidating.** Consolidation
  and splits are structural only; behavior-changing fixes (interceptor
  in-place mutation, innertube-player audit, innertube-response
  try/catch, preferred-video-quality decoder cap) are deferred and
  decided separately.
- **Do not add caches back after removal.** The LRU removal is a
  deliberate design choice (the Shorts metadata cache was write-only in
  production; the DeArrow cache's value was modest and its staleness a
  risk). If a cache is ever needed again, it needs an explicit decision
  and a test proving the benefit.
- **Do not use GPU compute for small data** (§4.3).
- **Keep the bundle small.** Dead code is removed (knip), not left in.
- **No local checkout is assumed.** There is no local `tsc`/`esbuild`
  run in this environment; CI (the Lint workflow) is the backstop, and
  Ankit runs lints/tests locally and pastes results.
- **Patches track upstream.** Patches must apply against current
  `27.lts` HEAD. When upstream moves, the patch context — not the
  change — is what gets updated.
