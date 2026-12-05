'use strict';
// WCAG 2.x relative-luminance contrast of the scrollbar thumb (rest and hover) against the surfaces it
// sits on, in both themes and on the stage (design/BRAND.md, Space and shape). Values come from
// design/tokens/tokens.json; design/tokens/verify.cjs checks the rest of the palette.
const t = JSON.parse(require('node:fs').readFileSync('design/tokens/tokens.json', 'utf8'));
const lum = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return ((x + 0.05) / (y + 0.05)).toFixed(2); };
for (const theme of ['light', 'dark']) {
  const c = t.color[theme];
  for (const [state, thumb] of [['rest', 'muted'], ['hover', 'ink']]) {
    const on = ['paper', 'wash'].map(s => `${s} ${ratio(c[thumb], c[s])}:1`).join('  ');
    console.log(`${theme} ${state} ${thumb} ${c[thumb]}  ${on}`);
  }
  for (const [state, thumb] of [['rest', 'stage-border'], ['hover', 'stage-ink-muted']]) {
    console.log(`${theme} stage ${state} ${thumb} ${c[thumb]}  stage ${ratio(c[thumb], c.stage)}:1  stage-surface ${ratio(c[thumb], c['stage-surface'])}:1`);
  }
}
