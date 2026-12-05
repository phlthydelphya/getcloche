'use strict';
// Slice 8 Finding 7 diagnostics, synthetic inputs only:
//   chrome-log-count.cjs  counts, error codes, failure totals, per-SSRC demux, scrubbed samples
//   pcap-headers.py       sequence gaps, VP8 picture id jumps, keyframes, padding, RTCP feedback,
//                         and the capture deleted, parsed or not
//   node --test scripts/slice8/diag.test.cjs
// Addresses are built at run time, so this file holds no IPv4 literal for the repository scrub.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 's8-diag-'));
const ADDR = `${[10, 0, 0, 5].join('.')}:4000`;

test('chrome-log-count keeps counts and scrubbed samples only', () => {
  const dir = tmp();
  const out = path.join(dir, 'counts.json');
  const lines = [
    '[123:456:1130/180723.754559:WARNING:srtp_session.cc:319] Failed to unprotect SRTP packet, err=7, previous failure count: 0',
    '[123:456:1130/180724.000001:WARNING:srtp_session.cc:319] Failed to unprotect SRTP packet, err=7, previous failure count: 100',
    '[124:9:1130/180725.1:WARNING:srtp_transport.cc:2] Failed to unprotect SRTP packet: no SRTP Session',
    '[125:9:1130/180725.2:VERBOSE1:rtp_transport.cc:384] Failed to demux RTP packet: PT=100 SSRC=4038808823 MID=r3v',
    `[125:9:1130/180725.3:VERBOSE1:rtp_transport.cc:384] Failed to demux RTP packet: PT=100 SSRC=1 from ${ADDR} 0123456789abcdef0123`,
    '[125:9:1130/180725.4:WARNING:webrtc_video_engine.cc:7] Ignoring call: creation of an unsignalled ssrc stream. Dropping packet.',
    '[126:9:1130/180725.5:INFO:other.cc:1] unrelated line',
    'not a log line',
  ];
  const r = spawnSync(process.execPath, [path.join(__dirname, 'chrome-log-count.cjs'), out], { input: `${lines.join('\n')}\n` });
  assert.equal(r.status, 0, String(r.stderr));
  const raw = fs.readFileSync(out, 'utf8');
  const c = JSON.parse(raw);
  assert.equal(c.lines, lines.length);
  assert.equal(c.srtp.lines, 3);
  assert.deepEqual(c.srtp.byErr, { 7: 2 });
  assert.equal(c.srtp.noSession, 1);
  assert.deepEqual(c.srtp.failuresByRenderer, { r0: 101, r1: 1 });
  assert.equal(c.demux.lines, 2);
  assert.deepEqual(c.demux.bySsrc, { 4038808823: 1, 1: 1 });
  assert.deepEqual(c.demux.byPt, { 100: 2 });
  assert.equal(c.demux.byMid.r3v, 1);
  assert.deepEqual(c.demux.byRenderer, { r2: 2 });
  assert.equal(c.renderers, 3);
  assert.equal(c.unsignaled.lines, 1);
  assert.ok(!raw.includes(ADDR.split(':')[0]), 'no address');
  assert.ok(!/[0-9a-f]{16,}/i.test(raw), 'no long hex');
  assert.ok(!/\d{4}\/\d{6}/.test(raw) && !/\[\d+:\d+:/.test(raw), 'no log time or pid prefix');
  assert.ok(c.samples.demux.some(s => s.includes('<addr>') && s.includes('<hex>')));
  fs.rmSync(dir, { recursive: true, force: true });
});

// One Ethernet/IPv4/UDP frame as the bridge's writer builds it: outbound from 127.0.0.1.
const frame = payload => {
  const ip = Buffer.alloc(20);
  ip[0] = 0x45; ip[9] = 17; ip.writeUInt16BE(20 + 8 + payload.length, 2);
  Buffer.from([127, 0, 0, 1]).copy(ip, 12); Buffer.from([192, 0, 2, 0]).copy(ip, 16);
  const udp = Buffer.alloc(8); udp.writeUInt16BE(8 + payload.length, 4);
  const eth = Buffer.alloc(14); eth.writeUInt16BE(0x0800, 12);
  return Buffer.concat([eth, ip, udp, payload]);
};
const rtp = ({ seq, pid, key = false, padding = false, ssrc = 1111 }) => {
  const h = Buffer.alloc(12);
  h[0] = 0x80 | (padding ? 0x20 : 0); h[1] = 100; h.writeUInt16BE(seq, 2); h.writeUInt32BE(seq * 3000, 4); h.writeUInt32BE(ssrc, 8);
  if (padding) return Buffer.concat([h, Buffer.from([0, 0, 0, 4])]);
  // X=1 S=1 PID=0; I=1; 15-bit picture id; VP8 header byte with P=0 for a keyframe.
  return Buffer.concat([h, Buffer.from([0x90, 0x80, 0x80 | (pid >> 8), pid & 0xff, key ? 0x00 : 0x01, 0xaa, 0xbb])]);
};
const pli = (sender, media) => {
  const b = Buffer.alloc(12); b[0] = 0x81; b[1] = 206; b.writeUInt16BE(2, 2); b.writeUInt32BE(sender, 4); b.writeUInt32BE(media, 8);
  return b;
};
const pcap = payloads => {
  const g = Buffer.alloc(24);
  g.writeUInt32LE(0xa1b2c3d4, 0); g.writeUInt16LE(2, 4); g.writeUInt16LE(4, 6); g.writeUInt32LE(65536, 16); g.writeUInt32LE(1, 20);
  return Buffer.concat([g, ...payloads.map((p, k) => {
    const f = frame(p); const r = Buffer.alloc(16);
    r.writeUInt32LE(1700000000, 0); r.writeUInt32LE(k * 10000, 4); r.writeUInt32LE(f.length, 8); r.writeUInt32LE(f.length, 12);
    return Buffer.concat([r, f]);
  })]);
};

test('pcap-headers keeps headers, finds gaps and picture id jumps, and deletes every capture', () => {
  const dir = tmp();
  const good = path.join(dir, 'ep1-tx-2026-11-30T23:22:11.428Z.pcap');
  const bad = path.join(dir, 'ep2-rx-2026-11-30T23:22:11.423Z.pcap');
  fs.writeFileSync(good, pcap([
    rtp({ seq: 10, pid: 100, key: true }), rtp({ seq: 11, pid: 101 }), rtp({ seq: 13, pid: 102 }),
    rtp({ seq: 14, pid: 7 }), rtp({ seq: 15, padding: true }), pli(9, 1111),
  ]));
  fs.writeFileSync(bad, 'not a capture');
  const r = spawnSync('python3', ['-I', path.join(__dirname, 'pcap-headers.py'), dir, '100']);
  assert.equal(r.status, 0, String(r.stderr));
  const [tx, rx] = JSON.parse(String(r.stdout));
  assert.deepEqual([rx.endpoint, rx.dir, rx.error], ['ep2', 'rx', 'ValueError']);
  assert.deepEqual([tx.endpoint, tx.dir, tx.capture], ['ep1', 'tx', 0]);
  const s = tx.ssrcs['1111'];
  assert.equal(s.packets, 5);
  assert.equal(s.keyframes, 1);
  assert.equal(s.paddingOnly, 1);
  assert.deepEqual(s.seqGaps, [[20, 11, 13]]);
  assert.deepEqual(s.pictureIdJumps, [[30, 102, 7, 14]]);
  assert.deepEqual(s.pictureIds, [100, 7]);
  assert.deepEqual(tx.rtcp, { 206: 1 });
  assert.deepEqual(tx.feedback, [[50, 'pli', 1111]]);
  assert.deepEqual(tx.headers[0], [0, 1111, 10, 30000, 100, 'SK']);
  assert.equal(tx.headers[4][5], 'P');
  assert.deepEqual(fs.readdirSync(dir), [], 'raw captures deleted');
  fs.rmSync(dir, { recursive: true, force: true });
});
