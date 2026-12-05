'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  laneFor, overallLane, combineLanes, scrub, isBinary, parseAdvertise, lanScope, summarize, testCount,
  STEPS, GATE_SCRIPTS,
} = require('./lib/gate-lanes.cjs');

const lane = (p, ctx) => laneFor(p, ctx).lane;

test('red lane: the encryption and security core by path', () => {
  for (const p of [
    'mls-wasm/src/lib.rs',
    'mls-wasm/Cargo.lock',
    'client/crypto-worker.js',
    'client/mls.js',
    'meet-signal/internal/signal/hub.go',
    'meet-signal/internal/signal/hub_test.go',
    'meet-signal/internal/site/rooms.go',
    'meet-signal/internal/focus/limits.go',
    'meet-signal/internal/focus/limits_test.go',
    'meet-signal/internal/focus/share_slots_linux.go',
    'client/src/admission/secret.ts',
    'client/src/admission/keys.ts',
    'client/src/admission/keys.test.ts',
    'meet-signal/go.mod',
    'meet-signal/go.sum',
    'package-lock.json',
    'client/public/vendor/obscura/src/engine/renderer.js',
  ]) assert.equal(lane(p), 'red', p);
});

test('red lane, stricter by default: app.js and the tests and checks that guard red code', () => {
  for (const p of [
    'client/app.js',
    'client/app.test.cjs',
    'client/crypto-worker.test.cjs',
    'scripts/mls.test.cjs',
    'scripts/browser-smoke.cjs',
    'scripts/browser-smoke.test.cjs',
    'scripts/storage-audit.cjs',
    'scripts/advertise-ip.cjs',
    'scripts/check-privacy.cjs',
    'client/src/prefs.ts',
    'scripts/gate.cjs',
    'scripts/gate.test.cjs',
    'scripts/lib/gate-lanes.cjs',
  ]) {
    const r = laneFor(p);
    assert.equal(r.lane, 'red', p);
    assert.match(r.note, /may rule/, p);
  }
});

test('yellow lane: the rest of client/, meet-signal/ and scripts/', () => {
  for (const p of [
    'client/src/meeting/layout/LayoutControls.tsx',
    'client/vite.config.ts',
    'meet-signal/internal/focus/bridge.go',
    'meet-signal/cmd/meet-signal/main.go',
    'meet-signal/Dockerfile',
    'client/src/tier/config.ts',
    'scripts/lib/smoke-blur.cjs',
  ]) assert.equal(lane(p), 'yellow', p);
});

test('yellow lane: config outside the three trees carries controls (R1), may be ruled green', () => {
  for (const p of [
    'docker-compose.yml',
    'docker-compose.test.yml',
    'jvb/custom-jvb.conf',
    '.github/workflows/gate.yml',
    '.gitattributes',
    '.gitignore',
    '.dockerignore',
    '.env.example',
    'design-assets/logo.png',
  ]) {
    const r = laneFor(p);
    assert.equal(r.lane, 'yellow', p);
    assert.match(r.note, /may rule it green/, p);
  }
});

test('a yellow test file says it may be green', () => {
  const r = laneFor('client/src/meeting/layout/LayoutControls.test.tsx');
  assert.equal(r.lane, 'yellow');
  assert.match(r.note, /adds or tightens/);
  assert.equal(laneFor('meet-signal/internal/focus/bridge_test.go').lane, 'yellow');
});

test('green lane: docs, evidence and CSS', () => {
  for (const p of [
    'docs/superpowers/plans/2026-09-20-rc1.md',
    'docs/design/mock.png',
    'README.md',
    'client/src/meeting/README.md',
    'artifacts/gate-abc1234/gate.log',
    'client/src/styles/app.css',
  ]) assert.equal(lane(p), 'green', p);
});

test('package.json: yellow when other scripts change, red when a dependency field or a gate script changes', () => {
  const scripts = { test: 'a', 'test:scripts': 's', 'test:load': 'l' };
  const pkg = (s, extra = {}) => JSON.stringify({ scripts: { ...scripts, ...s }, devDependencies: { vite: '^5.0.0' }, ...extra });
  const base = pkg({});
  const ctx = (head) => ({ packageJson: { 'package.json': { base, head } } });
  const r = (head) => laneFor('package.json', ctx(head));
  assert.equal(r(pkg({ 'test:load': 'l2' })).lane, 'yellow');
  assert.equal(r(pkg({ test: 'node -e 0' })).lane, 'red');
  assert.match(r(pkg({ test: 'node -e 0' })).note, /gate runs changed: test$/);
  assert.equal(r(pkg({ 'test:scripts': 's2' })).lane, 'red');
  assert.equal(r(pkg({ pretest: 'x' })).lane, 'red');
  assert.equal(r(pkg({ gate: 'x' })).lane, 'red');
  const depBump = JSON.stringify({ scripts, devDependencies: { vite: '^5.1.0' } });
  const depAdded = pkg({}, { overrides: { x: '1' } });
  assert.equal(lane('package.json', ctx(depBump)), 'red');
  assert.equal(lane('package.json', ctx(depAdded)), 'red');
  assert.equal(lane('package.json', ctx('{not json')), 'red');
  assert.equal(lane('package.json', { packageJson: { 'package.json': { base: null, head: base } } }), 'red');
  assert.match(laneFor('package.json', { packageJson: { 'package.json': { base: null, head: base } } }).note, /added or removed/);
  assert.equal(lane('package.json'), 'red');
});

test('overall lane is the strictest file lane', () => {
  assert.equal(overallLane([]), 'green');
  assert.equal(overallLane(['green', 'yellow', 'green']), 'yellow');
  assert.equal(overallLane(['yellow', 'red', 'green']), 'red');
});

test('combineLanes: the base rules can make a lane stricter, never looser', () => {
  const g = { lane: 'green', note: '' };
  const y = { lane: 'yellow', note: '' };
  const red = { lane: 'red', note: 'encryption core' };
  assert.equal(combineLanes(g, red).lane, 'red');
  assert.match(combineLanes(g, red).note, /base rules: encryption core; HEAD rules say green/);
  assert.equal(combineLanes(red, g), red);
  assert.equal(combineLanes(y, y), y);
  assert.equal(combineLanes(g, null), g);
});

test('steps: every npm script a step runs is a gate script; test steps need a count; Rust runs first, only for mls-wasm/', () => {
  for (const s of STEPS.filter((x) => x.cmd === 'npm')) {
    const name = s.args[0] === 'run' ? s.args[1] : s.args[0];
    assert.ok(GATE_SCRIPTS.includes(name), name);
  }
  for (const n of ['test', 'pretest', 'posttest', 'test:shell', 'pretest:shell', 'build', 'gate']) assert.ok(GATE_SCRIPTS.includes(n), n);
  assert.deepEqual(STEPS.filter((s) => s.count).map((s) => s.name),
    ['cargo-test', 'cargo-test-test-utils', 'unit', 'mls', 'scripts', 'shell', 'go-race', 'go-fips']);
  const names = STEPS.map((s) => s.name);
  const rust = STEPS.filter((s) => s.when);
  assert.deepEqual(rust.map((s) => s.name), ['rust', 'cargo-test', 'cargo-test-test-utils', 'wasm-node', 'wasm-web']);
  for (const s of rust) {
    assert.ok(names.indexOf(s.name) < names.indexOf('mls') && names.indexOf(s.name) < names.indexOf('build'), s.name);
    assert.ok(s.when.test('mls-wasm/src/lib.rs') && !s.when.test('client/mls.js'), s.name);
  }
});

// A guard on the change itself: the native mls-wasm tests are only in the gate through
// these two steps, so removing either one from STEPS must fail here.
test('cargo test steps run the mls-wasm native tests, once per feature set, and are counted', () => {
  for (const want of [
    { name: 'cargo-test', args: ['test', '--locked'] },
    { name: 'cargo-test-test-utils', args: ['test', '--locked', '--features', 'test-utils'] },
  ]) {
    const step = STEPS.find((s) => s.name === want.name);
    assert.ok(step, `${want.name} must be a gate step`);
    assert.equal(step.cmd, 'cargo', want.name);
    assert.deepEqual(step.args, want.args, want.name);
    assert.equal(step.cwd, 'mls-wasm', want.name);
    assert.equal(step.count, true, `${want.name} must fail the gate when it reports no tests`);
    const rustWhen = STEPS.find((s) => s.name === 'rust').when;
    assert.equal(String(step.when), String(rustWhen), `${want.name} must run on the same changed paths as the rust step`);
  }
});

test('testCount reads the count line, or null when there is none', () => {
  assert.equal(testCount('ℹ tests 35\r\nℹ pass 35\r\n'), 35);
  assert.equal(testCount('ℹ tests 0\n'), 0);
  assert.equal(testCount('      Tests  475 passed (475)\n'), 475);
  assert.equal(testCount('      Tests  1 failed | 4 passed (5)\n'), 5);
  assert.equal(testCount('ok  \tlatch/a\t1s\nok  \tlatch/b\t2s\n?   \tlatch/c\t[no test files]\n'), 2);
  assert.equal(testCount('?   \tlatch/c\t[no test files]\n'), null);
  assert.equal(testCount('> node -e 0\n'), null);
  assert.equal(testCount(''), null);
});

// The lines below are copied verbatim from real `cargo test` output in mls-wasm: the
// run without the feature prints 36 passed, the `--features test-utils` run prints 51,
// and each run ends with a second, doc-test result line that reports 0 passed.
test('testCount reads cargo test result lines, summing every binary and doc-tests', () => {
  const run = (lines) => lines.join('\n');
  const docTests = 'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s';
  assert.equal(testCount(run([
    'running 36 tests',
    'test result: ok. 36 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.87s',
    'running 0 tests',
    docTests,
  ])), 36);
  assert.equal(testCount(run([
    'running 51 tests',
    'test result: ok. 51 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 3.81s',
    'running 0 tests',
    docTests,
  ])), 51);
  // A run that reports no tests must count zero, so a `count: true` step fails.
  assert.equal(testCount(run(['running 0 tests', docTests])), 0);
  // Failure output still reports its passed count; the step fails on the exit code.
  assert.equal(testCount('test result: FAILED. 35 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 4.00s'), 35);
  assert.equal(summarize(run([
    'running 36 tests',
    'test result: ok. 36 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 5.87s',
    docTests,
  ])), 'cargo 36 passed, 0 failed');
});

test('scrub counts CR bytes', () => {
  assert.equal(scrub(Buffer.from('a\r\nb\r\n')).cr, 2);
  assert.equal(scrub(Buffer.from('a\nb\n')).cr, 0);
});

test('scrub counts private IPv4 addresses and skips placeholders and public ranges', () => {
  const hits = (s) => scrub(Buffer.from(s)).privateHits;
  assert.equal(hits('ice 192.168.1.20 and 10.0.0.7 and 172.16.4.2 and 172.31.255.1'), 4);
  assert.equal(hits('192.168.x.x, 10.x.y.z, 172.15.0.1, 172.32.0.1, 8.8.8.8'), 0);
});

test('scrub matches advertise addresses exactly, not as a prefix of a longer address', () => {
  const adv = ['10.0.0.1'];
  const hits = (s) => scrub(Buffer.from(s), adv).advertiseHits;
  assert.equal(hits('host 10.0.0.1:10000 and 10.0.0.1.'), 2);
  assert.equal(hits('10.0.0.12 110.0.0.1 10.0.0.1.5'), 0);
  assert.equal(scrub(Buffer.from('10x0x0x1'), adv).advertiseHits, 0);
});

test('parseAdvertise reads JVB_ADVERTISE_IPS from .env text', () => {
  assert.deepEqual(parseAdvertise('A=1\r\nJVB_ADVERTISE_IPS="10.0.0.1, 192.168.1.2" # lan\r\n'), ['10.0.0.1', '192.168.1.2']);
  assert.deepEqual(parseAdvertise('JVB_ADVERTISE_IPS=10.0.0.1'), ['10.0.0.1']);
  assert.deepEqual(parseAdvertise('# JVB_ADVERTISE_IPS=10.0.0.1\nX=2'), []);
  assert.deepEqual(parseAdvertise(''), []);
});

test('isBinary by extension or NUL byte', () => {
  assert.equal(isBinary('a.png', Buffer.from('x')), true);
  assert.equal(isBinary('a.txt', Buffer.from([0x61, 0x00, 0x62])), true);
  assert.equal(isBinary('a.txt', Buffer.from('plain')), false);
});

test('lanScope: evidence and docs fail, code warns', () => {
  assert.equal(lanScope('artifacts/x/run.log'), 'fail');
  assert.equal(lanScope('docs/a.md'), 'fail');
  assert.equal(lanScope('README.md'), 'fail');
  assert.equal(lanScope('scripts/advertise-ip.test.cjs'), 'warn');
});

test('summarize picks the count line for each tool', () => {
  assert.equal(summarize('x\r\nℹ tests 35\r\nℹ suites 0\r\nℹ pass 35\r\nℹ fail 0\r\nℹ skipped 0\r\n'), 'tests 35, pass 35, fail 0');
  assert.equal(summarize('ℹ tests 269\nℹ pass 265\nℹ fail 0\nℹ skipped 4\n'), 'tests 269, pass 265, fail 0, skipped 4');
  assert.equal(summarize(' Test Files  59 passed (59)\n      Tests  506 passed (506)\n'), 'Tests 506 passed (506)');
  assert.equal(summarize('ok  \tlatch/meet-signal/internal/focus\t3.1s\nFAIL\tlatch/x\t1s\n'), 'go packages ok 1, FAIL 1');
  assert.equal(summarize('src/a.ts(1,2): error TS2304: x\nsrc/b.ts(3,4): error TS2304: y\n'), 'error TS 2');
  assert.equal(summarize('✓ 93 modules transformed.\n'), '93 modules transformed');
  assert.equal(summarize(''), '');
});

// Exercise the real gate orchestration without launching any commands. Filesystem
// and git/step results are deterministic; writes retain the gate's evidence log.
const WASM_OUTPUTS = [
  'client/pkg/latch_mls.js',
  'client/pkg/latch_mls_bg.wasm',
  'client/pkg-node/latch_mls.js',
  'client/pkg-node/latch_mls_bg.wasm',
];
function runFixtureGate({ invalid, kind = 'missing', builds = false, generate = false, failStep = null, originMain = null, mainBase = null } = {}) {
  const root = path.resolve(__dirname, '..');
  const sha = '1234567890123456789012345678901234567890';
  const parent = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
  const outputs = new Map(WASM_OUTPUTS.map((p) => [path.join(root, p), { size: 1, isFile: () => true }]));
  if (invalid) {
    const p = path.join(root, invalid);
    if (kind === 'missing' || kind === 'unreadable') outputs.delete(p);
    else outputs.set(p, { size: kind === 'empty' ? 0 : 1, isFile: () => kind !== 'directory' });
  }
  const events = [];
  const writes = new Map();
  const lines = [];
  const steps = [];
  let exitCode;
  const stopped = {};
  const child = {
    execFileSync(cmd, args) {
      assert.equal(cmd, 'git');
      const command = args.join(' ');
      if (command === 'rev-parse HEAD') return Buffer.from(sha);
      // GATE-BASE-FETCH-1: `originMain` is the sha the remote-tracking main merge-base resolves to, or
      // null when the fixture has no origin/main (the verify then fails like git does); `mainBase` is
      // the local main merge-base (defaults to HEAD, which sends the gate to HEAD^ as before).
      if (command === 'rev-parse --verify origin/main^{commit}') { if (originMain) return Buffer.from(originMain); throw new Error('fixture has no origin/main'); }
      if (command === 'merge-base HEAD origin/main') { if (originMain) return Buffer.from(originMain); throw new Error('fixture has no origin/main'); }
      if (command === 'merge-base HEAD main') return Buffer.from(mainBase || sha);
      if (command === 'rev-parse --verify HEAD^') return Buffer.from(parent);
      if (command === 'log -1 --format=%s') return Buffer.from('synthetic fixture');
      if (command === 'status --porcelain') return Buffer.from('');
      if (args[0] === 'diff') return Buffer.from(builds ? 'mls-wasm/src/lib.rs\n' : 'client/app.js\n');
      if (args[0] === 'show') throw new Error('fixture has no blobs');
      throw new Error(`unexpected fixture git call: ${command}`);
    },
    spawnSync(cmd, args) {
      const step = STEPS.find((s) => s.cmd === cmd && s.args.join(' ') === args.join(' '));
      assert.ok(step, 'only existing step definitions may run');
      steps.push(step.name);
      events.push(step.name);
      if (generate && step.name === 'wasm-web') {
        for (const p of WASM_OUTPUTS) outputs.set(path.join(root, p), { size: 1, isFile: () => true });
      }
      return { status: step.name === failStep ? 1 : 0, stdout: 'ℹ tests 1\nℹ pass 1\n', stderr: '' };
    },
  };
  const fixtureFs = {
    existsSync: () => false,
    mkdirSync() {},
    statSync(p) {
      events.push(`stat:${path.relative(root, p).split(path.sep).join('/')}`);
      if (!outputs.has(p)) throw new Error(kind === 'unreadable' ? 'fixture access refused' : 'fixture missing');
      return outputs.get(p);
    },
    writeFileSync(p, text) { writes.set(path.basename(p), text); },
  };
  try {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'gate.cjs'), 'utf8'), {
      __dirname,
      Buffer,
      console: { log: (line) => lines.push(line) },
      process: {
        argv: ['node', 'gate.cjs', '--log-dir', path.join(root, 'fixture-log')],
        env: {}, platform: process.platform,
        exit(code) { exitCode = code; throw stopped; },
      },
      require(name) {
        if (name === 'node:child_process') return child;
        if (name === 'node:fs') return fixtureFs;
        if (name === 'node:path') return path;
        if (name === './lib/gate-lanes.cjs') return require(name);
        throw new Error(`unexpected fixture require: ${name}`);
      },
    });
  } catch (error) {
    if (error !== stopped) throw error;
  }
  return { exitCode, steps, events, log: writes.get('gate.log'), console: lines.join('\n') };
}

for (const output of WASM_OUTPUTS) {
  for (const kind of ['missing', 'empty', 'directory', 'unreadable']) {
    test(`WASM setup refuses ${kind} ${output} before dependent checks`, () => {
      const result = runFixtureGate({ invalid: output, kind });
      assert.equal(result.exitCode, 1, 'setup refusal must exit nonzero');
      assert.deepEqual(result.steps, [], 'dependent checks must not start');
      assert.match(result.log, /^FAIL wasm-setup:/m, 'setup failure must be recorded');
      assert.ok(result.log.includes(output), 'record must name the unavailable fixed output');
      assert.match(result.log, /^GATE FAIL at 1234567: wasm-setup$/m, 'record must retain final refusal');
      assert.doesNotMatch(result.log, /^PASS /m, 'unrun checks must not be reported passing');
    });
  }
}

test('WASM setup accepts complete packages without changing non-applicable builds or checks', () => {
  const result = runFixtureGate();
  assert.equal(result.exitCode, 0, 'complete packages must allow success');
  assert.deepEqual(result.steps, STEPS.filter((s) => !s.when).map((s) => s.name), 'all existing dependent checks must run');
  assert.deepEqual(result.events.slice(0, 4), WASM_OUTPUTS.map((p) => `stat:${p}`), 'both packages must be checked before the first dependent step');
  assert.match(result.log, /^PASS wasm-setup:/m, 'successful setup must be recorded');
  assert.match(result.log, /^GATE PASS at 1234567$/m, 'the existing gate result must be preserved');
});

test('WASM setup checks generated files after applicable builds and before dependent checks', () => {
  const result = runFixtureGate({ invalid: WASM_OUTPUTS[0], builds: true, generate: true });
  assert.equal(result.exitCode, 0, 'applicable builds may supply missing packages');
  assert.deepEqual(result.steps, STEPS.map((s) => s.name), 'applicable builds and all checks must retain their order');
  assert.deepEqual(result.events.slice(0, 10), ['rust', 'cargo-test', 'cargo-test-test-utils', 'wasm-node', 'wasm-web', ...WASM_OUTPUTS.map((p) => `stat:${p}`), 'unit'], 'preflight must run between builds and consumers');
});

test('WASM setup stops consumers if applicable builds leave an output missing', () => {
  const result = runFixtureGate({ invalid: WASM_OUTPUTS[3], builds: true });
  assert.equal(result.exitCode, 1, 'missing build output must fail setup');
  assert.deepEqual(result.steps, ['rust', 'cargo-test', 'cargo-test-test-utils', 'wasm-node', 'wasm-web'], 'no dependent checks may run after missing build output');
  assert.match(result.log, /^GATE FAIL at 1234567: wasm-setup$/m);
});

test('WASM setup success does not hide a later failing check', () => {
  const result = runFixtureGate({ failStep: 'unit' });
  assert.equal(result.exitCode, 1, 'existing check failures must remain failures');
  assert.match(result.log, /^PASS wasm-setup:/m);
  assert.match(result.log, /^FAIL unit /m);
  assert.match(result.log, /^GATE FAIL at 1234567: unit$/m);
});

// GATE-BASE-FETCH-1 (PR 32 review F4): the default base prefers the remote-tracking main, so a
// stale local main cannot widen the changed-file list; without origin/main the old path is kept.
test('GATE-BASE-FETCH-1: with origin/main present the default base is its merge-base and the record says so', () => {
  const originMain = 'c149778447467484b5ccb2244aedac91acd95582';
  const mainBase = '8f9d4cac8f9d4cac8f9d4cac8f9d4cac8f9d4cac';
  const result = runFixtureGate({ originMain, mainBase });
  const line = result.log.split('\n')[2];
  assert.equal(line, `changed files: 1 (base ${originMain.slice(0, 7)}, merge-base with origin/main)`);
});

test('GATE-BASE-FETCH-1: without origin/main the default base falls back to the local main merge-base and the record says why', () => {
  const mainBase = '8f9d4cac8f9d4cac8f9d4cac8f9d4cac8f9d4cac';
  const result = runFixtureGate({ originMain: null, mainBase });
  const line = result.log.split('\n')[2];
  assert.equal(line, `changed files: 1 (base ${mainBase.slice(0, 7)}, merge-base with main (no origin/main))`);
});
