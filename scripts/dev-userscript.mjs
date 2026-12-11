// Local dev server for testing the userscript in Violentmonkey.
// Usage: npm run dev:userscript  → then install http://localhost:8787/loader.user.js
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const { context } = createRequire(new URL('../mods/package.json', import.meta.url))('esbuild');

const PORT = Number(process.env.PORT ?? 8787);
const OUT = 'mods/dist/dev-userscript.js';

const ctx = await context({
  entryPoints: ['mods/index.ts'],
  bundle: true,
  format: 'iife',
  target: 'chrome138',
  charset: 'ascii',
  sourcemap: 'inline',
  outfile: OUT,
  logLevel: 'info',
});
await ctx.watch(); // rebuilds on every save

const loader = `// ==UserScript==
// @name         MyTube (local dev)
// @namespace    mytube-dev
// @version      0.0.${Date.now()}
// @match        https://www.youtube.com/tv*
// @run-at       document-start
// @grant        none
// @require      http://localhost:${PORT}/userscript.js
// ==/UserScript==
`;

createServer(async (req, res) => {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  if (req.url?.startsWith('/loader.user.js')) {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    return res.end(loader);
  }
  if (req.url?.startsWith('/userscript.js')) {
    const { readFile } = await import('node:fs/promises');
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    return res.end(await readFile(OUT));
  }
  res.writeHead(404, headers).end();
}).listen(PORT, '127.0.0.1', () => console.log(`Install: http://localhost:${PORT}/loader.user.js`));
