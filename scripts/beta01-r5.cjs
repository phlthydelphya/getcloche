#!/usr/bin/env node
'use strict';
// BETA-01 R-5 / G2 condition C-4: real browsers hold WebSockets through the Caddy front end for
// longer than 2 minutes, across quiet stretches longer than 10 s. The Caddyfile's read_body 10s
// (Go's http.Server.ReadTimeout) must not cut an upgraded WebSocket.
//
// Actors (all real installed browsers, no Playwright-bundled builds):
//   Chrome host        creates the room and admits guests          (Playwright, channel chrome)
//   Chrome guest       optional (R5_CHROME_GUEST=1): admitted, full E2EE call with media
//   Firefox guest      real Firefox via WebDriver BiDi; admitted (R5_FF_ADMIT=1) or left knocking in
//                      the lobby (R5_FF_ADMIT=0, the default): its WebSocket is open the whole time
//
// Env:
//   R5_URL           origin of the front end (default https://latch-beta.localhost)
//   R5_FF_BIDI       Firefox BiDi endpoint (default ws://127.0.0.1:9333/session); Firefox must already
//                    run with --remote-debugging-port and fake-media prefs, one fresh session per run
//   R5_HOLD_MS       hold after setup (default 150000)
//   R5_CHROME_GUEST  1 to add the Chrome guest
//   R5_FF_ADMIT      1 to admit the Firefox guest
//   R5_EXPECT        "survive" (default) or "die" (negative control: expects WebSockets to be cut)
//
// Prints timings, states and result lines only. Invite links (room secret in the fragment) and room
// ids are never printed.

const { chromium } = require('playwright');
const { FirefoxPage } = require('./lib/bidi-client.cjs');

const ORIGIN = process.env.R5_URL || 'https://latch-beta.localhost';
const BIDI = process.env.R5_FF_BIDI || 'ws://127.0.0.1:9333/session';
const HOLD_MS = Number(process.env.R5_HOLD_MS || 150000);
const CHROME_GUEST = process.env.R5_CHROME_GUEST === '1';
const FF_ADMIT = process.env.R5_FF_ADMIT === '1';
const EXPECT = process.env.R5_EXPECT || 'survive';
const SAMPLE_MS = 5000;

// Runs before any app code: records each WebSocket's lifecycle with timestamps.
// Stores no URL and no payload, only event times, close codes and counts.
const WS_HOOK = `(() => {
  if (window.__r5) return;
  const log = window.__r5 = { sockets: [] };
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...a) {
      super(...a);
      const rec = { id: log.sockets.length, openedAt: null, closedAt: null, closeCode: null, closeClean: null, msgTimes: [], error: false };
      log.sockets.push(rec);
      this.addEventListener('open', () => { rec.openedAt = Date.now(); });
      this.addEventListener('message', () => { rec.msgTimes.push(Date.now()); });
      this.addEventListener('error', () => { rec.error = true; });
      this.addEventListener('close', ev => { rec.closedAt = Date.now(); rec.closeCode = ev.code; rec.closeClean = ev.wasClean; });
    }
  };
})();`;

const SNAPSHOT = `() => {
  const s = (window.__r5 && window.__r5.sockets) || [];
  const pill = document.querySelector('[data-security="verified"]');
  const vids = [...document.querySelectorAll('video:not(.local)')];
  return {
    sockets: s.map(x => ({ id: x.id, openedAt: x.openedAt, closedAt: x.closedAt, closeCode: x.closeCode, closeClean: x.closeClean, error: x.error, msgTimes: x.msgTimes })),
    pill: pill ? pill.textContent : null,
    epoch: pill ? pill.getAttribute('data-epoch') : null,
    remoteVideos: vids.length,
    remoteTimes: vids.map(v => Math.round(v.currentTime * 10) / 10),
    remoteWidths: vids.map(v => v.videoWidth),
    text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 80),
  };
}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = t0 => `+${String(Math.round((Date.now() - t0) / 1000)).padStart(3, '0')}s`;

function maxGapMs(times, from, to) {
  const pts = [from, ...times.filter(t => t >= from && t <= to), to].sort((a, b) => a - b);
  let max = 0;
  for (let i = 1; i < pts.length; i++) max = Math.max(max, pts[i] - pts[i - 1]);
  return max;
}

(async () => {
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` (${detail})` : ''}`); };

  const chrome = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  ] });
  console.log(`browser A: Chrome ${chrome.version()} (installed, channel chrome, headless)`);
  const hostCtx = await chrome.newContext({ ignoreHTTPSErrors: true });
  await hostCtx.addInitScript(WS_HOOK);
  const host = await hostCtx.newPage();

  const ff = await FirefoxPage.open(BIDI);
  console.log(`browser B: ${await ff.eval('() => navigator.userAgent.match(/Firefox\\/[\\d.]+/)[0]')} (installed Mozilla.Firefox, headless, BiDi)`);
  await ff.preload(`() => { ${WS_HOOK} }`);

  const fail = async msg => { console.log(`R-5 ERROR: ${msg}`); await chrome.close().catch(() => {}); ff.close(); process.exit(1); };

  await host.goto(ORIGIN);
  await host.getByRole('button', { name: 'Start a meeting' }).click();
  await host.getByRole('button', { name: 'Start', exact: true }).click();
  await host.waitForFunction(() => location.pathname.length > 1, null, { timeout: 20000 });
  await host.waitForFunction(() => document.querySelector('[data-security="verified"]')?.textContent === 'End-to-end encrypted', null, { timeout: 20000 });
  await host.locator('[data-dock="more"]').click();
  await host.getByRole('button', { name: 'Share this room' }).click();
  await host.waitForFunction(() => document.querySelector('input[aria-label="Invite link"]')?.value);
  const invite = await host.locator('input[aria-label="Invite link"]').inputValue();
  check('Chrome host created a room through the front end and is verified', /^https?:\/\/[^/]+\/[^#]+#v1\./.test(invite));

  const admit = async name => {
    await host.waitForSelector(`.host-knock:has-text("${name} is waiting")`, { timeout: 20000 });
    await host.locator(`.host-knock:has-text("${name} is waiting") button:has-text("Let in")`).click();
  };

  let guest = null;
  if (CHROME_GUEST) {
    const ctx = await chrome.newContext({ ignoreHTTPSErrors: true });
    await ctx.addInitScript(WS_HOOK);
    guest = await ctx.newPage();
    await guest.goto(invite);
    await guest.getByLabel('Your name').fill('Chrome guest');
    await guest.getByRole('button', { name: 'Knock' }).click();
    await admit('Chrome guest');
  }

  // Firefox guest knocks. Knock is disabled until the name is in, so wait for it.
  await ff.goto(invite);
  await ff.waitFor(`() => !!document.querySelector('#latch-prejoin-name')`, 20000);
  await ff.fill('#latch-prejoin-name', 'Firefox guest');
  // The pill reads "Knock, knock" (UI Pass 3); its accessible name stays "Knock".
  await ff.waitFor(`() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Knock, knock'); return b && !b.disabled; }`, 10000);
  await ff.clickText('button', 'Knock, knock');
  await host.waitForSelector('.host-knock:has-text("Firefox guest is waiting")', { timeout: 20000 })
    .catch(() => fail('Firefox knock never reached the host'));
  if (FF_ADMIT) await admit('Firefox guest');

  // Everyone who should be in the call is verified on an epoch that has advanced past each admission.
  const actors = [
    { name: 'Chrome host', snap: () => host.evaluate(`(${SNAPSHOT})()`), inCall: true },
    ...(guest ? [{ name: 'Chrome guest', snap: () => guest.evaluate(`(${SNAPSHOT})()`), inCall: true }] : []),
    { name: 'Firefox guest', snap: () => ff.eval(SNAPSHOT), inCall: FF_ADMIT },
  ];
  const verified = s => s.pill === 'End-to-end encrypted' && /^\d+$/.test(s.epoch || '') && Number(s.epoch) >= actors.filter(a => a.inCall).length - 1;
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    const snaps = await Promise.all(actors.map(a => a.snap()));
    up = actors.every((a, k) => !a.inCall || verified(snaps[k]));
    if (!up) await sleep(500);
  }
  if (!up) {
    const snaps = await Promise.all(actors.map(a => a.snap().catch(() => null)));
    console.log(`diagnostic: ${actors.map((a, k) => `${a.name} pill=${snaps[k] && snaps[k].pill} ep=${snaps[k] && snaps[k].epoch} text=${JSON.stringify(snaps[k] && snaps[k].text)}`).join(' | ')}`);
  }
  check(`in-call members verified on an advanced epoch (${actors.filter(a => a.inCall).map(a => a.name).join(', ')})`, up);
  if (!up) return fail('call did not come up');

  // Media is recorded, not required: a dead call cannot hide behind an open socket.
  const mediaDeadline = Date.now() + 45000;
  let mediaOk = false;
  while (Date.now() < mediaDeadline && !mediaOk) {
    const snaps = await Promise.all(actors.map(a => a.snap()));
    mediaOk = actors.every((a, k) => !a.inCall || (snaps[k].remoteVideos >= 1 && snaps[k].remoteWidths.every(w => w > 0) && snaps[k].remoteTimes.every(t => t > 1)));
    if (!mediaOk) await sleep(1000);
  }
  console.log(`media: ${mediaOk ? 'every in-call member is decoding remote video' : 'NOT established for every in-call member within 45 s (recorded)'}`);

  const holdFrom = Date.now();
  console.log(`hold start; holding ${Math.round(HOLD_MS / 1000)} s, sampling every ${SAMPLE_MS / 1000} s`);
  let firstClose = null;
  while (Date.now() - holdFrom < HOLD_MS) {
    await sleep(SAMPLE_MS);
    const snaps = await Promise.all(actors.map(a => a.snap().catch(e => ({ error: e.message, sockets: [] }))));
    const line = actors.map((a, k) => {
      const s = snaps[k];
      if (s.error) return `${a.name} err`;
      const ws = s.sockets.map(x => (x.closedAt ? `closed(${x.closeCode})` : 'open')).join(',');
      return `${a.name} ws[${ws}]${a.inCall ? ` ep=${s.epoch}` : ''}`;
    }).join(' | ');
    console.log(`${stamp(holdFrom)} ${line}`);
    if (!firstClose && snaps.some(s => s.sockets.some(x => x.closedAt))) firstClose = Date.now() - holdFrom;
    if (EXPECT === 'die' && firstClose) break;
  }
  const holdTo = Date.now();
  const holdSec = Math.round((holdTo - holdFrom) / 1000);

  for (const a of actors) {
    const s = await a.snap();
    const live = s.sockets.filter(k => k.openedAt && k.openedAt <= holdFrom);
    const closed = live.filter(k => k.closedAt);
    const gap = Math.max(0, ...live.map(k => maxGapMs(k.msgTimes, holdFrom, holdTo)));
    if (EXPECT === 'survive') {
      check(`${a.name}: WebSocket(s) open before the hold stayed open for ${holdSec} s`, live.length >= 1 && closed.length === 0, `${live.length} socket(s), ${closed.length} closed`);
      check(`${a.name}: a stretch longer than 10 s with no page-visible message on its socket`, gap > 10000, `max ${Math.round(gap / 1000)} s`);
      if (a.inCall) check(`${a.name}: still verified (End-to-end encrypted) after the hold`, verified(s), `epoch ${s.epoch}`);
      else console.log(`${a.name}: page text at end: ${JSON.stringify(s.text)}`);
    } else {
      console.log(`${a.name}: ${closed.length}/${live.length} sockets closed during hold; close codes [${closed.map(k => k.closeCode).join(',')}]; lifetimes of every closed socket [${s.sockets.filter(k => k.closedAt && k.openedAt).map(k => `${((k.closedAt - k.openedAt) / 1000).toFixed(1)} s`).join(', ')}]`);
    }
  }
  if (EXPECT === 'die') check('negative control: at least one WebSocket was cut during the hold', firstClose !== null,
    firstClose === null ? 'none cut' : `first cut ${Math.round(firstClose / 1000)} s into the hold`);

  await chrome.close();
  ff.close();
  const failed = results.filter(r => !r.ok).length;
  console.log(`R-5 RESULT (${EXPECT}): ${results.length - failed}/${results.length} checks passed; hold ${holdSec} s`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.log(`R-5 ERROR: ${String(e.message || e).split('\n')[0]}`); process.exit(1); });
