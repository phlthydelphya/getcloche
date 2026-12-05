#!/usr/bin/env node
'use strict';
// Known-vulnerability scans for everything Cloche ships (security truth pass, 2026-12-04):
// govulncheck over the two Go services, built with the Go release the shipped images use;
// cargo audit over the MLS WebAssembly crate (its reviewed ignores, each with a reason, are in
// mls-wasm/.cargo/audit.toml); npm audit over the packages that ship in the web client; and the
// security contact (security.txt) at least 30 days from expiring.
// Exit 0 only when nothing unreviewed is found. Run: npm run security:scan
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** Reachable Go findings accepted after review: each says why the shipped code is not at risk.
    Remove an entry when its fix ships. */
const ACCEPTED_GO = {
  'GO-2026-6278':
    'gorilla/websocket v1.5.3 makes client mask keys with math/rand. meet-signal masks frames only on ' +
    'its own ws:// dial to the bridge on the private network; masking protects intermediary caches, ' +
    'and that path has none. FIPS-01 D3(a) pins v1.5.3, whose Dial and Upgrade were reviewed, until a ' +
    'tagged release is reviewed. Reviewed 2026-12-04.',
};

/** Splits a stream of concatenated JSON objects (govulncheck -format json) into objects. */
function parseStream(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) out.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  return out;
}

/** The OSV ids govulncheck found reachable: findings whose trace names a called function. */
function reachable(objects) {
  const ids = new Set();
  for (const o of objects) {
    const f = o.finding;
    if (f && Array.isArray(f.trace) && f.trace.some(step => step.function)) ids.add(f.osv);
  }
  return [...ids].sort();
}

/** The Go release the shipped images build with, read from meet-signal/Dockerfile. */
function shippedGo() {
  const docker = fs.readFileSync(path.join(ROOT, 'meet-signal/Dockerfile'), 'utf8');
  const m = docker.match(/FROM golang:(\d+\.\d+\.\d+)-alpine@/);
  if (!m) throw new Error('no pinned golang image in meet-signal/Dockerfile');
  return `go${m[1]}`;
}

const SECURITY_TXT = path.join(ROOT, 'client/public/.well-known/security.txt');

/** security.txt (RFC 9116) as field name to list of values; comments and blank lines skipped. */
function securityTxtFields(text) {
  const fields = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Za-z-]+):\s*(.+?)\s*$/);
    if (m) (fields[m[1].toLowerCase()] ||= []).push(m[2]);
  }
  return fields;
}

/** Days until security.txt's Expires, at `now`. RFC 9116 makes a stale file void. */
function securityTxtDaysLeft(text, now = Date.now()) {
  const [expires] = securityTxtFields(text).expires || [];
  const t = Date.parse(expires);
  if (!expires || Number.isNaN(t)) throw new Error('security.txt has no valid Expires');
  return Math.floor((t - now) / 86400000);
}

function run(cmd, args, cwd, env = process.env) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 256 << 20 });
}

function main() {
  let failed = false;
  const fail = message => {
    console.error(message);
    failed = true;
  };

  // The standard library is scanned at the release the images use, not whatever Go is installed.
  const env = { ...process.env, GOTOOLCHAIN: shippedGo() };
  console.log(`Go: ${run('go', ['env', 'GOVERSION'], ROOT, env).stdout.trim()} (shipped ${env.GOTOOLCHAIN})`);
  for (const dir of ['meet-signal', 'deploy/beta-gate']) {
    const r = run('govulncheck', ['-format', 'json', './...'], path.join(ROOT, dir), env);
    if (r.error || !r.stdout) {
      fail(`govulncheck could not scan ${dir}: ${r.error ? r.error.message : r.stderr.trim()}`);
      continue;
    }
    const ids = reachable(parseStream(r.stdout));
    for (const id of ids) {
      if (ACCEPTED_GO[id]) console.log(`accepted ${id} in ${dir}: ${ACCEPTED_GO[id]}`);
      else fail(`VULNERABLE ${dir}: ${id} is reachable (https://pkg.go.dev/vuln/${id})`);
    }
    if (!ids.length) console.log(`govulncheck ${dir}: nothing reachable`);
  }

  const cargo = run('cargo', ['audit'], path.join(ROOT, 'mls-wasm'));
  if (cargo.error || cargo.status !== 0) fail(`cargo audit mls-wasm failed:\n${cargo.stdout}${cargo.stderr}`);
  else console.log('cargo audit mls-wasm: nothing unreviewed');

  const npm = run('npm', ['audit', '--omit=dev'], ROOT);
  if (npm.error || npm.status !== 0) fail(`npm audit (shipped packages) failed:\n${npm.stdout}${npm.stderr}`);
  else console.log('npm audit (shipped packages): no known vulnerabilities');

  // The security contact must not lapse: this turns the weekly scan red a month ahead.
  const days = securityTxtDaysLeft(fs.readFileSync(SECURITY_TXT, 'utf8'));
  if (days < 30) fail(`security.txt expires in ${days} days: move Expires on (at most a year ahead)`);
  else console.log(`security.txt: expires in ${days} days`);

  console.log(failed ? 'security scan FAIL' : 'security scan PASS');
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) main();

module.exports = { ACCEPTED_GO, SECURITY_TXT, parseStream, reachable, securityTxtDaysLeft, securityTxtFields, shippedGo };
