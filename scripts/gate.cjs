#!/usr/bin/env node
'use strict';
// GATE-01: the gate at the checked-out SHA, as one command.
// Runs every unit suite, typecheck, build, check:privacy, check:sw, go vet and go test -race
// (and, when mls-wasm/ changed, cargo check and both WASM builds first), then the LAN/CR scrub
// on changed files and the review lane of each changed file. A test step that prints no test
// count fails. Lanes use HEAD's rules and the base's rules, and the stricter one wins.
// Each step's full output goes to <log-dir>/<step>.log. The console and <log-dir>/gate.log
// get one line per step, so the record is short enough to read and cite.
//
// usage: node scripts/gate.cjs [--base <ref>] [--log-dir <dir>] [--skip <step,...>] [--allow-dirty]
//   --base     where the changed-file list starts (default: merge-base with origin/main when that ref
//              exists, else with main; on main, HEAD^). No fetch: the gate uses the refs it finds.
//   --skip     steps to leave out, by name; a skipped step is printed and the gate can't PASS
//   The tree must be clean (tracked and untracked) so the results are the SHA's. --allow-dirty
//   runs anyway and marks the record DIRTY.

const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  laneFor, overallLane, combineLanes, scrub, isBinary, parseAdvertise, lanScope, summarize, testCount, STEPS,
} = require('./lib/gate-lanes.cjs');

const ROOT = path.resolve(__dirname, '..');
const RULES = 'scripts/lib/gate-lanes.cjs';

function parseArgs(argv) {
  const opts = { base: null, logDir: null, skip: [], allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--base') opts.base = value();
    else if (a === '--log-dir') opts.logDir = value();
    else if (a === '--skip') opts.skip = value().split(',').filter(Boolean);
    else if (a === '--allow-dirty') opts.allowDirty = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  const names = STEPS.map((s) => s.name);
  for (const s of opts.skip) if (!names.includes(s)) throw new Error(`unknown step: ${s} (steps: ${names.join(', ')})`);
  return opts;
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, ...opts });
}

function tryGit(args) {
  try {
    return git(args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
}

function resolveBase(given) {
  if (given && !/^0+$/.test(given)) {
    const sha = tryGit(['rev-parse', '--verify', `${given}^{commit}`]);
    if (!sha) throw new Error(`--base ${given} is not a commit`);
    return { sha, how: `--base ${given}` };
  }
  const head = tryGit(['rev-parse', 'HEAD']);
  // GATE-BASE-FETCH-1: a stale local main made the changed-file list, the lane lines and the scrub
  // set describe the whole tree (PR 32 review F4). Prefer the remote-tracking main when it exists;
  // nothing is fetched here, so the base is only as fresh as the last fetch.
  const hasOrigin = Boolean(tryGit(['rev-parse', '--verify', 'origin/main^{commit}']));
  const mb = hasOrigin ? tryGit(['merge-base', 'HEAD', 'origin/main']) : tryGit(['merge-base', 'HEAD', 'main']);
  const how = hasOrigin ? 'merge-base with origin/main' : 'merge-base with main (no origin/main)';
  if (mb && mb !== head) return { sha: mb, how };
  const parent = tryGit(['rev-parse', '--verify', 'HEAD^']);
  if (parent) return { sha: parent, how: 'HEAD^ (HEAD is on main)' };
  return { sha: null, how: 'no base (root commit)' };
}

function changedFiles(base) {
  if (!base) return git(['ls-tree', '-r', '--name-only', 'HEAD']).toString().split('\n').filter(Boolean);
  return git(['diff', '--name-only', '--no-renames', base, 'HEAD']).toString().split('\n').filter(Boolean);
}

function blobAt(rev, p) {
  try {
    return git(['show', `${rev}:${p}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function advertiseList() {
  if (process.env.JVB_ADVERTISE_IPS) return { ips: parseAdvertise(`JVB_ADVERTISE_IPS=${process.env.JVB_ADVERTISE_IPS}`), from: 'env' };
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) return { ips: parseAdvertise(fs.readFileSync(envPath, 'utf8')), from: '.env' };
  return { ips: [], from: null };
}

// The base's lane rules, loaded from its committed gate-lanes.cjs; null if it has none.
function rulesAt(rev) {
  const src = blobAt(rev, RULES);
  if (!src) return null;
  try {
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', src.toString('utf8'))(mod, mod.exports, require);
    return typeof mod.exports.laneFor === 'function' ? mod.exports : null;
  } catch {
    return null;
  }
}

function runStep({ name, cmd, args, cwd }, logDir) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, {
    cwd: path.join(ROOT, cwd || '.'),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    // npm is a .cmd shim on Windows; the arguments are the fixed constants above.
    shell: process.platform === 'win32' && cmd === 'npm',
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  });
  const out = `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}\n` : ''}`;
  fs.writeFileSync(path.join(logDir, `${name}.log`), `$ ${[cmd, ...args].join(' ')}  (cwd ${cwd || '.'})\n${out}\nexit ${r.status}\n`);
  return { name, ok: r.status === 0, status: r.status, secs: Math.round((Date.now() - t0) / 1000), summary: summarize(out), out };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sha = git(['rev-parse', 'HEAD']).toString().trim();
  const short = sha.slice(0, 7);
  // The default log dir never overwrites an earlier record at the same SHA.
  let logDir = path.resolve(ROOT, opts.logDir || path.join('artifacts', `gate-${short}`));
  for (let n = 2; !opts.logDir && fs.existsSync(path.join(logDir, 'gate.log')); n++) {
    logDir = path.resolve(ROOT, 'artifacts', `gate-${short}-${n}`);
  }
  fs.mkdirSync(logDir, { recursive: true });
  const record = [];
  const say = (line) => {
    console.log(line);
    record.push(line);
  };
  const failures = [];

  say(`# gate at ${short} (${git(['log', '-1', '--format=%s']).toString().trim().slice(0, 90)}); ${new Date().toISOString()}`);
  const dirty = git(['status', '--porcelain']).toString().split('\n').filter(Boolean);
  if (dirty.length) {
    say(`tree: DIRTY, ${dirty.length} changed or untracked paths; results are not the SHA's`);
    if (!opts.allowDirty) {
      say(`GATE FAIL at ${short}: tree not clean (commit or stash, or pass --allow-dirty)`);
      fs.writeFileSync(path.join(logDir, 'gate.log'), `${record.join('\n')}\n`);
      process.exit(1);
    }
    failures.push('dirty');
  } else {
    say('tree: clean');
  }

  const base = resolveBase(opts.base);
  const files = changedFiles(base.sha);
  say(`changed files: ${files.length} (base ${base.sha ? base.sha.slice(0, 7) : '-'}, ${base.how})`);

  for (const step of STEPS) {
    // The three path-applicable Rust/WASM steps precede unit. A fresh worktree
    // still needs both generated packages when those builds are not applicable.
    if (step.name === 'unit') {
      const required = [
        'client/pkg/latch_mls.js',
        'client/pkg/latch_mls_bg.wasm',
        'client/pkg-node/latch_mls.js',
        'client/pkg-node/latch_mls_bg.wasm',
      ];
      const unavailable = required.filter((p) => {
        try {
          const stat = fs.statSync(path.join(ROOT, p));
          return !stat.isFile() || stat.size === 0;
        } catch {
          return true;
        }
      });
      if (unavailable.length) {
        say(`FAIL wasm-setup: required generated outputs missing, empty or unreadable: ${unavailable.join(', ')}`);
        say(`GATE FAIL at ${short}: wasm-setup`);
        fs.writeFileSync(path.join(logDir, 'gate.log'), `${record.join('\n')}\n`);
        process.exit(1);
      }
      say('PASS wasm-setup: 4 required generated outputs present and non-empty (provenance not checked)');
    }
    if (step.when && !files.some((f) => step.when.test(f))) {
      say(`N/A  ${step.name} (no changed path matches ${step.when})`);
      continue;
    }
    if (opts.skip.includes(step.name)) {
      say(`SKIP ${step.name}`);
      failures.push(`${step.name} (skipped)`);
      continue;
    }
    const r = runStep(step, logDir);
    let why = r.ok ? '' : `, exit ${r.status}`;
    if (r.ok && step.count && !(testCount(r.out) > 0)) why = ', no test count in the output';
    const ok = !why;
    say(`${ok ? 'PASS' : 'FAIL'} ${r.name} (${r.secs}s)${r.summary ? `: ${r.summary}` : ''}${why}`);
    if (!ok) {
      failures.push(r.name);
      const tail = r.out.replace(/\r/g, '').trimEnd().split('\n').slice(-15);
      for (const line of tail) console.log(`    ${line}`);
    }
  }

  // LAN/CR scrub on the committed blobs at HEAD, so the counts are the SHA's. CR is also
  // counted in the working-tree file: `* text=auto` strips CR from the blob at commit, but
  // the working tree must be LF too (CLAUDE.md working agreements).
  const adv = advertiseList();
  let scanned = 0;
  const crFiles = [];
  const advFiles = [];
  const lanFail = [];
  const lanWarn = [];
  for (const p of files) {
    const buf = blobAt('HEAD', p);
    if (!buf || isBinary(p, buf)) continue;
    scanned++;
    const s = scrub(buf, adv.ips);
    const wt = path.join(ROOT, p);
    const wcr = fs.existsSync(wt) ? scrub(fs.readFileSync(wt)).cr : 0;
    if (s.cr || wcr) crFiles.push(`${p} (blob ${s.cr}, working tree ${wcr})`);
    if (s.advertiseHits) advFiles.push(`${p} (${s.advertiseHits})`);
    if (s.privateHits) (lanScope(p) === 'fail' ? lanFail : lanWarn).push(`${p} (${s.privateHits})`);
  }
  const scrubOk = !crFiles.length && !advFiles.length && !lanFail.length;
  say(`${scrubOk ? 'PASS' : 'FAIL'} scrub: ${scanned} text files; CR files ${crFiles.length}; advertise-address files ${adv.ips.length ? `${advFiles.length} (${adv.ips.length} addresses from ${adv.from})` : `not checked (${adv.from ? `no valid address in ${adv.from}` : 'no .env or JVB_ADVERTISE_IPS'})`}; private-IPv4 files in artifacts/docs ${lanFail.length}, in code ${lanWarn.length} (warn)`);
  for (const f of crFiles) say(`    CR ${f}`);
  for (const f of advFiles) say(`    ADVERTISE ${f}`);
  for (const f of lanFail) say(`    PRIVATE ${f}`);
  for (const f of lanWarn) say(`    private (warn, check for a fixture) ${f}`);
  if (!scrubOk) failures.push('scrub');

  // Lane print. It informs the review; it doesn't fail the gate.
  const packageJson = {};
  for (const p of files.filter((f) => /(^|\/)package\.json$/.test(f))) {
    const b = base.sha ? blobAt(base.sha, p) : null;
    const h = blobAt('HEAD', p);
    packageJson[p] = { base: b && b.toString('utf8'), head: h && h.toString('utf8') };
  }
  const baseRules = base.sha ? rulesAt(base.sha) : null;
  if (baseRules) {
    const changed = String(blobAt(base.sha, RULES)) !== String(blobAt('HEAD', RULES));
    say(`lane rules: HEAD and base ${base.sha.slice(0, 7)}, the stricter wins${changed ? ` (${RULES} changed since base)` : ''}`);
  } else {
    say(`lane rules: HEAD only (no loadable ${RULES} at base)`);
  }
  const lanes = files.map((p) => {
    let b = null;
    if (baseRules) {
      try {
        b = baseRules.laneFor(p, { packageJson });
      } catch {
        b = { lane: 'red', note: 'base rules threw' };
      }
    }
    return { p, ...combineLanes(laneFor(p, { packageJson }), b) };
  });
  for (const l of lanes) say(`LANE ${l.lane.toUpperCase().padEnd(6)} ${l.p}${l.note ? `  (${l.note})` : ''}`);
  say(`lane: ${overallLane(lanes.map((l) => l.lane)).toUpperCase()} (strictest changed file)`);

  say(failures.length ? `GATE FAIL at ${short}: ${failures.join(', ')}` : `GATE PASS at ${short}`);
  fs.writeFileSync(path.join(logDir, 'gate.log'), `${record.join('\n')}\n`);
  process.exit(failures.length ? 1 : 0);
}

main();
