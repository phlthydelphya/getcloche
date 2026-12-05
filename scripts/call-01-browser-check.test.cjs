const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// The browser check needs Docker, so its toggle assertions are guarded here.
const check = readFileSync(join(__dirname, 'call-01-browser-check.cjs'), 'utf8');

function step(n) {
  const start = check.indexOf(`// ${n}. `);
  const end = check.indexOf(`// ${n + 1}. `);
  assert.ok(start >= 0 && end > start, `step ${n} block not found`);
  return check.slice(start, end);
}

test('toggles are judged by E2EE counter deltas taken just before and after them', () => {
  const block = step(2);
  const before = block.indexOf('const beforeToggles =');
  const toggles = block.indexOf("for (const name of ['Mic', 'Camera'])");
  const after = block.indexOf('const afterToggles =');
  assert.ok(before >= 0 && before < toggles && toggles < after, 'snapshot, toggles, snapshot in that order');
  for (const counter of ['authFailed', 'notEnabled', 'noKey']) {
    assert.match(block, new RegExp(`assert\\.equal\\(delta\\.${counter}, 0,`));
  }
  assert.match(block, /assert\.ok\(delta\.decoded > 0,/);
});
