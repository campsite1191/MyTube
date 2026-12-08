/**
 * Micro-benchmarks for the userscript's hot paths.
 *
 * Run with `npm run bench` (add `-- --json` for machine-readable output). The
 * suite is deliberately not part of `npm test`: wall-clock numbers are noisy on
 * CI runners, so this is a tool to run when changing the payload pipeline, not
 * a gate. `npm run bench -- --baseline` writes the medians to
 * `scripts/bench-baseline.json`, and a later run compares against it and exits
 * non-zero when a case regresses past `--threshold` (default 20%).
 *
 * Every case builds its inputs once, outside the timed region, and reports the
 * median of several rounds so a single GC pause cannot pick the winner. Each
 * case reports three numbers:
 *
 * - wall: elapsed time per call. What a user feels.
 * - cpu: user+system time per call. Above wall means other threads (the GC) are
 *   working on the same case, which is the signal that allocation, not
 *   instruction count, is the limit.
 * - heap: bytes still reachable after the call, per call. Measured in a
 *   separate pass with a forced GC either side, because forcing a GC inside a
 *   timed round distorts the timing.
 *
 * Measured run-to-run spread on an idle machine is about +-3% for the larger
 * cases, so the default regression threshold is 20%: enough headroom for a
 * noisy run, tight enough to catch a real regression.
 */
import fs from 'node:fs';
import path from 'node:path';
import { patchPlaybackContextBody } from '../mods/core/innertube-interceptor.ts';
import { applyAiSlopBadgesToItems, loadAiSlopListFromCache } from '../mods/features/ai-slop.ts';
import { filterFeedItemsSync } from '../mods/transforms/feed-filter.ts';
import { transformInnertubeResponseSync } from '../mods/transforms/innertube-response.ts';
import { addLongPress } from '../mods/transforms/long-press.ts';
import { addPreviews } from '../mods/transforms/previews.ts';
import { upgradeFeedThumbnails } from '../mods/transforms/thumbnails.ts';
import { extractItemChannelName, getExistingMenuItemLists } from '../mods/utils/innertube-ast.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASELINE_PATH = path.join(ROOT, 'scripts', 'bench-baseline.json');

const args = process.argv.slice(2);
const jsonOutput = args.includes('--json');
const writeBaseline = args.includes('--baseline');
const thresholdIndex = args.indexOf('--threshold');
const threshold = thresholdIndex === -1 ? 0.2 : Number(args[thresholdIndex + 1] ?? 0.2);

/** A feed tile shaped like the ones YouTube TV serves. */
function makeTile(index) {
  const videoId = `vid${String(index).padStart(8, '0')}`;
  return {
    tileRenderer: {
      contentId: videoId,
      style: 'TILE_STYLE_YTLR_DEFAULT',
      contentType: 'TILE_CONTENT_TYPE_VIDEO',
      header: {
        tileHeaderRenderer: {
          thumbnail: {
            thumbnails: [{ url: `https://i.ytimg.com/vi/${videoId}/hq720.jpg`, width: 1280, height: 720 }],
          },
          thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { text: { simpleText: '12:34' } } }],
        },
      },
      metadata: {
        tileMetadataRenderer: {
          title: { simpleText: `Video title number ${index}` },
          lines: [
            {
              lineRenderer: {
                items: [
                  { lineItemRenderer: { text: { simpleText: `Channel ${index % 20}` } } },
                  { lineItemRenderer: { text: { simpleText: `${index}K views` } } },
                ],
              },
            },
          ],
        },
      },
      menu: { menuRenderer: { items: [{ menuServiceItemRenderer: { text: { simpleText: 'Save' } } }] } },
      onSelectCommand: { watchEndpoint: { videoId } },
    },
  };
}

/** A browse payload: one shelf of `count` tiles, the shape the feed path sees. */
function makeBrowsePayload(count) {
  return {
    contents: {
      tvBrowseRenderer: {
        content: {
          tvSurfaceContentRenderer: {
            content: {
              sectionListRenderer: {
                contents: [
                  {
                    shelfRenderer: {
                      title: { simpleText: 'Recommended' },
                      content: {
                        horizontalListRenderer: { items: Array.from({ length: count }, (_, i) => makeTile(i)) },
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
  };
}

/** Independent copies of `value`, so each timed call sees a fresh object graph. */
function copies(value, count) {
  const json = JSON.stringify(value);
  return Array.from({ length: count }, () => JSON.parse(json));
}

/**
 * Times `run` over pre-built inputs and returns the median per-call cost.
 *
 * @param name - Case name, used in the report and the baseline.
 * @param inputs - Pre-built arguments; the timed region only calls `run`.
 * @param rounds - How many timed rounds to take the median of.
 */
/**
 * Samples one round: wall time, process CPU time, and heap allocated during it.
 *
 * `process.cpuUsage()` is user+system time for the whole process, so on a
 * single-threaded run it tracks wall time; the two together show a case that
 * blocks on I/O or the GC rather than doing work. Heap delta is measured with
 * `process.memoryUsage().heapUsed` before and after a `global.gc()` (enabled by
 * `--expose-gc`), so it is bytes retained per call rather than garbage churn.
 */
function sampleRound(inputs, run) {
  const cpuBefore = process.cpuUsage();
  const start = process.hrtime.bigint();
  for (const input of inputs) run(input);
  const wall = Number(process.hrtime.bigint() - start) / inputs.length / 1000;
  const cpu = process.cpuUsage(cpuBefore);
  return { us: wall, cpuUs: (cpu.user + cpu.system) / inputs.length };
}

/**
 * Bytes allocated per call, measured on its own pass.
 *
 * Timing rounds must not be disturbed by a forced GC, so allocation is a
 * separate measurement: collect, snapshot the heap, run the whole batch once,
 * collect again. Forcing a GC either side means the delta is what the batch
 * allocated, not what happened to be collected.
 */
function measureAllocation(inputs, run) {
  if (!globalThis.gc) return Number.NaN;
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  for (const input of inputs) run(input);
  const after = process.memoryUsage().heapUsed;
  return (after - before) / inputs.length;
}

function summarize(name, samples, bytesPerCall) {
  const median = (pick) => {
    const sorted = samples.map(pick).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  return {
    name,
    usPerCall: median((s) => s.us),
    cpuUsPerCall: median((s) => s.cpuUs),
    bytesPerCall,
  };
}

function bench(name, inputs, run, rounds = 7) {
  // Warm up: first calls pay JIT compilation, which is not what we measure.
  for (const input of inputs.slice(0, Math.min(inputs.length, 30))) run(input);

  const samples = [];
  for (let round = 0; round < rounds; round++) samples.push(sampleRound(inputs, run));
  return summarize(name, samples, measureAllocation(inputs, run));
}

/**
 * Like {@link bench}, but rebuilds its inputs for every round.
 *
 * The pipeline marks each payload it processes in a WeakSet so a re-parse is
 * never transformed twice, which makes a reused input graph measure the dedupe
 * short-circuit instead of the work. Building the batch between rounds — never
 * inside the timed region — keeps each call doing real work.
 */
function benchFresh(name, build, run, rounds = 7) {
  for (const input of build()) run(input); // warm-up round

  const samples = [];
  for (let round = 0; round < rounds; round++) {
    const inputs = build(); // outside the timed region
    samples.push(sampleRound(inputs, run));
  }
  return summarize(name, samples, measureAllocation(build(), run));
}

function format(results) {
  const width = Math.max(...results.map((r) => r.name.length));
  console.log(`${'case'.padEnd(width)}  ${'wall'.padStart(10)}  ${'cpu'.padStart(10)}  ${'heap/call'.padStart(10)}`);
  for (const result of results) {
    console.log(
      `${result.name.padEnd(width)}  ${`${result.usPerCall.toFixed(2)} us`.padStart(10)}  ` +
        `${`${result.cpuUsPerCall.toFixed(2)} us`.padStart(10)}  ${formatBytes(result.bytesPerCall).padStart(10)}`
    );
  }
}

/** Human-readable byte count, including negatives (a case that frees memory). */
function formatBytes(bytes) {
  const sign = bytes < 0 ? '-' : '';
  const value = Math.abs(bytes);
  if (value >= 1024 * 1024) return `${sign}${(value / (1024 * 1024)).toFixed(1)} MiB`;
  if (value >= 1024) return `${sign}${(value / 1024).toFixed(1)} KiB`;
  return `${sign}${value.toFixed(0)} B`;
}

function compare(results, baseline) {
  let regressions = 0;
  console.log('\nAgainst the baseline (positive = slower):');
  for (const result of results) {
    const previous = baseline[result.name];
    if (previous === undefined) {
      console.log(`  ${result.name}: new case, no baseline`);
      continue;
    }
    const delta = (result.usPerCall - previous) / previous;
    const mark = delta > threshold ? 'REGRESSION' : delta < -threshold ? 'faster' : 'ok';
    if (mark === 'REGRESSION') regressions++;
    console.log(
      `  ${mark.padEnd(10)} ${result.name}: ${previous.toFixed(2)} -> ${result.usPerCall.toFixed(2)} us ` +
        `(${(delta * 100).toFixed(0)}%)`
    );
  }
  return regressions;
}

function main() {
  // Load the AI-slop lists so the badge path measures a real match, not the
  // empty-list shortcut it takes on a first run.
  globalThis.localStorage = {
    getItem: (key) =>
      key.includes('blocklist')
        ? Array.from({ length: 500 }, (_, i) => `@channel${i}`).join('\n')
        : key.includes('warnlist')
          ? '@channel7\n@channel11'
          : null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    key: () => null,
    length: 0,
  };
  loadAiSlopListFromCache();

  const oneTile = copies(makeTile(0), 400);
  const bodyWithContext = JSON.stringify({
    playbackContext: { contentPlaybackContext: { signatureTimestamp: 19999 } },
  });
  const bodyWithout = JSON.stringify({ videoId: 'abc', context: { client: {} } });
  const nonInnerTube = copies(
    { data: { client: { name: 'TVHTML5' }, flags: Array.from({ length: 40 }, (_, i) => `f${i}`) } },
    2000
  );

  const results = [
    // The wrapper runs on every JSON.parse in the page, so its per-call cost on
    // a non-InnerTube object is the tax every parse pays.
    bench('interceptor: reject non-InnerTube object', nonInnerTube, (input) => transformInnertubeResponseSync(input)),
    benchFresh(
      'pipeline: transform only, 60 tiles',
      () => copies(makeBrowsePayload(60), 120),
      (input) => transformInnertubeResponseSync(input)
    ),
    benchFresh(
      'pipeline: transform only, 120 tiles',
      () => copies(makeBrowsePayload(120), 80),
      (input) => transformInnertubeResponseSync(input)
    ),
    benchFresh(
      'pipeline: JSON.parse + transform, 60 tiles',
      () => {
        const json = JSON.stringify(makeBrowsePayload(60));
        return Array.from({ length: 120 }, () => json);
      },
      (json) => transformInnertubeResponseSync(JSON.parse(json))
    ),
    benchFresh(
      'baseline: JSON.parse only, 60 tiles',
      () => {
        const json = JSON.stringify(makeBrowsePayload(60));
        return Array.from({ length: 120 }, () => json);
      },
      (json) => JSON.parse(json)
    ),
    benchFresh(
      'stage: filterFeedItemsSync, 60 tiles',
      () =>
        copies(
          Array.from({ length: 60 }, (_, i) => makeTile(i)),
          60
        ),
      (input) => filterFeedItemsSync(input)
    ),
    benchFresh(
      'stage: applyAiSlopBadgesToItems, 60 tiles',
      () =>
        copies(
          Array.from({ length: 60 }, (_, i) => makeTile(i)),
          60
        ),
      (input) => applyAiSlopBadgesToItems(input)
    ),
    benchFresh(
      'stage: addLongPress, 60 tiles',
      () =>
        copies(
          Array.from({ length: 60 }, (_, i) => makeTile(i)),
          60
        ),
      (input) => addLongPress(input)
    ),
    benchFresh(
      'stage: upgradeFeedThumbnails, 60 tiles',
      () =>
        copies(
          Array.from({ length: 60 }, (_, i) => makeTile(i)),
          60
        ),
      (input) => upgradeFeedThumbnails(input)
    ),
    benchFresh(
      'stage: addPreviews, 60 tiles',
      () =>
        copies(
          Array.from({ length: 60 }, (_, i) => makeTile(i)),
          60
        ),
      (input) => addPreviews(input, true)
    ),
    bench('util: extractItemChannelName, 1 tile', oneTile, (input) => extractItemChannelName(input)),
    bench('util: getExistingMenuItemLists, 1 tile', oneTile, (input) => getExistingMenuItemLists(input)),
    bench('request: patchPlaybackContextBody (has context)', [bodyWithContext], (input) =>
      patchPlaybackContextBody(input)
    ),
    bench('request: patchPlaybackContextBody (fast path)', [bodyWithout], (input) => patchPlaybackContextBody(input)),
  ];

  if (jsonOutput) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    format(results);
  }

  if (writeBaseline) {
    const baseline = Object.fromEntries(results.map((r) => [r.name, Number(r.usPerCall.toFixed(3))]));
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`\nWrote ${path.relative(ROOT, BASELINE_PATH)}`);
    return;
  }

  // `--json` is for tooling: it prints one JSON document and nothing else.
  if (jsonOutput) return;

  if (fs.existsSync(BASELINE_PATH)) {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    const regressions = compare(results, baseline);
    if (regressions > 0) {
      console.error(`\n${regressions} case(s) regressed by more than ${(threshold * 100).toFixed(0)}%.`);
      process.exitCode = 1;
    }
  }
}

main();
