'use strict';
// 50P-03 signaling-level load harness. Kit:
// docs/superpowers/plans/2026-09-24-50p-03-load-harness-kit.md
//
// Drives the real signaling protocol as N clients from one process: no
// browsers, no media. MLS payloads are random opaque bytes, because the
// server never inspects them; this measures signaling, admission and fan-out.
//
// usage: node scripts/load-50p.cjs [--clients 50] [--ramp-ms 200] [--hold-s 120]
//          [--settle-s 60] [--distinct-callers] [--require-all-admitted]
//          [--reconnect-host] [--reconnect-guests N] [--out file]
//          [--sources [--preflight-only]]
// env:   LATCH_TEST_URL (default http://127.0.0.1:$HTTP_PORT, HTTP_PORT default 8080)
//        LATCH_HARNESS_SHA (reported instead of git rev-parse, for the load container)
//        LATCH_SUT_SHA, LATCH_SUT_IMAGE (server under test: tree SHA and the running
//        meet-signal image ID; required with --sources, recorded in the log header)
//
// --sources is the 50P-03b topology (board 2026-09-26 05:40, Option 1): run
// inside the load container (docker-compose.load.yml), where every participant
// connects from its own address and the preflight must pass before any load.
//
// Never prints the target URL, tokens or any address outside 198.18.0.0/15.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { execSync } = require('node:child_process');

const b64 = n => crypto.randomBytes(n).toString('base64');

// Field shapes the server checks before relaying a knock (waiting.go:53-73).
function knockFields() {
  return { knockId: b64(16), kpHash: b64(32), proof: b64(32), nameCt: b64(24) };
}

// One address per client inside the RFC 2544 benchmarking range 198.18.0.0/15.
function benchmarkAddress(i) {
  if (!Number.isInteger(i) || i < 1 || i >= 1 << 17) throw new RangeError('client index out of range');
  return `198.${18 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`;
}

function inBenchmarkRange(ip) {
  const p = ip.split('.').map(Number);
  return p[0] === 198 && (p[1] === 18 || p[1] === 19);
}

// Source addresses for --sources. The load network is pinned to 198.18.0.0/16
// with Docker's dynamic ip_range 198.18.0.0/24, so these never collide with a
// container's own address. scripts/load/entrypoint.sh adds the same ones.
const MAX_SOURCES = 1000;
const PREFLIGHT_SOURCES = [benchmarkAddress(0xff01), benchmarkAddress(0xff02)]; // 198.18.255.1, .2
function sourceAddress(i) {
  if (!Number.isInteger(i) || i < 0 || i >= MAX_SOURCES) throw new RangeError('source index out of range');
  return benchmarkAddress(257 + i); // client 0 is 198.18.1.1
}

// Replaces every IPv6 address, then every IPv4 address outside the
// benchmarking range. IPv6 goes first so an IPv4-mapped address is caught whole.
function redact(text) {
  return String(text)
    .replace(/[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*/g, s => (net.isIPv6(s) ? '<addr>' : s))
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, ip => (inBenchmarkRange(ip) ? ip : '<addr>'));
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Exactly one outcome per client, taken at the end of the hold.
function classify(c) {
  if (c.errors.length > 0) return `error:${c.errors[0]}`;
  if (c.dropped) return 'dropped';
  if (!c.joined && c.closed) return `door-refused:${c.closeReason || c.closeCode}`;
  if (c.decision) return `knock-refused:${c.decision}`;
  if (c.ready && !c.closed) return 'admitted';
  if (c.knocked && c.welcomeRefused && !c.closed) return 'waiting';
  if (c.knocked && !c.closed) return 'error:unanswered-knock';
  return 'error:incomplete';
}

const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

// I2: every admitted client's roster equals the admitted set.
function checkRoster(admittedIds, rosters) {
  const want = new Set(admittedIds);
  const failures = [];
  for (const id of admittedIds) {
    const got = rosters.get(id) || new Set();
    if (!sameSet(got, want)) failures.push(`${id} sees ${got.size} of ${want.size}`);
  }
  return failures;
}

// I3: the host alone commits and welcomes. Every commit or Welcome sender a
// client saw is the host, and every admitted guest saw at least one (its own
// Welcome), so the check can't pass on silence. A guest's own commit must be
// refused (the probe). The admin routing hint (hub.go Room.Admin) is checked
// only while the host has never dropped: during and after a host reconnect
// it may legitimately name a guest.
function checkAuthority(hostId, { adminSeen, fromSeen, admittedGuests, probe }) {
  const failures = [];
  for (const [id, seen] of adminSeen) {
    for (const admin of seen) if (admin !== hostId) failures.push(`${id} saw a non-host admin hint`);
  }
  for (const [id, seen] of fromSeen) {
    for (const from of seen) if (from !== hostId) failures.push(`${id} got a commit or Welcome from a non-host`);
  }
  for (const id of admittedGuests) {
    if (!(fromSeen.get(id)?.size > 0)) failures.push(`${id} saw no commit or Welcome sender`);
  }
  if (admittedGuests.length > 0 && !probe) failures.push('no guest commit probe ran');
  if (probe && !probe.refused) failures.push('a guest commit was not refused');
  return failures;
}

// I7: every client the reconnect phase dropped is back as it was, and nobody
// heard host-departed before teardown.
function checkReconnect(records) {
  const failures = [];
  for (const r of records) {
    if (r.after !== r.before) failures.push(`${r.id} was ${r.before}, after reconnect ${r.after}`);
    if (r.hostDepartedEarly) failures.push(`${r.id} heard host-departed before teardown`);
  }
  return failures;
}

// I4: each admitted client's sequence numbers strictly increase and end on
// the host's last one.
function checkOrdering(hostLast, seqs) {
  const failures = [];
  for (const [id, list] of seqs) {
    for (let i = 1; i < list.length; i++) {
      if (list[i] <= list[i - 1]) { failures.push(`${id} seq not increasing at ${i}`); break; }
    }
    const last = list.length ? list[list.length - 1] : 0;
    if (last !== hostLast) failures.push(`${id} ends on ${last}, host on ${hostLast}`);
  }
  return failures;
}

function parseArgs(argv) {
  const o = { clients: 50, rampMs: 200, holdS: 120, settleS: 60, distinctCallers: false, requireAllAdmitted: false, reconnectHost: false, reconnectGuests: 0, sources: false, preflightOnly: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const num = () => {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v < 0) throw new Error(`${a} needs a non-negative number`);
      return v;
    };
    if (a === '--clients') o.clients = num();
    else if (a === '--ramp-ms') o.rampMs = num();
    else if (a === '--hold-s') o.holdS = num();
    else if (a === '--settle-s') o.settleS = num();
    else if (a === '--distinct-callers') o.distinctCallers = true;
    else if (a === '--require-all-admitted') o.requireAllAdmitted = true;
    else if (a === '--reconnect-host') o.reconnectHost = true;
    else if (a === '--reconnect-guests') o.reconnectGuests = num();
    else if (a === '--sources') o.sources = true;
    else if (a === '--preflight-only') o.preflightOnly = true;
    else if (a === '--out') o.out = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(o.clients) || o.clients < 2) throw new Error('--clients must be an integer >= 2');
  if (!Number.isInteger(o.reconnectGuests) || o.reconnectGuests > o.clients - 1) throw new Error('--reconnect-guests must be an integer < --clients');
  // With TRUSTED_PROXIES empty the server ignores X-Forwarded-For, so the two
  // ways of giving callers distinct keys must not be mixed in one run.
  if (o.sources && o.distinctCallers) throw new Error('--sources and --distinct-callers are exclusive');
  if (o.sources && o.clients > MAX_SOURCES) throw new Error(`--sources supports at most ${MAX_SOURCES} clients`);
  if (o.preflightOnly && !o.sources) throw new Error('--preflight-only needs --sources');
  return o;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => performance.now();

// The refusal a caller over its per-room connection cap gets: ws.go closes
// with 1008 and hub.go's refuseTaken as the reason.
const REFUSE_TAKEN = 'duplicate clientId or room full';

// Required preflight (board 2026-09-26 05:40, 50P-03 row). Each step runs in a
// fresh room; the first connection is the host. `source` indexes
// PREFLIGHT_SOURCES. (1) One source, each connection with a different
// X-Forwarded-For: the server keys on the socket address, so the fifth is
// refused. (2) Two sources each get their own 4-connection budget: all eight
// are let in, then the fifth from each is refused. (3) is the caller: any
// mismatch aborts before the load room exists.
const PREFLIGHT_STEPS = [
  {
    name: 'one source, varied X-Forwarded-For',
    conns: [1, 2, 3, 4, 5].map(k => ({ source: 0, xff: benchmarkAddress(k) })),
    expect: ['joined', 'joined', 'joined', 'joined', 'refused'],
  },
  {
    name: 'two sources, independent 4-connection budgets',
    conns: [0, 0, 0, 0, 1, 1, 1, 1, 0, 1].map(source => ({ source })),
    expect: [...Array(8).fill('joined'), 'refused', 'refused'],
  },
];

// Opens each step's connections in order, waiting for each outcome, and
// returns one line per mismatch. openRoom and attempt are injected so the
// comparison is testable without a server.
async function runPreflight(steps, openRoom, attempt, print) {
  const failures = [];
  for (const [n, step] of steps.entries()) {
    const room = await openRoom();
    const got = [];
    for (const [k, conn] of step.conns.entries()) got.push(await attempt(room, { ...conn, host: k === 0 }));
    const bad = step.expect.flatMap((e, k) => (got[k] === e ? [] : [
      `preflight ${n + 1} connection ${k + 1} from ${PREFLIGHT_SOURCES[step.conns[k].source]}: expected ${e}, got ${got[k]}`,
    ]));
    print(`preflight ${n + 1}: ${step.name}: ${got.join(' ')} ${bad.length ? 'FAIL' : 'PASS'}`);
    failures.push(...bad);
  }
  return failures;
}

// Local addresses the run needs but this container does not have.
function missingSources(needed, interfaces = os.networkInterfaces()) {
  const have = new Set(Object.values(interfaces).flat().map(a => a.address));
  return needed.filter(a => !have.has(a));
}

// The server under test as recorded by the run command: the git SHA it was
// built from and the image ID of the running meet-signal container.
function sutFields(env = process.env) {
  const sha = env.LATCH_SUT_SHA || '';
  const image = env.LATCH_SUT_IMAGE || '';
  const bad = [];
  if (!/^[0-9a-f]{7,40}$/.test(sha)) bad.push('LATCH_SUT_SHA');
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) bad.push('LATCH_SUT_IMAGE');
  return { sha: sha || 'unknown', image: image || 'unknown', bad };
}

// The first message on every /ws socket (SEC-TOK-1): the room, the client ID
// and at most one token travel in it, never in the URL. A session token wins
// over the creator token because a reconnect presents the session token and
// the spent creator token is never sent again (app.js hostDropped).
function authMessage(roomId, clientId, { creatorToken, sessionToken } = {}) {
  const auth = { type: 'auth', room: roomId, clientId };
  if (sessionToken) auth.sessionToken = sessionToken;
  else if (creatorToken) auth.creatorToken = creatorToken;
  return auth;
}

// The preflight's dial (one socket per attempt, from one source address,
// resolved by its first outcome), built from the api object so a test can
// drive it with a fake WebSocket and Agent (second-pass R5).
function makePreflightAttempt(api, wsBase, sockets) {
  return (room, { source, xff, host }) => new Promise(resolve => {
    const auth = authMessage(room.id, `pf-${crypto.randomBytes(4).toString('hex')}`, host ? { creatorToken: room.creatorToken } : {});
    const dispatcher = new api.Agent({ localAddress: PREFLIGHT_SOURCES[source] });
    const ws = new api.WebSocket(`${wsBase}/ws`, { headers: xff ? { 'X-Forwarded-For': xff } : {}, dispatcher });
    sockets.push({ ws, dispatcher });
    const timer = setTimeout(() => resolve('timeout'), 10000);
    ws.onopen = () => ws.send(JSON.stringify(auth));
    ws.onmessage = ev => { if (JSON.parse(ev.data).type === 'joined') { clearTimeout(timer); resolve('joined'); } };
    ws.onerror = () => {};
    ws.onclose = ev => {
      clearTimeout(timer);
      resolve(ev.code === 1008 && ev.reason === REFUSE_TAKEN ? 'refused' : `closed(${ev.code} ${redact(ev.reason || '')})`);
    };
  });
}

async function run(o, print) {
  const base = process.env.LATCH_TEST_URL || `http://127.0.0.1:${process.env.HTTP_PORT || 8080}`;
  const wsBase = base.replace(/^http/, 'ws');
  const roomId = crypto.randomBytes(12).toString('base64url');
  let phase = 'join';

  // --sources: each client gets an undici Agent bound to its own address, used
  // for its key-package requests and its WebSocket. Loaded only here, so the
  // plain harness and its unit tests need no dependency. The address goes in
  // the Agent's own localAddress: undici 7.29.0 overrides connect.localAddress
  // with it (lib/core/connect.js:106-112), so that one is silently ignored.
  if (o.sources) {
    const { bad } = sutFields();
    if (bad.length) {
      print(`preflight FAIL: server under test not recorded (${bad.join(', ')} missing or malformed); load not started`);
      return false;
    }
  }
  const api = o.sources ? require('undici') : { fetch, WebSocket };
  if (o.sources) {
    const needed = [...PREFLIGHT_SOURCES, ...Array.from({ length: o.clients }, (_, i) => sourceAddress(i))];
    const missing = missingSources(needed);
    if (missing.length) {
      print(`preflight FAIL: ${missing.length}/${needed.length} source addresses are not on this host; load not started`);
      return false;
    }
    print(`sources ${needed.length} addresses present (preflight ${PREFLIGHT_SOURCES.join(' ')}, clients ${sourceAddress(0)}..${sourceAddress(o.clients - 1)})`);
    const sockets = [];
    const openRoom = async () => {
      const id = crypto.randomBytes(12).toString('base64url');
      const r = await fetch(`${base}/api/rooms`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomId: id }),
      });
      if (r.status !== 201) throw new Error(`preflight room create failed: HTTP ${r.status}`);
      const { creatorToken } = await r.json();
      return { id, creatorToken };
    };
    const attempt = makePreflightAttempt(api, wsBase, sockets);
    let failures;
    try {
      failures = await runPreflight(PREFLIGHT_STEPS, openRoom, attempt, print);
    } finally {
      for (const s of sockets) s.ws.close();
      const end = now() + 5000;
      while (sockets.some(s => s.ws.readyState !== api.WebSocket.CLOSED) && now() < end) await sleep(20);
      for (const s of sockets) s.dispatcher.destroy();
    }
    if (failures.length) {
      for (const f of failures) print(f);
      print('preflight FAIL: load not started');
      return false;
    }
    print('preflight PASS');
    if (o.preflightOnly) return true;
  }

  const created = await fetch(`${base}/api/rooms`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomId }),
  });
  if (created.status !== 201) throw new Error(`room create failed: HTTP ${created.status}`);
  const { creatorToken } = await created.json();

  const clients = [];
  const byId = new Map();
  for (let i = 0; i < o.clients; i++) {
    const c = {
      index: i, host: i === 0, id: `${i === 0 ? 'host' : 'g'}${i}-${crypto.randomBytes(4).toString('hex')}`,
      headers: o.distinctCallers ? { 'X-Forwarded-For': benchmarkAddress(i + 1) } : {},
      dispatcher: o.sources ? new api.Agent({ localAddress: sourceAddress(i) }) : undefined,
      t: {}, errors: [], roster: new Set(), adminSeen: new Set(), fromSeen: new Set(), seqs: [],
      joined: false, knocked: false, ready: false, welcomeRefused: false, decision: null,
      closed: false, dropped: false, hostDeparted: false, hostDepartedEarly: false, teardownDecision: null,
      reconnecting: false, oldClosed: false, probing: false, probeRefused: false,
    };
    clients.push(c);
    c.firstId = c.id;
    byId.set(c.id, c);
  }
  const host = clients[0];
  const memberJoinedAt = new Map();
  let hostLastSeq = 0;
  let hostEverDropped = false;

  const waitFor = async (pred, ms) => {
    const end = now() + ms;
    while (!pred() && now() < end) await sleep(20);
    return pred();
  };
  // The admin routing hint may name a guest once the host has dropped
  // (checkAuthority), so it is recorded only before that.
  const noteAdmin = (c, admin) => { if (admin && !hostEverDropped) c.adminSeen.add(admin); };

  const send = (c, msg) => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg)); };

  async function uploadKeyPackage(c) {
    const r = await api.fetch(`${base}/api/rooms/${roomId}/keypackages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', ...c.headers },
      body: JSON.stringify({ clientId: c.id, keyPackage: b64(256) }),
      dispatcher: c.dispatcher,
    });
    if (r.status !== 204) c.errors.push(`key package upload HTTP ${r.status}`);
    return r.status === 204;
  }

  async function onMessage(c, msg) {
    switch (msg.type) {
      case 'joined':
        // Metrics time the first connection only; a reconnect keeps them.
        c.joined = true; c.t.joined ??= now(); c.token = msg.token;
        c.roster = new Set(msg.members || []);
        noteAdmin(c, msg.admin);
        if (!(await uploadKeyPackage(c))) return;
        if (c.host) { send(c, { type: 'ready' }); c.ready = true; return; }
        c.t.knock ??= now(); c.knocked = true;
        send(c, { type: 'knock', knock: knockFields() });
        return;
      case 'knock': {
        if (!c.host) return;
        // As the real host does (app.js addMember): fetch the guest's
        // single-use key package, which the server then deletes, then the Add
        // commit and the Welcome that admits. A 404 means the guest left first.
        const r = await api.fetch(`${base}/api/rooms/${roomId}/keypackages/${msg.clientId}`, {
          headers: { authorization: `Bearer ${c.token}`, ...c.headers },
          dispatcher: c.dispatcher,
        });
        if (r.status === 404) return;
        if (r.status !== 200) { c.errors.push(`key package fetch HTTP ${r.status}`); return; }
        await r.json();
        send(c, { type: 'mls-commit', data: b64(64) });
        send(c, { type: 'mls-welcome', to: msg.clientId, data: b64(128), admit: { knockId: msg.knock.knockId, admitAuth: b64(32) } });
        return;
      }
      case 'mls-welcome':
        c.t.welcome ??= now();
        c.roster = new Set(msg.members || []);
        c.seqs.push(msg.seq || 0);
        if (msg.from) c.fromSeen.add(msg.from);
        // The host consumed the package, and the server refuses ready without
        // one, so a fresh one goes up first (app.js, after the Welcome).
        if (!(await uploadKeyPackage(c))) return;
        send(c, { type: 'ready' }); c.ready = true;
        return;
      case 'mls-commit':
        c.seqs.push(msg.seq);
        if (msg.from) c.fromSeen.add(msg.from);
        if (c.host) hostLastSeq = msg.seq;
        return;
      case 'member-joined':
        c.roster.add(msg.clientId);
        noteAdmin(c, msg.admin);
        if (c.host && phase === 'join') memberJoinedAt.set(msg.clientId, now());
        return;
      case 'member-left':
        c.roster.delete(msg.clientId);
        noteAdmin(c, msg.admin);
        // As the real host does: commit the departed member's removal.
        if (c.host && c.ready && phase !== 'teardown') send(c, { type: 'mls-commit', data: b64(64) });
        return;
      case 'outcome':
        if (phase === 'teardown') c.teardownDecision = msg.outcome.decision;
        else c.decision = msg.outcome.decision;
        return;
      case 'host-departed':
        c.hostDeparted = true;
        if (phase !== 'teardown') c.hostDepartedEarly = true;
        return;
      case 'error':
        if (c.probing && /only the ready host/.test(msg.error || '')) { c.probing = false; c.probeRefused = true; return; }
        if (c.host && msg.code === 'room-full' && byId.has(msg.clientId)) { byId.get(msg.clientId).welcomeRefused = true; return; }
        c.errors.push(redact(msg.error || 'error'));
        return;
      default:
    }
  }

  function settled(c) {
    return c.closed || c.ready || (c.knocked && c.welcomeRefused);
  }

  // A host reconnect presents the session token issued at joined instead of
  // the spent creator token (hub.go registerWithSession, app.js hostDropped).
  // The credentials ride in the first message, never in the URL (SEC-TOK-1).
  function connect(c, sessionToken) {
    const auth = authMessage(roomId, c.id, sessionToken ? { sessionToken } : c.host ? { creatorToken } : {});
    c.t.open ??= now();
    const ws = new api.WebSocket(`${wsBase}/ws`, { headers: c.headers, dispatcher: c.dispatcher });
    c.ws = ws;
    ws.onopen = () => { if (c.ws === ws) ws.send(JSON.stringify(auth)); };
    ws.onmessage = ev => {
      if (c.ws !== ws) return;
      onMessage(c, JSON.parse(ev.data)).catch(e => c.errors.push(redact(e.message)));
    };
    ws.onerror = () => {};
    ws.onclose = ev => {
      if (c.ws !== ws) return;
      if (c.reconnecting) { c.oldClosed = true; return; }
      if ((phase === 'hold' || phase === 'reconnect') && !c.closed && (c.ready || c.welcomeRefused)) c.dropped = true;
      c.closed = true; c.closeCode = ev.code; c.closeReason = redact(ev.reason || '');
    };
  }

  // Drops a socket without `leave`, as a network loss would.
  async function dropSocket(targets) {
    for (const c of targets) { c.reconnecting = true; c.ws.close(); }
    await waitFor(() => targets.every(c => c.oldClosed), 5000);
    for (const c of targets) { c.reconnecting = false; c.oldClosed = false; c.joined = false; c.ready = false; }
  }

  async function reconnectHost(admittedGuests) {
    const session = host.token;
    hostEverDropped = true;
    await dropSocket([host]);
    // The server has unregistered the old socket once the guests hear it leave.
    await waitFor(() => admittedGuests.every(c => !c.roster.has(host.id)), 5000);
    connect(host, session);
    await waitFor(() => host.ready || host.closed, o.settleS * 1000);
  }

  // Each guest re-knocks with a new clientId and key package, as the real
  // client does after a drop (app.js guestDropped).
  async function reconnectGuests(targets) {
    await dropSocket(targets);
    await waitFor(() => targets.every(c => !host.roster.has(c.id)), 5000);
    for (const c of targets) {
      c.id = `g${c.index}-${crypto.randomBytes(4).toString('hex')}`;
      byId.set(c.id, c);
      Object.assign(c, { knocked: false, welcomeRefused: false, decision: null, roster: new Set(), seqs: [] });
      connect(c);
      if (o.rampMs) await sleep(o.rampMs);
    }
  }

  connect(host);
  const hostDeadline = now() + o.settleS * 1000;
  while (!host.ready && !host.closed && now() < hostDeadline) await sleep(20);
  if (!host.ready) throw new Error(`host did not become ready: ${host.errors[0] || host.closeReason || 'timeout'}`);
  for (const c of clients.slice(1)) {
    connect(c);
    if (o.rampMs) await sleep(o.rampMs);
  }
  const settleDeadline = now() + o.settleS * 1000;
  while (!clients.every(settled) && now() < settleDeadline) await sleep(50);

  phase = 'hold';
  await sleep(o.holdS * 1000);

  const reconnectRan = o.reconnectHost || o.reconnectGuests > 0;
  const before = new Map(clients.map(c => [c, classify(c)]));
  const reconnectFailures = [];
  if (reconnectRan) {
    phase = 'reconnect';
    const admittedGuests = clients.filter(c => !c.host && before.get(c) === 'admitted');
    if (o.reconnectHost) await reconnectHost(admittedGuests);
    if (o.reconnectGuests > 0) {
      if (admittedGuests.length < o.reconnectGuests) reconnectFailures.push(`only ${admittedGuests.length} admitted guests to reconnect`);
      await reconnectGuests(admittedGuests.slice(0, o.reconnectGuests));
    }
    await waitFor(() => clients.every(settled), o.settleS * 1000);
    const nowAdmitted = () => clients.filter(c => classify(c) === 'admitted');
    await waitFor(() => checkRoster(nowAdmitted().map(c => c.id), new Map(nowAdmitted().map(c => [c.id, c.roster]))).length === 0, o.settleS * 1000);
  }

  // Authority probe: an admitted guest tries to commit, which the server
  // must refuse (ws.go, TypeMLSCommit).
  let probe = null;
  const prober = clients.find(c => !c.host && classify(c) === 'admitted');
  if (prober) {
    prober.probing = true;
    send(prober, { type: 'mls-commit', data: b64(64) });
    await waitFor(() => prober.probeRefused, 5000);
    prober.probing = false;
    probe = { refused: prober.probeRefused };
  }

  const outcomes = new Map(clients.map(c => [c, classify(c)]));
  const admitted = clients.filter(c => outcomes.get(c) === 'admitted');
  const waiting = clients.filter(c => outcomes.get(c) === 'waiting');
  const admittedIds = admitted.map(c => c.id);
  const checks = [];
  const bad = [...outcomes.values()].filter(v => v.startsWith('error') || v === 'dropped');
  checks.push(['I1 accounted', bad]);
  checks.push(['I2 roster', checkRoster(admittedIds, new Map(admitted.map(c => [c.id, c.roster])))]);
  const admittedGuestIds = admitted.filter(c => !c.host).map(c => c.id);
  checks.push(['I3 authority', checkAuthority(host.id, {
    adminSeen: new Map(clients.map(c => [c.id, c.adminSeen])),
    fromSeen: new Map(clients.map(c => [c.id, c.fromSeen])),
    admittedGuests: admittedGuestIds,
    probe,
  })]);
  checks.push(['I4 ordering', checkOrdering(hostLastSeq, new Map(admitted.filter(c => !c.host).map(c => [c.id, c.seqs])))]);
  checks.push(['I6 survival', clients.filter(c => c.dropped).map(c => c.id)]);
  if (reconnectRan) {
    checks.push(['I7 reconnect', [...reconnectFailures, ...checkReconnect(clients.map(c => ({
      id: c.id, before: before.get(c), after: outcomes.get(c), hostDepartedEarly: c.hostDepartedEarly,
    })))]]);
  }

  phase = 'teardown';
  send(host, { type: 'leave' });
  const tdDeadline = now() + 10000;
  const tdDone = () => admitted.every(c => c.host || c.hostDeparted) && waiting.every(c => c.teardownDecision === 'no-host');
  while (!tdDone() && now() < tdDeadline) await sleep(50);
  checks.push(['I5 teardown', [
    ...admitted.filter(c => !c.host && !c.hostDeparted).map(c => `${c.id} missed host-departed`),
    ...waiting.filter(c => c.teardownDecision !== 'no-host').map(c => `${c.id} missed no-host`),
  ]]);
  for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.close();

  const counts = new Map();
  for (const v of outcomes.values()) counts.set(v, (counts.get(v) || 0) + 1);
  const ms = list => {
    const v = list.filter(x => x != null && Number.isFinite(x));
    return `n=${v.length} p50=${Math.round(percentile(v, 50) ?? 0)} p95=${Math.round(percentile(v, 95) ?? 0)} max=${Math.round(v.length ? Math.max(...v) : 0)} ms`;
  };
  print(`outcomes ${[...counts].map(([k, n]) => `${k}=${n}`).join(' ')}`);
  print(`metric connect->joined ${ms(clients.filter(c => c.t.joined).map(c => c.t.joined - c.t.open))}`);
  print(`metric knock->welcome ${ms(clients.filter(c => c.t.welcome).map(c => c.t.welcome - c.t.knock))}`);
  print(`metric welcome->host-member-joined ${ms(clients.filter(c => c.t.welcome && memberJoinedAt.has(c.firstId)).map(c => memberJoinedAt.get(c.firstId) - c.t.welcome))}`);
  print(`host last commit seq=${hostLastSeq}`);
  let pass = true;
  for (const [name, failures] of checks) {
    print(`${name} ${failures.length ? 'FAIL' : 'PASS'}${failures.length ? ` (${failures.length}): ${failures.slice(0, 5).join('; ')}` : ''}`);
    if (failures.length) pass = false;
  }
  const allIn = admitted.length === o.clients;
  print(`admitted ${admitted.length}/${o.clients}${o.requireAllAdmitted ? (allIn ? ' PASS' : ' FAIL') : ' (reported; --require-all-admitted not set)'}`);
  if (o.requireAllAdmitted && !allIn) pass = false;
  return pass;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const lines = [];
  const print = line => { const l = redact(line); lines.push(l); console.log(l); };
  let sha = process.env.LATCH_HARNESS_SHA || 'unknown';
  if (!process.env.LATCH_HARNESS_SHA) try { sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim(); } catch {}
  const sut = sutFields();
  print(`50P-03 load harness ${new Date().toISOString()} harness=${sha} sut=${sut.sha} sutImage=${sut.image}`);
  print(`config clients=${o.clients} rampMs=${o.rampMs} holdS=${o.holdS} settleS=${o.settleS} distinctCallers=${o.distinctCallers ? 'yes' : 'no'} requireAllAdmitted=${o.requireAllAdmitted ? 'yes' : 'no'} reconnectHost=${o.reconnectHost ? 'yes' : 'no'} reconnectGuests=${o.reconnectGuests} sources=${o.sources ? 'yes' : 'no'} preflightOnly=${o.preflightOnly ? 'yes' : 'no'}`);
  let pass = false;
  try {
    pass = await run(o, print);
  } catch (e) {
    print(`harness error: ${e.message}`);
  }
  print(`RESULT ${pass ? 'PASS' : 'FAIL'}`);
  if (o.out) fs.writeFileSync(o.out, lines.join('\n') + '\n');
  process.exitCode = pass ? 0 : 1;
}

if (require.main === module) main();

module.exports = {
  knockFields, benchmarkAddress, inBenchmarkRange, redact, sutFields, percentile, classify, checkRoster, checkAuthority, checkReconnect, checkOrdering, parseArgs,
  sourceAddress, PREFLIGHT_SOURCES, PREFLIGHT_STEPS, runPreflight, missingSources, MAX_SOURCES, run,
  authMessage, makePreflightAttempt,
};
