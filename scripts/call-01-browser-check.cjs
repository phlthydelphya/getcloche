// CALL-01 real-browser check: the room behaviours the smoke doesn't reach. Runs against a
// stack that is already up (it stops and restarts meet-signal for the lost-line card).
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { networkInterfaces } = require('node:os');
const { advertiseIpProblem } = require('./advertise-ip.cjs');

const url = process.env.LATCH_TEST_URL || 'http://localhost:18089';
const signal = process.env.LATCH_SIGNAL_CONTAINER || 'latch-meet-signal-1';
const FAKE_MEDIA = ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const FRESH_FRAMES = 15;

(async () => {
  const env = (() => { try { return readFileSync(`${__dirname}/../.env`, 'utf8'); } catch { return ''; } })();
  const problem = advertiseIpProblem(env, networkInterfaces());
  if (problem) throw new Error(problem);

  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...FAKE_MEDIA, '--use-fake-ui-for-media-stream'] });
  // No fake UI here, so an ungranted camera is refused rather than auto-accepted.
  const blocked = await chromium.launch({ channel: 'chrome', headless: true, args: FAKE_MEDIA });
  let signalStopped = false;

  const open = async (name, options = {}, via = browser) => {
    const context = await via.newContext({ permissions: ['camera', 'microphone'], ...options });
    await context.addInitScript(() => {
      window.__testPCs = [];
      const NativePC = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) { super(...args); window.__testPCs.push(this); }
      };
    });
    const page = await context.newPage();
    page.on('pageerror', e => console.error(`${name}: ${e.message}`));
    // Every pill state the page shows, in order, recorded here so a navigation can't lose it.
    page.pill = [];
    await page.exposeFunction('__latchPill', (state, text) => {
      const last = page.pill[page.pill.length - 1];
      if (!last || last.state !== state || last.text !== text) page.pill.push({ state, text });
    });
    await page.addInitScript(() => {
      const report = () => {
        const pill = document.querySelector('.latch-status-pill');
        if (pill) window.__latchPill(pill.getAttribute('data-security'), pill.textContent);
      };
      new MutationObserver(report).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-security'] });
    });
    return page;
  };

  const create = async page => {
    await page.goto(url);
    await page.getByRole('button', { name: 'Pull up a chair' }).click();
    await page.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();
    await page.waitForFunction(() => location.pathname.length > 1, null, { timeout: 20000 });
  };

  // A host alone is verified at epoch 0; each admission advances it by one.
  const verified = (page, minEpoch = 0) => page.waitForFunction(min => {
    const pill = document.querySelector('[data-security="verified"]');
    const epoch = pill?.getAttribute('data-epoch') ?? '';
    return pill?.textContent === 'Encrypted' && /^\d+$/.test(epoch) && parseInt(epoch, 10) >= min;
  }, minEpoch, { timeout: 20000 });

  const epochOf = async page => parseInt(await page.locator('[data-security="verified"]').getAttribute('data-epoch'), 10);

  // Q3 (UX-01 A3): the share panel opens only from More, so open it before reading the link.
  const inviteLink = async page => {
    if (await page.locator('input[aria-label="Invite link"]').count() === 0) {
      await page.locator('[data-dock="more"]').click();
      await page.getByRole('menuitem', { name: 'Share this room' }).click();
    }
    // The panel mounts before the link is filled in, so wait for the value, not the field.
    await page.waitForFunction(() => document.querySelector('input[aria-label="Invite link"]')?.value);
    return page.locator('input[aria-label="Invite link"]').inputValue();
  };

  const knock = async (host, page, name) => {
    const invite = await inviteLink(host);
    await page.goto(invite);
    await page.getByLabel('Your name').fill(name);
    await page.getByRole('button', { name: 'Knock' }).click();
    await host.waitForSelector(`.host-knock:has-text("${name} is waiting")`, { timeout: 20000 });
    await host.locator(`.host-knock:has-text("${name} is waiting") button:has-text("Let in")`).click();
  };

  const decoded = page => page.evaluate(async () => {
    const byStream = {};
    // A page that stepped out and came back keeps its closed connection, which has no stats.
    for (const pc of (window.__testPCs || []).filter(p => p.signalingState !== 'closed')) for (const entry of (await pc.getStats()).values()) {
      if (entry.type === 'inbound-rtp' && entry.kind === 'video') byStream[entry.ssrc] = entry.framesDecoded || 0;
    }
    return byStream;
  });

  // Every remote video stream on the page decodes fresh frames, read at the decoder.
  const decodesFresh = async (page, name, streams) => {
    const before = await decoded(page);
    const deadline = Date.now() + 10000;
    for (;;) {
      await page.waitForTimeout(1000);
      const after = await decoded(page);
      const live = Object.keys(after).filter(ssrc => after[ssrc] - (before[ssrc] || 0) >= FRESH_FRAMES);
      if (live.length >= streams) return;
      if (Date.now() > deadline) assert.fail(`${name}: ${live.length} of ${streams} remote streams decoding`);
    }
  };

  // The frame worker's cumulative counters: frames decrypted, and frames dropped by reason.
  const e2eeStats = async (page, name) => {
    const stats = await page.evaluate(() => (window.__e2eeStats ? window.__e2eeStats() : null));
    assert.ok(stats, `${name}: no e2ee stats`);
    return stats;
  };

  const shows = (page, text) => page.waitForFunction(t => document.body.textContent.includes(t), text, { timeout: 20000 });

  // Fits the viewport: no horizontal page scroll, and the named elements lie inside it.
  const fits = (page, selectors) => page.evaluate(sels => {
    const width = document.documentElement.clientWidth;
    const scroll = document.scrollingElement.scrollWidth;
    const outside = sels.filter(sel => {
      const el = document.querySelector(sel);
      if (!el) return true;
      const r = el.getBoundingClientRect();
      return r.width === 0 || r.left < 0 || r.right > width;
    });
    return { width, scroll, outside };
  }, selectors);

  try {
    // 1. Three browsers. The host's pill goes from securing to verified; two guests are let in.
    const b0 = await open('browser 0');
    await create(b0);
    await verified(b0);
    const states = b0.pill.map(p => p.state);
    assert.deepEqual(b0.pill[0], { state: 'securing', text: 'Settling in…' }, `browser 0 pill began ${JSON.stringify(b0.pill[0])}`);
    assert.ok(states.indexOf('verified') > 0 && !states.includes('failed'), `browser 0 pill went ${states.join(' > ')}`);
    const b1 = await open('browser 1');
    const b2 = await open('browser 2');
    await knock(b0, b1, 'Browser 1');
    await knock(b0, b2, 'Browser 2');
    for (const p of [b0, b1, b2]) await verified(p, 2);
    const epoch = await epochOf(b0);
    for (const p of [b1, b2]) assert.equal(await epochOf(p), epoch, 'all three on one epoch');
    for (const [p, n] of [[b0, 'browser 0'], [b1, 'browser 1'], [b2, 'browser 2']]) {
      assert.equal(p.pill[0].state, 'securing', `${n} pill began ${p.pill[0].state}`);
      await decodesFresh(p, n, 2);
    }
    console.log(`PASS: three browsers: pill went securing > verified on each; all on epoch ${epoch}, each decoding 2 remote videos`);

    // 2. Toggles. Browser 1 toggles mic and camera four times each; the pressed state follows,
    //    the epoch doesn't move, and every remote video still decodes afterwards. The worker
    //    counters are read just before and after, so any drop is charged to the toggles alone.
    const pages = [[b0, 'browser 0'], [b1, 'browser 1'], [b2, 'browser 2']];
    const beforeToggles = [];
    for (const [p, n] of pages) beforeToggles.push(await e2eeStats(p, n));
    for (const name of ['Mic', 'Camera']) {
      const button = b1.getByRole('button', { name, exact: true });
      for (let i = 0; i < 4; i++) {
        const was = await button.getAttribute('aria-pressed');
        await button.click();
        await b1.waitForFunction(([n, w]) => {
          const el = [...document.querySelectorAll('[data-dock]')].find(b => b.textContent === n);
          return el && el.getAttribute('aria-pressed') !== w;
        }, [name, was], { timeout: 5000 });
        await b1.waitForTimeout(500);
      }
      assert.equal(await button.getAttribute('aria-pressed'), 'true', `${name} ends on`);
    }
    for (const [p, n] of pages) {
      assert.equal(await epochOf(p), epoch, `${n} epoch unchanged by toggles`);
      await decodesFresh(p, n, 2);
    }
    const afterToggles = [];
    for (const [p, n] of pages) afterToggles.push(await e2eeStats(p, n));
    pages.forEach(([, n], i) => {
      const delta = Object.fromEntries(Object.keys(afterToggles[i]).map(k => [k, afterToggles[i][k] - (beforeToggles[i][k] || 0)]));
      console.log(`${n} e2ee before toggles: ${JSON.stringify(beforeToggles[i])}`);
      console.log(`${n} e2ee delta across toggles: ${JSON.stringify(delta)}`);
      assert.equal(delta.authFailed, 0, `${n}: authFailed during toggles`);
      assert.equal(delta.notEnabled, 0, `${n}: notEnabled during toggles`);
      assert.equal(delta.noKey, 0, `${n}: noKey during toggles`);
      assert.equal(delta.badKeyId, 0, `${n}: badKeyId during toggles`);
      assert.ok(delta.decoded > 0, `${n}: no frames decrypted during toggles`);
    });
    console.log(`PASS: toggles: mic and camera toggled 4 times each on browser 1; still epoch ${epoch}, all 3 decoding 2 remote videos; across the toggles on every browser authFailed, notEnabled, noKey and badKeyId rose by 0 while decrypted frames rose`);

    // 3. Step out and come back. Browser 2 steps out, sees the stepped-out page, takes the way
    //    back in through the password gate on the same page, is let in again, and all three decode.
    await b2.locator('#leave').click();
    await shows(b2, 'You’ve stepped out.');
    await b2.getByRole('button', { name: 'Come back in' }).click();
    const password = decodeURIComponent(new URL(await inviteLink(b0)).hash.slice(1));
    await b2.getByLabel('Password').fill(password);
    await b2.getByRole('button', { name: 'Come in' }).click();
    await b2.getByLabel('Your name').fill('Browser 2');
    await b2.getByRole('button', { name: 'Knock' }).click();
    await b0.waitForSelector('.host-knock:has-text("Browser 2 is waiting")', { timeout: 20000 });
    await b0.locator('.host-knock:has-text("Browser 2 is waiting") button:has-text("Let in")').click();
    await verified(b2, epoch + 1);
    const back = await epochOf(b2);
    for (const p of [b0, b1]) await verified(p, back);
    for (const [p, n] of pages) await decodesFresh(p, n, 2);
    await b2.context().close();
    console.log(`PASS: step out and come back: browser 2 showed "You’ve stepped out.", came back in through the password gate, was let in again at epoch ${back}, and all 3 decode 2 remote videos`);

    // 4. 390 px wide: a host and a guest meet, and the room fits the phone width.
    const n0 = await open('narrow 0', { viewport: { width: 390, height: 844 } });
    const n1 = await open('narrow 1', { viewport: { width: 390, height: 844 } });
    await create(n0);
    await verified(n0);
    await knock(n0, n1, 'Narrow 1');
    for (const p of [n0, n1]) await verified(p, 1);
    for (const [p, n] of [[n0, 'narrow 0'], [n1, 'narrow 1']]) {
      await decodesFresh(p, n, 1);
      const fit = await fits(p, ['.latch-status-pill', '.latch-dock-bar', '#leave']);
      assert.ok(fit.scroll <= fit.width, `${n}: page scrolls sideways (${fit.scroll} > ${fit.width})`);
      assert.deepEqual(fit.outside, [], `${n}: outside the ${fit.width}px viewport`);
    }
    await n0.context().close();
    await n1.context().close();
    console.log('PASS: 390px: host and guest verified and decoding; no sideways scroll; pill, dock and Step out inside the viewport');

    // 5. Reduced motion: the room runs no animations.
    const r0 = await open('reduced 0', { reducedMotion: 'reduce' });
    const r1 = await open('reduced 1', { reducedMotion: 'reduce' });
    await create(r0);
    await verified(r0);
    await knock(r0, r1, 'Reduced 1');
    for (const p of [r0, r1]) await verified(p, 1);
    for (const [p, n] of [[r0, 'reduced 0'], [r1, 'reduced 1']]) {
      await decodesFresh(p, n, 1);
      const motion = await p.evaluate(() => ({
        reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
        running: document.getAnimations().filter(a => a.playState === 'running').map(a => a.animationName || a.transitionProperty || a.constructor.name),
      }));
      assert.ok(motion.reduce, `${n}: reduced motion not in effect`);
      assert.deepEqual(motion.running, [], `${n}: animations running with reduced motion`);
    }
    await r0.context().close();
    await r1.context().close();
    console.log('PASS: reduced motion: host and guest verified and decoding with no running animations');

    // 6. Blocked camera: a host whose browser refuses the camera and mic gets the permission card.
    const p0 = await open('blocked 0', { permissions: [] }, blocked);
    await create(p0);
    await shows(p0, 'We can’t reach your camera or mic.');
    assert.equal(await p0.locator('[data-security="verified"]').count(), 0, 'blocked host never verified');
    await p0.context().close();
    console.log('PASS: permission: a refused camera shows "We can’t reach your camera or mic."');

    // 7. Lost line: meet-signal stops mid-call; the host and guest both get the lost-line card,
    //    the host without a way back in (its seat ended) and the guest with one.
    execFileSync('docker', ['stop', signal], { stdio: 'ignore' });
    signalStopped = true;
    for (const p of [b0, b1]) await shows(p, 'We lost the private line.');
    await shows(b0, 'Open a new room when you’re ready.');
    assert.equal(await b0.getByRole('button', { name: 'Come back in' }).count(), 0, 'host has no Come back in');
    await b1.getByRole('button', { name: 'Come back in' }).waitFor({ timeout: 5000 });
    console.log('PASS: lost line: stopping meet-signal shows "We lost the private line." to host (no way back) and guest (Come back in)');
  } finally {
    if (signalStopped) {
      execFileSync('docker', ['start', signal], { stdio: 'ignore' });
      for (let i = 0; i < 30; i++) {
        try { if ((await fetch(url)).ok) break; } catch {}
        await new Promise(r => setTimeout(r, 1000));
      }
      console.log(`meet-signal restarted: ${(await fetch(url).then(r => r.status, () => 'down'))}`);
    }
    await browser.close();
    await blocked.close();
  }
})().catch(e => {
  const at = (e.stack || '').split('\n').find(line => line.includes('call-01-browser-check')) || '';
  console.error(`FAIL: ${e.message}\n${at.trim()}`);
  process.exitCode = 1;
});
