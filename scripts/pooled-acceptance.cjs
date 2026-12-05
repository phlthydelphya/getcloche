'use strict';
// Slice 7 step 6: pooled receive slots, live acceptance (shipped since Slice 8).
// Kit: docs/superpowers/plans/2026-11-22-slice7-pooled-media-kit.md
//
// 12 publishers in one room, with docker-compose.pooled.yml for the bridge's REST and logs:
//   HTTP_PORT=127.0.0.1:18093 JVB_PORT=10003 docker compose -p latch-pool \
//     -f docker-compose.yml -f docker-compose.pooled.yml up --build -d
//   LATCH_TEST_URL=http://127.0.0.1:18093 node scripts/pooled-acceptance.cjs
//
// Every publisher sends a block marker as its camera and its screen share: six light or dark
// cells carry its index in binary, and a band below them says camera (green) or share
// (magenta), so a receiver reads who it is seeing from the decrypted pixels, not from any
// label. Each mic is Chrome's fake device, enabled only while that publisher talks.
//
// Slice 8 load qualification (docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md)
// runs the same steps at 20, 40 and 60 publishers:
//   POOL_PUBLISHERS  publishers in the room, 12..64 (default 12, the Slice 7 run)
//   POOL_BROWSERS    comma-separated Playwright browser-server endpoints (scripts/slice8/gen-server.cjs);
//                    publisher i opens in browser i mod count. Unset launches one local browser.
//   POOL_CHURN       publishers that leave and come back after the shares (default 0)
//   POOL_JVB_REST    the bridge's private REST base, read for /colibri/stats at every step
//   POOL_JVB_DEBUG   the bridge's private REST base, read for /debug only when a tile is about to
//                    fail (Finding 7): the receiver's and the sender's endpoint state
//   POOL_REPORT      file for the JSON report: per step tiles, decoded fps, forwarded and asked
//                    video, bridge stats; join-to-first-frame times; epoch convergence. It holds
//                    no address, token, name or SDP.
//   POOL_JVB_PCAP    1 with docker-compose.pcap.yml: the bridge view also captures both endpoints'
//                    packets for its window (scripts/slice8/pcap-headers.py keeps the headers)
//   POOL_FORCE_READOUT  1, local proof only: run the dead-tile readout once for a tile that is fine
// The run switches gallery pages, pins, talkers (a 9th talker and later ones) and both screen
// shares, and checks at each step:
//   (a) every receiver holds 6 audio, 9 video and 2 share pairs of receive transceivers, the
//       same before and after; a change of owner on a slot is a page-map, not an offer;
//   (b) every tile on show carries its sender's colour, and the worker's decrypt failures stay
//       flat once settled;
//   (c) the bridge forwards only the video the receiver asked for (ForwardedSources against
//       its ReceiverVideoConstraints, default maxHeight 0).
// Test only: never run against a deployment. Prints no address, token or SDP.

const fs = require('node:fs');
const { chromium } = require('playwright');

const URL_BASE = process.env.LATCH_TEST_URL || 'http://127.0.0.1:18093';
const PUBLISHERS = Number(process.env.POOL_PUBLISHERS || 12);
const CHURN = Number(process.env.POOL_CHURN || 0);
const AUDIO_MIDS = 6;
const VIDEO_MIDS = 9;
const SHARE_PAIRS = 2;
const SETTLE_MS = Number(process.env.POOL_SETTLE_MS || 6000);
const FORCE_READOUT = process.env.POOL_FORCE_READOUT === '1';
if (!Number.isInteger(PUBLISHERS) || PUBLISHERS < 12 || PUBLISHERS > 64) throw new RangeError('POOL_PUBLISHERS must be 12..64');
// Churn takes the last publishers, never the host, a sharer or the talkers 8..10.
if (!Number.isInteger(CHURN) || CHURN < 0 || PUBLISHERS - CHURN < 12) throw new RangeError('POOL_CHURN must leave the first 12 publishers in place');

const nameOf = i => `P${String(i).padStart(2, '0')}`;

// Page error text for the run log: first 600 characters, no IPv4/IPv6 address, no URL #fragment.
const ERROR_LINES = 5;
const scrubAddr = text => String(text)
  .replace(/(\b(?:https?|wss?):\/\/[^\s#]*)#\S*/g, '$1#<fragment>')
  .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<addr>')
  .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|(?:[0-9a-f]{1,4}:)*[0-9a-f]{0,4}::[0-9a-f:]*[0-9a-f]/gi, '<addr>');
const scrub = text => scrubAddr(String(text).slice(0, 600));

// Finding 7: the bridge's own view of a tile about to fail, from its private debug REST
// (POOL_JVB_DEBUG). The receiver's and the sender's endpoint state are read every 500 ms for 6 s
// (/debug/<conference>/<endpoint> nests it under conferences.<id>.endpoints.<id>), so a stall
// that ends, or a change the bridge makes, inside the window shows at the read it happened.
// Per read: how many of the sender's packets reached the bridge (in) and how many the bridge
// sent the receiver on that slot (out, by the SSRCs the receiver was offered) since the read
// before, and the allocation, effective constraints, forwarding and projection for the source.
// The log has a summary line and a timeline line. Every read's facts, and the first and last
// raw states, addresses scrubbed, go next to the report as bridge-<step>-<receiver>-<sender>.json.
// Ids, SSRCs and counters only.
// A drops line gives, over the window, the packets the bridge discarded on the receiver's send
// path (SSRC rewriter, SRTP encrypt, unknown SSRC) and on the sender's receive path (SRTP
// decrypt, unknown payload type, no encoding). Each counts every stream of that endpoint.
// POOL_JVB_PCAP=1 (with docker-compose.pcap.yml) also turns on the bridge's packet capture for
// both endpoints for the window; scripts/slice8/pcap-headers.py reads it after the run.
const BRIDGE_SAMPLE_MS = 500;
const BRIDGE_WINDOW_MS = 6000;
const bridgeNode = (t, side, name) => t?.transceiver?.[side]?.[name] ?? {};
const bridgeDrops = (rx, tx) => ({
  rewriter: bridgeNode(rx, 'sender', 'RTP pre-processor').num_discarded_packets ?? null,
  encrypt: bridgeNode(rx, 'sender', 'SRTP Encrypt Node').num_discarded_packets ?? null,
  encryptFail: bridgeNode(rx, 'sender', 'SRTP Encrypt Node').num_srtp_fail ?? null,
  unknownSsrc: rx?.bitrate_controller?.packet_handler?.num_dropped_packets_unknown_ssrc ?? null,
  senderDecryptFail: bridgeNode(tx, 'receiver', 'SRTP Decrypt Node').num_srtp_fail ?? null,
  senderUnknownPt: bridgeNode(tx, 'receiver', 'Video parser').num_packets_dropped_unknown_pt ?? null,
  senderNoEncoding: bridgeNode(tx, 'receiver', 'Video quality layer lookup').num_packets_dropped_no_encoding ?? null,
});
async function bridgeView(step, peer, owner, slotSsrcs) {
  const base = process.env.POOL_JVB_DEBUG;
  const label = `${step}: ${peer.name} bridge view of ${owner?.name}`;
  const capture = async (conf, on) => Promise.all([peer, owner].map(p =>
    fetch(`${base}/debug/features/endpoint/${conf}/${p.clientId}/pcap-dump/${on}`, { method: 'POST', signal: AbortSignal.timeout(5000) })
      .then(r => r.ok ? (on ? 'on' : 'off') : `HTTP ${r.status}`, e => e.name)));
  try {
    if (!peer.clientId || !owner?.clientId) return console.log(`${label}: no endpoint id`);
    const confs = Object.keys((await (await fetch(`${base}/debug`)).json()).conferences ?? {});
    const read = async (conf, id) => {
      const r = await fetch(`${base}/debug/${conf}/${id}`);
      return r.ok ? (await r.json()).conferences?.[conf]?.endpoints?.[id] ?? null : null;
    };
    const conf = (await Promise.all(confs.map(async c => (await read(c, peer.clientId)) ? c : null))).find(Boolean);
    if (!conf) return console.log(`${label}: receiver not on the bridge`);
    let pcap = null;
    if (process.env.POOL_JVB_PCAP === '1') {
      pcap = { receiver: peer.clientId, sender: owner.clientId, start: await capture(conf, true) };
    }
    const reads = [];
    const start = Date.now();
    try {
      for (let n = 0; ; n++) {
        const at = Date.now() - start;
        const [rx, tx] = await Promise.all([read(conf, peer.clientId), read(conf, owner.clientId)]);
        reads.push({ at, rx, tx });
        if (at >= BRIDGE_WINDOW_MS) break;
        await sleep(Math.max(0, (n + 1) * BRIDGE_SAMPLE_MS - (Date.now() - start)));
      }
    } finally {
      if (pcap) pcap.stop = await capture(conf, false);
    }
    if (pcap) console.log(`${label}: capture of both endpoints ${pcap.start.join('/')}, then ${pcap.stop.join('/')}`);
    const src = `${owner.clientId}-v0`;
    const ssrcs = [...new Set(reads.flatMap(({ tx }) => Object.keys(tx?.transceiver?.media_sources?.[src] ?? {})
      .filter(k => k.startsWith('rtp_encoding_')).map(k => k.slice(13))))];
    const inOf = t => Object.fromEntries(ssrcs.map(s => [s, t?.transceiver?.receiver?.['Incoming statistics tracker']?.[s]?.num_received_packets ?? null]));
    const outOf = t => Object.fromEntries(slotSsrcs.map(s => [s, t?.transceiver?.sender?.['Outgoing statistics tracker']?.[s]?.packet_count ?? null]));
    const delta = (a, b) => Object.fromEntries(Object.keys(b).map(k => [k, b[k] === null ? null : b[k] - (a[k] ?? 0)]));
    const samples = reads.map(({ at, rx, tx }, k) => {
      const bc = rx?.bitrate_controller ?? {};
      const alloc = bc.bitrate_allocator?.allocation?.allocations?.[src];
      const prev = reads[k - 1];
      return {
        at, in: prev ? delta(inOf(prev.tx), inOf(tx)) : null, out: prev ? delta(outOf(prev.rx), outOf(rx)) : null,
        drops: prev ? delta(bridgeDrops(prev.rx, prev.tx), bridgeDrops(rx, tx)) : null,
        target: alloc?.target?.indexString ?? null, ideal: alloc?.ideal?.indexString ?? null,
        effective: bc.bitrate_allocator?.effectiveConstraints?.[src] ?? null,
        forwarded: String(bc.forwarded_sources ?? '').includes(src), oversending: bc.oversending ?? null,
        bwe: bc.bitrate_allocator?.bweBps ?? null,
        projection: Object.fromEntries(ssrcs.map(s => [s, bc.packet_handler?.adaptive_source_projection_map?.[s] ?? null])
          .map(([s, p]) => [s, p && { targetIndex: p.targetIndex, needsKeyframe: p.needsKeyframe, targetSsrc: p.targetSsrc }])),
      };
    });
    const first = reads[0]; const last = reads.at(-1);
    const layers = Object.fromEntries(ssrcs.map(s => [s, Object.values(last.tx?.transceiver?.media_sources?.[src]?.[`rtp_encoding_${s}`] ?? {})
      .filter(l => l && typeof l === 'object' && 'indexString' in l).map(l => `${l.indexString}:${l.bitrate_bps}`)]));
    const summary = {
      reads: reads.length, windowMs: last.at,
      inPackets: delta(inOf(first.tx), inOf(last.tx)), outPackets: delta(outOf(first.rx), outOf(last.rx)),
      ...Object.fromEntries(['target', 'ideal', 'effective', 'forwarded', 'oversending', 'bwe', 'projection'].map(k => [k, samples.at(-1)[k]])),
      senderLayers: layers, rxVideoSsrcs: last.rx?.video_ssrcs ?? null,
      senderKeyframeRequester: last.tx?.transceiver?.sender?.['Keyframe Requester'] ?? null,
    };
    // Timeline, one entry per read: ms, in/out packets since the read before, target/ideal,
    // effective constraints, forwarded (1/0), needsKeyframe per projected SSRC.
    const sum = o => !o || Object.values(o).every(v => v === null) ? '-' : Object.values(o).reduce((a, v) => a + (v ?? 0), 0);
    const timeline = samples.map(s => `${s.at} in ${sum(s.in)} out ${sum(s.out)} ${s.target ?? '-'}/${s.ideal ?? '-'} `
      + `${JSON.stringify(s.effective)} fwd ${s.forwarded ? 1 : 0} kf ${Object.values(s.projection).map(p => p ? Number(p.needsKeyframe) : '-').join('')}`);
    console.log(`${label}: ${scrubAddr(JSON.stringify(summary)).slice(0, 2500)}`);
    console.log(`${label} every ${BRIDGE_SAMPLE_MS} ms: ${scrubAddr(timeline.join('; ')).slice(0, 2500)}`);
    const drops = delta(bridgeDrops(first.rx, first.tx), bridgeDrops(last.rx, last.tx));
    console.log(`${label} drops over ${last.at} ms (every stream of each endpoint): ${JSON.stringify(drops)}`);
    if (process.env.POOL_REPORT) {
      const file = require('node:path').join(require('node:path').dirname(process.env.POOL_REPORT),
        `bridge-${step.replace(/[^\w-]+/g, '_')}-${peer.name}-${owner.name}.json`);
      fs.writeFileSync(file, `${scrubAddr(JSON.stringify({ step, receiver: peer.name, sender: owner.name, sampleMs: BRIDGE_SAMPLE_MS,
        summary, drops, pcap, samples, first: { rx: first.rx, tx: first.tx }, last: { rx: last.rx, tx: last.tx } }, null, 1))}\n`);
    }
  } catch (e) { console.log(`${label}: unavailable (${scrub(e.message).slice(0, 120)})`); }
}

// The marker, in a 64x36 copy of a 320x180 frame: six cells in a 3x2 grid over the top
// two thirds carry bits 0..5 of the publisher index (light 230 is 1, dark 50 is 0), and the
// band below is green for a camera, magenta for a share. The changing corner that keeps the
// encoder sending sits at the band's right end, away from every sample point.
const MARK = { on: 230, off: 50, camera: [40, 190, 40], share: [190, 40, 190] };
const CELLS = [[10, 6], [32, 6], [53, 6], [10, 18], [32, 18], [53, 18]];
const BAND = [20, 30];
const readMark = samples => {
  const [cells, band] = [samples.slice(0, 6), samples[6]];
  let index = 0; let worst = 0;
  cells.forEach((rgb, bit) => {
    const y = (rgb[0] + rgb[1] + rgb[2]) / 3;
    const on = y > (MARK.on + MARK.off) / 2;
    if (on) index |= 1 << bit;
    worst = Math.max(worst, Math.abs(y - (on ? MARK.on : MARK.off)));
  });
  const share = band[0] > band[1];
  const want = share ? MARK.share : MARK.camera;
  worst = Math.max(worst, Math.hypot(band[0] - want[0], band[1] - want[1], band[2] - want[2]));
  return { index, share, distance: Math.round(worst) };
};
// A frame reads as its owner's when every sample sits within this distance of the marker.
const MARK_TOLERANCE = 60;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
// Only finite numbers and flags from the bridge's stats: no field there carries an address,
// but a string could, so none is kept.
const numericOnly = o => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))));

// Runs in every page before the app: a canvas camera, a tone mic and a canvas-and-tone share.
function fakeMedia({ index, mark, debug }) {
  window.__testPCs = [];
  if (debug) {
    new MutationObserver(records => {
      for (const r of records) {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (el?.id === 'log' && el.textContent) window.__lastLog = el.textContent;
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  }
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...args) { super(...args); window.__testPCs.push(this); }
  };
  // Page clock times of the first decoded video frame and the first audio packet: a frame
  // that fails decryption never reaches the decoder, so this is the first one shown.
  window.__firstMedia = {};
  const watchStart = Date.now();
  const watch = setInterval(async () => {
    const pc = window.__testPCs.at(-1);
    if (pc) {
      try {
        for (const s of (await pc.getStats()).values()) {
          if (s.type !== 'inbound-rtp') continue;
          if (s.kind === 'video' && s.framesDecoded > 0) window.__firstMedia.video ??= Date.now();
          if (s.kind === 'audio' && s.packetsReceived > 0) window.__firstMedia.audio ??= Date.now();
        }
      } catch {}
    }
    if ((window.__firstMedia.video && window.__firstMedia.audio) || Date.now() - watchStart > 300000) clearInterval(watch);
  }, 200);
  const rgb = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  const canvasTrack = share => {
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d');
    let tick = 0;
    const draw = () => {
      for (let bit = 0; bit < 6; bit++) {
        ctx.fillStyle = (index >> bit) & 1 ? rgb([mark.on, mark.on, mark.on]) : rgb([mark.off, mark.off, mark.off]);
        const col = bit % 3; const row = Math.floor(bit / 3);
        ctx.fillRect(Math.round(col * 320 / 3), row * 60, Math.round((col + 1) * 320 / 3) - Math.round(col * 320 / 3), 60);
      }
      ctx.fillStyle = rgb(share ? mark.share : mark.camera);
      ctx.fillRect(0, 120, 320, 60);
      // A corner that changes every frame keeps the encoder sending.
      ctx.fillStyle = (tick++ % 2) ? 'rgb(255,255,255)' : 'rgb(0,0,0)';
      ctx.fillRect(300, 160, 20, 20);
    };
    draw();
    const timer = setInterval(draw, 66);
    const track = canvas.captureStream(15).getVideoTracks()[0];
    const stop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); stop(); };
    return track;
  };
  let audio = null;
  const context = () => {
    if (!audio || audio.state === 'closed') audio = new AudioContext();
    return audio;
  };
  const tone = (freq, gainNode) => {
    context();
    const osc = audio.createOscillator();
    osc.frequency.value = freq;
    const dest = audio.createMediaStreamDestination();
    osc.connect(gainNode).connect(dest);
    osc.start();
    return dest.stream.getAudioTracks()[0];
  };
  // The mic is Chrome's fake device (a tone per AudioContext would pass the browser's cap on
  // AudioContexts with 12 pages). Every mic track the app opened (Getting ready opens more than
  // one) is enabled only while this publisher talks; a disabled track sends silence.
  const nativeGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const mics = new Set();
  const gains = { share: new Set() };
  let talking = false;
  window.__talk = on => { talking = on; for (const t of mics) t.enabled = on; };
  window.__shareTalk = on => { for (const g of gains.share) g.gain.value = on ? 0.5 : 0; };
  navigator.mediaDevices.getUserMedia = async constraints => {
    const tracks = [];
    if (constraints?.video) tracks.push(canvasTrack(false));
    if (constraints?.audio) {
      const [mic] = (await nativeGetUserMedia({ audio: true })).getAudioTracks();
      mic.enabled = talking;
      mics.add(mic);
      tracks.push(mic);
    }
    return new MediaStream(tracks);
  };
  navigator.mediaDevices.getDisplayMedia = async () => {
    const gain = context().createGain(); gain.gain.value = 0;
    gains.share.add(gain);
    const video = canvasTrack(true);
    // A tab share: the only surface whose sound the app keeps (keepShareAudio).
    const settings = video.getSettings.bind(video);
    video.getSettings = () => ({ ...settings(), displaySurface: 'browser' });
    return new MediaStream([video, tone(900 + 40 * index, gain)]);
  };
}

(async () => {
  // Remote browsers (Slice 8 load machines) or one local browser. A remote endpoint carries
  // its secret path, so it is never printed.
  const endpoints = (process.env.POOL_BROWSERS || '').split(',').map(s => s.trim()).filter(Boolean);
  const browsers = endpoints.length
    ? await Promise.all(endpoints.map(ws => chromium.connect(ws, { timeout: 60000 })))
    : [await chromium.launch({ channel: process.env.POOL_CHANNEL || 'chrome', headless: true, args: [
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    ] })];
  console.log(`chrome ${browsers[0].version()}, ${browsers.length} browser(s), ${PUBLISHERS} publishers`);
  const report = { publishers: PUBLISHERS, browsers: browsers.length, churn: CHURN, chrome: browsers[0].version(),
    started: new Date().toISOString(), steps: [], joins: [], churnRounds: [], failures: [], pass: false };
  const peers = [];
  const failures = report.failures;
  const check = (ok, line) => { if (!ok) failures.push(line); console.log(`${ok ? 'PASS' : 'FAIL'}: ${line}`); };

  const open = async i => {
    const context = await browsers[i % browsers.length].newContext({ permissions: ['camera', 'microphone'] });
    await context.addInitScript(fakeMedia, { index: i, mark: MARK, debug: !!process.env.POOL_DEBUG });
    const page = await context.newPage();
    // The page clock against this one, for join-to-first-frame across machines.
    const t0 = Date.now(); const pageNow = await page.evaluate(() => Date.now()); const t1 = Date.now();
    const peer = { i, name: nameOf(i), context, page, clientId: '', offers: 0, pageMaps: 0, pageMap: [],
      constraints: null, forwarded: null, audioOwners: new Set(), videoMap: new Map(), errors: [],
      skew: pageNow - (t0 + t1) / 2, admitAt: null };
    page.on('pageerror', e => peer.errors.push(e.name));
    // Errors, page errors and failed fetches are always kept, so a crashed page (Finding 6:
    // a render throw that left only "This page didn't load") names its cause. Each tab logs at
    // most ERROR_LINES of them, without addresses or #fragments (invite and room secrets).
    // Warnings and socket closes stay POOL_DEBUG only.
    let errorLines = 0;
    const logError = (kind, text) => {
      if (errorLines++ >= ERROR_LINES) return;
      console.log(`${peer.name} ${kind}: ${scrub(text)}`);
    };
    page.on('console', m => {
      if (m.type() === 'error') logError('console error', m.text());
      else if (m.type() === 'warning' && process.env.POOL_DEBUG) console.log(`${peer.name} console warning: ${scrub(m.text())}`);
    });
    page.on('pageerror', e => logError('pageerror', `${e.name}: ${e.message}\n${e.stack || ''}`));
    page.on('response', r => { if (r.status() >= 400) logError('http', `${r.status()} ${new URL(r.url()).pathname}`); });
    page.on('requestfailed', r => logError('request failed', `${new URL(r.url()).pathname} ${r.failure()?.errorText || ''}`));
    if (process.env.POOL_DEBUG) {
      page.on('websocket', ws => ws.on('close', () => console.log(`${peer.name} ws closed ${new URL(ws.url()).pathname}`)));
    }
    page.on('websocket', socket => {
      const path = new URL(socket.url()).pathname;
      socket.on('framereceived', ({ payload }) => {
        let msg; try { msg = JSON.parse(String(payload)); } catch { return; }
        if (path === '/ws') {
          // Signaling volume by message type, and the busiest second, for the send-queue
          // question (kit finding 4). Coordinator clock; types only, no payload.
          peer.wsTypes ??= {};
          peer.wsTypes[msg.type] = (peer.wsTypes[msg.type] ?? 0) + 1;
          const sec = Math.floor(Date.now() / 1000);
          if (sec !== peer.wsSec) { peer.wsSec = sec; peer.wsInSec = 0; }
          peer.wsPeak = Math.max(peer.wsPeak ?? 0, ++peer.wsInSec);
          if (msg.type === 'joined' && msg.clientId) peer.clientId = msg.clientId;
          if (msg.type === 'offer') peer.offers++;
          if (msg.type === 'page-map') { peer.pageMaps++; peer.pageMap = msg.slots; }
        } else if (path === '/bridge') {
          if (msg.colibriClass === 'ForwardedSources') peer.forwarded = msg.forwardedSources ?? [];
          if (msg.colibriClass === 'VideoSourcesMap') for (const m of msg.mappedSources ?? []) {
            for (const [k, v] of peer.videoMap) if (v.source === m.source && k !== m.ssrc) peer.videoMap.delete(k);
            peer.videoMap.set(m.ssrc, { source: m.source, owner: m.owner });
          }
          if (msg.colibriClass === 'AudioSourcesMap') for (const s of msg.mappedSources ?? []) peer.audioOwners.add(s.owner);
        }
      });
      socket.on('framesent', ({ payload }) => {
        if (path !== '/bridge') return;
        try { const msg = JSON.parse(String(payload)); if (msg.colibriClass === 'ReceiverVideoConstraints') peer.constraints = msg; } catch {}
      });
    });
    peers[i] = peer;
    return peer;
  };

  const cameraAndMicOn = async page => {
    for (const label of ['Camera', 'Mic']) {
      await page.locator('.latch-prejoin').getByRole('button', { name: label, exact: true }).click();
      await page.waitForFunction(l => document.querySelector(`.latch-prejoin button[aria-label="${l}"]`)?.getAttribute('aria-pressed') === 'true', label, { timeout: 20000 });
    }
  };

  // What one receiver holds and sees.
  // With fpsWindowMs, each tile also carries the frames its video element showed per second
  // over that window.
  const snapshot = (peer, fpsWindowMs = 0) => peer.page.evaluate(async ({ cells, band, fpsWindowMs }) => {
    const pc = window.__testPCs.at(-1);
    const mids = pc ? pc.getTransceivers().map(t => t.mid).filter(Boolean) : [];
    const count = re => mids.filter(m => re.test(m)).length;
    const videos = [...document.querySelectorAll('video[aria-label$=" video"]')];
    const shown = v => v.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    const before = videos.map(shown);
    // Bytes on each camera receive mid over the same window: video on the wire, whatever the
    // bridge's ForwardedSources message says.
    const cameraBytes = async () => {
      const out = {};
      if (pc) for (const s of (await pc.getStats()).values()) {
        if (s.type === 'inbound-rtp' && s.kind === 'video' && /^r\d+v$/.test(s.mid ?? '')) out[s.mid] = { bytes: s.bytesReceived || 0, ssrc: s.ssrc };
      }
      return out;
    };
    const bytesBefore = fpsWindowMs ? await cameraBytes() : {};
    if (fpsWindowMs) await new Promise(resolve => setTimeout(resolve, fpsWindowMs));
    const bytesAfter = fpsWindowMs ? await cameraBytes() : {};
    // Camera mids that carried more than 8 kbit/s over the window, with the SSRC they carry
    // now (the bridge's VideoSourcesMap names its source). Null without a window.
    const cameraLive = fpsWindowMs ? Object.entries(bytesAfter)
      .filter(([m, a]) => (a.bytes - (bytesBefore[m]?.bytes ?? 0)) * 8 / fpsWindowMs > 8)
      .map(([mid, a]) => ({ mid, ssrc: a.ssrc })) : null;
    const tiles = [];
    videos.forEach((video, k) => {
      const name = video.getAttribute('aria-label').slice(0, -' video'.length);
      if (!video.videoWidth) { tiles.push({ name, frame: false }); return; }
      const c = document.createElement('canvas'); c.width = 64; c.height = 36;
      const x = c.getContext('2d'); x.drawImage(video, 0, 0, 64, 36);
      const px = ([u, v]) => { const d = x.getImageData(u, v, 1, 1).data; return [d[0], d[1], d[2]]; };
      tiles.push({ name, frame: true, samples: [...cells.map(px), px(band)],
        fps: fpsWindowMs ? Math.round((shown(video) - before[k]) * 10000 / fpsWindowMs) / 10 : null });
    });
    const decoded = {};
    if (pc) for (const s of (await pc.getStats()).values()) {
      if (s.type === 'inbound-rtp' && s.kind === 'video') decoded[s.mid ?? s.ssrc] = s.framesDecoded || 0;
    }
    const e2ee = window.__e2eeStats ? await window.__e2eeStats() : null;
    const epoch = document.querySelector('[data-security]')?.getAttribute('data-epoch') ?? null;
    return { audio: count(/^r\d+a$/), video: count(/^r\d+v$/), share: count(/^s\d+v$/), shareAudio: count(/^s\d+a$/), tiles, decoded, e2ee, epoch, cameraLive, at: Date.now() };
  }, { cells: CELLS, band: BAND, fpsWindowMs });
  const FPS_WINDOW_MS = 2000;

  // The bridge's own view at each step: bitrate, packet rate, loss, stress, endpoints.
  const jvbStats = async () => {
    if (!process.env.POOL_JVB_REST) return null;
    try {
      const r = await fetch(`${process.env.POOL_JVB_REST}/colibri/stats`, { signal: AbortSignal.timeout(5000) });
      return r.ok ? numericOnly(await r.json()) : { status: r.status };
    } catch (e) { return { error: e.name }; }
  };

  const byClient = () => new Map(peers.map(p => [p.clientId, p]));
  // Frames that failed authentication or parsing. unknownEpoch and unknownLeaf are frames
  // that crossed a key change in flight, which every join or leave causes.
  const failuresOf = e2ee => e2ee ? e2ee.badHeader + e2ee.badFooter + e2ee.authFailed + e2ee.tooShort : NaN;

  // What the page-map, the bridge and the receiver's RTP stats say about each named sender.
  // Names and SSRCs only. s is the receiver's snapshot at the start of the step.
  let forced = false;
  const readout = async (step, peer, late, s) => {
    // Per receive mid: the offered SSRC and the inbound-rtp entry for it (packets, loss,
    // keyframe requests, ms since the last packet, entries on that mid), its track's muted
    // flag; per late tile, which mid's track its video element shows (Finding 7: did the
    // packets stop, or did the tile show another track).
    const { rtp, shows, e2ee, at } = await peer.page.evaluate(async names => {
      const pc = window.__testPCs.at(-1); const out = {};
      const sdp = pc.remoteDescription?.sdp ?? '';
      let mid = '';
      for (const line of sdp.split('\r\n')) {
        if (line.startsWith('a=mid:')) mid = line.slice(6);
        const m = /^a=ssrc:(\d+) cname:/.exec(line); if (m && /^[rs]\d+v$/.test(mid)) out[mid] = { offered: Number(m[1]) };
      }
      const now = performance.timeOrigin + performance.now();
      for (const s of (await pc.getStats()).values()) if (s.type === 'inbound-rtp' && s.kind === 'video') {
        const prev = out[s.mid] ?? {};
        const entries = (prev.entries ?? 0) + 1;
        if (prev.ssrc !== undefined && prev.ssrc === prev.offered && s.ssrc !== prev.offered) { prev.entries = entries; continue; }
        out[s.mid] = { ...prev, entries, ssrc: s.ssrc, bytes: s.bytesReceived, packets: s.packetsReceived, lost: s.packetsLost,
          // Frame stages (Chrome has no packetsDiscarded for video): assembled from packets, out of
          // the jitter buffer, freezes. Frames the worker drops never count as received.
          assembled: s.framesAssembledFromMultiplePackets, emitted: s.jitterBufferEmittedCount, freezes: s.freezeCount,
          frames: s.framesDecoded, received: s.framesReceived, dropped: s.framesDropped, kf: s.keyFramesDecoded,
          pli: s.pliCount, fir: s.firCount, nack: s.nackCount,
          quietMs: s.lastPacketReceivedTimestamp ? Math.round(now - s.lastPacketReceivedTimestamp) : null };
      }
      const midOf = new Map();
      for (const t of pc.getTransceivers()) if (t.mid && t.receiver.track) {
        midOf.set(t.receiver.track.id, t.mid);
        if (out[t.mid]) out[t.mid].muted = t.receiver.track.muted;
      }
      const shows = {};
      for (const name of names) {
        const video = [...document.querySelectorAll('video')].find(v => v.getAttribute('aria-label') === `${name} video`);
        const track = video?.srcObject?.getVideoTracks?.()[0];
        shows[name] = !video ? 'no element' : !track ? 'no track' : `${midOf.get(track.id) ?? 'other track'}${track.readyState === 'ended' ? ' ended' : ''}`;
      }
      return { rtp: out, shows, e2ee: window.__e2eeStats ? await window.__e2eeStats() : null, at: Date.now() };
    }, late).catch(e => ({ rtp: {}, shows: Object.fromEntries(late.map(n => [n, `unread (${e.message.slice(0, 80)})`])) }));
    // The receiver's frame decryptor (crypto-worker.js) since the step's snapshot, by drop reason.
    // One worker serves every stream on the page, so the counts are page-wide.
    if (e2ee && s.e2ee) {
      const moved = Object.entries(e2ee).map(([k, v]) => [k, v - (s.e2ee[k] ?? 0)]).filter(([k, v]) => v || k === 'decoded');
      console.log(`${step}: ${peer.name} worker over ${at - s.at} ms, every stream on this page: ${JSON.stringify(Object.fromEntries(moved))}`);
    } else console.log(`${step}: ${peer.name} worker counters unread`);
    for (const name of late) {
      const owner = peers.find(p => p.name === name);
      const mids = peer.pageMap.filter(sl => sl.clientId === owner?.clientId).map(sl => sl.mid);
      const bridge = [...peer.videoMap].filter(([, v]) => v.owner === owner?.clientId).map(([k, v]) => `${v.source.endsWith('-v1') ? 'share' : 'cam'}:${k}`);
      const forwarded = (peer.forwarded ?? []).some(src => src === `${owner?.clientId}-v0`);
      const asked = peer.constraints?.constraints?.[`${owner?.clientId}-v0`]?.maxHeight ?? 0;
      console.log(`${step}: ${peer.name} blank ${name}: asked ${asked} page-map mids [${mids}] bridge ssrcs [${bridge}] forwarded ${forwarded} tile shows ${shows[name]} rtp ${JSON.stringify(mids.map(m => [m, rtp[m]]))}`);
      if (process.env.POOL_JVB_DEBUG) {
        const slot = new Set(mids.map(m => rtp[m]?.offered).filter(Boolean).map(String));
        for (const [k, v] of peer.videoMap) if (v.owner === owner?.clientId) slot.add(String(k));
        await bridgeView(step, peer, owner, [...slot]);
      }
    }
  };

  // (a), (b), (c) for every receiver, at one step of the run.
  const verify = async (step, { offersBefore = null } = {}) => {
    await sleep(SETTLE_MS);
    const startedAt = Date.now();
    const clients = byClient();
    let tilesShown = 0; let tilesRight = 0; const wrong = []; let countsOk = true; let wireOk = true; const wire = [];
    const fps = []; let forwardedTotal = 0; let askedTotal = 0; let extraTotal = 0; let liveExtraTotal = 0; let staleTotal = 0;
    // Every receiver at once, so a step at 60 takes one fps window, not sixty.
    const snaps = await Promise.all(peers.map(p => snapshot(p, FPS_WINDOW_MS)));
    for (const [k, peer] of peers.entries()) {
      const s = snaps[k];
      peer.last = s;
      if (s.audio !== AUDIO_MIDS || s.video !== VIDEO_MIDS || s.share !== SHARE_PAIRS || s.shareAudio !== SHARE_PAIRS) {
        countsOk = false; wrong.push(`${peer.name} mids a${s.audio}/v${s.video}/s${s.share}/sa${s.shareAudio}`);
      }
      const colourOf = tile => {
        const share = tile.name.endsWith("'s screen");
        const owner = share ? tile.name.slice(0, -"'s screen".length) : tile.name;
        const seen = readMark(tile.samples);
        return nameOf(seen.index) === owner && seen.distance < MARK_TOLERANCE && seen.share === share;
      };
      for (const t of s.tiles) if (t.frame && t.fps !== null && t.name !== peer.name && t.name !== `${peer.name}'s screen`) fps.push(t.fps);
      if (s.tiles.some(t => t.frame && !colourOf(t))) {
        // A slot that just changed owner can show a frame before the new sender's keyframe.
        await sleep(4000);
        const again = await snapshot(peer);
        const fixed = s.tiles.filter(t => t.frame && !colourOf(t) && again.tiles.some(u => u.name === t.name && u.frame && colourOf(u)));
        if (fixed.length) console.log(`${step}: ${peer.name} tiles right on a second look [${fixed.map(t => t.name).join(',')}]`);
        s.tiles = s.tiles.map(t => fixed.includes(t) ? again.tiles.find(u => u.name === t.name) : t);
      }
      let blank = s.tiles.filter(t => !t.frame).map(t => t.name);
      if (blank.length) {
        // A tile whose slot just changed owner waits for the new sender's keyframe: look again.
        await sleep(4000);
        const again = await snapshot(peer);
        const late = blank.filter(name => !again.tiles.some(t => t.name === name && t.frame));
        if (late.length < blank.length) console.log(`${step}: ${peer.name} tiles decoded on a second look [${blank.filter(n => !late.includes(n)).join(',')}]`);
        blank = late;
        // Always, since it only runs for a tile about to fail (Finding 7).
        if (late.length) await readout(step, peer, late, s);
      } else if (FORCE_READOUT && !forced && peer.i === 1) {
        // POOL_FORCE_READOUT=1, local proof only: the same readout for one tile that is fine.
        const shown = s.tiles.find(t => t.frame && t.name !== peer.name && !t.name.endsWith("'s screen"));
        if (shown) { forced = true; await readout(`${step} (forced)`, peer, [shown.name], s); }
      }
      if (blank.length) wrong.push(`${peer.name} tiles without a frame [${blank.join(',')}]`);
      if (s.audio === 0) {
        const log = await peer.page.evaluate(() => (window.__lastLog ?? '').slice(-600)).catch(() => '');
        console.log(`${step}: ${peer.name} has no call; its log ends:\n${log.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<addr>')}`);
      }
      for (const tile of s.tiles) {
        if (!tile.frame) continue;
        tilesShown++;
        const share = tile.name.endsWith("'s screen");
        const owner = share ? tile.name.slice(0, -"'s screen".length) : tile.name;
        const seen = readMark(tile.samples);
        if (nameOf(seen.index) === owner && seen.distance < MARK_TOLERANCE && seen.share === share) tilesRight++;
        else wrong.push(`${peer.name} sees tile "${tile.name}" carrying ${nameOf(seen.index)}${seen.share ? ' share' : ''} (distance ${seen.distance})`);
      }
      // (c): the bridge forwards only the video this receiver asked for (maxHeight > 0),
      // judged on the wire: every camera mid carrying video holds an asked source, by the
      // bridge's own SSRC map. A live mid whose SSRC the map has not named counts as unasked.
      // The bridge's ForwardedSources message is compared too, but a mismatch there is counted
      // and logged, not failed: at the shares step on a saturated laptop it kept listing six
      // cameras no longer asked for, for 4 s and more, while only the asked ones carried video.
      const asked = new Set(Object.entries(peer.constraints?.constraints ?? {}).filter(([, c]) => c.maxHeight > 0).map(([n]) => n));
      const liveSources = (s.cameraLive ?? []).map(c => peer.videoMap.get(c.ssrc)?.source ?? `unmapped ${c.mid}`);
      const liveUnasked = liveSources.filter(src => !asked.has(src));
      const extra = (peer.forwarded ?? []).filter(src => !asked.has(src));
      forwardedTotal += (peer.forwarded ?? []).length; askedTotal += asked.size; extraTotal += extra.length; liveExtraTotal += liveUnasked.length;
      const sourceName = src => clients.get(src.replace(/-v\d$/, ''))?.name ?? (src.startsWith('unmapped') ? src : '?');
      if (!peer.constraints || peer.constraints.defaultConstraints?.maxHeight !== 0 || s.cameraLive === null || liveUnasked.length) {
        wireOk = false;
        wire.push(`${peer.name} default ${peer.constraints?.defaultConstraints?.maxHeight} video on the wire unasked [${liveUnasked.map(sourceName).join(',')}]`);
      } else if (extra.length) {
        staleTotal++;
        console.log(`${step}: ${peer.name} (c) ForwardedSources lists ${extra.length} unasked source(s) [${extra.map(sourceName).join(',')}]; on the wire only asked video (${liveSources.length} live camera mids)`);
      }
    }
    check(countsOk, `${step}: (a) every receiver holds ${AUDIO_MIDS} audio, ${VIDEO_MIDS} video and ${SHARE_PAIRS} share pairs${countsOk ? '' : ` (${wrong.filter(w => w.includes('mids')).join('; ')})`}`);
    const blanks = wrong.filter(w => w.includes('without a frame'));
    check(tilesShown > 0 && tilesRight === tilesShown, `${step}: (b) ${tilesRight}/${tilesShown} tiles on show carry their sender's marker${tilesRight !== tilesShown ? ` (${wrong.filter(w => !w.includes('mids') && !w.includes('without a frame')).slice(0, 6).join('; ')})` : ''}`);
    check(blanks.length === 0, `${step}: (b) every tile on show has decoded video${blanks.length ? ` (${blanks.slice(0, 12).join('; ')})` : ''}`);
    check(wireOk, `${step}: (c) bridge forwards only asked-for video, default maxHeight 0${wireOk ? '' : ` (${wire.slice(0, 6).join('; ')})`}`);
    let reoffers = null;
    if (offersBefore) {
      const reoffered = peers.filter((p, i) => p.offers !== offersBefore[i]).map(p => `${p.name}+${p.offers - offersBefore[p.i]}`);
      reoffers = reoffered.length;
      console.log(`${step}: re-offers ${reoffered.length ? reoffered.join(' ') : 'none'}; page-maps total ${peers.reduce((n, p) => n + p.pageMaps, 0)}`);
    }
    if (process.env.POOL_DEBUG) {
      const types = {};
      for (const p of peers) for (const [t, n] of Object.entries(p.wsTypes ?? {})) types[t] = (types[t] ?? 0) + n;
      console.log(`${step}: signaling by type ${JSON.stringify(types)}; busiest second per member max ${Math.max(0, ...peers.map(p => p.wsPeak ?? 0))}`);
    }
    // Measurements for the Slice 8 bars (scripts/slice8/judge.cjs); the run's checks are above.
    const entry = { step, at: new Date().toISOString(), checkMs: Date.now() - startedAt, tilesShown, tilesRight, blanks: blanks.length,
      fps: { tiles: fps.length, min: quantile(fps, 0), p10: quantile(fps, 0.1), median: quantile(fps, 0.5) },
      video: { forwarded: forwardedTotal, asked: askedTotal, offPage: extraTotal, offPageOnWire: liveExtraTotal, staleForwardedReceivers: staleTotal }, reoffers, jvb: await jvbStats() };
    report.steps.push(entry);
    console.log(`${step}: remote tiles ${fps.length}, fps min ${entry.fps.min} p10 ${entry.fps.p10} median ${entry.fps.median}; video forwarded ${forwardedTotal}/asked ${askedTotal}, unasked in ForwardedSources ${extraTotal}, unasked on the wire ${liveExtraTotal}`);
  };
  const offerCounts = () => peers.map(p => p.offers);

  try {
    // 1. P00 creates the room as host.
    const host = await open(0);
    await host.page.goto(URL_BASE);
    await host.page.getByRole('button', { name: 'Pull up a chair' }).first().click();
    await host.page.getByLabel('Your name').fill(host.name);
    await cameraAndMicOn(host.page);
    await host.page.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();
    await host.page.waitForFunction(() => document.querySelector('[data-security="verified"]')?.textContent === 'Encrypted', null, { timeout: 30000 });
    if (await host.page.locator('input[aria-label="Invite link"]').count() === 0) {
      await host.page.locator('[data-dock="more"]').click();
      await host.page.getByRole('menuitem', { name: 'Share this room' }).click();
    }
    await host.page.waitForFunction(() => document.querySelector('input[aria-label="Invite link"]')?.value, null, { timeout: 20000 });
    const invite = await host.page.locator('input[aria-label="Invite link"]').inputValue();
    await host.page.keyboard.press('Escape');
    console.log('PASS: host P00 opened the room');
    // The host talks while the others come in, so each joiner has a sound to receive.
    await host.page.evaluate(() => window.__talk(true));

    // Knock and let in, a few at a time (the lobby holds 8). admitAt is this clock just
    // before the host lets that publisher in.
    const admit = async indexes => {
      for (let start = 0; start < indexes.length; start += 4) {
        const batch = [];
        for (const i of indexes.slice(start, start + 4)) {
          const peer = await open(i);
          await peer.page.goto(invite);
          await peer.page.getByLabel('Your name').fill(peer.name);
          await cameraAndMicOn(peer.page);
          await peer.page.getByRole('button', { name: 'Knock' }).click();
          if (process.env.POOL_DEBUG) console.log(`${peer.name} knocked`);
          batch.push(peer);
        }
        for (const peer of batch) {
          const knock = host.page.locator(`.host-knock:has-text("${peer.name} is waiting") button:has-text("Let in")`);
          await knock.waitFor({ timeout: 30000 });
          peer.admitAt = Date.now();
          await knock.click();
        }
        for (const peer of batch) {
          await peer.page.waitForFunction(() => document.querySelector('[data-security="verified"]')?.textContent === 'Encrypted', null, { timeout: 60000 });
        }
      }
    };
    // Admission to the first decoded video frame and the first audio packet, in ms on this clock.
    const joinTimes = async list => {
      const out = [];
      for (const peer of list) {
        const first = await peer.page.evaluate(() => window.__firstMedia).catch(() => ({})) ?? {};
        const since = t => (t && peer.admitAt) ? Math.round(t - peer.skew - peer.admitAt) : null;
        out.push({ video: since(first.video), audio: since(first.audio) });
      }
      const video = out.map(j => j.video).filter(v => v !== null);
      console.log(`join to first frame: ${video.length}/${out.length} with video, p50 ${quantile(video, 0.5)} ms, p95 ${quantile(video, 0.95)} ms, max ${quantile(video, 1)} ms`);
      return out;
    };

    // 2. P01 onward knock and are let in.
    await admit([...Array(PUBLISHERS).keys()].slice(1));
    await Promise.all(peers.map(p => p.page.waitForFunction(() => (window.__testPCs.at(-1)?.connectionState) === 'connected', null, { timeout: 60000 })));
    check(peers.every(p => p.clientId), `all ${PUBLISHERS} publishers admitted with media`);
    for (const p of peers) await p.page.evaluate(() => window.__talk(true));
    await verify('gallery page 1, everyone talking');
    report.joins.push(...await joinTimes(peers.slice(1)));
    const e2eeSettled = peers.map(p => failuresOf(p.last.e2ee));

    // 3. Every viewer turns to the next gallery page, then back.
    let before = offerCounts();
    for (const p of peers) {
      const next = p.page.getByRole('button', { name: 'Next page of people' });
      if (await next.count()) await next.click();
    }
    await verify('gallery page 2', { offersBefore: before });
    before = offerCounts();
    for (const p of peers) {
      const prev = p.page.getByRole('button', { name: 'Previous page of people' });
      if (await prev.count()) await prev.click();
    }
    await verify('back to gallery page 1', { offersBefore: before });

    // 4. Pins: each viewer pins the last two remote tiles on its page.
    before = offerCounts();
    let pins = 0;
    for (const p of peers) {
      const names = await p.page.evaluate(() => [...document.querySelectorAll('button[aria-label^="Options for "][aria-label$=" camera"]')]
        .map(b => b.getAttribute('aria-label').slice('Options for '.length, -' camera'.length)));
      for (const target of names.filter(n => n !== p.name).slice(-2)) {
        // A pin re-sorts the page, so the next tile can move under the click: try twice.
        let pinned = false;
        for (let attempt = 0; attempt < 2 && !pinned; attempt++) {
          await p.page.getByRole('button', { name: `Options for ${target} camera` }).click({ timeout: 10000 }).catch(() => {});
          pinned = await p.page.getByRole('menuitemcheckbox', { name: `Pin ${target}` }).click({ timeout: 5000 }).then(() => true, () => false);
          await p.page.keyboard.press('Escape');
        }
        if (pinned) pins++; else p.errors.push(`no pin for ${target}`);
      }
    }
    check(pins === 2 * PUBLISHERS, `${pins}/${2 * PUBLISHERS} pins applied`);
    await verify('two pins per viewer', { offersBefore: before });

    // 5. Talkers: one at a time, ending with talkers past the eighth.
    for (const talker of [8, 9, 10, PUBLISHERS - 1]) {
      before = offerCounts();
      for (const p of peers) await p.page.evaluate(on => window.__talk(on), p.i === talker);
      await sleep(SETTLE_MS);
      const id = peers[talker].clientId;
      const heard = peers.filter(p => p.i !== talker && p.pageMap.some(s => /^r\d+a$/.test(s.mid) && s.clientId === id)).length;
      check(heard === PUBLISHERS - 1, `talker ${nameOf(talker)}: ${heard}/${PUBLISHERS - 1} receivers carry it on an audio slot`);
      if (heard !== PUBLISHERS - 1) {
        const sent = await peers[talker].page.evaluate(async () => {
          const out = [];
          for (const s of (await window.__testPCs.at(-1).getStats()).values()) {
            if (s.type === 'outbound-rtp' && s.kind === 'audio') out.push({ mid: s.mid, packets: s.packetsSent });
            if (s.type === 'media-source' && s.kind === 'audio') out.push({ level: s.audioLevel });
          }
          return out;
        });
        console.log(`talker ${nameOf(talker)} sends ${JSON.stringify(sent)}; P00 audio slots ${JSON.stringify(peers[0].pageMap.filter(s => /^r\d+a$/.test(s.mid)).map(s => byClient().get(s.clientId)?.name ?? '-'))}`);
      }
      const reoffered = peers.filter((p, i) => p.offers !== before[i]).length;
      console.log(`talker ${nameOf(talker)}: receivers re-offered ${reoffered}`);
    }

    // 6. Two screen shares with their system audio as the only sound.
    for (const p of peers) await p.page.evaluate(() => window.__talk(false));
    for (const sharer of [3, 7]) {
      await peers[sharer].page.locator('[data-dock="share"]').click();
      await peers[sharer].page.waitForFunction(() => document.querySelector('[data-dock="share"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 20000 });
      await peers[sharer].page.evaluate(() => window.__shareTalk(true));
    }
    await verify('two screen shares');
    for (const sharer of [3, 7]) {
      const id = peers[sharer].clientId;
      const heard = peers.filter(p => p.i !== sharer && p.pageMap.some(s => /^s\d+a$/.test(s.mid) && s.clientId === id)).length;
      check(heard === PUBLISHERS - 1, `share audio ${nameOf(sharer)}: ${heard}/${PUBLISHERS - 1} receivers carry it on a share slot`);
    }
    if (process.env.POOL_DEBUG) console.log(`P00 page-map share slots: ${JSON.stringify(peers[0].pageMap.filter(s => s.mid.startsWith('s')).map(s => [s.mid, byClient().get(s.clientId)?.name ?? s.clientId]))}`);
    before = offerCounts();
    for (const sharer of [3, 7]) await peers[sharer].page.locator('[data-dock="share"]').click();
    await verify('shares stopped', { offersBefore: before });

    // 7. Churn (Slice 8): the last POOL_CHURN publishers close their tabs, then knock and come
    // back. Each time, every member in the room must reach one verified epoch past the last.
    if (CHURN > 0) {
      const leavers = [...Array(CHURN).keys()].map(k => PUBLISHERS - CHURN + k);
      const epochOf = p => p.page.evaluate(() => {
        const el = document.querySelector('[data-security]');
        return el?.getAttribute('data-security') === 'verified' ? Number(el.getAttribute('data-epoch')) : null;
      }).catch(() => null);
      const converge = async (list, past, from) => {
        while (Date.now() - from < 60000) {
          const epochs = await Promise.all(list.map(epochOf));
          if (epochs.every(e => Number.isInteger(e) && e === epochs[0] && e > past)) return { ms: Date.now() - from, epoch: epochs[0] };
          await sleep(250);
        }
        return { ms: null, epoch: null };
      };
      const start = await epochOf(peers[0]);
      const leftAt = Date.now();
      for (const i of leavers) await peers[i].context.close();
      const left = await converge(peers.filter(p => !leavers.includes(p.i)), start, leftAt);
      check(left.ms !== null, `churn: ${CHURN} left, the other ${PUBLISHERS - CHURN} agree on one epoch${left.ms !== null ? ` in ${left.ms} ms` : ' (not within 60 s)'}`);
      await admit(leavers);
      const back = await converge(peers, left.epoch ?? start, Math.max(...leavers.map(i => peers[i].admitAt)));
      check(back.ms !== null, `churn: ${CHURN} back, all ${PUBLISHERS} agree on one epoch${back.ms !== null ? ` in ${back.ms} ms` : ' (not within 60 s)'}`);
      await verify('after churn');
      const rejoins = await joinTimes(leavers.map(i => peers[i]));
      // A rejoined tab counts its decrypt failures from its own first settle.
      for (const i of leavers) e2eeSettled[i] = failuresOf(peers[i].last.e2ee);
      report.churnRounds.push({ leavers: CHURN, leaveMs: left.ms, rejoinMs: back.ms, rejoins });
    }

    if (process.env.POOL_DEBUG) {
      for (const p of peers) {
        const info = await p.page.evaluate(async () => ({
          epoch: document.querySelector('[data-security]')?.getAttribute('data-epoch'),
          e2ee: window.__e2eeStats ? await window.__e2eeStats() : null,
          sent: await (async () => { const o = {}; for (const s of (await window.__testPCs.at(-1).getStats()).values()) if (s.type === 'outbound-rtp') o[s.mid] = s.packetsSent; return o; })(),
        }));
        console.log(`${p.name} epoch ${info.epoch} sent ${JSON.stringify(info.sent)} e2ee ${JSON.stringify(info.e2ee)}`);
      }
    }
    // (b) decrypt failures flat after the first settle.
    const grown = peers.filter((p, i) => failuresOf(p.last.e2ee) !== e2eeSettled[i]).map(p => `${p.name}+${failuresOf(p.last.e2ee) - e2eeSettled[p.i]}`);
    check(grown.length === 0, `decrypt failures flat after settle${grown.length ? ` (${grown.join(' ')})` : ''}`);
    check(peers.every(p => p.errors.length === 0), `no page errors${peers.some(p => p.errors.length) ? ` (${peers.filter(p => p.errors.length).map(p => `${p.name}: ${p.errors.slice(0, 3).join(',')}`).join('; ')})` : ''}`);
  } catch (error) {
    // What each page showed when the run stopped: its visible text, never its URL.
    for (const p of peers) {
      if (!p) continue;
      const text = await p.page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 240)).catch(() => '?');
      console.log(`${p.name} shows: ${text}`);
      if (process.env.POOL_DEBUG) {
        const log = await p.page.evaluate(() => (window.__lastLog ?? '').slice(-1500)).catch(() => '');
        console.log(`${p.name} log:\n${log.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<addr>')}`);
      }
    }
    report.error = error.message.split('\n')[0].replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<addr>');
    throw error;
  } finally {
    // Finding 6: a React development build patched by scripts/slice8/burst/build-dev.mjs keeps
    // the highest nested-update count each tab reached (React throws #185 past 50) and the
    // updates scheduled once it was high (8 unless the build says otherwise). A production
    // build has neither, and nothing prints. A tab that does not answer in 5 s is skipped.
    const nested = [];
    for (const p of peers.filter(Boolean)) {
      const n = await Promise.race([
        p.page.evaluate(() => ({ max: globalThis.__latchNested, chain: globalThis.__latchChain ?? [] })),
        new Promise(resolve => setTimeout(resolve, 5000, null)),
      ]).catch(() => null);
      if (n && typeof n.max === 'number') nested.push({ name: p.name, ...n });
    }
    if (nested.length) {
      nested.sort((a, b) => b.max - a.max);
      report.nested = Object.fromEntries(nested.map(n => [n.name, n.max]));
      console.log(`nested update max per tab: ${nested.map(n => `${n.name} ${n.max}`).join(', ')}`);
      // The updates made while the count stood at its highest, for the two worst tabs.
      for (const n of nested.slice(0, 2)) {
        for (const line of n.chain.filter(entry => Number.parseInt(entry, 10) >= n.max - 1).slice(-12)) console.log(`${n.name} chain: ${scrub(line)}`);
      }
    }
    report.finished = new Date().toISOString();
    report.pass = !report.error && failures.length === 0;
    if (process.env.POOL_REPORT) fs.writeFileSync(process.env.POOL_REPORT, `${JSON.stringify(report, null, 2)}\n`);
    await Promise.all(browsers.map(b => b.close().catch(() => {})));
  }
  if (failures.length) {
    console.log(`FAIL: ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log('PASS: pooled acceptance');
})().catch(error => { console.error(`FAIL: ${error.message.split('\n')[0]}`); process.exit(1); });
