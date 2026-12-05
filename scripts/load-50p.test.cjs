'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./load-50p.cjs');

const decodedLength = s => Buffer.from(s, 'base64').length;

test('knock fields have the shapes the server checks', () => {
  const k = h.knockFields();
  assert.equal(decodedLength(k.knockId), 16);
  assert.equal(decodedLength(k.kpHash), 32);
  assert.equal(decodedLength(k.proof), 32);
  assert.ok(decodedLength(k.nameCt) <= 1024);
  for (const v of Object.values(k)) assert.equal(Buffer.from(v, 'base64').toString('base64'), v);
});

test('benchmark addresses are distinct and inside 198.18.0.0/15', () => {
  const seen = new Set();
  for (const i of [1, 2, 255, 256, 65535, 65536, 131071]) {
    const ip = h.benchmarkAddress(i);
    assert.ok(h.inBenchmarkRange(ip), ip);
    assert.ok(!seen.has(ip));
    seen.add(ip);
  }
  assert.throws(() => h.benchmarkAddress(0), RangeError);
  assert.throws(() => h.benchmarkAddress(1 << 17), RangeError);
});

test('redact hides every IPv4 outside the benchmarking range', () => {
  const out = h.redact('peer 10.0.0.5 and 192.0.2.1 via 198.18.0.7, not 198.20.0.1');
  assert.equal(out, 'peer <addr> and <addr> via 198.18.0.7, not <addr>');
  assert.ok(!/\b(?:10|192)\.\d+\.\d+\.\d+\b/.test(out));
});

test('redact hides IPv6 addresses, bracketed, zoned and IPv4-mapped, and leaves times alone', () => {
  const out = h.redact('peer [2001:db8::1]:443 and fe80::1%eth0, mapped ::ffff:10.0.0.5, loop ::1 at 12:30:45 via 198.18.0.7');
  assert.equal(out, 'peer [<addr>]:443 and <addr>%eth0, mapped <addr>, loop <addr> at 12:30:45 via 198.18.0.7');
});

test('percentile uses nearest rank', () => {
  assert.equal(h.percentile([], 50), null);
  assert.equal(h.percentile([5, 1, 3], 50), 3);
  assert.equal(h.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(h.percentile([1, 2, 3, 4], 50), 2);
});

const client = over => ({ errors: [], joined: true, knocked: true, ready: false, welcomeRefused: false, decision: null, closed: false, dropped: false, ...over });

test('classify gives exactly one outcome per state', () => {
  assert.equal(h.classify(client({ ready: true })), 'admitted');
  assert.equal(h.classify(client({ welcomeRefused: true })), 'waiting');
  assert.equal(h.classify(client({ decision: 'full', closed: true })), 'knock-refused:full');
  assert.equal(h.classify(client({ joined: false, knocked: false, closed: true, closeReason: 'duplicate clientId or room full' })), 'door-refused:duplicate clientId or room full');
  assert.equal(h.classify(client({ ready: true, dropped: true, closed: true })), 'dropped');
  assert.equal(h.classify(client({ ready: true, errors: ['boom'] })), 'error:boom');
  assert.equal(h.classify(client({})), 'error:unanswered-knock');
  assert.equal(h.classify(client({ ready: true, closed: true })), 'error:incomplete');
});

test('checkRoster passes on matching views and fails on a missing member', () => {
  const ids = ['a', 'b', 'c'];
  const good = new Map(ids.map(id => [id, new Set(ids)]));
  assert.deepEqual(h.checkRoster(ids, good), []);
  const bad = new Map(good);
  bad.set('b', new Set(['a', 'b']));
  assert.equal(h.checkRoster(ids, bad).length, 1);
});

const authority = over => ({
  adminSeen: new Map([['g1', new Set(['host'])]]),
  fromSeen: new Map([['g1', new Set(['host'])], ['g2', new Set(['host'])]]),
  admittedGuests: ['g1', 'g2'],
  probe: { refused: true },
  ...over,
});

test('checkAuthority passes when the host alone commits and a guest commit is refused', () => {
  assert.deepEqual(h.checkAuthority('host', authority({})), []);
  assert.deepEqual(h.checkAuthority('host', authority({ admittedGuests: [], fromSeen: new Map(), probe: null })), []);
});

test('checkAuthority fails on a non-host admin hint or sender', () => {
  assert.equal(h.checkAuthority('host', authority({ adminSeen: new Map([['g1', new Set(['host', 'g2'])]]) })).length, 1);
  assert.equal(h.checkAuthority('host', authority({ fromSeen: new Map([['g1', new Set(['host', 'g2'])], ['g2', new Set(['host'])]]) })).length, 1);
});

test('checkAuthority cannot pass vacuously', () => {
  assert.equal(h.checkAuthority('host', authority({ fromSeen: new Map([['g1', new Set(['host'])]]) })).length, 1);
  assert.equal(h.checkAuthority('host', authority({ probe: { refused: false } })).length, 1);
  assert.equal(h.checkAuthority('host', authority({ probe: null })).length, 1);
});

test('checkReconnect needs every reconnected client back as it was, and no early host-departed', () => {
  const ok = { id: 'g1', before: 'admitted', after: 'admitted', hostDepartedEarly: false };
  assert.deepEqual(h.checkReconnect([ok, { ...ok, id: 'host' }]), []);
  assert.equal(h.checkReconnect([{ ...ok, after: 'knock-refused:full' }]).length, 1);
  assert.equal(h.checkReconnect([{ ...ok, hostDepartedEarly: true }]).length, 1);
  assert.equal(h.checkReconnect([{ ...ok, after: 'dropped', hostDepartedEarly: true }]).length, 2);
});

test('checkOrdering needs strictly increasing sequences ending on the host', () => {
  assert.deepEqual(h.checkOrdering(5, new Map([['a', [2, 3, 5]], ['b', [5]]])), []);
  assert.equal(h.checkOrdering(5, new Map([['a', [2, 2, 5]]])).length, 1);
  assert.equal(h.checkOrdering(5, new Map([['a', [2, 4]]])).length, 1);
});

test('parseArgs rejects bad input', () => {
  assert.deepEqual(h.parseArgs(['--clients', '10', '--distinct-callers']).clients, 10);
  assert.throws(() => h.parseArgs(['--clients', '1']));
  assert.throws(() => h.parseArgs(['--hold-s', '-1']));
  assert.throws(() => h.parseArgs(['--bogus']));
  const r = h.parseArgs(['--clients', '10', '--reconnect-host', '--reconnect-guests', '3']);
  assert.equal(r.reconnectHost, true);
  assert.equal(r.reconnectGuests, 3);
  assert.equal(h.parseArgs([]).reconnectGuests, 0);
  assert.throws(() => h.parseArgs(['--clients', '4', '--reconnect-guests', '4']));
  assert.throws(() => h.parseArgs(['--reconnect-guests', '1.5']));
  assert.equal(h.parseArgs(['--sources', '--preflight-only']).preflightOnly, true);
  assert.throws(() => h.parseArgs(['--sources', '--distinct-callers']));
  assert.throws(() => h.parseArgs(['--preflight-only']));
  assert.throws(() => h.parseArgs(['--sources', '--clients', String(h.MAX_SOURCES + 1)]));
});

test('source addresses are distinct, in 198.18.0.0/16 and outside the dynamic range and the preflight pair', () => {
  const all = Array.from({ length: h.MAX_SOURCES }, (_, i) => h.sourceAddress(i));
  assert.equal(h.sourceAddress(0), '198.18.1.1');
  assert.deepEqual(h.PREFLIGHT_SOURCES, ['198.18.255.1', '198.18.255.2']);
  assert.equal(new Set([...all, ...h.PREFLIGHT_SOURCES]).size, all.length + 2);
  for (const a of [...all, ...h.PREFLIGHT_SOURCES]) {
    assert.match(a, /^198\.18\.\d+\.\d+$/);
    assert.notEqual(a.split('.')[2], '0', `${a} is in ip_range 198.18.0.0/24`);
  }
  assert.throws(() => h.sourceAddress(h.MAX_SOURCES));
});

// A room that admits a caller key's first four connections and refuses the
// rest, keyed however keyOf says the server sees the caller.
function fakeServer(keyOf) {
  const counts = new Map();
  return {
    openRoom: async () => { counts.clear(); return { id: 'r', creatorToken: 't' }; },
    attempt: async (room, conn) => {
      const key = keyOf(conn);
      const n = counts.get(key) || 0;
      if (n >= 4) return 'refused';
      counts.set(key, n + 1);
      return 'joined';
    },
  };
}
const preflight = async keyOf => {
  const s = fakeServer(keyOf);
  const lines = [];
  const failures = await h.runPreflight(h.PREFLIGHT_STEPS, s.openRoom, s.attempt, l => lines.push(l));
  return { failures, lines };
};

test('preflight passes when the server keys on the source address', async () => {
  const { failures, lines } = await preflight(c => h.PREFLIGHT_SOURCES[c.source]);
  assert.deepEqual(failures, []);
  assert.deepEqual(lines.map(l => l.split(' ').pop()), ['PASS', 'PASS']);
});

test('preflight fails step 1 when the server trusts X-Forwarded-For', async () => {
  const { failures } = await preflight(c => c.xff || h.PREFLIGHT_SOURCES[c.source]);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^preflight 1 connection 5 .*expected refused, got joined/);
});

test('preflight fails step 2 when every caller shares one key', async () => {
  const { failures } = await preflight(() => 'gateway');
  assert.ok(failures.length > 0);
  assert.ok(failures.every(f => f.startsWith('preflight 2 ')));
  assert.match(failures[0], /connection 5 from 198\.18\.255\.2: expected joined, got refused/);
});

test('missingSources lists addresses the interfaces lack', () => {
  const ifs = { eth0: [{ address: '198.18.0.3' }, { address: '198.18.1.1' }], lo: [{ address: '127.0.0.1' }] };
  assert.deepEqual(h.missingSources(['198.18.1.1', '198.18.1.2'], ifs), ['198.18.1.2']);
});

test('sutFields accepts a git SHA and an image ID and names what is missing', () => {
  const image = 'sha256:' + 'a'.repeat(64);
  assert.deepEqual(h.sutFields({ LATCH_SUT_SHA: '773fb21', LATCH_SUT_IMAGE: image }), { sha: '773fb21', image, bad: [] });
  assert.deepEqual(h.sutFields({}).bad, ['LATCH_SUT_SHA', 'LATCH_SUT_IMAGE']);
  assert.deepEqual(h.sutFields({ LATCH_SUT_SHA: 'unknown', LATCH_SUT_IMAGE: 'latch-meet-signal' }).bad, ['LATCH_SUT_SHA', 'LATCH_SUT_IMAGE']);
});

test('--sources without a recorded server under test aborts before any connection', async () => {
  const keys = ['LATCH_SUT_SHA', 'LATCH_SUT_IMAGE', 'LATCH_TEST_URL'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  delete process.env.LATCH_SUT_SHA;
  delete process.env.LATCH_SUT_IMAGE;
  process.env.LATCH_TEST_URL = 'http://127.0.0.1:1';
  const lines = [];
  try {
    const pass = await h.run(h.parseArgs(['--sources', '--preflight-only', '--clients', '2']), l => lines.push(l));
    assert.equal(pass, false);
    assert.deepEqual(lines, ['preflight FAIL: server under test not recorded (LATCH_SUT_SHA, LATCH_SUT_IMAGE missing or malformed); load not started']);
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

// SEC-TOK-1 (kit revision 3, 4.2, second-pass R5): both dial sites of the
// harness put no credential in the URL and send the auth message first. Each
// check drives the site's own code with a fake WebSocket; a check of the
// shared helper alone would not see a site that bypasses it.

const NO_CREDENTIAL = /\?|creatorToken|sessionToken|room=|clientId=/;

test('SEC-TOK-1: the preflight attempt dials a bare /ws and sends the auth message first', async () => {
  const made = [];
  class FakeAgent { constructor(opts) { this.opts = opts; } destroy() {} }
  class FakeWebSocket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url, opts) { this.url = url; this.opts = opts; this.sent = []; this.readyState = 1; made.push(this); }
    send(d) { this.sent.push(JSON.parse(d)); }
    close() { this.readyState = 3; }
  }
  const sockets = [];
  const attempt = h.makePreflightAttempt({ WebSocket: FakeWebSocket, Agent: FakeAgent }, 'ws://sut.test:1', sockets);
  const room = { id: 'roomA', creatorToken: 'ctok-A' };

  const hostResult = attempt(room, { source: 0, xff: null, host: true });
  const ws1 = made[0];
  assert.equal(ws1.sent.length, 0, 'nothing is sent before open');
  ws1.onopen();
  assert.equal(ws1.url, 'ws://sut.test:1/ws');
  assert.doesNotMatch(ws1.url, NO_CREDENTIAL);
  assert.equal(ws1.sent.length, 1);
  assert.equal(ws1.sent[0].type, 'auth');
  assert.equal(ws1.sent[0].room, 'roomA');
  assert.match(ws1.sent[0].clientId, /^pf-[0-9a-f]{8}$/);
  assert.equal(ws1.sent[0].creatorToken, 'ctok-A');
  assert.ok(!('sessionToken' in ws1.sent[0]));
  assert.equal(ws1.opts.dispatcher.opts.localAddress, h.PREFLIGHT_SOURCES[0]);
  ws1.onmessage({ data: JSON.stringify({ type: 'joined' }) });
  assert.equal(await hostResult, 'joined');

  const guestResult = attempt(room, { source: 1, xff: '203.0.113.9', host: false });
  const ws2 = made[1];
  ws2.onopen();
  assert.equal(ws2.url, 'ws://sut.test:1/ws');
  assert.equal(ws2.sent.length, 1);
  assert.equal(ws2.sent[0].type, 'auth');
  assert.equal(ws2.sent[0].room, 'roomA');
  assert.ok(!('creatorToken' in ws2.sent[0]) && !('sessionToken' in ws2.sent[0]), 'a guest attempt carries no token');
  assert.deepEqual(ws2.opts.headers, { 'X-Forwarded-For': '203.0.113.9' });
  ws2.onclose({ code: 1008, reason: 'duplicate clientId or room full' });
  assert.equal(await guestResult, 'refused');
  assert.equal(sockets.length, 2, 'both sockets are tracked for teardown');
});

test('SEC-TOK-1: the load clients (connect) dial a bare /ws and send the auth message first', async () => {
  const made = [];
  class FakeWebSocket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url, opts) {
      this.url = url; this.opts = opts; this.sent = []; this.readyState = 1; made.push(this);
      setTimeout(() => {
        this.onopen?.();
        const clientId = this.sent[0]?.clientId;
        this.onmessage?.({ data: JSON.stringify({ type: 'joined', clientId, admin: clientId, members: [clientId], seq: 0, token: 'sess' }) });
      }, 0);
    }
    send(d) {
      const msg = JSON.parse(d);
      this.sent.push(msg);
      // The host's leave ends every guest's knock with no-host, as the server does.
      if (msg.type === 'leave') for (const o of made) if (o !== this) setTimeout(() => o.onmessage?.({ data: JSON.stringify({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'no-host' } }) }), 0);
    }
    close() { this.readyState = 3; setTimeout(() => this.onclose?.({ code: 1000, reason: '' }), 0); }
  }
  const fetchCalls = [];
  const fakeFetch = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method });
    if (opts.method === 'POST' && /\/api\/rooms$/.test(url)) return { status: 201, json: async () => ({ creatorToken: 'ctok-load' }) };
    if (/\/keypackages$/.test(url)) return { status: 204 };
    return { status: 404, json: async () => ({}) };
  };
  const saved = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch, url: process.env.LATCH_TEST_URL };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.fetch = fakeFetch;
  process.env.LATCH_TEST_URL = 'http://sut.test:1';
  const lines = [];
  try {
    await h.run(h.parseArgs(['--clients', '3', '--ramp-ms', '0', '--hold-s', '0', '--settle-s', '1']), l => lines.push(l));
  } finally {
    globalThis.WebSocket = saved.WebSocket;
    globalThis.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.LATCH_TEST_URL; else process.env.LATCH_TEST_URL = saved.url;
  }
  const created = fetchCalls.find(c => c.method === 'POST' && /\/api\/rooms$/.test(c.url));
  assert.ok(created, 'the run created a room');
  assert.equal(made.length, 3, 'one socket per client');
  for (const ws of made) {
    assert.equal(ws.url, 'ws://sut.test:1/ws');
    assert.doesNotMatch(ws.url, NO_CREDENTIAL);
    assert.equal(ws.sent[0]?.type, 'auth', 'the first message is the auth message');
    assert.match(ws.sent[0].room, /^[A-Za-z0-9_-]{1,64}$/);
    assert.match(ws.sent[0].clientId, /^(host0|g[12])-[0-9a-f]{8}$/);
    assert.equal(ws.sent.filter(m => m.type === 'auth').length, 1, 'one auth per socket');
  }
  const [host, ...guests] = made;
  assert.equal(host.sent[0].creatorToken, 'ctok-load', 'the host presents the creator token');
  assert.ok(!('sessionToken' in host.sent[0]));
  assert.ok(host.sent.some(m => m.type === 'ready'), 'the host readied after joined, so the run reached the load');
  for (const g of guests) assert.ok(!('creatorToken' in g.sent[0]) && !('sessionToken' in g.sent[0]), 'a guest presents no token');
  assert.equal(new Set(made.map(ws => ws.sent[0].room)).size, 1, 'every client names the same room');
});
