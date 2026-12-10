/**
 * Browser harness tests: playback-coupled features against a local fixture
 * page in real Chromium (via puppeteer-core and the system Chrome), with a
 * recorded blob video and stubbed addon fetches. Complements the unit suite
 * (which owns edge-case coverage with fakes) by proving the same behaviours
 * with real DOM/media elements — element replacement, real media events,
 * real timers, real fetch/JSON plumbing. Each scenario group runs on a
 * fresh page (blob URLs are per-document) so decoders and session state
 * cannot leak across groups, and one crashing scenario does not abort the
 * rest.
 *
 * Run `npm run build:js` first, then `node scripts/browser-harness.mjs`
 * (or `npm run smoke:harness`). Headed by default (`--headless` opts into
 * headless; note headless Chrome's renderer dies on the recovery
 * scenario's synthetic media-error dispatch, so headed is the reliable
 * mode). Manual/opt-in like `bench` and `smoke:browser` — not a CI gate
 * (it records a few seconds of canvas video in real time, stall watchdog
 * included, so expect ~1 minute).
 *
 * Scenarios: clock replacement/removal projection, rewind-on-pause on a
 * replaced element, SponsorBlock auto-skip on a replaced element, playback
 * recovery (error -> quality drop, stall -> seek nudge), thumbnail error
 * fallback chain, and the interceptor's playback-context body patch
 * (string body and Request body). Exits non-zero on any failure.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const BUNDLE_PATH = path.join(ROOT, 'mods', 'dist', 'userscript.js');

if (!fs.existsSync(BUNDLE_PATH)) {
  console.error(`Missing built userscript at ${BUNDLE_PATH}; run \`npm run build:js\` first.`);
  process.exit(2);
}
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const executablePath = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
  console.error('No Chrome/Chromium found. Set CHROME_PATH to a Chrome binary.');
  process.exit(2);
}

const HARNESS_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>MyTube browser harness</title>
<script>
  window.__fetchLog = [];
  window.__fetchBodies = [];
  window.__sbVideoId = 'AAA';
  const __realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
    window.__fetchLog.push(url);
    let recordedBody = init && typeof init.body === 'string' ? init.body : '';
    if (!recordedBody && typeof Request !== 'undefined' && input instanceof Request) {
      try { recordedBody = await input.clone().text(); } catch (e) {}
    }
    window.__fetchBodies.push({ url: url, body: recordedBody });
    if (url.includes('sponsor.ajay.app/api/skipSegments')) {
      const payload = [{ videoID: window.__sbVideoId, segments: [{ UUID: 'seg-1', category: 'sponsor', actionType: 'skip', segment: [2, 3] }] }];
      return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('sponsor.ajay.app')) {
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('cdn.jsdelivr.net') || url.includes('raw.githubusercontent.com')) {
      return new Response('@blockedchan\\n', { headers: { 'content-type': 'text/plain' } });
    }
    if (url.includes('returnyoutubedislikeapi.com')) {
      return new Response(JSON.stringify({ id: window.__sbVideoId, likes: 100, dislikes: 42, rating: 4.5, viewCount: 1000 }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return __realFetch(input, init);
  };
</script>
</head>
<body>
<div id="fake-player" class="html5-video-player"></div>
<div id="stage"></div>
<script src="/userscript.js"></script>
</body>
</html>
`;

const server = http.createServer((req, res) => {
  if (req.url === '/userscript.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(fs.readFileSync(BUNDLE_PATH));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(HARNESS_HTML);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const harnessUrl = `http://127.0.0.1:${server.address().port}/harness.html`;

const results = [];
// V8 coverage accumulated across scenario pages, keyed by script URL:
// merged [start, end) intervals of ranges with count > 0, plus the largest
// end offset seen (the script's effective length). Byte-level only — the
// gold bundle is minified without a source map, so this measures breadth,
// not per-line coverage (the 100% line/branch gate stays with the unit
// suite; browser coverage is a diagnostic for scenario breadth).
const coverageIntervals = new Map();
const coverageTotals = new Map();
const addCoverage = (entries) => {
  for (const entry of entries) {
    const intervals = coverageIntervals.get(entry.url) ?? [];
    let total = coverageTotals.get(entry.url) ?? entry.text?.length ?? 0;
    // puppeteer-core v26 coverage entries carry covered ranges only:
    // [{start, end}] byte offsets into the script text.
    for (const range of entry.ranges ?? []) {
      total = Math.max(total, range.end);
      intervals.push([range.start, range.end]);
    }
    coverageIntervals.set(entry.url, intervals);
    coverageTotals.set(entry.url, total);
  }
};
const collectCoverage = async (page) => {
  try {
    addCoverage(await page.coverage.stopJSCoverage());
  } catch {}
};
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  results.push(ok);
};
const scenario = async (name, fn) => {
  try {
    await fn();
  } catch (error) {
    check(`${name} scenario`, false, String(error?.message || error).slice(0, 200));
  }
};

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytube-harness-'));
let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    headless: process.argv.includes('--headless'),
    userDataDir: profileDir,
    defaultViewport: { width: 1280, height: 800 },
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      // Software GL: keeps headless canvas/blob pages from poisoning the
      // shared GPU process for later scenario pages.
      '--disable-gpu',
    ],
  });

  const newHarnessPage = async () => {
    const page = await browser.newPage();
    const bundleErrors = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (msg.type() === 'error' && (text.includes('[MyTube]') || text.includes('[Bootstrap]')))
        bundleErrors.push(text);
    });
    page.on('pageerror', (error) => bundleErrors.push(String(error).slice(0, 300)));
    page.on('crash', () => bundleErrors.push('page crashed'));
    try {
      await page.coverage.startJSCoverage({ resetOnNavigation: false, reportAnonymousScripts: true });
    } catch {}
    await page.goto(harnessUrl, { waitUntil: 'load', timeout: 30_000 });
    await page.waitForFunction(() => !!document.getElementById('custom-clock'), { timeout: 15_000 });
    await page.evaluate(() => {
      window.__sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      window.__seekPaused = async (v, t) => {
        v.currentTime = t;
        await new Promise((res) => {
          v.onseeked = res;
          setTimeout(res, 1500);
        });
        await window.__sleep(300);
      };
      window.__makeVideo = async (src) => {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.src = src;
        document.getElementById('stage').appendChild(v);
        await new Promise((res) => {
          v.onloadedmetadata = res;
          setTimeout(res, 3000);
        });
        if (!Number.isFinite(v.duration)) {
          v.currentTime = 1e7;
          await new Promise((res) => {
            v.onseeked = res;
            setTimeout(res, 2000);
          });
          v.currentTime = 0;
          await new Promise((res) => {
            v.onseeked = res;
            setTimeout(res, 2000);
          });
        }
        return v;
      };
      window.__recordBlob = async (seconds) => {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 180;
        const ctx = canvas.getContext('2d');
        let x = 0;
        let raf = 0;
        const draw = () => {
          ctx.fillStyle = '#224';
          ctx.fillRect(0, 0, 320, 180);
          ctx.fillStyle = '#fc0';
          ctx.fillRect(x % 280, 60, 40, 60);
          x += 3;
          raf = requestAnimationFrame(draw);
        };
        draw();
        const rec = new MediaRecorder(canvas.captureStream(30));
        const chunks = [];
        rec.ondataavailable = (e) => {
          if (e.data.size) chunks.push(e.data);
        };
        const stopped = new Promise((r) => {
          rec.onstop = r;
        });
        rec.start(200);
        await new Promise((r) => setTimeout(r, seconds * 1000));
        rec.stop();
        await stopped;
        cancelAnimationFrame(raf);
        return URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
      };
    });
    return { page, bundleErrors };
  };

  // --- Clock replacement/removal + rewind on the replaced element ---
  await scenario('clock+rewind', async () => {
    const { page, bundleErrors } = await newHarnessPage();
    const clock = await page.evaluate(async () => {
      const src = await window.__recordBlob(4);
      const endEl = document.querySelector('.tt-clock-end');
      const fmt = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const expected = (v) =>
        v && Number.isFinite(v.duration) && !v.ended
          ? `\u2192 ${fmt(new Date(Date.now() + Math.max(0, v.duration - v.currentTime) * 1000))}`
          : '';
      const a = await window.__makeVideo(src);
      location.hash = '#/watch?v=AAA';
      await window.__sleep(600);
      const shown = { text: endEl?.textContent ?? null, display: endEl?.style.display ?? null, expected: expected(a) };
      a.remove();
      await window.__sleep(1300);
      const afterRemove = { text: endEl?.textContent ?? null, display: endEl?.style.display ?? null };
      const b = await window.__makeVideo(src);
      window.__clockB = b;
      await window.__sleep(1300);
      const reshown = {
        text: endEl?.textContent ?? null,
        display: endEl?.style.display ?? null,
        expected: expected(b),
      };
      return { shown, afterRemove, reshown };
    });
    check(
      'clock projects on first element',
      clock.shown.text === clock.shown.expected && clock.shown.display === 'block',
      JSON.stringify(clock.shown)
    );
    check(
      'clock hides after element removal',
      clock.afterRemove.text === '' && clock.afterRemove.display === 'none',
      JSON.stringify(clock.afterRemove)
    );
    check(
      'clock re-projects on reinserted element',
      clock.reshown.text === clock.reshown.expected && clock.reshown.display === 'block',
      JSON.stringify(clock.reshown)
    );

    const rewind = await page.evaluate(async () => {
      const v = window.__clockB;
      // Play first so the real pause() actually fires a pause event (a
      // pause() on an already-paused element is a no-op in Chromium).
      await v.play().catch(() => {});
      await window.__sleep(300);
      await window.__seekPaused(v, 2.5);
      v.pause();
      await window.__sleep(250);
      const resumePos = v.currentTime;
      const realNow = Date.now;
      const t0 = realNow();
      Date.now = () => t0 + 31000;
      try {
        await v.play().catch(() => {});
        await window.__sleep(600);
      } finally {
        Date.now = realNow;
      }
      return { resumePos, after: v.currentTime };
    });
    check('rewind applies on replaced element', rewind.after < rewind.resumePos - 2, JSON.stringify(rewind));
    check('no bundle errors (clock page)', bundleErrors.length === 0, bundleErrors.slice(0, 2).join(' | '));
    await collectCoverage(page);
    await page.close();
  });

  // --- SponsorBlock auto-skip on a replaced element (fresh session) ---
  await scenario('sponsorblock', async () => {
    const { page, bundleErrors } = await newHarnessPage();
    const sponsor = await page.evaluate(async () => {
      const src = await window.__recordBlob(4);
      window.__sbVideoId = 'BBB';
      const b2 = await window.__makeVideo(src);
      location.hash = '#/watch?v=BBB';
      await window.__sleep(800);
      await window.__seekPaused(b2, 1.0);
      const at1 = b2.currentTime;
      b2.remove();
      const b3 = await window.__makeVideo(src);
      await window.__sleep(300);
      await window.__seekPaused(b3, 2.5);
      return { at1, afterReplacementSeek: b3.currentTime };
    });
    check(
      'sponsorblock binds initial element (no skip at 1.0s)',
      Math.abs(sponsor.at1 - 1) < 0.3,
      JSON.stringify(sponsor)
    );
    check('sponsorblock skips on replaced element', sponsor.afterReplacementSeek >= 2.95, JSON.stringify(sponsor));
    check('no bundle errors (sponsorblock page)', bundleErrors.length === 0, bundleErrors.slice(0, 2).join(' | '));
    await collectCoverage(page);
    await page.close();
  });

  // --- Playback recovery: error -> one-tier drop, stall -> seek nudge ---
  await scenario('recovery', async () => {
    const { page, bundleErrors } = await newHarnessPage();
    const recovery = await page.evaluate(async () => {
      const p = document.getElementById('fake-player');
      window.__recRanges = [];
      p.getPlayerStateObject = () => ({ isPlaying: true });
      p.getVideoData = () => ({ video_id: 'REC1' });
      p.getPlaybackQuality = () => 'hd1080';
      p.getAvailableQualityData = () => [
        { quality: 'hd1080', qualityLabel: '1080p' },
        { quality: 'hd720', qualityLabel: '720p' },
        { quality: 'large', qualityLabel: '480p' },
      ];
      p.setPlaybackQualityRange = (a, b) => {
        window.__recRanges.push([a, b]);
      };
      const v = document.createElement('video');
      v.muted = true;
      document.getElementById('stage').appendChild(v);
      window.__recTime = 80;
      Object.defineProperty(v, 'currentTime', {
        configurable: true,
        get: () => window.__recTime,
        set: (x) => {
          window.__recTime = x;
        },
      });
      Object.defineProperty(v, 'duration', { configurable: true, get: () => 600 });
      Object.defineProperty(v, 'paused', { configurable: true, get: () => false });
      location.hash = '#/watch?v=REC1';
      await window.__sleep(600);
      v.dispatchEvent(new Event('error'));
      await window.__sleep(300);
      const ranges = [...window.__recRanges];
      v.dispatchEvent(new Event('waiting'));
      await window.__sleep(20500);
      return { ranges, afterStallTime: window.__recTime };
    });
    check(
      'recovery drops one quality tier on error',
      JSON.stringify(recovery.ranges) === JSON.stringify([['hd720', 'hd720']]),
      JSON.stringify(recovery.ranges)
    );
    check(
      'recovery nudges seek after stall watchdog',
      recovery.afterStallTime === 80.5,
      `t=${recovery.afterStallTime}`
    );
    check('no bundle errors (recovery page)', bundleErrors.length === 0, bundleErrors.slice(0, 2).join(' | '));
    await collectCoverage(page);
    await page.close();
  });

  // --- Thumbnail error fallback chain + interceptor body patch ---
  await scenario('thumbs+interceptor', async () => {
    const { page, bundleErrors } = await newHarnessPage();
    const thumbs = await page.evaluate(async () => {
      const waitForSrc = async (img, needle, ms) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          if (img.src.includes(needle)) return true;
          await new Promise((r) => setTimeout(r, 200));
        }
        return img.src.includes(needle);
      };
      const a = document.createElement('img');
      a.src = 'https://localhost:1/vi/INVALIDID123/hq720.jpg';
      document.body.appendChild(a);
      const hqToDefault = await waitForSrc(a, '/hqdefault.jpg', 8000);
      const b = document.createElement('img');
      b.src = 'https://dearrow-thumb.ajay.app/api/dearrow-thumb?videoID=INVALIDID123';
      document.body.appendChild(b);
      const dearrowToHq = await waitForSrc(b, '/hq720.jpg', 10000);
      return { hqToDefault, dearrowToHq, aSrc: a.src, bSrc: b.src };
    });
    check('thumbnail hq720 error falls back to hqdefault', thumbs.hqToDefault === true, thumbs.aSrc);
    check('thumbnail dearrow error falls back to hq720', thumbs.dearrowToHq === true, thumbs.bSrc);

    const interceptor = await page.evaluate(async () => {
      const mkBody = () => JSON.stringify({ playbackContext: { contentPlaybackContext: { referrer: 'x' } }, other: 1 });
      const patched = (rec) => {
        try {
          return rec
            ? JSON.parse(rec.body).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd === true
            : false;
        } catch {
          return false;
        }
      };
      window.__fetchBodies.length = 0;
      try {
        await fetch('https://www.youtube.com/youtubei/v1/player?key=fake', { method: 'POST', body: mkBody() });
      } catch {}
      const stringRec = window.__fetchBodies.find((b) => b.url.includes('/youtubei/v1/player'));
      window.__fetchBodies.length = 0;
      try {
        await fetch(
          new Request('https://www.youtube.com/youtubei/v1/player?key=fake', { method: 'POST', body: mkBody() })
        );
      } catch {}
      const requestRec = window.__fetchBodies.find((b) => b.url.includes('/youtubei/v1/player'));
      return { stringBody: patched(stringRec), requestBody: patched(requestRec) };
    });
    check(
      'interceptor patches string-body playback context',
      interceptor.stringBody === true,
      JSON.stringify(interceptor)
    );
    check(
      'interceptor patches Request-body playback context',
      interceptor.requestBody === true,
      JSON.stringify(interceptor)
    );
    check(
      'no bundle errors (thumbs/interceptor page)',
      bundleErrors.length === 0,
      bundleErrors.slice(0, 2).join(' | ')
    );
    await collectCoverage(page);
    await page.close();
  });
} catch (error) {
  console.error(`harness aborted: ${error?.message || error}`);
  results.push(false);
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
}

const bundleCoveredUrl = [...coverageIntervals.keys()].find((u) => u.endsWith('/userscript.js'));
if (bundleCoveredUrl) {
  const intervals = [...(coverageIntervals.get(bundleCoveredUrl) ?? [])].sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let cursor = -1;
  for (const [start, end] of intervals) {
    if (start >= cursor) {
      covered += end - start;
      cursor = end;
    } else if (end > cursor) {
      covered += end - cursor;
      cursor = end;
    }
  }
  const total = coverageTotals.get(bundleCoveredUrl) ?? 0;
  const pct = total > 0 ? ((covered / total) * 100).toFixed(1) : '0.0';
  console.log(`info browser coverage (userscript.js): ${pct}% (${covered}/${total} bytes)`);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} harness checks passed`);
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
