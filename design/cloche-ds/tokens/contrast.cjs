'use strict';
// WCAG 2.x contrast of every pair the Lines system draws, in both themes, read from colors.css.
// Palette entries are hex; roles are var() or light-dark(var(), var()), followed to a hex per theme;
// a translucent colour is composited over the colour it sits on. Exits 1 if a pair is under its
// floor or does not resolve. Floors: 4.5 for text; 3 for marks, control edges and focus rings.
// Run: node design/cloche-ds/tokens/contrast.cjs
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const css = readFileSync(join(__dirname, 'colors.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const root = css.match(/:root\s*\{([\s\S]*?)\}/)[1];
const decls = new Map([...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));

function resolve(value, theme, depth = 0) {
  if (depth > 10) throw new Error(`cycle at ${value}`);
  value = value.trim();
  const ld = value.match(/^light-dark\(\s*(.+?)\s*,\s*(.+)\s*\)$/);
  if (ld) return resolve(theme === 'light' ? ld[1] : ld[2], theme, depth + 1);
  const v = value.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  if (v) {
    if (!decls.has(v[1])) throw new Error(`${v[1]} is not defined`);
    return resolve(decls.get(v[1]), theme, depth + 1);
  }
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map(i => parseInt(hex[1].slice(i, i + 2), 16)).concat(1);
  const rgb = value.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)%\s*\)$/);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3], +rgb[4] / 100];
  throw new Error(`cannot read ${value}`);
}
const over = (fg, bg) => fg[3] === 1 ? fg : [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
const lum = c => {
  const [r, g, b] = c.slice(0, 3).map(x => x / 255).map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

const TEXT = 4.5, MARK = 3;
const PAIRS = [
  ['--cl-text', '--cl-ground', TEXT, 'text on the ground'],
  ['--cl-text', '--cl-surface', TEXT, 'text on surfaces'],
  ['--cl-text', '--cl-seat', TEXT, 'names on seats'],
  ['--cl-text-2', '--cl-ground', TEXT, 'secondary text on the ground'],
  ['--cl-text-2', '--cl-surface', TEXT, 'secondary text on surfaces'],
  ['--cl-text-2', '--cl-seat', TEXT, 'secondary text on seats'],
  ['--cl-accent', '--cl-ground', TEXT, 'accent text on the ground'],
  ['--cl-accent-on-surface', '--cl-surface', TEXT, 'accent and Leave text on surfaces'],
  ['--cl-on-primary', '--cl-primary', TEXT, 'primary button label'],
  ['--cl-on-primary-hover', '--cl-primary-hover', TEXT, 'primary button label, hovered'],
  ['--cl-on-leave', '--cl-leave', TEXT, 'Leave label'],
  ['--cl-edge', '--cl-ground', MARK, 'field and control edges on the ground'],
  ['--cl-edge', '--cl-surface', MARK, 'field and control edges on surfaces'],
  ['--cl-edge', '--cl-switch-track', MARK, 'switch knob edge on its track'],
  ['--cl-switch-knob-on', '--cl-switch-track-on', MARK, 'switch knob, on'],
  ['--cl-focus', '--cl-ground', MARK, 'focus ring on the ground'],
  ['--cl-focus', '--cl-surface', MARK, 'focus ring on surfaces'],
  ['--cl-focus', '--cl-seat', MARK, 'focus ring on seats'],
  ['--cl-accent', '--cl-seat', MARK, 'accent strokes on seats'],
  ['--cl-call-ring', '--cl-call', MARK, 'call button mark'],
  ['--cl-call-accent', '--cl-call', MARK, 'call button accent stroke'],
  ['--cl-call-pressed-ring', '--cl-call-pressed', MARK, 'pressed call button mark'],
  ['--cl-call-pressed-accent', '--cl-call-pressed', MARK, 'pressed call button accent stroke'],
  ['--cl-on-leave', '--cl-leave', MARK, 'Leave mark'],
];

let failed = 0;
for (const theme of ['light', 'dark']) {
  console.log(theme);
  for (const [fg, bg, floor, label] of PAIRS) {
    let line;
    try {
      const back = resolve(`var(${bg})`, theme);
      const r = ratio(over(resolve(`var(${fg})`, theme), back), back);
      const ok = r >= floor;
      if (!ok) failed++;
      line = `${ok ? 'ok  ' : 'FAIL'} ${r.toFixed(2).padStart(5)} >= ${floor}  ${label}`;
    } catch (e) { failed++; line = `FAIL ${label}: ${e.message}`; }
    console.log(`  ${line}`);
  }
}
console.log(failed ? `${failed} pair(s) failed` : `all ${PAIRS.length * 2} pairs pass`);
process.exit(failed ? 1 : 0);
