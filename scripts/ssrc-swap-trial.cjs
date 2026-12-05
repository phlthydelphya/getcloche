// SSRC-swap invariant trial.  Question under test:
//
//   Does a receive slot remain healthy when its m-line stays active while the
//   SSRC bound to that slot changes?
//
// This runs against the UNMODIFIED server.  Nothing is pinned, no architecture
// is built.  meet-signal already reuses a departed member's slot (hub.go:94-97,
// lowest free slot), so a leave+join naturally produces the swap we want.
//
// The trap: if the leave and the join land in two separate offers, the slot
// empties in between, participants.go:49 renders it "inactive", and the trial
// silently re-runs the already-known transform-bypass bug instead of testing
// this invariant.  Both failures look identical from the outside.  So every
// trial is CLASSIFIED FROM THE CAPTURED OFFERS before its result is read:
//
//   any intermediate offer with the slot inactive  -> DISCARD (confounded)
//   direction stayed active, only a=ssrc changed   -> VALID
//
// Two further confounds are measured, not assumed away:
//   * every membership change bumps room.MediaRevision and renegotiates ALL
//     members, so an untouched control participant holds a second slot; if the
//     control stalls too, the renegotiation broke things, not the swap.
//   * join rotates the MLS epoch, so "frames resume" can be gated on key
//     delivery rather than on WebRTC.  Epoch-ready time is recorded separately
//     and kid misses are counted apart from transport failure.
//
// Usage:  LATCH_TEST_URL=http://localhost:18089 node scripts/ssrc-swap-trial.cjs
//         [--trials 10] [--gaps 0,100,500,2000] [--out docs/evidence/ssrc-swap/trials.json]

const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

const URL = process.env.LATCH_TEST_URL || 'http://localhost:18089';
const GAPS = String(arg('gaps', '0,0,0,100,100,500,500,2000,2000,0')).split(',').map(Number);
const TRIALS = Number(arg('trials', GAPS.length));
const OUT = arg('out', 'docs/evidence/ssrc-swap/trials.json');
const POLL_MS = 250;
const RESUME_TIMEOUT_MS = 30000;

// Shared-stack guard: this lane runs side-by-side only.
if (/:8080(\/|$)/.test(URL)) {
  console.error(`REFUSED: ${URL} is the shared stack port. Start a side-by-side stack and set LATCH_TEST_URL.`);
  process.exit(2);
}

// --- SDP parsing -----------------------------------------------------------
// One entry per m-line: its mid, negotiated direction, and the SSRC the server
// currently has bound to it (0 when the slot carries nobody).
function parseOffer(sdp) {
  const out = {};
  for (const section of sdp.split('\r\nm=').slice(1)) {
    const kind = section.split(/[ \r\n]/)[0];
    const mid = /a=mid:(\S+)/.exec(section)?.[1];
    if (!mid) continue;
    const dir = /a=(inactive|sendonly|recvonly|sendrecv)/.exec(section)?.[1] || 'unknown';
    const ssrc = Number(/a=ssrc:(\d+) cname/.exec(section)?.[1] || 0);
    out[mid] = { kind, dir, ssrc };
  }
  return out;
}

// --- page-side instrumentation --------------------------------------------
const INIT = () => {
  let n = 0;
  const ids = new WeakMap();
  window.__id = o => {
    if (!o) return null;
    if (!ids.has(o)) ids.set(o, ++n);
    return ids.get(o);
  };
  window.__trial = { ontracks: [], epochs: [] };
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...a) {
      super(...a);
      window.__pc = this;
      this.addEventListener('track', e => window.__trial.ontracks.push({
        t: performance.now(), mid: e.transceiver.mid, recvId: window.__id(e.receiver),
      }));
    }
  };
  // Badge text carries the MLS epoch; sample it so key-delivery latency stays
  // separable from slot damage.
  setInterval(() => {
    const text = document.querySelector('#badge')?.textContent || '';
    const last = window.__trial.epochs[window.__trial.epochs.length - 1];
    if (!last || last.text !== text) window.__trial.epochs.push({ t: performance.now(), text });
  }, 100);
};

async function snapshot(page) {
  return page.evaluate(async () => {
    const pc = window.__pc;
    const slots = {};
    for (const tr of pc.getTransceivers()) {
      const track = tr.receiver.track;
      if (!track || track.kind !== 'video' || !tr.mid) continue;
      const s = {
        dir: tr.currentDirection,
        recvId: window.__id(tr.receiver),
        xformId: window.__id(tr.receiver.transform),
        muted: track.muted,
        ssrc: 0, framesDecoded: 0, packetsReceived: 0,
      };
      (await tr.receiver.getStats()).forEach(r => {
        if (r.type !== 'inbound-rtp') return;
        s.ssrc = r.ssrc;
        s.framesDecoded = r.framesDecoded || 0;
        s.packetsReceived = r.packetsReceived || 0;
      });
      slots[tr.mid] = s;
    }
    const epochs = window.__trial.epochs;
    return {
      t: performance.now(),
      slots,
      ontracks: window.__trial.ontracks.length,
      epoch: epochs.length ? epochs[epochs.length - 1].text : '',
    };
  });
}

// --- harness ---------------------------------------------------------------
async function join(browser, room, label, sink) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  await context.addInitScript(INIT);
  const page = await context.newPage();
  page.on('pageerror', e => console.error(`${label}: ${e.message}`));
  if (sink) {
    // Transform frame counts arrive keyed by mid; see crypto-worker __byLabel.
    const PREFIX = '[diag] summary ';
    page.on('console', m => {
      const text = m.text();
      if (!text.startsWith(PREFIX)) return;
      try { sink.push({ t: Date.now(), detail: JSON.parse(text.slice(PREFIX.length)) }); } catch { /* partial line */ }
    });
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type === 'offer') sink.offers.push({ t: Date.now(), mids: parseOffer(message.sdp) });
    }));
  }
  await page.goto(URL);
  await page.locator('#room').fill(room);
  await page.locator('#join').click();
  await page.waitForFunction(() => document.querySelector('#badge').textContent.includes('E2EE ready'), null, { timeout: 20000 });
  return { context, page, label };
}

// Identify the swapped slot purely from what the observer received: the video
// mid whose SSRC differs between the first and last offer.  No a-priori mapping
// from participant to slot is needed, which keeps the classification honest.
function classify(offers) {
  const first = offers[0].mids;
  const last = offers[offers.length - 1].mids;
  const videoMids = Object.keys(first).filter(mid => first[mid].kind === 'video');
  const swapped = videoMids.filter(mid => first[mid].ssrc && last[mid]?.ssrc && first[mid].ssrc !== last[mid].ssrc);
  const control = videoMids.filter(mid => first[mid].ssrc && last[mid]?.ssrc === first[mid].ssrc);
  if (swapped.length !== 1) {
    return { verdict: 'NO_SWAP', detail: `expected exactly one video mid to change SSRC, saw ${swapped.length}`, swapped, control };
  }
  const mid = swapped[0];
  const directionPath = offers.map(o => o.mids[mid] ? o.mids[mid].dir : 'absent');
  if (directionPath.some(d => d === 'inactive' || d === 'absent')) {
    return { verdict: 'DISCARD', detail: `slot ${mid} passed through ${directionPath.join('->')}`, mid, directionPath, control: control[0] };
  }
  return { verdict: 'VALID', mid, directionPath, control: control[0], fromSSRC: first[mid].ssrc, toSSRC: last[mid].ssrc };
}

function health(polls, mid, byLabel) {
  const series = polls.map(p => Object.assign({ t: p.t }, p.slots[mid] || {}));
  const decoded = series.map(s => s.framesDecoded || 0);
  const advancing = i => i > 0 && decoded[i] > decoded[i - 1];
  const lastBefore = decoded.findIndex((_, i) => i > 0 && !advancing(i));
  const firstAfter = decoded.findIndex((_, i) => i > lastBefore && advancing(i));
  const firstS = series[0] || {};
  const lastS = series[series.length - 1] || {};
  return {
    recvIdentity: { first: firstS.recvId, last: lastS.recvId, preserved: firstS.recvId === lastS.recvId },
    xformIdentity: { first: firstS.xformId, last: lastS.xformId, preserved: firstS.xformId === lastS.xformId },
    directionEver: [...new Set(series.map(s => s.dir))],
    ssrc: { first: firstS.ssrc, last: lastS.ssrc },
    framesDecoded: { first: decoded[0], last: decoded[decoded.length - 1], resumed: firstAfter !== -1 },
    stallMs: lastBefore === -1 || firstAfter === -1 ? null : Math.round(series[firstAfter].t - series[lastBefore].t),
    transformFrames: {
      first: byLabel.first && mid in byLabel.first ? byLabel.first[mid] : null,
      last: byLabel.last && mid in byLabel.last ? byLabel.last[mid] : null,
    },
    transformResumed: ((byLabel.last || {})[mid] || 0) > ((byLabel.first || {})[mid] || 0),
  };
}

async function trial(browser, index, gapMs) {
  const room = `ssrcswap-${Date.now()}-${index}`;
  const sink = Object.assign([], { offers: [] });
  const observer = await join(browser, room, 'O', sink);
  const control = await join(browser, room, 'Z');
  const leaver = await join(browser, room, 'X');
  const parties = [observer, control, leaver];
  let joiner = null;
  try {
    await observer.page.waitForFunction(
      () => [...document.querySelectorAll('video:not(.local)')].filter(v => v.videoWidth > 0).length === 2,
      null, { timeout: 45000 });
    const baselineOffers = sink.offers.length;
    const latestByLabel = () => (sink.length ? sink[sink.length - 1].detail.byLabel : {}) || {};
    const byLabel = { first: latestByLabel() };
    const polls = [await snapshot(observer.page)];

    await leaver.page.locator('#leave').click();
    if (gapMs) await observer.page.waitForTimeout(gapMs);
    joiner = await join(browser, room, 'Y');

    const deadline = Date.now() + RESUME_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await observer.page.waitForTimeout(POLL_MS);
      polls.push(await snapshot(observer.page));
    }
    byLabel.last = latestByLabel();

    const offers = sink.offers.slice(Math.max(0, baselineOffers - 1));
    if (!offers.length) return { index, gapMs, room, verdict: 'NO_OFFERS', detail: 'observer received no offer' };
    const verdict = classify(offers);
    const result = Object.assign({ index, gapMs, room, offers: offers.map(o => o.mids) }, verdict);
    if (verdict.verdict === 'VALID') {
      result.slot = health(polls, verdict.mid, byLabel);
      result.control = verdict.control ? health(polls, verdict.control, byLabel) : null;
      result.ontrackRefired = polls[polls.length - 1].ontracks > polls[0].ontracks;
      result.epochTimeline = await observer.page.evaluate(() => window.__trial.epochs);
      const diag = sink.length ? sink[sink.length - 1].detail : {};
      result.kidMisses = diag.kid ?? null;
      result.decryptFail = diag.decryptFail ?? null;
    }
    return result;
  } finally {
    for (const p of [...parties, joiner]) if (p) await p.context.close().catch(() => {});
  }
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  ] });
  const results = [];
  try {
    for (let i = 0; i < TRIALS; i++) {
      const gapMs = GAPS[i % GAPS.length];
      const r = await trial(browser, i, gapMs);
      results.push(r);
      console.log(`trial ${i} gap=${gapMs}ms -> ${r.verdict}${r.mid ? ` slot=${r.mid}` : ''}${r.detail ? ` (${r.detail})` : ''}`);
    }
  } finally {
    await browser.close();
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));

  const valid = results.filter(r => r.verdict === 'VALID');
  const healthy = valid.filter(r =>
    r.slot.recvIdentity.preserved && r.slot.xformIdentity.preserved &&
    r.slot.framesDecoded.resumed && r.slot.transformResumed);
  console.log(`\n${results.length} trials: ${valid.length} valid, ` +
    `${results.filter(r => r.verdict === 'DISCARD').length} discarded (slot passed through inactive), ` +
    `${results.filter(r => r.verdict === 'NO_SWAP').length} no-swap`);
  if (!valid.length) {
    console.log('INCONCLUSIVE: no trial kept the m-line active across the SSRC change. Widen the gap sweep.');
    process.exit(1);
  }
  const stalledControls = valid.filter(r => r.control && !r.control.framesDecoded.resumed);
  if (stalledControls.length) console.log(`WARNING: ${stalledControls.length} valid trial(s) also stalled the control slot — suspect renegotiation, not the swap.`);
  console.log(`${healthy.length}/${valid.length} valid trials kept the slot healthy across the SSRC change.`);
  console.log(`stall ms across valid trials: ${valid.map(r => r.slot.stallMs).join(', ')}`);
  console.log(`INVARIANT ${healthy.length === valid.length ? 'HOLDS' : 'FAILS'} — full record in ${OUT}`);
  process.exit(healthy.length === valid.length ? 0 : 1);
}

// Exported so the classification gate can be unit-tested without the stack.
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { parseOffer, classify, health };
