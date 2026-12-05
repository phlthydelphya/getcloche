'use strict';
const { chromium } = require('playwright');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const PORT = 5198;
// The fixture's VARIANTS list is the one source of truth.
const FIXTURE_VARIANTS = JSON.parse(
  readFileSync('client/fixtures/buttons.tsx', 'utf8').match(/VARIANTS = (\[[^\]]*\])/)[1].replace(/'/g, '"'),
);
// Parts of a button that are not variants.
const NOT_VARIANTS = new Set(['btn-label']);

// 1. Inventory: every btn class the app uses must be in the fixture. A match that starts with "--" is a
// custom property (--btn-bg), not a class.
const used = new Set(
  execFileSync('git', ['grep', '-h', '-o', '-E', '(--)?\\bbtn(-[a-z]+)?\\b', '--', 'client/src', 'client/app.js', ':!*.test.*'], { encoding: 'utf8' })
    .split('\n').filter(c => c && !c.startsWith('--') && !NOT_VARIANTS.has(c)),
);
const covered = new Set(FIXTURE_VARIANTS.flatMap(v => v.split(' ')));
const missing = [...used].filter(c => !covered.has(c));

(async () => {
  const failures = missing.map(c => `class "${c}" is used by the app but not in client/fixtures/buttons.tsx`);
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: 'client/vite.config.ts', logLevel: 'error', server: { port: PORT, strictPort: true, host: '127.0.0.1' } });
  await server.listen();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const edition of ['consumer', 'enterprise']) {
      // Not 'reduce': shell.css turns every transition off under reduced motion, which would hide a transform.
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, reducedMotion: 'no-preference' });
      await page.goto(`http://127.0.0.1:${PORT}/fixtures/buttons.html?edition=${edition}`);
      await page.waitForSelector('[data-variant]');
      const rows = await page.$$eval('[data-variant]', els => els.map(el => {
        const cs = getComputedStyle(el);
        const probe = document.createElement('div');
        probe.style.borderRadius = 'var(--latch-radius-control)';
        probe.style.minHeight = 'var(--latch-control-height)';
        document.body.append(probe);
        const want = getComputedStyle(probe);
        const row = {
          id: `${el.dataset.variant} ${el.dataset.state}`,
          radius: cs.borderTopLeftRadius, wantRadius: want.borderTopLeftRadius,
          height: el.getBoundingClientRect().height, wantHeight: parseFloat(want.minHeight),
          transition: cs.transitionProperty, cursor: cs.cursor,
        };
        probe.remove();
        return row;
      }));
      for (const r of rows) {
        if (r.radius !== r.wantRadius) failures.push(`${edition} ${r.id}: radius ${r.radius}, want ${r.wantRadius}`);
        if (r.height + 0.5 < r.wantHeight) failures.push(`${edition} ${r.id}: height ${r.height}, want >= ${r.wantHeight}`);
        if (/transform/.test(r.transition)) failures.push(`${edition} ${r.id}: animates transform (no lift, L-E5)`);
        if (r.id.endsWith('busy') && r.cursor !== 'progress') failures.push(`${edition} ${r.id}: cursor ${r.cursor}, want progress`);
      }
      // Focus ring: 2 px (Q5), keyboard-focused.
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => { const cs = getComputedStyle(document.activeElement); return { w: cs.outlineWidth, o: cs.outlineOffset, s: cs.outlineStyle }; });
      if (ring.w !== '2px' || ring.s !== 'solid') failures.push(`${edition} focus ring ${ring.w} ${ring.s}, want 2px solid`);
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
  if (failures.length) { console.error(failures.join('\n')); console.error(`buttons: ${failures.length} problem(s)`); process.exit(1); }
  console.log('buttons: ok');
})().catch(error => { console.error(error); process.exit(1); });
