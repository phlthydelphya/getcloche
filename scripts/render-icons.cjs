#!/usr/bin/env node
'use strict';
// Draws the app icons into client/public/ from the Lines cloche mark, with the very paths the
// design system's mark file draws (design/cloche-ds/marks/cloche.svg: dome, plate and knob), the
// way the site's badge shows it: on a night-chocolate disc, the dome and knob in whipped cream and
// the plate in tangerine. favicon-cloche.svg is written as text; the PNGs are that drawing rendered
// by Chrome through the repo's Playwright, so a rerun gives the same files and no new dependency.
// Each file's name carries the mark's: a new drawing gets a new name, so no browser's favicon cache
// and no service worker that precached the old file can keep showing it.
//
// Usage: node scripts/render-icons.cjs
const { chromium } = require('playwright');
const { readFileSync, writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const OUT = join(ROOT, 'client/public');
const MARK = readFileSync(join(ROOT, 'design/cloche-ds/marks/cloche.svg'), 'utf8');

// The mark's three paths, in file order: the dome (ring), the plate (accent) and the knob (fill).
const [DOME, PLATE, KNOB] = [...MARK.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map(m => m[1]);
if (!DOME || !PLATE || !KNOB) throw new Error('expected the cloche mark\'s dome, plate and knob');

// The palette (design/cloche-ds/tokens/colors.css): night chocolate, whipped cream, tangerine.
const GROUND = '#2A1E19';
const INK = '#FBF6EE';
const ACCENT = '#F28C38';

/** The mark centred on a 24 grid at `scale`, on a disc, a full square or nothing. The design
    system thins the stroke at large sizes so it stays a line, and a 16px tab needs it bolder. */
function iconSvg({ scale, ground, stroke, size }) {
  const sized = size ? ` width="${size}" height="${size}"` : '';
  const base = ground === 'disc' ? `<circle cx="12" cy="12" r="12" fill="${GROUND}"/>`
    : ground === 'square' ? `<rect width="24" height="24" fill="${GROUND}"/>` : '';
  // The mark's ink spans y 4.7 to 19, so its middle is 11.9.
  const at = `translate(12 12) scale(${scale}) translate(-12 -11.9)`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"${sized}>${base}`
    + `<g transform="${at}" fill="none" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">`
    + `<path d="${DOME}" stroke="${INK}"/><path d="${PLATE}" stroke="${ACCENT}"/><path d="${KNOB}" fill="${INK}"/>`
    + '</g></svg>\n';
}

const FAVICON = { scale: 0.7, ground: 'disc', stroke: 2.4 };

// name: [size, drawing]
const PNGS = {
  'favicon-cloche-32.png': [32, FAVICON],
  // iOS rounds the corners itself and puts a clear icon on black, so it fills the square.
  'apple-touch-icon-cloche.png': [180, { scale: 0.62, ground: 'square', stroke: 1.6 }],
  'icon-cloche-192.png': [192, { scale: 0.7, ground: 'disc', stroke: 1.6 }],
  'icon-cloche-512.png': [512, { scale: 0.7, ground: 'disc', stroke: 1.4 }],
  // Maskable: launchers crop to any shape inside the middle 80% circle; at 0.6 the plate's ends
  // sit 7.3 of the grid's 12 from the middle, inside the 9.6 that circle allows.
  'icon-cloche-maskable-512.png': [512, { scale: 0.6, ground: 'square', stroke: 1.4 }],
};

(async () => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'favicon-cloche.svg'), iconSvg(FAVICON));
  console.log('client/public/favicon-cloche.svg');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    for (const [name, [size, drawing]] of Object.entries(PNGS)) {
      await page.setViewportSize({ width: size, height: size });
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${iconSvg({ ...drawing, size })}</body></html>`);
      await page.screenshot({ path: join(OUT, name), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
      console.log(`client/public/${name}  ${size}x${size}`);
    }
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
