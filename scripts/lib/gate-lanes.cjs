'use strict';
// GATE-01 helpers: the gate's steps, the review lane of each changed path, the LAN/CR scrub,
// and step summaries. Lanes follow the board's "Review lanes" (owner, 2026-10-03 04:33 EDT).
// When a path alone can't settle the lane, it gets the stricter one and a note, and the Head
// PM may rule it down in writing.

const RANK = { green: 0, yellow: 1, red: 2 };

// The gate's steps, in order. `count`: a test step must print a test count above zero.
// `when`: the step runs only if a changed path matches; otherwise it is not applicable.
// The Rust steps run first so test:mls and the build use WASM built from the change.
// The two cargo test steps run the mls-wasm native tests, once per feature set: the
// `test-utils` run is what reaches the tests that `cargo test` alone leaves out.
const MLS_CHANGED = /^mls-wasm\//;
const STEPS = [
  { name: 'rust', cmd: 'cargo', args: ['check', '--locked'], cwd: 'mls-wasm', when: MLS_CHANGED },
  { name: 'cargo-test', cmd: 'cargo', args: ['test', '--locked'], cwd: 'mls-wasm', when: MLS_CHANGED, count: true },
  { name: 'cargo-test-test-utils', cmd: 'cargo', args: ['test', '--locked', '--features', 'test-utils'], cwd: 'mls-wasm', when: MLS_CHANGED, count: true },
  { name: 'wasm-node', cmd: 'wasm-pack', args: ['build', '--release', '--target', 'nodejs', '--out-dir', '../client/pkg-node', '--', '--features', 'test-utils'], cwd: 'mls-wasm', when: MLS_CHANGED },
  { name: 'wasm-web', cmd: 'wasm-pack', args: ['build', '--release', '--target', 'web', '--out-dir', '../client/pkg'], cwd: 'mls-wasm', when: MLS_CHANGED },
  { name: 'unit', cmd: 'npm', args: ['test'], count: true },
  { name: 'mls', cmd: 'npm', args: ['run', 'test:mls'], count: true },
  { name: 'scripts', cmd: 'npm', args: ['run', 'test:scripts'], count: true },
  { name: 'shell', cmd: 'npm', args: ['run', 'test:shell'], count: true },
  { name: 'typecheck', cmd: 'npm', args: ['run', 'typecheck'] },
  { name: 'build', cmd: 'npm', args: ['run', 'build'] },
  { name: 'privacy', cmd: 'npm', args: ['run', 'check:privacy'] },
  { name: 'sw', cmd: 'npm', args: ['run', 'check:sw'] },
  { name: 'go-vet', cmd: 'go', args: ['vet', './...'], cwd: 'meet-signal' },
  { name: 'go-race', cmd: 'go', args: ['test', '-race', '-count=1', './...'], cwd: 'meet-signal', count: true },
  { name: 'go-fips', cmd: 'node', args: ['scripts/fips-gate.cjs'], count: true },
];

// The package.json scripts the steps run, their npm pre/post hooks, and `gate` itself.
const GATE_SCRIPTS = [...new Set(STEPS.filter((s) => s.cmd === 'npm').map((s) => (s.args[0] === 'run' ? s.args[1] : s.args[0])).concat('gate'))]
  .flatMap((n) => [n, `pre${n}`, `post${n}`]);

const DEP_FIELDS = [
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'bundleDependencies', 'bundledDependencies', 'overrides',
];

const WEAKEN = 'red if it removes or weakens an assertion; the Head PM may rule it down';

const RED_RULES = [
  [/^mls-wasm\//, 'encryption core'],
  [/^client\/(crypto-worker|mls)\.js$/, 'encryption core'],
  [/^meet-signal\/internal\/(signal|site)\//, 'security core'],
  [/^meet-signal\/internal\/focus\/(limits(_test)?\.go|share_slots_[^/]*\.go)$/, 'caps and limits'],
  [/^client\/src\/admission\//, 'room secret and admission keys'],
  [/^client\/app\.js$/, 'red if it touches keying, epochs, the room secret, storage or admission; the Head PM may rule it yellow'],
  [/^client\/src\/prefs\.ts$/, 'browser storage; the Head PM may rule it yellow'],
  [/^meet-signal\/go\.(mod|sum)$/, 'dependency'],
  [/^package-lock\.json$/, 'dependency'],
  [/^client\/public\/vendor\//, 'vendored dependency'],
  [/^client\/(crypto-worker|app)\.test\.cjs$/, `tests of red code; ${WEAKEN}`],
  [/^scripts\/mls\.test\.cjs$/, `tests of red code; ${WEAKEN}`],
  [/^scripts\/(browser-smoke|storage-audit|advertise-ip|check-privacy|log-audit)(\.test)?\.cjs$/, `security check (CSP, storage, authFailed, LAN, privacy or server logs); ${WEAKEN}`],
  [/^scripts\/lib\/log-audit\.cjs$/, `security check (server logs); ${WEAKEN}`],
  [/^scripts\/(gate(\.test)?\.cjs|lib\/gate-lanes\.cjs)$/, `the gate itself (steps, lanes, LAN scrub); ${WEAKEN}`],
];

const TEST_FILE = /(\.test\.(c?js|mjs|tsx?)|_test\.go)$/;

function depFields(text) {
  const pkg = JSON.parse(text);
  const out = {};
  for (const k of DEP_FIELDS) if (pkg[k] !== undefined) out[k] = pkg[k];
  return JSON.stringify(out);
}

// pkg: { base, head } file texts for a changed package.json (either may be null).
// Red when a dependency field changes, or when a script the gate runs changes: that can
// replace a step's tests and still pass.
function packageJsonLane(pkg) {
  try {
    if (!pkg || pkg.base == null || pkg.head == null) return { lane: 'red', note: 'package.json added or removed' };
    if (depFields(pkg.base) !== depFields(pkg.head)) return { lane: 'red', note: 'dependency fields changed, added or removed' };
    const before = JSON.parse(pkg.base).scripts || {};
    const after = JSON.parse(pkg.head).scripts || {};
    const changed = GATE_SCRIPTS.filter((n) => before[n] !== after[n]);
    if (changed.length) return { lane: 'red', note: `a script the gate runs changed: ${changed.join(', ')}` };
    return { lane: 'yellow', note: 'scripts or config; dependency fields and gate scripts unchanged' };
  } catch {
    return { lane: 'red', note: 'package.json did not parse; treated as a dependency change' };
  }
}

function laneFor(path, ctx = {}) {
  for (const [re, note] of RED_RULES) if (re.test(path)) return { lane: 'red', note };
  if (/(^|\/)package\.json$/.test(path)) return packageJsonLane(ctx.packageJson && ctx.packageJson[path]);
  if (/\.md$/.test(path) || /^(docs|artifacts)\//.test(path)) return { lane: 'green', note: 'docs or evidence' };
  if (/^client\/.*\.css$/.test(path)) return { lane: 'green', note: 'CSS only' };
  if (/^(client|meet-signal|scripts)\//.test(path)) {
    if (TEST_FILE.test(path)) return { lane: 'yellow', note: 'green if the change only adds or tightens tests' };
    return { lane: 'yellow', note: '' };
  }
  // Compose files, JVB config, CI, .gitattributes, .dockerignore, .env.example and the like
  // carry controls (Head PM ruling R1, 2026-10-03).
  return { lane: 'yellow', note: 'config or other file outside the three trees; the Head PM may rule it green' };
}

function overallLane(lanes) {
  let best = 'green';
  for (const l of lanes) if (RANK[l] > RANK[best]) best = l;
  return best;
}

// The stricter of a path's lane under HEAD's rules and under the base's rules, so a change
// can't loosen the rules that classify it. base is null when the base has no rules.
function combineLanes(head, base) {
  if (!base || RANK[base.lane] <= RANK[head.lane]) return head;
  return { lane: base.lane, note: `base rules: ${base.note || base.lane}; HEAD rules say ${head.lane}` };
}

const PRIVATE_IPV4 = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|wasm|woff2?|ttf|otf|task|tflite|bin|gz|tgz|zip|pdf|mp4|webm)$/i;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Counts only. Callers print these numbers and file names, never the matched addresses.
function scrub(buf, advertise = []) {
  let cr = 0;
  for (const b of buf) if (b === 0x0d) cr++;
  const text = buf.toString('latin1');
  const privateHits = (text.match(PRIVATE_IPV4) || []).length;
  let advertiseHits = 0;
  for (const ip of advertise) {
    const re = new RegExp(`(?<![0-9.])${escapeRe(ip)}(?![0-9]|\\.[0-9])`, 'g');
    advertiseHits += (text.match(re) || []).length;
  }
  return { cr, privateHits, advertiseHits };
}

function isBinary(path, buf) {
  if (BINARY_EXT.test(path)) return true;
  return buf.subarray(0, 8000).includes(0);
}

function parseAdvertise(envText) {
  for (const raw of String(envText || '').split(/\r?\n/)) {
    const m = /^\s*JVB_ADVERTISE_IPS\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    const value = m[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    return value.split(/[\s,]+/).filter((s) => IPV4.test(s));
  }
  return [];
}

// A private address in evidence or docs fails the gate; in code it may be a test fixture,
// so it is printed as a warning for the reviewer.
function lanScope(path) {
  return /^(artifacts|docs)\//.test(path) || /\.md$/.test(path) ? 'fail' : 'warn';
}

function summarize(text) {
  const t = String(text).replace(/\r/g, '');
  const node = ['tests', 'pass', 'fail'].map((k) => {
    const m = new RegExp(`^\\S*\\s*${k} (\\d+)$`, 'm').exec(t);
    return m ? `${k} ${m[1]}` : null;
  });
  if (node.every(Boolean)) {
    const skipped = /^\S*\s*skipped (\d+)$/m.exec(t);
    return node.join(', ') + (skipped && skipped[1] !== '0' ? `, skipped ${skipped[1]}` : '');
  }
  const vitest = /^\s*Tests\s+(.+)$/m.exec(t);
  if (vitest) return `Tests ${vitest[1].trim()}`;
  // cargo prints one result line per test binary and for doc-tests; sum them.
  const cargo = [...t.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;/gm)];
  if (cargo.length) {
    const passed = cargo.reduce((n, m) => n + Number(m[1]), 0);
    const failed = cargo.reduce((n, m) => n + Number(m[2]), 0);
    return `cargo ${passed} passed, ${failed} failed`;
  }
  const goOk = (t.match(/^ok\s/gm) || []).length;
  const goFail = (t.match(/^FAIL\s/gm) || []).length;
  if (goOk || goFail) return `go packages ok ${goOk}, FAIL ${goFail}`;
  const tsErr = (t.match(/error TS\d+/g) || []).length;
  const built = /(\d+) modules transformed/.exec(t);
  if (built) return `${built[1]} modules transformed`;
  if (tsErr) return `error TS ${tsErr}`;
  return '';
}

// The number of tests a step ran (node --test, vitest, cargo), or of go packages that
// passed; null when the output has no count line.
function testCount(text) {
  const t = String(text).replace(/\r/g, '');
  const node = /^\S*\s*tests (\d+)$/m.exec(t);
  if (node) return Number(node[1]);
  const vitest = /^\s*Tests\s+.*\((\d+)\)\s*$/m.exec(t);
  if (vitest) return Number(vitest[1]);
  // cargo prints `test result: ok. N passed; ...` per test binary and for doc-tests.
  const cargo = [...t.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;/gm)];
  if (cargo.length) return cargo.reduce((n, m) => n + Number(m[1]), 0);
  return (t.match(/^ok\s/gm) || []).length || null;
}

module.exports = {
  laneFor, overallLane, combineLanes, scrub, isBinary, parseAdvertise, lanScope, summarize, testCount,
  STEPS, GATE_SCRIPTS, RANK,
};
