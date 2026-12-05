#!/usr/bin/env node
// Slice 8 Finding 6 probe runner: serves burst/ on Vite (React development build), opens one
// tab in Chrome with the CPU slowed, lets 45-60 people in, and prints the highest nested
// update count React reached (the limit is 50) and any error with its component stack.
// Usage: node scripts/slice8/burst/run.cjs [people=60] [cpu=6] [extra query, e.g. join=80&talk=600]
'use strict';
const path = require('node:path');
const { chromium } = require('playwright');

(async () => {
  const [people = '60', cpu = '6', extra = ''] = process.argv.slice(2);
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: path.join(__dirname, 'vite.config.mjs'), logLevel: 'error', server: { port: 0 } });
  await server.listen();
  const url = `${server.resolvedUrls.local[0]}?people=${people}${extra ? `&${extra}` : ''}`;
  const browser = await chromium.launch({ channel: process.env.POOL_CHANNEL || 'chrome', headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'] });
  let code = 0;
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const logged = [];
    page.on('console', msg => { if (msg.type() === 'error' || msg.type() === 'warning') logged.push(`${msg.type()}: ${msg.text()}`); });
    page.on('pageerror', err => logged.push(`pageerror: ${err.stack || err.message}`));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(cpu) });
    await page.goto(url);
    const started = Date.now();
    let s;
    for (;;) {
      await page.waitForTimeout(1000);
      s = await page.evaluate(() => { const b = globalThis.__burst; return b && { ...b, nested: b.nested(), errors: b.errors }; });
      if (!s || s.done || s.errors.length || Date.now() - started > 240000) break;
    }
    const tiles = await page.locator('video').count();
    console.log(JSON.stringify({ people: Number(people), cpu: Number(cpu), extra, nestedMax: s?.nested, publishes: s?.publishes,
      pageMaps: s?.pageMaps, asks: s?.asks, joins: s?.joins, commits: s?.commits, videos: tiles, done: s?.done, seconds: (Date.now() - started) / 1000 }));
    for (const e of s?.errors ?? []) console.log(`ERROR ${e}`);
    const chain = await page.evaluate(() => globalThis.__latchChain ?? []).catch(() => []);
    for (const line of chain.slice(-40)) console.log(`CHAIN ${line}`);
    const depth = logged.filter(line => /Maximum update depth/.test(line));
    for (const line of depth.slice(0, 3)) console.log(`CONSOLE ${line}`);
    if ((s?.errors?.length ?? 0) > 0 || depth.length > 0) code = 1;
  } finally {
    await browser.close();
    await server.close();
  }
  process.exit(code);
})().catch(err => { console.error(err); process.exit(2); });
