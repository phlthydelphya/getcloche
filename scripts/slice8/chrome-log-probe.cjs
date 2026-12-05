'use strict';
// Slice 8 Finding 7: local proof for the load machines' Chrome failure counter
// (gen-server.cjs with GEN_CHROME_LOG, chrome-logged.sh, chrome-log-count.cjs).
// Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
//
//   node scripts/slice8/chrome-log-probe.cjs
//
// Starts gen-server.cjs on loopback once per case, exactly as the ladder does on a load
// machine, and drives one page with two peer connections sending canvas video:
//   clean  a plain pair: video arrives, the counter stays at zero
//   demux  the receiver's offer loses its MID header extension and SSRC lines, so two video
//          m-lines share one payload type and Chrome cannot route the packets
//   srtp   the pair talks through a UDP relay on loopback that flips one byte of every other
//          RTP packet, so the receiver's SRTP authentication fails
// Then checks the counts file: the right counter moved, and the file holds no address, log
// time, pid or long hex. Exit 1 on any failed check. Test only; touches no deployment.

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const PORT = Number(process.env.PROBE_PORT || 39310);
const SEND_MS = 6000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One gen-server, one browser, one case; returns the counts file it left.
async function withGen(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8-chrome-log-'));
  const secret = crypto.randomBytes(16).toString('hex');
  const gen = spawn(process.execPath, [path.join(__dirname, 'gen-server.cjs')], {
    env: { ...process.env, GEN_SECRET: secret, GEN_PORT: String(PORT), GEN_BROWSERS: '1', GEN_CHROME_LOG: dir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise(resolve => gen.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      gen.stdout.on('data', d => { if (String(d).includes('ready')) resolve(); });
      gen.once('exit', code => reject(new Error(`gen-server exited ${code}`)));
    });
    const browser = await chromium.connect(`ws://127.0.0.1:${PORT}/${secret}`);
    let result;
    try { result = await run(await (await browser.newContext()).newPage()); } finally { await browser.close(); }
    gen.kill('SIGTERM');
    await exited;
    // The counter writes its last state when Chrome's stderr closes.
    const file = path.join(dir, 'chrome-log-0.json');
    for (let k = 0; k < 20 && !fs.existsSync(file); k++) await sleep(250);
    await sleep(500);
    return { result, raw: fs.readFileSync(file, 'utf8') };
  } finally {
    gen.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// In the page: A sends two canvas video tracks to B. offerToB and answerToA rewrite the SDP
// B and A apply; trickled candidates are dropped when the SDP carries its own.
function pair({ sendMs, munge, relay }) {
  return (async () => {
    const canvasTrack = () => {
      const c = document.createElement('canvas'); c.width = 64; c.height = 64;
      const x = c.getContext('2d');
      setInterval(() => { x.fillStyle = `rgb(${Math.random() * 255 | 0},90,30)`; x.fillRect(0, 0, 64, 64); }, 66);
      return c.captureStream(15).getVideoTracks()[0];
    };
    const a = new RTCPeerConnection(); const b = new RTCPeerConnection();
    if (!relay) {
      a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate);
      b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate);
    }
    const gathered = pc => new Promise(resolve => {
      if (pc.iceGatheringState === 'complete') resolve();
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve());
    });
    // Every candidate becomes one host candidate on the relay's loopback port for that side.
    const viaRelay = (sdp, port) => sdp.split('\r\n')
      .filter(l => !l.startsWith('a=candidate') && l !== 'a=end-of-candidates')
      .flatMap(l => l.startsWith('a=mid:') ? [l, `a=candidate:1 1 udp 2122260223 127.0.0.1 ${port} typ host`] : [l])
      .join('\r\n');
    const strip = sdp => sdp.split('\r\n')
      .filter(l => !/urn:ietf:params:rtp-hdrext:sdes|^a=ssrc|^a=msid/.test(l)).join('\r\n');
    a.addTrack(canvasTrack()); a.addTrack(canvasTrack());
    await a.setLocalDescription(await a.createOffer());
    if (relay) await gathered(a);
    let offer = a.localDescription.sdp;
    if (munge) offer = strip(offer);
    if (relay) offer = viaRelay(offer, relay.toB);
    await b.setRemoteDescription({ type: 'offer', sdp: offer });
    await b.setLocalDescription(await b.createAnswer());
    if (relay) await gathered(b);
    let answer = b.localDescription.sdp;
    if (relay) answer = viaRelay(answer, relay.toA);
    await a.setRemoteDescription({ type: 'answer', sdp: answer });
    await new Promise(resolve => setTimeout(resolve, sendMs));
    let packets = 0; let frames = 0;
    for (const s of (await b.getStats()).values()) {
      if (s.type === 'inbound-rtp' && s.kind === 'video') { packets += s.packetsReceived || 0; frames += s.framesDecoded || 0; }
    }
    const state = b.connectionState;
    a.close(); b.close();
    return { packets, frames, state };
  })();
}

// Loopback UDP relay: toA is the port A sends to, toB the port B sends to; each side's address
// is learnt from its first packet. Every other RTP packet from A to B has its last byte (inside
// the SRTP authentication tag) flipped. STUN, DTLS and RTCP pass untouched.
async function corruptingRelay() {
  const sa = dgram.createSocket('udp4'); const sb = dgram.createSocket('udp4');
  await Promise.all([sa, sb].map(s => new Promise(resolve => s.bind(0, '127.0.0.1', resolve))));
  let addrA = null; let addrB = null; let rtp = 0; let flipped = 0;
  const isRtp = m => m.length > 12 && m[0] >= 128 && m[0] <= 191 && !((m[1] & 0x7f) >= 64 && (m[1] & 0x7f) <= 95);
  sa.on('message', (m, from) => {
    addrA = from;
    if (isRtp(m) && rtp++ % 2 === 0) { m[m.length - 1] ^= 0xff; flipped++; }
    if (addrB) sb.send(m, addrB.port, addrB.address);
  });
  sb.on('message', (m, from) => { addrB = from; if (addrA) sa.send(m, addrA.port, addrA.address); });
  return { toA: sa.address().port, toB: sb.address().port, flipped: () => flipped, close: () => { sa.close(); sb.close(); } };
}

const leaks = raw => [
  [/\b\d{1,3}(\.\d{1,3}){3}\b/, 'an IPv4 address'],
  [/\d{4}\/\d{6}\.\d+/, 'a log time'],
  [/\[\d+:\d+:/, 'a pid:thread prefix'],
  [/[0-9a-f]{16,}/i, 'long hex'],
].filter(([re]) => re.test(raw)).map(([, what]) => what);

(async () => {
  const failures = [];
  const check = (ok, line) => { if (!ok) failures.push(line); console.log(`${ok ? 'PASS' : 'FAIL'}: ${line}`); };

  const clean = await withGen(page => page.evaluate(pair, { sendMs: SEND_MS }));
  const c = JSON.parse(clean.raw);
  check(clean.result.frames > 0, `clean: video decoded (${clean.result.frames} frames, ${clean.result.packets} packets)`);
  check(c.srtp.lines === 0 && c.demux.lines === 0 && c.unsignaled.lines === 0,
    `clean: no failure counted (srtp ${c.srtp.lines}, demux ${c.demux.lines}, unsignaled ${c.unsignaled.lines}; ${c.lines} stderr lines read)`);

  const demux = await withGen(page => page.evaluate(pair, { sendMs: SEND_MS, munge: true }));
  const d = JSON.parse(demux.raw);
  check(d.demux.lines + d.unsignaled.lines > 0,
    `demux: routing failures counted (demux ${d.demux.lines} by SSRC ${JSON.stringify(d.demux.bySsrc)}, unsignaled ${d.unsignaled.lines}; receiver ${demux.result.packets} packets)`);
  check(d.srtp.lines === 0, `demux: no SRTP failure counted (${d.srtp.lines})`);
  console.log(`demux samples: ${JSON.stringify([...d.samples.demux, ...d.samples.unsignaled])}`);

  const relay = await corruptingRelay();
  let srtp;
  try { srtp = await withGen(page => page.evaluate(pair, { sendMs: SEND_MS, relay: { toA: relay.toA, toB: relay.toB } })); } finally { relay.close(); }
  const s = JSON.parse(srtp.raw);
  const total = Object.values(s.srtp.failuresByRenderer).reduce((a, v) => a + v, 0);
  check(relay.flipped() > 0 && s.srtp.lines > 0,
    `srtp: unprotect failures counted (relay flipped ${relay.flipped()}, ${s.srtp.lines} lines, errors ${JSON.stringify(s.srtp.byErr)}, failures at least ${total}; receiver ${srtp.result.state}, ${srtp.result.frames} frames)`);
  console.log(`srtp samples: ${JSON.stringify(s.samples.srtp)}`);

  for (const [name, run] of [['clean', clean], ['demux', demux], ['srtp', srtp]]) {
    const found = leaks(run.raw);
    check(found.length === 0, `${name}: counts file holds no address, log time, pid or long hex${found.length ? ` (found ${found.join(', ')})` : ''}`);
  }
  console.log(failures.length ? `FAIL: ${failures.length} check(s)` : 'PASS: Chrome failure counter');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error(`probe: ${e.message.split('\n')[0]}`); process.exit(1); });
