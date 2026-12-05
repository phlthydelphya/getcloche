'use strict';
// B3-MEDIA-1-E1E4-1. E1: per Chrome process, the COUNT of native log lines that match five ICE
// patterns; E4: an ISO timestamp in front of every PASS: line. Logging only: nothing here waits,
// asserts or changes what the smoke checks.
//
// Capture route. Chrome's --log-file carries only browser-process lines; the renderer's WebRTC
// lines (connection.cc, port.cc, p2p_transport_channel.cc) reach stderr only, and only with the
// vmodule below (probe at Chrome 156: --log-file at --v=1 gave 11300 lines and no ICE line; stderr
// with the vmodule gave them). Playwright does not expose Chrome's stderr, so each launch gets a
// small wrapper executable, written into a private temp folder, that runs the real Chrome with its
// stderr appended to a per-process file. After the run the file is read, every line is passed
// through the redactor of scripts/lib/jvb-diag.cjs before any matching, the counts are printed, and
// the file and the wrapper are deleted. No log line is ever printed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redact } = require('./jvb-diag.cjs');

const PATTERNS = Object.freeze([
  ['403', /code=403/],
  ['kill', /killing connection/],
  ['unknown', /Received non-STUN packet from unknown address/],
  ['unexpected', /Received unexpected data packet/],
  ['pruned', /Connection pruned/],
]);
// --v=0 keeps Chrome's own chatter at INFO; the vmodule raises only the three ICE files to verbose 1.
const FLAGS = Object.freeze(['--enable-logging=stderr', '--v=0', '--vmodule=connection=1,port=1,p2p_transport_channel=1']);
const CHROME_PATHS = Object.freeze(['/opt/google/chrome/chrome', '/opt/google/chrome/google-chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']);

// The real Chrome the wrapper runs: LATCH_CHROME_PATH, else the first known path that is executable.
// On win32 the #!/bin/sh wrapper cannot run, so capture is unsupported there and the loud fallback
// applies (PR #30 F1/F2); the platform is a parameter so tests can assert both branches.
function realChrome(env = process.env, access = p => { fs.accessSync(p, fs.constants.X_OK); return true; }, platform = process.platform) {
  if (platform === 'win32') return null;
  for (const p of [env.LATCH_CHROME_PATH, ...CHROME_PATHS]) {
    if (!p) continue;
    try { if (access(p)) return p; } catch {}
  }
  return null;
}

// Counts over one log text. Every line is redacted before it is matched, so the match sees the same
// text a printed line would, and an address or credential never influences a count. Empty lines are
// not counted in `lines`. The redactor is a parameter only so a test can observe the order (the five
// patterns themselves survive the real redactor unchanged, so counts alone cannot show it).
function countLines(text, redactLine = redact) {
  const counts = Object.fromEntries(PATTERNS.map(([k]) => [k, 0]));
  let lines = 0;
  for (const raw of String(text).split('\n')) {
    if (raw === '') continue;
    lines++;
    const line = redactLine(raw);
    for (const [k, re] of PATTERNS) if (re.test(line)) counts[k]++;
  }
  return { counts, lines };
}

const formatCounts = (name, { counts, lines }) => `chrome-log ${name}: ${PATTERNS.map(([k]) => `${k}=${counts[k]}`).join(' ')} lines=${lines}`;

// E4: one wrapper around console.log that prefixes PASS: lines with the time. Installed once.
function installPassTimestamps(console_ = console, now = () => new Date().toISOString()) {
  if (console_.__latchPassTimestamps) return console_.__latchPassTimestamps;
  const original = console_.log.bind(console_);
  console_.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('PASS:')) return original(`${now()} ${args[0]}`, ...args.slice(1));
    return original(...args);
  };
  console_.__latchPassTimestamps = original;
  return original;
}

// One capture set for a smoke run. `launchOptions(name)` and `launchArgs()` go into chromium.launch;
// `report(name)` prints the counts after that browser closed. Without a real Chrome to wrap, the
// launch falls back to channel 'chrome' with no extra flags and report says so.
function create({ dir = null, chrome = realChrome(), log = console.log } = {}) {
  const base = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'latch-chrome-log-'));
  const names = [];
  const fileOf = name => path.join(base, `chrome-${name}.log`);
  const wrapperOf = name => path.join(base, `chrome-${name}.sh`);
  const safe = name => String(name).replace(/[^A-Za-z0-9_-]/g, '-');
  return {
    capturing: Boolean(chrome),
    names: () => names.slice(),
    launchOptions(name) {
      const n = safe(name);
      if (!names.includes(n)) names.push(n);
      if (!chrome) return { channel: 'chrome' };
      fs.writeFileSync(wrapperOf(n), `#!/bin/sh\nexec "${chrome}" "$@" 2>>"${fileOf(n)}"\n`, { mode: 0o755 });
      return { executablePath: wrapperOf(n) };
    },
    launchArgs: () => (chrome ? FLAGS.slice() : []),
    report(name) {
      const n = safe(name);
      try {
        if (!chrome) { log(`chrome-log ${n}: capture unavailable (no Chrome binary to wrap)`); return; }
        let text;
        try { text = fs.readFileSync(fileOf(n), 'utf8'); } catch { log(`chrome-log ${n}: no log file`); return; }
        log(formatCounts(n, countLines(text)));
      } catch {
        log(`chrome-log ${n}: report failed`);
      } finally {
        for (const f of [fileOf(n), wrapperOf(n)]) { try { fs.unlinkSync(f); } catch {} }
      }
    },
    // Removes the temp folder once every process has been reported.
    close() { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} },
  };
}

module.exports = { create, countLines, formatCounts, installPassTimestamps, realChrome, PATTERNS, FLAGS, CHROME_PATHS };
