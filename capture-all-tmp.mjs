import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const FIX = '/Users/ankitgoyal/Downloads/MyTube/tests/fixtures';
const TV_UA =
  'Mozilla/5.0 (Linux; Android 14; SmartTV; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.0 Safari/537.36 Cobalt/26.10';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exe = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytube-fixall-'));

const state = { overlays: false, search: false, browse: false, channel: false };
function collectLockups(data, cap = 14) {
  const lockups = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || lockups.length >= cap) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.lockupViewModel) lockups.push(node.lockupViewModel);
    Object.values(node).forEach(walk);
  };
  walk(data);
  return lockups;
}

const browser = await puppeteer.launch({
  executablePath: exe,
  headless: false,
  userDataDir: profileDir,
  defaultViewport: { width: 1920, height: 1080 },
  args: ['--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const page = await browser.newPage();
  try {
    await page.setUserAgent({ userAgent: TV_UA, platform: 'Linux armv8l' });
  } catch {
    await page.setUserAgent(TV_UA);
  }
  page.on('response', async (response) => {
    const url = response.url();
    if (!url.includes('/youtubei/v1/')) return;
    try {
      const text = await response.text();
      const saveLockups = (kind, need) => {
        if (state[kind] || !text.includes('lockupViewModel') || !text.includes(need)) return;
        const lockups = collectLockups(JSON.parse(text));
        const fantasy = lockups.filter((l) => JSON.stringify(l).includes('AiDreamMaker') || JSON.stringify(l).includes('UC1DbwWLN227jLinflItAusg'));
        if (!fantasy.length) return;
        const final = [...fantasy, ...lockups.filter((l) => !fantasy.includes(l))].slice(0, 14);
        const file = kind === 'channel' ? 'tv-channel-lockups.json' : 'tv-search-lockups.json';
        fs.writeFileSync(path.join(FIX, file), JSON.stringify(final, null, 1));
        state[kind] = true;
        console.log('SAVED', file, final.length, 'fantasy:', fantasy.length);
      };
      saveLockups('search', 'AiDreamMaker');
      saveLockups('channel', 'AiDreamMaker');

      if (!state.browse && text.includes('lockupViewModel') && url.includes('/browse')) {
        const lockups = collectLockups(JSON.parse(text));
        if (lockups.length >= 3) {
          fs.writeFileSync(path.join(FIX, 'tv-browse-lockups.json'), JSON.stringify(lockups, null, 1));
          state.browse = true;
          console.log('SAVED tv-browse-lockups.json', lockups.length);
        }
      }
      if (!state.overlays && text.includes('timelyActionRenderers')) {
        const data = JSON.parse(text);
        let overlay = null;
        const walk = (node) => {
          if (overlay || !node || typeof node !== 'object') return;
          if (Array.isArray(node)) return node.forEach(walk);
          if (node.playerOverlayRenderer) overlay = node.playerOverlayRenderer;
          Object.values(node).forEach(walk);
        };
        walk(data);
        if (overlay) {
          fs.writeFileSync(path.join(FIX, 'tv-player-overlay.json'), JSON.stringify(overlay, null, 1));
          state.overlays = true;
          console.log('SAVED tv-player-overlay.json timely:', (overlay.timelyActionRenderers || []).length);
        }
      }
    } catch {}
  });

  await page.goto('https://www.youtube.com/tv', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(4000);
  await page.evaluate(() => {
    location.hash = '#/watch?v=_c2e1NcI3Sc';
  });
  let entered = false;
  let acted = false;
  for (let i = 0; i < 45 && !entered; i++) {
    const st = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      return {
        guestVisible: text.includes('Watch as guest'),
        onward:
          location.hash.includes('/watch') ||
          (text.includes('Sign in') && !text.includes('Watch as guest') && !text.includes('Add account')),
      };
    });
    if (acted && st.onward) {
      entered = true;
      break;
    }
    if (st.guestVisible) {
      for (let d = 0; d < 3; d++) {
        await page.keyboard.press('ArrowDown');
        await sleep(700);
      }
      await page.keyboard.press('Enter');
      acted = true;
      await sleep(2500);
      continue;
    }
    await page.keyboard.press('Enter');
    await sleep(1800);
  }
  console.log('entered:', entered, JSON.stringify(state));
  await sleep(9000);

  // DOM capture with chrome forced visible repeatedly until container found.
  let domInfo = null;
  for (let attempt = 0; attempt < 12 && !domInfo?.containerKids; attempt++) {
    await page.keyboard.press('ArrowDown');
    await sleep(700);
    await page.keyboard.press('ArrowUp');
    await sleep(700);
    domInfo = await page.evaluate(() => {
      const describe = (el) => ({
        tag: el.tagName,
        idomkey: el.getAttribute('idomkey'),
        aria: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
        cls: (el.getAttribute('class') ?? '').slice(0, 80),
        display: getComputedStyle(el).display,
        rect: (() => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
        text: (el.textContent ?? '').trim().slice(0, 30),
        html: (el.innerHTML ?? '').slice(0, 160),
      });
      const container = document.querySelector('[idomkey="transport-controls"]');
      const kids = container ? Array.from(container.children).map(describe) : null;
      const skipEl = document.querySelector('[idomkey="skipNext"]');
      const chain = [];
      let cur = skipEl;
      for (let i = 0; i < 6 && cur; i++) {
        chain.push(describe(cur));
        cur = cur.parentElement;
      }
      const nextLabelled = Array.from(document.querySelectorAll('[aria-label]'))
        .filter((el) => /next|previous/i.test(el.getAttribute('aria-label') ?? ''))
        .map(describe);
      return { containerKids: kids, skipChain: chain, nextLabelled };
    });
    if (domInfo?.containerKids) break;
  }
  console.log('DOM kids:', domInfo?.containerKids?.length, 'nextLabelled:', domInfo?.nextLabelled?.length);
  fs.writeFileSync(path.join(FIX, 'tv-transport-dom.json'), JSON.stringify(domInfo, null, 1));

  // Back to home, then search via hash route from home.
  await page.keyboard.press('Escape');
  await sleep(1500);
  await page.evaluate(() => {
    location.hash = '#/';
  });
  await sleep(4000);
  await page.evaluate(() => {
    location.hash = '#/search?query=Snowstorm+Outside+Hot+Spring+Inside+fantasyAi';
  });
  await sleep(10000);
  console.log('after search nav:', JSON.stringify(state));

  // Channel page attempt.
  if (!state.channel) {
    await page.evaluate(() => {
      location.hash = '#/@AiDreamMaker';
    });
    await sleep(9000);
    console.log('after channel nav:', JSON.stringify(state));
  }
  await page.screenshot({ path: '/private/var/folders/4b/wjwvfn8n1ss_mz8sxrtpc9dm0000gn/T/opencode/cdp-test/fixture-all-shot.png' });
} finally {
  await browser.close();
}
console.log('ALL DONE', JSON.stringify(state));
