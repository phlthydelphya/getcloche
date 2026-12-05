'use strict';
const { chromium, firefox, webkit } = require('playwright');
const { fitProblems } = require('./lib/room-fit.cjs');

// A5b (owner 18:11 09-28, "i want it to work in all browsers"): one engine per run, chromium by default.
// chromium is channel 'chrome', the installed Chrome, not Playwright's Chromium build. firefox and webkit
// are Playwright's builds for the pinned 1.58.2 (playwright-core/browsers.json); webkit stands in for
// Safari but is not Safari.
const ENGINES = {
  chromium: {
    type: chromium, family: v => `chromium (channel chrome, Chrome ${v})`,
    // Fake media (the same flags as call-01-browser-check.cjs:20, E31): from C1 on, the `guest` state is the pre-join, which asks for camera and mic.
    // Headless Playwright hides scrollbars (playwright-core 1.58.2 lib/server/chromium/chromium.js:286,
    // A5 Step 0), which would leave the A5 scrollbar checks nothing to measure.
    opts: {
      channel: 'chrome', headless: true,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
      ignoreDefaultArgs: ['--hide-scrollbars'],
    },
  },
  firefox: { type: firefox, family: v => `firefox (Playwright ${v})`, opts: { headless: true } },
  webkit: { type: webkit, family: v => `webkit (Playwright ${v}, Safari stand-in)`, opts: { headless: true } },
};
const ENGINE = process.argv[2] || 'chromium';

// The first two are the floor (owner Q1, 20:59: iPhone 13 mini, also the shell smoke's
// phone, shell-smoke.cjs:10); the rest sit either side of the frame's breakpoints
// (RoomFrame.tsx:25-26).
const VIEWPORTS = [
  { width: 375, height: 812 }, { width: 812, height: 375 },
  { width: 719, height: 900 }, { width: 720, height: 900 }, { width: 1099, height: 700 },
  { width: 1100, height: 700 }, { width: 1280, height: 720 },
];
// `panel=invite` opens the share panel from A3 on; before A3 the fixture ignores it.
const STATES = ['host&tiles=1', 'host&tiles=2', 'host&tiles=4', 'host&tiles=2&panel=invite', 'guest', 'knocks&tiles=2'];
// Phone panel sheets (latch pm ruling A4-SHEET, 03:0x 09-28): each panel opens on a phone, on the
// widest sheet, and on a short landscape phone (667x375), where the share sheet is taller than the screen.
const SHEET_STATES = ['host&tiles=2&panel=invite', 'host&tiles=2&panel=people'];
const SHEET_VIEWPORTS = [{ width: 375, height: 812 }, { width: 719, height: 900 }, { width: 667, height: 375 }];
// The screen share view: one share, two shares, and swapped (the people on the stage), on a laptop,
// a phone held upright (it stacks under 768 px) and the 1280x720 floor.
const SHARE_STATES = ['host&tiles=4&share=1', 'host&tiles=6&share=2', 'host&tiles=4&share=1&focus=gallery'];
const SHARE_VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 1280, height: 720 }];
// The host's dock, at its widest, either side of each edge where it closes its words or shrinks its
// wells (room-lines.css, at a stage 1040, 860 and 700 px wide inside its padding). From 720 px the
// stage's inside is the window less 48 px.
const DOCK_STATES = ['host&tiles=2'];
const DOCK_VIEWPORTS = [1087, 1088, 907, 908, 747, 748].map(width => ({ width, height: 800 }));
const EDITIONS = ['consumer', 'enterprise'];
// ROOM_FIT_PORT moves it off 5199 when another local server already holds that port.
const PORT = Number(process.env.ROOM_FIT_PORT ?? 5199);

// A5 Step 0 (E29): what this Chrome does with ::-webkit-scrollbar alone, and with scrollbar-color on top.
async function scrollbarProbe(browser) {
  const page = await browser.newPage({ viewport: { width: 400, height: 400 } });
  await page.setContent(`<style>
    .s { overflow: auto; width: 100px; height: 100px; } .s > div { height: 400px; }
    .w::-webkit-scrollbar { width: 8px; }
    .both { scrollbar-color: red blue; }
  </style><div class="s"><div></div></div><div class="s w"><div></div></div><div class="s w both"><div></div></div>`);
  const r = await page.evaluate(() => ({
    hover: matchMedia('(hover: hover)').matches,
    webkit: CSS.supports('selector(::-webkit-scrollbar)'),
    gutters: [...document.querySelectorAll('.s')].map(el => el.offsetWidth - el.clientWidth),
  }));
  await page.close();
  return r;
}

// A5: the canon's scrollbar, read from pixels in the flyout body's gutter.
// The scroller's vertical gutter, and the colours painted in it.
const gutterBoxOf = loc => loc.evaluate(el => {
  const r = el.getBoundingClientRect();
  return { x: r.left + el.clientLeft + el.clientWidth, y: r.top + el.clientTop, width: el.offsetWidth - el.clientLeft - el.clientWidth, height: el.clientHeight };
});
async function stripOf(page, loc) {
  const png = await page.screenshot({ clip: await gutterBoxOf(loc) });
  return page.evaluate(async b64 => {
    const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    // webkit 26.0 has no OffscreenCanvas (A5b probe-a5b-engines.out); a page canvas decodes the same way.
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(bmp.width, bmp.height)
      : Object.assign(document.createElement('canvas'), { width: bmp.width, height: bmp.height });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const seen = new Set();
    for (let i = 0; i < d.length; i += 4) seen.add(`${d[i]},${d[i + 1]},${d[i + 2]}`);
    return [...seen];
  }, png.toString('base64'));
}

// A5-FOCUS (latch pm, 09-28): keyboard focus on a control in the notices list shows its thumb.
async function noticesFocusCheck(page) {
  const problems = [];
  const notices = page.locator('.latch-legacy-notices').first();
  await notices.evaluate(el => {
    el.append(Object.assign(document.createElement('div'), { style: 'block-size: 300vh' })); // make it scroll
    el.append(Object.assign(document.createElement('span'), { id: 'sb-probe-notices' }));
  });
  const g = (await gutterBoxOf(notices)).width;
  if (g !== 8) return [`latch-legacy-notices: gutter is ${g} px, not 8`];
  const thumb = await page.evaluate(() => {
    const p = document.getElementById('sb-probe-notices'); p.style.color = 'var(--latch-scrollbar-thumb)';
    return getComputedStyle(p).color.match(/\d+/g).slice(0, 3).join(',');
  });
  await page.mouse.move(0, 0);
  if (await notices.evaluate(el => el.matches(':hover'))) problems.push('notices: the pointer is over the list, so the focus check is blind');
  if ((await stripOf(page, notices)).includes(thumb)) problems.push('notices: the thumb shows before focus, so the focus check is blind');
  const onControl = () => notices.evaluate(el => el !== document.activeElement && el.contains(document.activeElement));
  for (let i = 0; i < 40 && !(await onControl()); i++) await page.keyboard.press('Tab');
  if (!(await onControl())) problems.push('keyboard focus never reached a control in the notices');
  else if (!(await stripOf(page, notices)).includes(thumb)) problems.push('keyboard focus on a control in the notices: no thumb colour');
  return problems;
}

async function scrollbarChecks(page) {
  const problems = [];
  const body = page.locator('.latch-flyout-body').first();
  await body.evaluate(el => {
    el.append(Object.assign(document.createElement('div'), { style: 'block-size: 300vh' })); // make it scroll
    el.append(Object.assign(document.createElement('span'), { id: 'sb-probe' }));
    const control = Object.assign(document.createElement('div'), { id: 'sb-control', style: 'position: fixed; inset: 0 auto auto 0; inline-size: 100px; block-size: 100px; overflow: auto' });
    control.append(Object.assign(document.createElement('div'), { style: 'block-size: 400px' }));
    document.body.append(control); // an unstyled scroller: the native gutter
  });
  const gutter = sel => page.evaluate(s => {
    const el = document.querySelector(s); const cs = getComputedStyle(el);
    return el.offsetWidth - el.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
  }, sel);
  const colour = v => page.evaluate(v => {
    const p = document.getElementById('sb-probe'); p.style.color = `var(${v})`;
    return getComputedStyle(p).color.match(/\d+/g).slice(0, 3).join(',');
  }, v);
  const gutterBox = () => gutterBoxOf(body);
  const strip = () => stripOf(page, body);
  const [thumb, hover] = [await colour('--latch-scrollbar-thumb'), await colour('--latch-scrollbar-thumb-hover')];
  const g = await gutter('.latch-flyout-body');
  if (g !== 8) problems.push(`latch-flyout-body: gutter is ${g} px, not 8`);
  // STL #9 #11: the strips read the gutter's pixels, and a 0 px gutter makes the screenshot clip throw, which
  // hid every problem line of the run (R1-thin under webkit). The gutter line above already fails the run.
  if (g !== 8) console.log(`pixel strips skipped: gutter ${g} px`);
  else {
    await page.mouse.move(0, 0);
    if ((await strip()).some(c => c === thumb || c === hover)) problems.push('rest: the thumb shows');
    const box = await body.boundingBox();
    await page.mouse.move(box.x + 20, box.y + 20);
    if (!(await strip()).includes(thumb)) problems.push('pointer over the list: no thumb colour');
    const gb = await gutterBox();
    await page.mouse.move(gb.x + gb.width / 2, gb.y + 12); // the thumb is at the top while scrollTop is 0
    if (!(await strip()).includes(hover)) problems.push('pointer on the thumb: no hover colour');
    await page.mouse.move(0, 0);
    for (let i = 0; i < 40 && !(await body.evaluate(el => el.contains(document.activeElement))); i++) await page.keyboard.press('Tab');
    if (!(await strip()).includes(thumb)) problems.push('keyboard focus in the list: no thumb colour');
    // A5-FOCUS (latch pm, 09-28): the list takes focus itself first (tabIndex=0), then its controls do.
    const onControl = () => body.evaluate(el => el !== document.activeElement && el.contains(document.activeElement));
    for (let i = 0; i < 40 && !(await onControl()); i++) await page.keyboard.press('Tab');
    if (!(await onControl())) problems.push('keyboard focus never reached a control in the list');
    else if (!(await strip()).includes(thumb)) problems.push('keyboard focus on a control in the list: no thumb colour');
  }
  await page.emulateMedia({ forcedColors: 'active' });
  const [fg, cg] = [await gutter('.latch-flyout-body'), await gutter('#sb-control')];
  if (fg !== cg) problems.push(`forced colours: gutter ${fg} px, native is ${cg} px`);
  if (cg === 8) problems.push('forced colours: the native gutter is also 8 px, so this check is blind');
  await page.emulateMedia({ forcedColors: 'none' });
  await page.evaluate(() => document.body.append(Object.assign(document.createElement('div'), { style: 'block-size: 300vh' })));
  const rootGutter = await page.evaluate(() => innerWidth - document.documentElement.clientWidth);
  if (rootGutter !== 8) problems.push(`html: gutter is ${rootGutter} px, not 8`);
  return problems;
}

(async () => {
  const engine = ENGINES[ENGINE];
  if (!engine) throw new Error(`room-fit: unknown engine "${ENGINE}" (chromium, firefox or webkit)`);
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: 'client/vite.config.ts', logLevel: 'error',
    server: { port: PORT, strictPort: true, host: '127.0.0.1' },
  });
  await server.listen();
  const browser = await engine.type.launch(engine.opts);
  // The fixture's own test (room-fit.tsx): no canvas.captureStream means posters, not live streams.
  const blank = await browser.newPage();
  const camera = await blank.evaluate(() => (typeof HTMLCanvasElement.prototype.captureStream !== 'function' ? 'poster' : 'stream'));
  await blank.close();
  const family = engine.family(browser.version()).replace(/\)$/, camera === 'poster' ? '; fixture poster, not live stream)' : ')');
  // A5b (latch pm A5b-WEBKIT-MEDIA): off Chrome, every line names the engine.
  const say = ENGINE === 'chromium' ? s => s : s => `${family}: ${s}`;
  const failures = [];
  let cases = 0;
  // Any of these false, or no 8px webkit gutter, and the A5 scrollbar checks are blind. On Chrome
  // that fails the run; on the other engines the checks are skipped, and each one is named (A5b cond-5).
  const probe = await scrollbarProbe(browser);
  console.log(`scrollbar probe: ${family} hover=${probe.hover} webkit=${probe.webkit} gutters native/webkit/both=${probe.gutters.join('/')}`);
  const blind = !probe.hover || !probe.webkit || probe.gutters[1] !== 8;
  const why = `hover=${probe.hover} webkit=${probe.webkit} webkit gutter=${probe.gutters[1]}`;
  if (blind && ENGINE === 'chromium') failures.push(`scrollbar probe: the A5 checks are blind (${why})`);
  else if (blind) {
    console.log(`scrollbar: UNVERIFIED on ${family}, the probe sees no 8 px ::-webkit-scrollbar gutter (${why})`);
    // Read from the checks' own problem strings, so the list can't drift from the code.
    const named = fn => [...fn.toString().matchAll(/(?:problems\.push\(|return \[)(['`])(.*?)\1/g)].map(m => m[2]);
    for (const [state, fn] of [['host&tiles=2&panel=invite', scrollbarChecks], ['knocks&tiles=2', noticesFocusCheck]]) {
      for (const n of named(fn)) console.log(`UNVERIFIED on ${family}, probe blind: ${state} 1280x720 scrollbar: ${n}`);
    }
  }
  const walk = async (states, viewports) => {
    for (const edition of EDITIONS) for (const state of states) {
      const page = await browser.newPage({ viewport: viewports[0], reducedMotion: 'reduce' });
      await page.goto(`http://127.0.0.1:${PORT}/fixtures/room-fit.html?edition=${edition}&state=${state}`);
      await page.waitForFunction(() => window.__roomFitReady === true);
      const measured = await page.evaluate(() => document.documentElement.dataset.roomFitCamera);
      if (measured !== camera) failures.push(`${edition} ${state}: the fixture used ${measured}, the label says ${camera}`);
      // One page walks every size, so turning the phone with the panel open is covered.
      for (const vp of viewports) {
        await page.setViewportSize(vp);
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        // The screen share view sizes its people strip from a ResizeObserver, which reports a frame
        // after layout; wait until its columns and tiles hold still before judging the fit.
        await page.waitForFunction(() => new Promise(r => {
          const read = () => { const s = document.querySelector('[aria-label="Audience filmstrip"]'); return s ? `${s.dataset.columns}/${s.childElementCount}/${s.closest('[data-testid="content-view"]')?.style.flexDirection}` : ''; };
          const before = read();
          requestAnimationFrame(() => requestAnimationFrame(() => r(read() === before)));
        }), null, { timeout: 5000 });
        for (const p of await page.evaluate(fitProblems)) failures.push(`${edition} ${state} ${vp.width}x${vp.height}: ${p}`);
        // C1: the guest state is the pre-join, and it must reach Knock rather than stop on the fix steps.
        if (state === 'guest') {
          if ((await page.locator('.latch-prejoin').count()) === 0) failures.push(`${edition} ${state} ${vp.width}x${vp.height}: no pre-join on the page`);
          const knock = await page.getByRole('button', { name: 'Knock', exact: true }).isVisible();
          const fix = await page.locator('[data-prejoin]').count();
          if (!knock || fix > 0) failures.push(`${edition} ${state} ${vp.width}x${vp.height}: the pre-join shows ${fix > 0 ? 'the fix steps' : 'no Knock'}`);
        }
        cases++;
      }
      // A5: once per edition, on the share panel at 1280x720 (the last of VIEWPORTS), after its walk.
      if (!blind && viewports === VIEWPORTS && state === 'host&tiles=2&panel=invite') {
        await page.setViewportSize({ width: 1280, height: 720 });
        for (const p of await scrollbarChecks(page)) failures.push(`${edition} ${state} 1280x720 scrollbar: ${p}`);
      }
      if (!blind && viewports === VIEWPORTS && state === 'knocks&tiles=2') {
        await page.setViewportSize({ width: 1280, height: 720 });
        for (const p of await noticesFocusCheck(page)) failures.push(`${edition} ${state} 1280x720 scrollbar: ${p}`);
      }
      await page.close();
    }
  };
  try {
    await walk(STATES, VIEWPORTS);
    await walk(SHEET_STATES, SHEET_VIEWPORTS);
    await walk(SHARE_STATES, SHARE_VIEWPORTS);
    await walk(DOCK_STATES, DOCK_VIEWPORTS);
  } finally {
    await browser.close();
    await server.close();
  }
  if (failures.length) {
    console.error(failures.map(say).join('\n'));
    console.error(`room-fit: ${failures.length} problem(s)${ENGINE === 'chromium' ? '' : ` on ${family}`}`);
    process.exit(1);
  }
  console.log(`room-fit: ok on ${family} (${cases} checks: ${EDITIONS.length * STATES.length} states x ${VIEWPORTS.length} viewports, ${EDITIONS.length * SHEET_STATES.length} sheet states x ${SHEET_VIEWPORTS.length}, ${EDITIONS.length * SHARE_STATES.length} share states x ${SHARE_VIEWPORTS.length}, ${EDITIONS.length * DOCK_STATES.length} dock states x ${DOCK_VIEWPORTS.length})`);
})().catch(error => { console.error(error); process.exit(1); });
