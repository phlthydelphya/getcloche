'use strict';
// Every CSS custom property the app reads must be defined somewhere: in design/tokens/tokens.css,
// in the app's own CSS, or set inline from a component. An undefined var() fails silently in the
// browser, so this check fails loudly instead. Run: node design/tokens/check-vars.cjs
const { readFileSync, readdirSync, statSync } = require('node:fs');
const { join, relative } = require('node:path');

const root = join(__dirname, '..', '..');
const walk = (dir, out = []) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'pkg' || name === 'pkg-node' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(css|tsx?)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
};
const files = [...walk(join(root, 'client', 'src')), ...walk(join(root, 'design')), ...walk(join(root, 'client', 'fixtures'))];

const defined = new Set();
const used = new Map();
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(m[1]);
  for (const m of text.matchAll(/['"](--[a-z0-9-]+)['"]\s*[:\],]/gi)) defined.add(m[1]);
  // var(--x) with no fallback is the risky form; var(--x, fallback) degrades on purpose.
  for (const m of text.matchAll(/var\((--[a-z0-9-]+)\s*\)/gi)) {
    if (!used.has(m[1])) used.set(m[1], new Set());
    used.get(m[1]).add(relative(root, f).split('\\').join('/'));
  }
}
const missing = [...used.keys()].filter(v => !defined.has(v)).sort();
for (const v of missing) console.log(`undefined ${v}  (${[...used.get(v)].join(', ')})`);
console.log(missing.length ? `${missing.length} undefined custom propert${missing.length === 1 ? 'y' : 'ies'}` : `all ${used.size} custom properties defined`);
process.exit(missing.length ? 1 : 0);
