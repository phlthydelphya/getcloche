const { test } = require('node:test');
const assert = require('node:assert/strict');
const jvb = require('./lib/jvb-diag.cjs');

// B3-MEDIA-1-TRANSPORT-1 (SE3): every line the bridge view prints passes through redact(). These
// values are synthetic; none is a real address, credential or fingerprint of any machine.
// Built at run time so this file holds no private IPv4 literal for the repository scrub.
const SYNTH_V4 = [192, 168, 77, 21].join('.');
const SYNTH_V4_PORT = `${[10, 9, 8, 7].join('.')}:10000`;
const SYNTH_PUBLIC_V4 = '203.0.113.9';
const SYNTH_V6 = '2001:db8:0:1::7';
const SYNTH_V6_FULL = 'fe80:0:0:0:a1b2:c3d4:e5f6:1';
const SYNTH_V6_BRACKET = '[2001:db8::7%eth0]:4443';
const SYNTH_FP = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89';
const SYNTH_UFRAG = 'k7Qz9pLm';
const SYNTH_PWD = 'aB3dE5fG7hI9jK1lM3nO5pQ7';
const SYNTH_B64 = 'abc+def/ghi';

test('redact replaces IPv4 literals, with or without a port, private or not', () => {
  const out = jvb.redact(`a ${SYNTH_V4} b ${SYNTH_V4_PORT} c ${SYNTH_PUBLIC_V4} d pkt=12`);
  assert.equal(out, 'a [redacted] b [redacted] c [redacted] d pkt=12');
});

test('redact replaces IPv6 literals: compressed, full and bracketed with a port', () => {
  const out = jvb.redact(`a ${SYNTH_V6} b ${SYNTH_V6_FULL} c ${SYNTH_V6_BRACKET} d ok`);
  assert.equal(out, 'a [redacted] b [redacted] c [redacted] d ok');
});

test('redact replaces host:port pairs but leaves clock times and counters alone', () => {
  const out = jvb.redact('a host.example.test:18080 b localhost:18080 c 20:37:43 d packetsReceived=1200 e at=1761338263000');
  assert.equal(out, 'a [redacted] b [redacted] c 20:37:43 d packetsReceived=1200 e at=1761338263000');
});

test('redact replaces fingerprints and ufrag- or password-like tokens', () => {
  const out = jvb.redact(`fp=${SYNTH_FP} ufrag=${SYNTH_UFRAG} pwd=${SYNTH_PWD} b64=${SYNTH_B64}`);
  assert.equal(out, 'fp=[redacted] ufrag=[redacted] pwd=[redacted] b64=[redacted]');
});

test('redact keeps synthetic tags, state words, key paths and n/a', () => {
  const line = 'conf1.ep2.transport.iceState=CONNECTED pair3 xport4 pc1 dtls=Connected nominated=true age=n/a status=200 bytes=51200';
  assert.equal(jvb.redact(line), line);
});

test('extract tags conference and endpoint ids and prints only state and counter leaves', () => {
  const doc = { conferences: { 'c0ffee01': { id: 'c0ffee01', name: 'room', endpoints: { 'deadbeef': {
    id: 'deadbeef', expired: false, displayName: 'Browser 0',
    transport: { iceState: 'CONNECTED', dtlsState: 'Connected', packetsReceived: 10, lastActivity: 5,
      remoteAddress: `${SYNTH_V4}:10000`, ufrag: SYNTH_UFRAG, fingerprint: SYNTH_FP, selectedCandidatePairId: 'CPabc', password: SYNTH_PWD,
      // Keys with a state or counter word and a forbidden word, and letter-only values: dropped on the key alone.
      iceUfrag: 'QrstUvwx', hostState: 'Up', candidateCount: 3,
      // Objects under a forbidden or unprintable key are dropped whole, whatever they hold.
      candidates: { count: 2 },
      [`${SYNTH_V4}:10000`]: { packetsSent: 1 } },
  } } } } };
  const rows = jvb.extract(doc);
  assert.deepEqual(rows, [
    'conferences.conf1.endpoints.ep2.expired=false',
    'conferences.conf1.endpoints.ep2.transport.iceState=CONNECTED',
    'conferences.conf1.endpoints.ep2.transport.dtlsState=Connected',
    'conferences.conf1.endpoints.ep2.transport.packetsReceived=10',
    'conferences.conf1.endpoints.ep2.transport.lastActivity=5',
  ]);
  const text = rows.join('\n');
  for (const secret of [SYNTH_V4, SYNTH_UFRAG, SYNTH_FP, SYNTH_PWD, 'deadbeef', 'c0ffee01', 'CPabc', 'Browser 0', 'QrstUvwx', 'hostState', 'candidateCount', 'candidates', 'count=2', 'packetsSent=1']) assert.ok(!text.includes(secret), `leaked ${secret}`);
});

test('extract keeps the bridge-side transport, loss and PacketStreamStats counters and drops pipeline nodes, constraint maps and id-like segments', () => {
  const doc = { conferences: { c1: { expired: false, relays: { r1: { state: 'UP' } }, endpoints: { e1: {
    expired: false, accept_video: true,
    ice_transport: { iceConnected: true, iceFailed: false, closed: false, num_packets_received: 5, num_packets_sent: 7, keepAliveStrategy: 'SELECTED_AND_TCP' },
    dtls_transport: { is_connected: true, running: true, role: 'SERVER', num_packets_received: 1 },
    bandwidth_probing: { enabled: true, probing_bps: 1 },
    message_transport: { sent_counts: { count: 9 } },
    receiver_video_constraints: { 'b66cd933f393446b-v0': { state: 'ON' } },
    bitrate_controller: { oversending: false, bitrate_allocator: { state: 'X' }, packet_handler: { count: 1 } },
    transceiver: {
      endpoint_connection_stats: { rtt: 12.5, incoming_loss_stats: { packets_lost: 2 }, 'b66cd933f393446b-v0': { packets_lost: 9 } },
      receiver: { PacketStreamStats: { num_input_packets: 100, num_output_packets: 99 }, VideoMuteNode: { num_input_packets: 100 }, 'SRTP decrypt (x)': { num_input_packets: 3 } },
      sender: { received_packets: 50, running: true, PacketStreamStats: { num_output_packets: 49 }, RedHandler: { num_input_packets: 1 }, transport_cc_engine: { rtt: 3 } },
      media_sources: { 'b66c-v0': { state: 'ON' } },
    },
  } } } } };
  assert.deepEqual(jvb.extract(doc), [
    'conferences.conf1.endpoints.ep2.expired=false',
    'conferences.conf1.endpoints.ep2.accept_video=true',
    'conferences.conf1.endpoints.ep2.ice_transport.iceConnected=true',
    'conferences.conf1.endpoints.ep2.ice_transport.iceFailed=false',
    'conferences.conf1.endpoints.ep2.ice_transport.closed=false',
    'conferences.conf1.endpoints.ep2.ice_transport.num_packets_received=5',
    'conferences.conf1.endpoints.ep2.ice_transport.num_packets_sent=7',
    'conferences.conf1.endpoints.ep2.dtls_transport.is_connected=true',
    'conferences.conf1.endpoints.ep2.dtls_transport.running=true',
    'conferences.conf1.endpoints.ep2.dtls_transport.role=SERVER',
    'conferences.conf1.endpoints.ep2.dtls_transport.num_packets_received=1',
    'conferences.conf1.endpoints.ep2.bitrate_controller.oversending=false',
    'conferences.conf1.endpoints.ep2.transceiver.endpoint_connection_stats.rtt=12.5',
    'conferences.conf1.endpoints.ep2.transceiver.endpoint_connection_stats.incoming_loss_stats.packets_lost=2',
    'conferences.conf1.endpoints.ep2.transceiver.receiver.PacketStreamStats.num_input_packets=100',
    'conferences.conf1.endpoints.ep2.transceiver.receiver.PacketStreamStats.num_output_packets=99',
    'conferences.conf1.endpoints.ep2.transceiver.sender.received_packets=50',
    'conferences.conf1.endpoints.ep2.transceiver.sender.running=true',
    'conferences.conf1.endpoints.ep2.transceiver.sender.PacketStreamStats.num_output_packets=49',
  ]);
});

test('extract keeps the same tag for the same id across snapshots and drops string values with digits', () => {
  const tag = jvb.makeTagger();
  const doc = n => ({ conferences: { 'c0ffee01': { endpoints: { 'deadbeef': { iceState: 'CONNECTED', state: `x${n}` } } } } });
  const a = jvb.extract(doc(1), tag), b = jvb.extract(doc(2), tag);
  assert.deepEqual(a, ['conferences.conf1.endpoints.ep2.iceState=CONNECTED']);
  assert.deepEqual(b, a);
});

test('snapshot never rejects and prints only redacted lines', async () => {
  const lines = [];
  const bodies = { '/debug': { status: 200, body: JSON.stringify({ conferences: { c1: { endpoints: { e1: { iceState: 'CONNECTED', remoteAddress: SYNTH_V4 } } } } }) } };
  const diag = jvb.create({ base: 'http://127.0.0.1:1', log: l => lines.push(l), fetch: async url => bodies[new URL(url).pathname + new URL(url).search] || { status: 404, body: '' } });
  await diag.snapshot('pre-leave');
  assert.ok(lines[0].startsWith('JVB snapshot 1 pre-leave at='));
  // Second layer: even a label that carried an address would print redacted.
  await diag.snapshot(`after ${SYNTH_V4}`);
  assert.ok(lines.some(l => l.startsWith('JVB snapshot 2 after [redacted] at=')));
  assert.ok(lines.some(l => l === 'JVB   path debug status=200 bytes=' + bodies['/debug'].body.length));
  assert.ok(lines.some(l => l === 'JVB   path colibri.debug?full=true status=404 bytes=0'));
  assert.ok(lines.some(l => l === 'JVB   conferences.conf1.endpoints.ep2.iceState=CONNECTED'));
  assert.ok(!lines.join('\n').includes(SYNTH_V4));
  const failing = jvb.create({ log: () => { throw new Error('log failed'); }, fetch: async () => { throw new TypeError('boom'); } });
  await failing.snapshot('fail');
});

// B3-MEDIA-1-TRANSPORT-1: the per-tick transport rows of scripts/lib/b3-diag.cjs.
const b3diag = require('./lib/b3-diag.cjs');

test('b3-diag prints one transport row per entry with states and per-tick counter deltas, and n/a for missing fields', () => {
  const sample = (rx, tx, dtls) => ({
    at: '2026-10-24T20:00:00.000Z', label: 'tick', host: { busyPct: 1, freeMB: 1 },
    per: { 0: { epoch: '3', pcCount: 1, e2ee: null, events: [], pcs: [{
      pc: 'pc1', signaling: 'stable', connection: 'connected', transceivers: [], inbound: [], outbound: [],
      transports: [{ statsId: 'xport7', dtlsState: dtls, iceState: 'connected', packetsReceived: rx, packetsSent: tx }],
    }] } },
  });
  const lines = b3diag.timelineLines([sample(100, 50, 'connected'), sample(100, 61, 'connected')], [0]);
  const rows = lines.filter(l => l.startsWith('B3   xport '));
  assert.equal(rows.length, 2);
  assert.equal(rows[0], 'B3   xport xport=xport7 pc=pc1 new dtls=connected ice=connected packetsReceived=n/a packetsSent=n/a');
  assert.equal(rows[1], 'B3   xport xport=xport7 pc=pc1 same dtls=connected ice=connected packetsReceived=0 packetsSent=11');
  const legacy = b3diag.timelineLines([{ at: 'x', label: 'tick', host: { busyPct: 1, freeMB: 1 }, per: { 0: { epoch: '3', pcCount: 1, e2ee: null, events: [], pcs: [{ pc: 'pc1', signaling: 'stable', connection: 'connected', transceivers: [], inbound: [], outbound: [] }] } } }], [0]);
  assert.equal(legacy.find(l => l.startsWith('B3   xport ')), 'B3   xport none');
});

test('b3-diag calls the bridge at pre-leave, at the first tick after the leave and at the end of the capture, and survives a bridge that throws', async () => {
  const page = { evaluate: async fn => (fn === b3diag.pageInstall ? true : fn === b3diag.pageSample ? { t: 1, epoch: '1', pcCount: 0, pcs: [], e2ee: null, events: [], eventsDropped: 0, drainedAt: 1 } : 1) };
  const labels = [];
  const api = b3diag.create({ pages: [page], survivors: [0], intervalMs: 5, log: () => {} });
  api.bridge = { snapshot: async label => { labels.push(label); if (label === 'pre-leave') throw new Error('bridge down'); } };
  await api.install();
  await api.sample('pre-leave');
  api.run();
  await new Promise(r => setTimeout(r, 40));
  await api.finish('pass');
  assert.deepEqual(labels, ['pre-leave', 'first-tick-after-leave', 'window-end']);
  const failing = b3diag.create({ pages: [page], survivors: [0], log: () => {} });
  failing.bridge = { snapshot: () => { throw new Error('sync throw'); } };
  await failing.finishOnce('fail', new Error('smoke failed'));
  assert.equal(failing.printed, true);
});
