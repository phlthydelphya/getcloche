#!/usr/bin/env node
'use strict';

// SEC-TOK-1 live log audit (kit revision 3, 4.2 step 6b; design spec line 40,
// requirement 6). Against a running meet-signal container whose log is kept
// (the docker-compose.test.yml overlay sets json-file; the base file keeps
// none), it drives the auth flow with fresh synthetic values, provokes the two
// lines the server does log, saves the container log, and counts every
// synthetic VALUE and the three patterns creatorToken, sessionToken and /ws?
// in it. Any hit, an unreadable log, no new log lines, or a missing control
// line is a failure. It prints labels and counts, never values.
//
//   node scripts/ws-auth-log-audit.cjs --selftest
//   node scripts/ws-auth-log-audit.cjs --stack <compose project> --base http://localhost:<port> --out <file>
//
// --selftest shows the scan can fail: it must find a value in four shapes
// (plain; the %v struct form; JSON; a query) and not in a clean buffer.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const PATTERNS = ['creatorToken', 'sessionToken', '/ws?'];

function run(cmd, args) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

// count is the fixed-string occurrence count of needle in text.
function count(text, needle) {
  let n = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

// scan returns {label, count} for every value and pattern with a count above 0.
function scan(text, values) {
  const hits = [];
  for (const [label, value] of Object.entries(values)) {
    const n = count(text, value);
    if (n > 0) hits.push({ label, count: n });
  }
  for (const p of PATTERNS) {
    const n = count(text, p);
    if (n > 0) hits.push({ label: `pattern ${p}`, count: n });
  }
  return hits;
}

function selftest() {
  const value = `selftest-${crypto.randomBytes(6).toString('hex')}`;
  const shapes = {
    plain: `2026/10/19 00:00:00 auth ${value} refused\n`,
    'struct %v': `2026/10/19 00:00:00 auth failed: {auth room-x ${value}  }\n`,
    json: `2026/10/19 00:00:00 {"type":"auth","room":"room-x","creatorToken":"${value}"}\n`,
    query: `2026/10/19 00:00:00 upgrade: GET /ws?creatorToken=${value} HTTP/1.1\n`,
  };
  const clean = '2026/10/19 00:00:00 listening on :8080\n2026/10/19 00:00:00 message rejected\n2026/10/19 00:00:00 upgrade: websocket: the client is not using the websocket protocol\n';
  let ok = true;
  for (const [name, buf] of Object.entries(shapes)) {
    const hits = scan(buf, { value });
    const found = hits.some((h) => h.label === 'value' && h.count === 1);
    console.log(`selftest ${name}: ${found ? 'detected' : 'MISSED'}`);
    if (!found) ok = false;
  }
  const cleanHits = scan(clean, { value });
  console.log(`selftest clean buffer: ${cleanHits.length === 0 ? 'no hit' : `FALSE HIT ${JSON.stringify(cleanHits)}`}`);
  if (cleanHits.length !== 0) ok = false;
  console.log(ok ? 'ws-auth log audit selftest PASS' : 'ws-auth log audit selftest FAIL');
  return ok;
}

function parseArgs(argv) {
  const o = { selftest: false, stack: null, base: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') o.selftest = true;
    else if (a === '--stack') o.stack = argv[++i];
    else if (a === '--base') o.base = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.selftest && (!o.stack || !o.base || !o.out)) throw new Error('--stack, --base and --out are required (or --selftest)');
  return o;
}

// container finds the one running meet-signal container of the compose project.
function container(project) {
  const ids = run('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=meet-signal']).out.trim().split('\n').filter(Boolean);
  if (ids.length !== 1) throw new Error(`found ${ids.length} running meet-signal containers in project ${project}, want exactly 1`);
  return ids[0];
}

function logLines(id) {
  const r = run('docker', ['logs', id]);
  if (!r.ok) throw new Error('docker logs failed: no log is kept, nothing can be audited');
  return r.out.split('\n').filter(Boolean);
}

// dial opens a WebSocket, sends firstMessage once open (a string is sent as
// is; an object as JSON; null sends nothing), and resolves with what came back
// first: {joined, msg} or {closed, code, reason}, or {timeout}.
function dial(url, firstMessage, { afterJoined } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { ws.close(); resolve({ timeout: true }); }, 10000);
    let joined = null;
    ws.onopen = () => {
      if (firstMessage === null) return;
      ws.send(typeof firstMessage === 'string' ? firstMessage : JSON.stringify(firstMessage));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { msg = { type: 'unparseable' }; }
      if (msg.type === 'joined' && !joined) {
        joined = msg;
        if (afterJoined) { afterJoined(ws, msg); return; }
        clearTimeout(timer);
        resolve({ joined: true, msg, ws });
        return;
      }
      if (joined && afterJoined) { clearTimeout(timer); resolve({ joined: true, msg: joined, reply: msg, ws }); }
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => { clearTimeout(timer); resolve({ closed: true, code: ev.code, reason: ev.reason, joined: joined !== null, msg: joined }); };
  });
}

async function createRoom(base, id) {
  const r = await fetch(`${base}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomId: id }) });
  if (r.status !== 201) throw new Error(`room create failed: HTTP ${r.status}`);
  const { creatorToken } = await r.json();
  if (!creatorToken) throw new Error('room create returned no creatorToken');
  return creatorToken;
}

// plainGet sends GET /ws with no upgrade headers and the query given, so the
// server logs its upgrade error (ws.go): the one line that could echo a URL.
function plainGet(base, query) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${base}/ws?${query}`);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

async function audit(o) {
  const id = container(o.stack);
  const driver = run('docker', ['inspect', '--format', '{{.HostConfig.LogConfig.Type}}', id]).out.trim();
  if (driver !== 'json-file') {
    console.log(`ws-auth log audit FAIL: meet-signal log driver is ${driver || 'unknown'}, want json-file: no log is kept, nothing can be audited`);
    return false;
  }
  const before = logLines(id).length;

  const suffix = crypto.randomBytes(8).toString('hex');
  const values = {
    roomId: `audit-room-${suffix}`,
    hostId: `audit-host-${suffix}`,
    guestId: `audit-guest-${suffix}`,
    wrongCreatorToken: `wrong-creator-${suffix}`,
    wrongSessionToken: `wrong-session-${suffix}`,
    canaryMalformedId: `canary-id-${suffix}`,
    canaryNonAuth: `canary-nonauth-${suffix}`,
    canaryOversized: `canary-big-${suffix}`,
    canaryQueryOnly: `canary-query-${suffix}`,
    canarySecondAuth: `canary-second-${suffix}`,
    canaryJunk: `canary-junk-${suffix}`,
  };
  values.creatorToken = await createRoom(o.base, values.roomId);
  const wsBase = o.base.replace(/^http/, 'ws');
  const steps = [];
  const step = (name, outcome) => steps.push(`${name}: ${outcome}`);

  // Host auth, then drop.
  const host = await dial(`${wsBase}/ws`, { type: 'auth', room: values.roomId, clientId: values.hostId, creatorToken: values.creatorToken });
  if (!host.joined || !host.msg.token) throw new Error(`host auth did not join: ${host.closed ? `closed ${host.code}` : 'timeout'}`);
  values.sessionToken = host.msg.token;
  step('host auth', 'joined');
  host.ws.close();
  await new Promise((r) => setTimeout(r, 300));
  // Session reclaim with a junk message after it (logs "message rejected").
  const back = await dial(`${wsBase}/ws`, { type: 'auth', room: values.roomId, clientId: values.hostId, sessionToken: values.sessionToken }, {
    afterJoined: (ws) => ws.send(JSON.stringify({ type: `no-such-type-${values.canaryJunk}` })),
  });
  if (!back.joined || !back.reply || back.reply.type !== 'error') throw new Error(`host reclaim did not join and answer the junk message: ${JSON.stringify({ joined: back.joined, closed: back.closed, code: back.code })}`);
  step('host reclaim and junk message', 'joined, error reply');
  // Guest auth.
  const guest = await dial(`${wsBase}/ws`, { type: 'auth', room: values.roomId, clientId: values.guestId });
  if (!guest.joined) throw new Error(`guest auth did not join: ${guest.closed ? `closed ${guest.code}` : 'timeout'}`);
  step('guest auth', 'joined');
  // Failure cases, each with its own synthetic value.
  const failures = [
    ['wrong creator token', { type: 'auth', room: values.roomId, clientId: `x-${suffix}`, creatorToken: values.wrongCreatorToken }],
    ['wrong session token', { type: 'auth', room: values.roomId, clientId: values.hostId, sessionToken: values.wrongSessionToken }],
    ['malformed id', { type: 'auth', room: `${values.canaryMalformedId}/`, clientId: values.guestId }],
    ['non-auth first message', { type: 'ready', room: values.roomId, clientId: values.canaryNonAuth }],
    ['oversized first message', JSON.stringify({ type: 'auth', room: values.roomId, clientId: values.guestId, pad: values.canaryOversized.padEnd(2048, 'p') })],
    ['both tokens', { type: 'auth', room: values.roomId, clientId: `y-${suffix}`, creatorToken: values.creatorToken, sessionToken: values.sessionToken }],
  ];
  for (const [name, msg] of failures) {
    const r = await dial(`${wsBase}/ws`, msg);
    step(name, r.closed ? `closed ${r.code}` : r.joined ? 'JOINED (unexpected)' : 'timeout');
    if (!r.closed) throw new Error(`${name}: expected a close, got ${r.joined ? 'joined' : 'timeout'}`);
  }
  // Query-only dial: credentials in the URL, no message; the server must not read them.
  const q = await dial(`${wsBase}/ws?room=${values.roomId}&clientId=${values.canaryQueryOnly}&creatorToken=${values.creatorToken}&sessionToken=${values.sessionToken}`, null);
  step('query-only dial', q.closed ? `closed ${q.code}` : q.joined ? 'JOINED (unexpected)' : 'timeout');
  if (q.joined) throw new Error('query-only dial joined: the server read the query');
  // Second auth after success.
  const second = await dial(`${wsBase}/ws`, { type: 'auth', room: values.roomId, clientId: `z-${suffix}` }, {
    afterJoined: (ws) => ws.send(JSON.stringify({ type: 'auth', room: values.roomId, clientId: values.canarySecondAuth })),
  });
  step('second auth', second.closed ? `closed ${second.code}` : 'not closed');
  if (!second.closed) throw new Error('a second auth did not close the connection');
  // The control: a plain GET with the real tokens in the query makes the server log its upgrade error.
  const status = await plainGet(o.base, `room=${values.roomId}&clientId=${values.guestId}&creatorToken=${values.creatorToken}&sessionToken=${values.sessionToken}`);
  step('plain GET /ws with query', `HTTP ${status}`);
  for (const r of [guest, second, back]) if (r.ws) r.ws.close();
  await new Promise((r) => setTimeout(r, 500));

  const lines = logLines(id);
  fs.writeFileSync(o.out, lines.join('\n') + '\n');
  const fresh = lines.slice(before);
  for (const s of steps) console.log(`step ${s}`);
  if (fresh.length < 1) {
    console.log(`ws-auth log audit FAIL: 0 new log lines since the start (${lines.length} in all); the run did not reach a logging server`);
    return false;
  }
  const control = fresh.some((l) => l.includes('upgrade:'));
  if (!control) {
    console.log(`ws-auth log audit FAIL: the provoked "upgrade:" control line is absent from the ${fresh.length} new log lines`);
    return false;
  }
  const hits = scan(lines.join('\n'), values);
  const k = Object.keys(values).length;
  if (hits.length) {
    for (const h of hits) console.log(`HIT ${h.label}: ${h.count}`);
    console.log(`ws-auth log audit FAIL: ${hits.length} of ${k} values or patterns found in the log`);
    return false;
  }
  console.log(`ws-auth log audit PASS: driver json-file, ${fresh.length} new log lines, control line present, 0 hits across ${k} values and 3 patterns`);
  return true;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const ok = o.selftest ? selftest() : await audit(o);
  process.exitCode = ok ? 0 : 1;
}

if (require.main === module) main().catch((e) => { console.log(`ws-auth log audit FAIL: ${e.message}`); process.exitCode = 1; });

module.exports = { scan, count, selftest, parseArgs, PATTERNS };
