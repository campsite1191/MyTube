/**
 * Browser smoke test: loads the real youtube.com/tv in headed Chrome with a
 * TV user-agent, injects the built userscript at document-start (the same
 * timing Cobalt uses), walks the signed-out gate into guest mode with
 * remote-style keys, then verifies home-page seeds and real playback with
 * the clock end-time projection.
 *
 * Run `npm run build:js` first, then `node scripts/browser-smoke.mjs`
 * (or `npm run smoke:browser`). A Chrome/Chromium binary is required:
 * $CHROME_PATH wins, then the usual macOS/Linux install locations. This is
 * a manual/opt-in check like `bench` — it needs a display and the network,
 * so it is deliberately not part of `npm test` or CI.
 *
 * Exits non-zero when a core check fails: the bundle not mounting its clock
 * on the TV page, guest entry failing, playback never advancing, or the
 * displayed end time disagreeing with the video's own duration/position.
 * Bundle-tagged console errors and uncaught exceptions also fail the run;
 * unrelated YouTube page noise is reported but not fatal.
 * `--screenshot <path>` saves a PNG of the playing page.
 *
 * On-device debugging TODO (not yet wired up): qa builds accept DevTools
 * origins (patch 06), so forwarding the TV's debugging socket and driving
 * the Cobalt page over CDP (`adb forward` + Runtime.evaluate) should allow
 * live diagnosis on the real runtime. The port listener was unvalidated on
 * gold r79 (release builds get no --remote-allow-origins); verify against a
 * qa build first. Desktop Chrome leanback differs enough (MSE vs SbPlayer,
 * empty quality lists) that Cobalt-only behaviours cannot be reproduced
 * here — see RUNBOOK.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const BUNDLE_PATH = path.join(ROOT, 'mods', 'dist', 'userscript.js');
const TV_UA =
  'Mozilla/5.0 (Linux; Android 14; SmartTV; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.0 Safari/537.36 Cobalt/26.10';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const screenshotIndex = process.argv.indexOf('--screenshot');
const screenshotPath = screenshotIndex >= 0 ? process.argv[screenshotIndex + 1] : null;
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytube-smoke-'));

const failures = [];
const notes = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
  return ok;
};

let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    headless: false,
    userDataDir: profileDir,
    defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
    args: ['--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage();
  try {
    await page.setUserAgent({ userAgent: TV_UA, platform: 'Linux armv8l' });
  } catch {
    await page.setUserAgent(TV_UA);
  }

  const bundleErrors = [];
  const allErrors = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    allErrors.push(text);
    if (text.includes('[MyTube]') || text.includes('[Bootstrap]')) bundleErrors.push(text);
  });
  page.on('pageerror', (error) => bundleErrors.push(String(error).slice(0, 300)));
  const responses = [];
  page.on('response', (response) => {
    const url = response.url();
    if (
      url.includes('sponsor.ajay.app') ||
      url.includes('cdn.jsdelivr.net') ||
      url.includes('returnyoutubedislikeapi')
    ) {
      responses.push({ url: url.slice(0, 100), status: response.status() });
    }
  });

  try {
    await page.coverage.startJSCoverage({ resetOnNavigation: false, reportAnonymousScripts: true });
  } catch {}
  await page.evaluateOnNewDocument(fs.readFileSync(BUNDLE_PATH, 'utf8'));
  await page.goto('https://www.youtube.com/tv', { waitUntil: 'domcontentloaded', timeout: 60_000 });

  let clockMounted = false;
  try {
    await page.waitForFunction(() => !!document.getElementById('custom-clock'), { timeout: 30_000 });
    clockMounted = true;
  } catch {}
  check('clock mounts on youtube.com/tv', clockMounted);
  if (!clockMounted) throw new Error('bundle did not mount; aborting remaining checks');

  // Preset the watch route BEFORE guest entry: entering guest mode then
  // routes straight into the initialized watch player. Navigating to a
  // watch URL after guest entry instead bounces back to the account gate
  // on desktop Chrome and the player never sources media.
  await page.evaluate(() => {
    location.hash = '#/watch?v=dQw4w9WgXcQ';
  });

  // Remote-style guest entry as a small state machine: classify the gate
  // surface from page text each iteration and act accordingly — Enter
  // advances the welcome carousel, and once "Watch as guest" is visible
  // (account picker or Get-started list) 3x ArrowDown + Enter activates it
  // (initial focus is the first row in both layouts). Done when routed
  // onward to the preset watch URL or the signed-out home header appears.
  let guestHome = false;
  let actedOnGuest = false;
  for (let i = 0; i < 45 && !guestHome; i++) {
    const state = await page.evaluate(() => {
      // biome-ignore lint/performance/useDomNodeTextContent: gate classification needs rendered (shadow-including) text; textContent misses shadow-DOM button labels.
      const text = document.body?.innerText || '';
      return {
        href: location.href,
        guestVisible: text.includes('Watch as guest'),
        onward:
          location.hash.includes('/watch') ||
          (text.includes('Sign in') && !text.includes('Watch as guest') && !text.includes('Add account')),
      };
    });
    // The preset watch hash alone is not "onward" (the gate strips it);
    // only trust it after the guest row has actually been activated.
    if (actedOnGuest && state?.onward) {
      guestHome = true;
      break;
    }
    if (state?.guestVisible) {
      for (let d = 0; d < 3; d++) {
        await page.keyboard.press('ArrowDown');
        await sleep(700);
      }
      await page.keyboard.press('Enter');
      actedOnGuest = true;
    } else {
      await page.keyboard.press('Enter');
    }
    await sleep(2000);
  }
  check('guest mode entered (routed onward)', guestHome, guestHome ? '' : 'gate may need manual dismissal');

  const home = await page.evaluate(() => {
    const readData = (key) => {
      try {
        const parsed = JSON.parse(localStorage.getItem(key) || 'null');
        return (typeof parsed?.data === 'string' ? JSON.parse(parsed.data) : parsed?.data) ?? null;
      } catch {
        return 'err';
      }
    };
    let previewsSound = false;
    try {
      for (const value of Object.values(window._yttv || {})) {
        if (value instanceof Map && value.get('ENABLE_PREVIEWS_WITH_SOUND') === true) previewsSound = true;
      }
    } catch {}
    return {
      previewsSound,
      qualitySeed: readData('yt-player-quality'),
      drcSeed: readData('yt-player-drc-pref'),
      title: document.title,
      href: location.href,
    };
  });
  console.log(`info home: ${JSON.stringify(home)}`);
  notes.push(
    `previews-with-sound=${home.previewsSound} qualitySeed=${JSON.stringify(home.qualitySeed)} drcSeed=${JSON.stringify(home.drcSeed)}`
  );

  let playing = null;
  let prevTime = -1;
  for (let i = 0; i < 25; i++) {
    await sleep(1000);
    playing = await page.evaluate(() => {
      const v = document.querySelector('video');
      if (!v) return null;
      if (v.paused) {
        v.muted = true;
        v.play().catch(() => {});
      }
      return { readyState: v.readyState, paused: v.paused, duration: v.duration, currentTime: v.currentTime };
    });
    if (
      playing &&
      Number.isFinite(playing.currentTime) &&
      prevTime >= 0 &&
      playing.currentTime > prevTime &&
      playing.readyState >= 3
    )
      break;
    if (playing) prevTime = playing.currentTime;
  }
  const advanced = check(
    'playback advancing',
    !!playing && Number.isFinite(playing.currentTime) && playing.currentTime > 0.5,
    playing ? JSON.stringify(playing) : 'no video element'
  );

  if (advanced) {
    const clock = await page.evaluate(() => {
      const v = document.querySelector('video');
      const end = document.querySelector('.tt-clock-end');
      const fmt = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const expected =
        v && Number.isFinite(v.duration) && !v.ended
          ? `\u2192 ${fmt(new Date(Date.now() + Math.max(0, v.duration - v.currentTime) * 1000))}`
          : '';
      return { text: end?.textContent ?? null, display: end?.style.display ?? null, expected };
    });
    check(
      'clock end time matches video',
      clock.text === clock.expected && clock.display === 'block',
      `displayed=${JSON.stringify(clock.text)} expected=${JSON.stringify(clock.expected)}`
    );
  }

  // Byte-level JS coverage of the injected bundle (anonymous script: pick
  // the largest entry). Diagnostic for scenario breadth — the 100%
  // line/branch gate stays with the unit suite (see browser-harness.mjs).
  try {
    const entries = await page.coverage.stopJSCoverage();
    // Identify our bundle by exact text match (it is injected anonymously,
    // and YouTube's own multi-MB scripts would otherwise win a size race).
    const bundleText = fs.readFileSync(BUNDLE_PATH, 'utf8');
    let best = null;
    for (const entry of entries) {
      // puppeteer-core v26 coverage entries carry covered ranges only:
      // [{start, end}] byte offsets into the script text.
      let total = entry.text?.length ?? 0;
      const intervals = [];
      for (const range of entry.ranges ?? []) {
        total = Math.max(total, range.end);
        intervals.push([range.start, range.end]);
      }
      const isBundle = entry.text === bundleText;
      if (!best || (isBundle && !best.isBundle) || (isBundle === best.isBundle && total > best.total)) {
        best = { total, intervals, isBundle };
      }
    }
    if (best && best.total > 0) {
      best.intervals.sort((a, b) => a[0] - b[0]);
      let covered = 0;
      let cursor = -1;
      for (const [start, end] of best.intervals) {
        if (start >= cursor) {
          covered += end - start;
          cursor = end;
        } else if (end > cursor) {
          covered += end - cursor;
          cursor = end;
        }
      }
      console.log(
        `info browser coverage (bundle): ${((covered / best.total) * 100).toFixed(1)}% (${covered}/${best.total} bytes)`
      );
    }
  } catch {}

  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath });
    console.log(`info screenshot saved to ${screenshotPath}`);
  }

  check('no bundle console/page errors', bundleErrors.length === 0, bundleErrors.slice(0, 3).join(' | '));
  if (allErrors.length > bundleErrors.length) {
    notes.push(`${allErrors.length - bundleErrors.length} unrelated page console error(s) ignored`);
  }
  console.log(`info responses: ${JSON.stringify(responses.slice(0, 8))}`);
} catch (error) {
  console.error(`smoke aborted: ${error?.message || error}`);
  failures.push('aborted');
} finally {
  if (browser) await browser.close().catch(() => {});
  fs.rmSync(profileDir, { recursive: true, force: true });
}

for (const note of notes) console.log(`note ${note}`);
if (failures.length) {
  console.error(`FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('smoke ok');
