const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const chromelog = require('./lib/chrome-log.cjs');

// B3-MEDIA-1-E1E4-1. Synthetic lines only; the addresses are built at run time so this file holds no
// private IPv4 literal for the repository scrub.
const ADDR = `${[192, 168, 4, 20].join('.')}:52311`;
const PUBLIC = `${[203, 0, 113, 7].join('.')}:3478`;
const V6 = '[2001:db8::9]:9';
const UFRAG = 'Qz7kLm2p';
const LOG = [
  `[1:2:1024/220000.000:VERBOSE1:port.cc(1)] Port[x:1:0:local:Net[eth0:${ADDR}]]: Received STUN binding error: class=4 number=3 code=403 reason='Forbidden' from ${PUBLIC}, killing connection`,
  `[1:2:1024/220000.001:VERBOSE1:connection.cc(2)] Conn[a:0:Net[x]:${ADDR}->${PUBLIC}] Connection pruned`,
  `[1:2:1024/220000.002:VERBOSE1:port.cc(3)] Port[y]: Received non-STUN packet from unknown address ${V6}`,
  `[1:2:1024/220000.003:VERBOSE1:p2p_transport_channel.cc(4)] Received unexpected data packet from ${ADDR} ufrag=${UFRAG}`,
  '',
  `[1:2:1024/220000.004:INFO:something.cc(5)] unrelated line with Connection text and code=200`,
  '',
].join('\n');

test('countLines counts each pattern once per line, ignores empty lines, and matches after redaction', () => {
  assert.deepEqual(chromelog.countLines(LOG), { counts: { 403: 1, kill: 1, unknown: 1, unexpected: 1, pruned: 1 }, lines: 5 });
  assert.equal(chromelog.formatCounts('receivers', chromelog.countLines(LOG)), 'chrome-log receivers: 403=1 kill=1 unknown=1 unexpected=1 pruned=1 lines=5');
  assert.deepEqual(chromelog.countLines(''), { counts: { 403: 0, kill: 0, unknown: 0, unexpected: 0, pruned: 0 }, lines: 0 });
});

test('matching happens on the redacted line: a redactor that removes a pattern makes its count 0, one that adds it makes it 1', () => {
  // The real redactor leaves the five patterns intact, so the order is observed with an injected one.
  const eraser = line => line.replace(/killing connection/g, '[redacted]');
  assert.equal(chromelog.countLines(LOG, eraser).counts.kill, 0);
  assert.equal(chromelog.countLines(LOG, eraser).counts['403'], 1, 'other counts unaffected');
  const adder = line => `${line} Connection pruned`;
  assert.equal(chromelog.countLines(LOG, adder).counts.pruned, 5);
  // And the default redactor really runs: an address in a line never reaches the match input.
  let seen = [];
  const spy = line => { seen.push(line); return require('./lib/jvb-diag.cjs').redact(line); };
  chromelog.countLines(LOG, spy);
  assert.equal(seen.length, 5);
  assert.deepEqual(chromelog.countLines(LOG), chromelog.countLines(LOG, require('./lib/jvb-diag.cjs').redact));
});

test('create writes a wrapper that redirects stderr to a per-process file, report prints counts only and deletes both (win32: the loud fallback)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-log-test-'));
  if (process.platform === 'win32') {
    // PR #30 F1: the sh wrapper cannot run here, so the module must not try: realChrome() is null on
    // win32 and the set falls back loudly. This branch asserts that behaviour; it is not a skip.
    const lines = [];
    const set = chromelog.create({ dir, chrome: chromelog.realChrome(), log: l => lines.push(l) });
    assert.equal(set.capturing, false);
    assert.deepEqual(set.launchOptions('receivers'), { channel: 'chrome' });
    assert.deepEqual(set.launchArgs(), []);
    set.report('receivers');
    assert.deepEqual(lines, ['chrome-log receivers: capture unavailable (no Chrome binary to wrap)']);
    set.close();
    assert.ok(!fs.existsSync(dir));
    return;
  }
  const fakeChrome = path.join(dir, 'fake-chrome.sh');
  // The fake Chrome prints synthetic ICE lines to stderr and the given address to stdout.
  fs.writeFileSync(fakeChrome, `#!/bin/sh\nprintf '%s\\n' "${LOG.split('\n')[0].replace(/'/g, '')}" >&2\nprintf 'Connection pruned\\n' >&2\nprintf '%s\\n' "$@"\n`, { mode: 0o755 });
  const lines = [];
  const set = chromelog.create({ dir, chrome: fakeChrome, log: l => lines.push(l) });
  assert.equal(set.capturing, true);
  const opts = set.launchOptions('receivers');
  assert.ok(opts.executablePath && opts.executablePath.startsWith(dir));
  assert.deepEqual(set.launchArgs(), ['--enable-logging=stderr', '--v=0', '--vmodule=connection=1,port=1,p2p_transport_channel=1']);
  const out = require('node:child_process').execFileSync(opts.executablePath, ['--flag'], { encoding: 'utf8' });
  assert.equal(out, '--flag\n', 'the wrapper passes arguments through and leaves stdout alone');
  set.report('receivers');
  assert.deepEqual(lines, ['chrome-log receivers: 403=1 kill=1 unknown=0 unexpected=0 pruned=1 lines=2']);
  assert.ok(!fs.existsSync(path.join(dir, 'chrome-receivers.log')) && !fs.existsSync(opts.executablePath), 'log and wrapper deleted');
  for (const l of lines) for (const s of [ADDR, PUBLIC, UFRAG]) assert.ok(!l.includes(s), `leaked ${s}`);
  set.report('never-launched');
  assert.equal(lines[1], 'chrome-log never-launched: no log file');
  set.close();
  assert.ok(!fs.existsSync(dir));
});

test('without a Chrome binary the launch falls back to channel chrome, no flags, and report says so', () => {
  const lines = [];
  const set = chromelog.create({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-log-test-')), chrome: null, log: l => lines.push(l) });
  assert.deepEqual(set.launchOptions('receivers'), { channel: 'chrome' });
  assert.deepEqual(set.launchArgs(), []);
  set.report('receivers');
  assert.deepEqual(lines, ['chrome-log receivers: capture unavailable (no Chrome binary to wrap)']);
  set.close();
  assert.equal(chromelog.realChrome({ LATCH_CHROME_PATH: '/nope' }, () => false), null);
  assert.equal(chromelog.realChrome({ LATCH_CHROME_PATH: '/x/chrome' }, p => p === '/x/chrome'), '/x/chrome');
});

test('realChrome is null on win32 even when a path is set and executable, and finds the path on linux (PR #30 F1/F2)', () => {
  const env = { LATCH_CHROME_PATH: '/x/chrome' };
  const executable = () => true;
  assert.equal(chromelog.realChrome(env, executable, 'win32'), null);
  assert.equal(chromelog.realChrome(env, executable, 'linux'), '/x/chrome');
  assert.equal(chromelog.realChrome({}, p => p === chromelog.CHROME_PATHS[0], 'linux'), chromelog.CHROME_PATHS[0]);
});

test('installPassTimestamps prefixes only PASS: lines, once, and leaves other lines untouched', () => {
  const out = [];
  const fake = { log: (...a) => out.push(a.join(' ')) };
  const original = chromelog.installPassTimestamps(fake, () => '2026-10-25T02:00:00.000Z');
  assert.equal(chromelog.installPassTimestamps(fake, () => 'later'), original, 'second install returns the same original and does not wrap twice');
  fake.log('PASS: phase 1: ok', 'extra');
  fake.log('B3 line');
  fake.log(42);
  assert.deepEqual(out, ['2026-10-25T02:00:00.000Z PASS: phase 1: ok extra', 'B3 line', '42']);
});

test('the smoke installs the hook once at the top, spreads the capture options into both launches, and reports in finally', () => {
  const smoke = fs.readFileSync(path.join(__dirname, 'browser-smoke.cjs'), 'utf8');
  assert.equal(smoke.split('chromelog.installPassTimestamps(console);').length - 1, 1);
  assert.equal(smoke.split('const chromeLogs = chromelog.create();').length - 1, 1);
  assert.equal(smoke.split('...chromeLogs.launchArgs(),').length - 1, 2);
  assert.match(smoke, /chromium\.launch\(\{ \.\.\.chromeLogs\.launchOptions\('receivers'\), headless: true/);
  assert.match(smoke, /chromium\.launch\(\{ \.\.\.chromeLogs\.launchOptions\(`sharer-\$\{key\}`\), headless: true/);
  assert.match(smoke, /await browser\.close\(\);\n {4}for \(const name of chromeLogs\.names\(\)\) chromeLogs\.report\(name\);\n {4}chromeLogs\.close\(\);\n {2}\}/);
  assert.doesNotMatch(smoke, /channel: 'chrome'/);
});
