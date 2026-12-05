const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { auditStorage } = require('./lib/storage-audit.cjs');

const url = process.env.LATCH_TEST_URL || 'http://localhost:18089';

(async () => {
  // Fake media lets the pre-join get a camera and mic, so Start can mount the call.
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
    const page = await ctx.newPage();

    await page.goto(url + '/');
    await page.locator('h1').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-latch-theme'), 'consumer');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal scroll at 375px');

    // Once the service worker controls the page, server-only routes must still
    // reach the network rather than receiving the cached application shell.
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), true, 'service worker controls the page');
    for (const [path, want] of [['/api', 404], ['/healthz', 200]]) {
      const response = await page.goto(url + path, { waitUntil: 'domcontentloaded' });
      assert.equal(response.fromServiceWorker(), false, `${path} must bypass the service worker`);
      assert.equal(response.status(), want, `${path} -> ${response.status()}`);
      assert.doesNotMatch((await response.headerValue('content-type')) || '', /^text\/html/i, `${path} must not receive the shell`);
    }
    await page.goto(url + '/');
    await page.locator('h1').waitFor();

    // Keyboard: Tab reaches the primary action (after the header's links); Enter opens a room route.
    let focused = '';
    for (let i = 0; i < 12 && !/pull up a chair/i.test(focused); i++) {
      await page.keyboard.press('Tab');
      focused = await page.evaluate(() => (document.activeElement && document.activeElement.textContent) || '');
    }
    assert.match(focused, /pull up a chair/i);
    assert.equal(await page.locator('.ln-cta').first().evaluate(el => getComputedStyle(el).transitionDuration), '0s', 'reduced motion');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/[A-Za-z0-9_-]{22}$/);
    // A room route opens on the pre-join; the call's markup mounts only after Pull up a chair,
    // and its #bar stays hidden, so wait for #join to be attached rather than visible.
    // Pull up a chair waits for a name (PreJoin.tsx: canGo = ready && name).
    await page.getByLabel('Your name').fill('Shell Smoke');
    await page.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();
    await page.locator('#join').waitFor({ state: 'attached' });
    assert.equal(await page.locator('#room').inputValue(), new URL(page.url()).pathname.slice(1));

    // Real 404s and shell fallbacks.
    for (const [path, want] of [['/offline', 200], ['/some-room', 200], ['/api/nope', 404], ['/a/b', 404], ['/bad%20room', 404], ['/healthz', 200]]) {
      const res = await ctx.request.get(url + path);
      assert.equal(res.status(), want, `${path} -> ${res.status()}`);
    }

    // Fragment secrets never survive in the address bar.
    const created = await ctx.request.post(url + '/api/rooms', { data: { roomId: 'frag-room' } });
    assert.ok([201, 409].includes(created.status()), `room create -> ${created.status()}`);
    await page.goto(url + '/frag-room#secret');
    // "secret" is not a valid room secret, so the gate consumes it and asks for the password.
    await page.getByLabel('Password').waitFor();
    assert.equal(new URL(page.url()).hash, '');

    // Observation only (follow-up design decision): does an unknown room's NotFound page keep the fragment?
    await page.goto(url + '/no-such-room#secret');
    // The headline, not a quote: the margin quote under it is picked at random.
    await page.getByRole('heading', { level: 1, name: /stepped out|this address/i }).waitFor();
    console.log(`observation: unknown-room hash persists = ${new URL(page.url()).hash === '#secret'}`);

    // After visiting, only allowlisted storage may exist.
    assert.deepEqual(await auditStorage(page), []);
    console.log('shell smoke passed');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
