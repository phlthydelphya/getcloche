'use strict';
// B3-MEDIA-1: diagnostics for phase 5 (removal) of scripts/browser-smoke.cjs. Logging only:
// nothing here waits on the room, asserts, retries or changes what the smoke does. It samples
// both survivors about once a second from just before browser 1 leaves until phase 5 ends,
// and prints a timeline plus answers to the nine B3 questions (board, rc1.md B3-MEDIA-1).
//
// Every real peer connection, transceiver, receiver and track gets a synthetic tag (pc1, tr2,
// rx3, track4) the first time it is seen, kept in a page-side WeakMap. Equal tags across
// samples mean the same object; a new tag means a new object. Fields the browser does not
// report are printed as n/a and never counted as zero. Only whitelisted stats fields are read:
// no session descriptions, candidates, addresses or credentials.
// B3-PAIR-LABELS-1: the candidate-pair rows in each sample come from an injected hook (api.pairs,
// scripts/lib/b3-pairs.cjs, under its own guards); this module only stores and prints what it returns.
const os = require('node:os');

const FIELDS = {
  in: ['ssrc', 'kind', 'mid', 'trackIdentifier', 'packetsReceived', 'bytesReceived', 'packetsLost', 'framesReceived',
    'framesDecoded', 'framesDropped', 'keyFramesDecoded', 'freezeCount', 'pliCount', 'firCount', 'nackCount',
    'lastPacketReceivedTimestamp'],
  out: ['ssrc', 'kind', 'mid', 'active', 'packetsSent', 'bytesSent', 'framesEncoded', 'framesSent', 'keyFramesEncoded',
    'qualityLimitationReason', 'pliCount', 'firCount', 'nackCount'],
  // B3-MEDIA-1-TRANSPORT-1: the transport entry of each connection, to tell a dead transport
  // (nothing received at the DTLS/ICE level) from a bridge that stopped forwarding one endpoint
  // while its transport stayed alive. Whitelisted states and counters only; the stats id is
  // replaced by a synthetic tag (xport1).
  transport: ['dtlsState', 'iceState', 'packetsReceived', 'packetsSent'],
};
const NA = 'n/a';

// Runs in the page (serialized by page.evaluate, so it must not close over anything). `names` is
// ERROR_NAMES, passed in by install(); without it every error is reported as plain Error.
function pageInstall(names) {
  if (window.__b3) return true;
  // An error's class name only if it is exactly one of the standard names, else Error; also
  // Error when reading the name throws. Same rule as the Node-side errorName.
  const allowed = Array.isArray(names) ? names.filter(n => typeof n === 'string') : [];
  const errName = e => {
    let n;
    try { n = e ? e.name : undefined; } catch { n = undefined; }
    return allowed.find(k => k === n) || 'Error';
  };
  const ids = new WeakMap();
  let next = 0;
  const tag = (obj, prefix) => {
    if (!obj) return null;
    if (!ids.has(obj)) ids.set(obj, `${prefix}${++next}`);
    return ids.get(obj);
  };
  // Same idea for stats ids, which are strings: a synthetic tag per distinct id, so equal tags
  // across samples mean the same stats object and the id itself is never printed.
  const strIds = new Map();
  const strTag = (id, prefix) => {
    if (typeof id !== 'string' || !id) return null;
    if (!strIds.has(id)) strIds.set(id, `${prefix}${++next}`);
    return strIds.get(id);
  };
  const events = [];
  let dropped = 0;
  const push = e => {
    events.push({ t: performance.timeOrigin + performance.now(), ...e });
    if (events.length > 300) { events.shift(); dropped++; }
  };
  // Records which description the page applied to which connection, and whether it resolved:
  // the description's type only ('offer', 'answer', 'rollback', or 'implicit' when none is
  // passed). The description itself is never stored or printed.
  const wrapApply = (pc, id, method, ev) => {
    const original = pc[method];
    if (typeof original !== 'function') return;
    pc[method] = function (desc, ...rest) {
      const type = desc && typeof desc === 'object' && typeof desc.type === 'string' ? desc.type : 'implicit';
      const result = original.call(this, desc, ...rest);
      Promise.resolve(result).then(
        () => push({ ev, pc: id, type, ok: true, state: pc.signalingState }),
        // Runs in the page, so it uses the page-side errName (no Node helper exists here).
        err => push({ ev, pc: id, type, ok: false, error: errName(err) }),
      );
      return result;
    };
  };
  const watched = new WeakSet();
  const watchTrack = track => {
    if (!track || watched.has(track)) return;
    watched.add(track);
    for (const ev of ['mute', 'unmute', 'ended']) {
      track.addEventListener(ev, () => push({ ev, track: tag(track, 'track'), kind: track.kind }));
    }
  };
  const watchPc = pc => {
    if (watched.has(pc)) return;
    watched.add(pc);
    const id = tag(pc, 'pc');
    push({ ev: 'watch', pc: id, state: pc.signalingState });
    wrapApply(pc, id, 'setRemoteDescription', 'remote-applied');
    wrapApply(pc, id, 'setLocalDescription', 'local-applied');
    pc.addEventListener('signalingstatechange', () => push({ ev: 'signaling', pc: id, state: pc.signalingState }));
    pc.addEventListener('connectionstatechange', () => push({ ev: 'connection', pc: id, state: pc.connectionState }));
    pc.addEventListener('track', e => {
      push({ ev: 'track', pc: id, track: tag(e.track, 'track'), kind: e.track.kind, mid: e.transceiver ? e.transceiver.mid : null });
      watchTrack(e.track);
    });
  };
  window.__b3 = { tag, strTag, events, watchPc, watchTrack, errName, dropped: () => dropped };
  for (const pc of window.__testPCs || []) {
    watchPc(pc);
    for (const t of pc.getTransceivers()) watchTrack(t.receiver.track);
  }
  return true;
}

// Runs in the page. Returns one sample with tags, whitelisted stats and drained events.
async function pageSample(fields) {
  const b = window.__b3;
  if (!b) return { unavailable: 'collector not installed' };
  const pill = document.querySelector('[data-security="verified"]');
  const out = {
    t: performance.timeOrigin + performance.now(),
    epoch: pill ? pill.getAttribute('data-epoch') : null,
    pcCount: (window.__testPCs || []).length,
    pcs: [],
    e2ee: null,
    events: [],
    eventsDropped: 0,
    drainedAt: null,
  };
  for (const pc of window.__testPCs || []) {
    b.watchPc(pc);
    const trackTags = {};
    const p = { pc: b.tag(pc, 'pc'), signaling: pc.signalingState, connection: pc.connectionState, transceivers: [], inbound: [], outbound: [], transports: [] };
    for (const t of pc.getTransceivers()) {
      const rt = t.receiver.track;
      b.watchTrack(rt);
      if (rt) trackTags[rt.id] = b.tag(rt, 'track');
      p.transceivers.push({
        tr: b.tag(t, 'tr'), mid: t.mid, direction: t.direction, current: t.currentDirection,
        rx: b.tag(t.receiver, 'rx'), rxTrack: rt ? b.tag(rt, 'track') : null, rxKind: rt ? rt.kind : null,
        rxState: rt ? rt.readyState : null, rxMuted: rt ? rt.muted : null,
        txTrack: t.sender.track ? b.tag(t.sender.track, 'track') : null, txState: t.sender.track ? t.sender.track.readyState : null,
      });
    }
    let stats = null;
    // In-page: a standard error class name only (page-side errName), never its text or a thrown string.
    try { stats = await pc.getStats(); } catch (e) { p.statsError = b.errName(e); }
    if (stats) for (const s of stats.values()) {
      // A collector installed before this field set existed has no strTag: then the transport
      // rows are skipped rather than printing a raw stats id.
      if (s.type === 'transport' && typeof b.strTag === 'function') {
        const r = { statsId: b.strTag(s.id, 'xport') };
        for (const f of fields.transport || []) r[f] = s[f] === undefined ? 'n/a' : s[f];
        p.transports.push(r);
        continue;
      }
      const list = s.type === 'inbound-rtp' ? fields.in : s.type === 'outbound-rtp' ? fields.out : null;
      if (!list) continue;
      const r = { statsId: s.id };
      for (const f of list) {
        if (f === 'trackIdentifier') r.track = s[f] === undefined ? 'n/a' : (trackTags[s[f]] || 'untracked');
        else r[f] = s[f] === undefined ? 'n/a' : s[f];
      }
      (s.type === 'inbound-rtp' ? p.inbound : p.outbound).push(r);
    }
    out.pcs.push(p);
  }
  try { out.e2ee = window.__e2eeStats ? await window.__e2eeStats() : null; } catch (e) { out.e2ee = null; }
  // Drain last, after every await above, and stamp the drain in the same synchronous step: every
  // event the page recorded up to drainedAt is in this sample, and nothing can be recorded between
  // the stamp and the splice.
  out.drainedAt = performance.timeOrigin + performance.now();
  out.events = b.events.splice(0);
  out.eventsDropped = b.dropped();
  return out;
}

// Runs in the page: the page's own clock, the clock its events and drain stamps use.
function pageNow() {
  return performance.timeOrigin + performance.now();
}

// Host CPU busy % since the previous call, and free memory. os.loadavg is all zeros on Windows.
function hostMeter() {
  let prev = os.cpus();
  return () => {
    const cur = os.cpus();
    let idle = 0, total = 0;
    cur.forEach((c, i) => {
      const p = prev[i];
      if (!p) return;
      for (const k of Object.keys(c.times)) total += c.times[k] - p.times[k];
      idle += c.times.idle - p.times.idle;
    });
    prev = cur;
    return { busyPct: total > 0 ? Math.round(100 * (1 - idle / total)) : NA, freeMB: Math.round(os.freemem() / 1048576) };
  };
}

// --- Pure analysis (unit-tested in scripts/browser-smoke.test.cjs) ---------------------------

const num = v => typeof v === 'number' && Number.isFinite(v);
// Change in one counter between two readings of the same stats entry. A missing or non-numeric
// reading is 'n/a'; a decrease is reported as a reset, never as a negative or zero delta.
function counterDelta(prev, cur) {
  if (!num(prev) || !num(cur)) return NA;
  if (cur < prev) return `reset(${prev}->${cur})`;
  return cur - prev;
}

// All inbound or outbound entries of one survivor sample, keyed by stats id.
function entries(sample, dir) {
  const map = new Map();
  for (const p of (sample && sample.pcs) || []) for (const e of p[dir] || []) map.set(e.statsId, { ...e, pc: p.pc });
  return map;
}

// The video receivers a survivor has: transceiver, MID, receiver and track tags.
function videoReceivers(sample) {
  const out = [];
  for (const p of (sample && sample.pcs) || []) for (const t of p.transceivers || []) {
    if (t.rxKind === 'video') out.push({ pc: p.pc, tr: t.tr, mid: t.mid, rx: t.rx, track: t.rxTrack, state: t.rxState, muted: t.rxMuted, direction: t.direction, current: t.current });
  }
  return out;
}

// Entries present in only one of two samples, and counter deltas for those in both.
function diffEntries(prevSample, curSample, dir, counters) {
  const a = entries(prevSample, dir), b = entries(curSample, dir);
  const rows = [];
  for (const [id, e] of b) {
    const p = a.get(id);
    const row = { statsId: id, ssrc: e.ssrc, kind: e.kind, mid: e.mid, track: e.track, status: p ? 'same' : 'new' };
    for (const c of counters) row[c] = p ? counterDelta(p[c], e[c]) : NA;
    rows.push(row);
  }
  for (const [id, p] of a) if (!b.has(id)) rows.push({ statsId: id, ssrc: p.ssrc, kind: p.kind, mid: p.mid, track: p.track, status: 'gone' });
  return rows;
}

function e2eeDelta(prev, cur) {
  if (!prev || !cur) return NA;
  const out = {};
  for (const k of Object.keys(cur)) {
    const d = counterDelta(prev[k], cur[k]);
    if (d !== 0) out[k] = d;
  }
  return out;
}

const sortedJoin = xs => [...new Set(xs.filter(x => x !== null && x !== undefined).map(String))].sort().join(',') || 'none';

// The nine B3 questions for one survivor, from its samples and the harness marks. Each answer
// is yes, no or n/a with the evidence it rests on; n/a means the data was not collected.
function nineQuestions(samples, marks, pageIdx) {
  const own = samples.filter(s => s.per && s.per[pageIdx] && !s.per[pageIdx].unavailable).map(s => ({ at: s.at, label: s.label, d: s.per[pageIdx] }));
  const ans = (q, answer, evidence) => ({ q, answer, evidence });
  if (own.length < 2) return [ans('all', NA, `only ${own.length} usable sample(s) for browser ${pageIdx}`)];
  const leave = marks.find(m => m.name === 'leave-clicked');
  const wStart = marks.find(m => m.name === 'window-start' && m.page === pageIdx);
  const wEnd = marks.find(m => m.name === 'window-end' && m.page === pageIdx);
  const pre = own.find(s => s.label === 'pre-leave') || own[0];
  const last = own[own.length - 1];
  const inWindow = wStart ? own.filter(s => s.at >= wStart.at && (!wEnd || s.at <= wEnd.at)) : [];
  const winFirst = inWindow[0], winLast = inWindow[inWindow.length - 1];
  const vr = s => videoReceivers(s.d);
  const tags = (s, k) => sortedJoin(vr(s).map(r => r[k]));
  const changed = (k, label) => {
    const a = tags(pre, k), b = tags(last, k);
    return ans(label, a === b ? 'no' : 'yes', `${pre.at} ${a} -> ${last.at} ${b}`);
  };
  const inVideo = s => [...entries(s.d, 'inbound').values()].filter(e => e.kind === 'video');
  const out = [];
  out.push(changed('track', 'Q1 remote video track object changed'));
  out.push(changed('rx', 'Q2 video receiver object changed'));
  out.push(changed('mid', 'Q3 video transceiver MID changed'));
  out.push(ans('Q4 inbound video SSRC changed', sortedJoin(inVideo(pre).map(e => e.ssrc)) === sortedJoin(inVideo(last).map(e => e.ssrc)) ? 'no' : 'yes',
    `${pre.at} ${sortedJoin(inVideo(pre).map(e => e.ssrc))} -> ${last.at} ${sortedJoin(inVideo(last).map(e => e.ssrc))}`));
  if (!winFirst || winFirst === winLast) {
    out.push(ans('Q5 packets kept arriving on the receiving SSRC', NA, `fewer than two samples inside browser ${pageIdx}'s window`));
    out.push(ans('Q6 decoded frames rose on the same stats object', NA, `fewer than two samples inside browser ${pageIdx}'s window`));
  } else {
    const harnessSsrcs = wStart && wStart.data ? Object.keys(wStart.data) : [];
    const rows = diffEntries(winFirst.d, winLast.d, 'inbound', ['packetsReceived', 'framesReceived', 'framesDecoded', 'keyFramesDecoded']).filter(r => r.kind === 'video');
    const fmt = r => `ssrc ${r.ssrc} mid ${r.mid} ${r.track} [${r.status}] packets ${r.packetsReceived} received ${r.framesReceived} decoded ${r.framesDecoded} keyframes ${r.keyFramesDecoded}`;
    const watched = rows.filter(r => harnessSsrcs.includes(String(r.ssrc)));
    const pos = v => num(v) && v > 0;
    // A harness SSRC whose stats entry is new or gone inside the window has no in-window delta:
    // that is reported as such, never as "no".
    const verdict = key => {
      if (watched.length === 0) return NA;
      const same = watched.filter(r => r.status === 'same');
      if (same.length === 0) return `no same-object reading (${watched.map(r => r.status).join(',')})`;
      if (same.some(r => pos(r[key]))) return 'yes';
      return same.every(r => num(r[key])) ? 'no' : NA;
    };
    out.push(ans('Q5 packets kept arriving on the receiving SSRC', verdict('packetsReceived'),
      `window ${winFirst.at}..${winLast.at}; harness SSRCs ${harnessSsrcs.join(',') || 'none'}; ${rows.map(fmt).join(' | ') || 'no inbound video entries'}`));
    out.push(ans('Q6 decoded frames rose on the same stats object', verdict('framesDecoded'),
      `window ${winFirst.at}..${winLast.at}; ${watched.map(fmt).join(' | ') || 'harness SSRC not present in samples'}`));
  }
  const ed = e2eeDelta(pre.d.e2ee, last.d.e2ee);
  out.push(ans('Q7 E2EE counters changed', ed === NA ? NA : Object.keys(ed).length ? 'yes' : 'no', `${pre.at}..${last.at} ${ed === NA ? 'stats unavailable' : JSON.stringify(ed)}`));
  const epochs = own.map(s => `${s.at.slice(11, 23)}=${s.d.epoch}`);
  const epochMark = marks.find(m => m.name === (pageIdx === 0 ? 'epoch-page0' : 'epoch-page2'));
  out.push(ans('Q8 epoch transition completed', pre.d.epoch !== null && last.d.epoch !== null && pre.d.epoch !== last.d.epoch ? 'yes' : (pre.d.epoch === null || last.d.epoch === null ? NA : 'no'),
    `pill epochs ${epochs.join(' ')}; harness mark ${epochMark ? `${epochMark.at} epoch ${epochMark.data}` : 'none'}`));
  out.push(offerAnswer(own, marks, pageIdx));
  return out;
}

const hhmmss = t => new Date(t).toISOString().slice(11, 23);

// Q9 for one survivor. An offer/answer counts as applied only on one actual connection (same
// pc tag): a remote offer that resolved, then a local answer (or implicit answer) that resolved
// after it, with no rollback after that offer. Signaling-state changes alone are never taken as
// proof, because a rollback also returns to stable. The interval runs from the capture-start
// mark, taken before the leave click so negotiation the click triggers is inside it, to the end
// of this page's B3 window (or, if the page never reached one, the moment the final sample drained
// this page's event buffer). Observation is complete only if every connection was watched before
// capture-start, no event was dropped, and the final sample drained this page at or after the
// interval's end. The drain time is the page's own stamp, taken in the same synchronous step as
// the drain at the end of pageSample, so every event up to it is in that sample and nothing
// applied late can still be sitting in the page's buffer. Otherwise absence is n/a, never "no".
function offerAnswer(own, marks, pageIdx) {
  const q = 'Q9 new offer/answer applied around removal';
  // Every time compared below is on this page's clock: event times, drain stamps and the
  // boundary marks' page stamps (markPage). Node-clock mark times are only printed.
  const pageTime = m => (m && m.pageAt && num(m.pageAt[pageIdx]) ? m.pageAt[pageIdx] : null);
  const start = marks.find(m => m.name === 'capture-start');
  if (!start) return { q, answer: NA, evidence: 'capture start not marked' };
  const from = pageTime(start);
  if (from === null) return { q, answer: NA, evidence: 'capture start not stamped on this page' };
  const leave = marks.find(m => m.name === 'leave-clicked');
  const wEnd = marks.find(m => m.name === 'window-end' && m.page === pageIdx);
  const final = own.filter(s => s.label === 'final').pop();
  const drained = final && num(final.d.drainedAt) ? final.d.drainedAt : null;
  const until = wEnd ? (pageTime(wEnd) ?? NaN) : (drained !== null ? drained : NaN);
  const pcs = new Set(own.flatMap(s => (s.d.pcs || []).map(p => p.pc)));
  if (pcs.size === 0) return { q, answer: NA, evidence: 'no peer connection observed' };
  const events = own.flatMap(s => s.d.events || []);
  const gaps = [];
  if (wEnd && pageTime(wEnd) === null) gaps.push('window end not stamped on this page');
  if (!final) gaps.push('no final drain of this page');
  else if (drained === null) gaps.push('final drain time not recorded');
  else if (Number.isNaN(until) || drained < until) gaps.push(`final drain at ${new Date(drained).toISOString()} precedes the interval end`);
  if (own.some(s => (s.d.eventsDropped || 0) > 0)) gaps.push(`events dropped (${Math.max(...own.map(s => s.d.eventsDropped || 0))})`);
  const per = [];
  for (const pc of [...pcs].sort()) {
    const mine = events.filter(e => e.pc === pc).sort((a, b) => a.t - b.t);
    const watch = mine.find(e => e.ev === 'watch');
    if (!watch) gaps.push(`${pc} never watched`);
    else if (watch.t > from) gaps.push(`${pc} watched only from ${hhmmss(watch.t)}, after capture start`);
    const inside = mine.filter(e => e.t >= from && (Number.isNaN(until) || e.t <= until));
    // Every completed pair is kept: a later offer, rollback or failure only affects the offer
    // still pending, never a pair already completed inside the interval.
    const pairs = [];
    let pending = null, lastOffer = null, rolledBack = false;
    for (const e of inside) {
      if (e.ev === 'remote-applied' && e.ok && e.type === 'offer') { pending = e.t; lastOffer = e.t; rolledBack = false; }
      else if ((e.ev === 'remote-applied' || e.ev === 'local-applied') && e.ok && e.type === 'rollback') { if (pending !== null) { pending = null; rolledBack = true; } }
      else if (e.ev === 'local-applied' && e.ok && (e.type === 'answer' || e.type === 'implicit') && pending !== null) { pairs.push({ offer: pending, answer: e.t }); pending = null; }
    }
    const trail = inside.filter(e => e.ev !== 'watch')
      .map(e => `${hhmmss(e.t)} ${e.ev}${e.type ? `:${e.type}` : ''}${e.ok === false ? `:failed(${e.error})` : ''}${e.state ? `=${e.state}` : ''}`).join(' ');
    per.push({ pc, pairs, pending, lastOffer, rolledBack, trail });
  }
  const iso = t => new Date(t).toISOString();
  const where = `interval (page clock) ${iso(from)}..${Number.isNaN(until) ? 'unbounded' : `${iso(until)} (${wEnd ? 'window end' : 'final drain'})`}; leave ${leave ? leave.at : 'unmarked'}; ` +
    per.map(p => `${p.pc}: ${p.trail || 'no events'}`).join(' | ');
  const done = per.filter(p => p.pairs.length);
  if (done.length) {
    const said = done.map(p => p.pairs.map(x => `${p.pc} offer ${hhmmss(x.offer)} answer ${hhmmss(x.answer)}`).join(', ') +
      (p.pending !== null ? ` (then offer ${hhmmss(p.pending)} unanswered)` : p.rolledBack ? ' (then an offer rolled back)' : '')).join(', ');
    return { q, answer: 'yes', evidence: `${said}; ${where}` };
  }
  if (gaps.length) return { q, answer: NA, evidence: `incomplete observation: ${gaps.join('; ')}; ${where}` };
  const offered = per.filter(p => p.lastOffer !== null);
  if (offered.length) return { q, answer: 'no', evidence: `offer applied but no answer applied after it (${offered.map(p => `${p.pc}${p.rolledBack ? ' rolled back' : ' unanswered'}`).join(', ')}); ${where}` };
  return { q, answer: 'no', evidence: `fully observed: no offer applied on any connection; ${where}` };
}

// B3-MEDIA-1-TRANSPORT-1: one row per transport entry of a sample, with the DTLS and ICE states
// as the browser reports them and counter deltas since the previous sample. A transport whose
// packetsReceived delta stays 0 while its states stay connected is alive but idle: nothing at all
// reaches it (reading a). A transport whose counters keep moving while an inbound RTP row of the
// same connection stalls points at the bridge (reading b).
function transportRows(prevSample, curSample) {
  const counters = ['packetsReceived', 'packetsSent'];
  return diffEntries(prevSample, curSample, 'transports', counters).map(r => {
    const cur = entries(curSample, 'transports').get(r.statsId);
    const parts = [`xport=${r.statsId}`, `pc=${cur ? cur.pc : NA}`, r.status, `dtls=${cur ? cur.dtlsState : NA}`, `ice=${cur ? cur.iceState : NA}`];
    for (const c of counters) parts.push(`${c}=${r[c]}`);
    return parts.join(' ');
  });
}

// B3-PAIR-LABELS-1: one survivor's pair rows in one sample, formatted by the injected hook's rows()
// with deltas since the previous sample; a hook that throws prints as unavailable.
function pairLine(pairs, prevSample, curSample, idx) {
  try {
    const rows = pairs.rows(prevSample && prevSample.pairs ? prevSample.pairs[idx] : null, curSample.pairs[idx]);
    return `B3   pairs ${Array.isArray(rows) && rows.length ? rows.join(' | ') : 'none'}`;
  } catch {
    return 'B3   pairs unavailable';
  }
}

// One compact line per survivor per sample: deltas since the previous sample. With the pair hook
// (third argument), a sample that carries pair data also prints a pairs line after its transports.
function timelineLines(samples, survivors, pairs = null) {
  const lines = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i], p = samples[i - 1];
    for (const idx of survivors) {
      const d = s.per[idx];
      const withPairs = Boolean(pairs && s.pairs);
      if (!d || d.unavailable) {
        lines.push(`B3 ${s.at} ${s.label} b${idx} unavailable: ${(d && d.unavailable) || 'no sample'}`);
        if (withPairs) lines.push(pairLine(pairs, p, s, idx));
        continue;
      }
      const pd = p && p.per[idx] && !p.per[idx].unavailable ? p.per[idx] : null;
      const inRows = diffEntries(pd, d, 'inbound', ['packetsReceived', 'framesReceived', 'framesDecoded', 'framesDropped', 'keyFramesDecoded', 'pliCount', 'firCount'])
        .map(r => `${r.kind} ssrc=${r.ssrc} mid=${r.mid} ${r.track} ${r.status} pkt=${r.packetsReceived} rx=${r.framesReceived} dec=${r.framesDecoded} drop=${r.framesDropped} kf=${r.keyFramesDecoded} pli=${r.pliCount} fir=${r.firCount}`);
      const outRows = diffEntries(pd, d, 'outbound', ['packetsSent', 'framesEncoded', 'framesSent', 'keyFramesEncoded', 'pliCount', 'firCount'])
        .map(r => `${r.kind} ssrc=${r.ssrc} mid=${r.mid} ${r.status} pkt=${r.packetsSent} enc=${r.framesEncoded} sent=${r.framesSent} kfe=${r.keyFramesEncoded} pli=${r.pliCount} fir=${r.firCount}`);
      const ql = [...entries(d, 'outbound').values()].filter(e => e.kind === 'video').map(e => e.qualityLimitationReason).join(',') || NA;
      const xportRows = transportRows(pd, d);
      const recv = videoReceivers(d).map(r => `${r.pc}/${r.tr}/${r.mid}/${r.rx}/${r.track}:${r.state}${r.muted ? ',muted' : ''},${r.direction}/${r.current}`).join(' ');
      const pcs = d.pcs.map(x => `${x.pc}:${x.signaling}/${x.connection}${x.statsError ? `/stats-error:${x.statsError}` : ''}`).join(' ');
      const ev = (d.events || []).map(e => `${new Date(e.t).toISOString().slice(11, 23)} ${e.ev}${e.pc ? ` ${e.pc}` : ''}${e.type ? `:${e.type}` : ''}${e.ok === false ? `:failed(${e.error})` : ''}${e.state ? `=${e.state}` : ''}${e.track ? ` ${e.track}` : ''}${e.kind ? ` ${e.kind}` : ''}${e.mid ? ` mid=${e.mid}` : ''}`).join('; ');
      lines.push(`B3 ${s.at} ${s.label} b${idx} epoch=${d.epoch} pcs=${d.pcCount} [${pcs}] host=${s.host.busyPct}%cpu,${s.host.freeMB}MBfree`);
      lines.push(`B3   in  ${inRows.join(' | ') || 'none'}`);
      lines.push(`B3   out ${outRows.join(' | ') || 'none'} ql=${ql}`);
      lines.push(`B3   xport ${xportRows.join(' | ') || 'none'}`);
      if (withPairs) lines.push(pairLine(pairs, p, s, idx));
      lines.push(`B3   recv ${recv || 'none'}`);
      lines.push(`B3   e2ee ${JSON.stringify(pd ? e2eeDelta(pd.e2ee, d.e2ee) : d.e2ee)}${ev ? ` events ${ev}` : ''}`);
    }
  }
  return lines;
}

// Last line of defence for the printed output: no private IPv4 literal leaves this module.
// Free text from errors is never printed (errorName below); this is a second layer for anything
// else: URLs (an invite link carries its secret in the fragment), invite fragments, token-like
// key=value pairs, then private IPv4 literals.
const PRIVATE_V4 = /\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g;
const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const INVITE_FRAGMENT = /#v1\S*/g;
const TOKEN_PAIR = /\b(token|secret|password|passwd|key|sig|signature|auth|code|invite)=\S+/gi;
const redact = line => String(line)
  .replace(URL_LIKE, '[URL-REDACTED]')
  .replace(INVITE_FRAGMENT, '[FRAGMENT-REDACTED]')
  .replace(TOKEN_PAIR, '$1=[REDACTED]')
  .replace(PRIVATE_V4, '[LAN-REDACTED]');
// An error's class name only, never its message, which can carry a page URL, an invite link or
// other values from the room. A name is printed only if it is exactly one of these standard
// names (B3-F1F2-SEC-FP-01: any other name, even a plain word, could be a value from the room);
// anything else, a missing name, or a name whose read throws prints as Error. The page side
// gets the same list through install() and applies the same rule (pageInstall's errName).
const ERROR_NAMES = Object.freeze(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError',
  'EvalError', 'AggregateError', 'TimeoutError', 'AbortError', 'InvalidStateError', 'NotAllowedError', 'NotFoundError',
  'NetworkError', 'OperationError', 'DataError', 'SecurityError', 'AssertionError']);
const errorName = e => {
  let n;
  try { n = e ? e.name : undefined; } catch { n = undefined; }
  return ERROR_NAMES.find(k => k === n) || 'Error';
};

function create({ pages, survivors = [0, 2], intervalMs = 1000, log = console.log }) {
  const samples = [];
  const marks = [];
  const host = hostMeter();
  let timer = null, running = false, inflight = null, ticks = 0;
  // B3-MEDIA-1-TRANSPORT-1: the bridge's view (scripts/lib/jvb-diag.cjs), set by the smoke as
  // api.bridge. Snapshots are taken at pre-leave, at the first tick after the leave and at the
  // end of the capture (window end on a pass, the failure otherwise). Fire-and-forget: a bridge
  // that throws never reaches the sampler or the smoke.
  const bridge = label => { try { Promise.resolve(api.bridge && api.bridge.snapshot(label)).catch(() => {}); } catch {} };
  // A sample is stamped with the time it finished collecting, so a drain marked at or after an
  // interval's end really did read the page's buffer after that end.
  const sampleOnce = async label => {
    const per = {};
    for (const i of survivors) {
      try { per[i] = await pages[i].evaluate(pageSample, FIELDS); } catch (e) { per[i] = { unavailable: errorName(e) }; }
    }
    const sample = { at: new Date().toISOString(), label, host: host(), per };
    samples.push(sample);
    if (label === 'pre-leave') bridge('pre-leave');
    await pairsOnce(sample);
  };
  // B3-PAIR-LABELS-1: the pair rows of each survivor come from an injected hook (scripts/lib/b3-pairs.cjs),
  // set by the smoke as api.pairs, the way api.bridge is. They are read after the sample is stamped and
  // stored, so its time and its Q1-Q9 inputs are as before. A hook that throws gives null for that
  // survivor, which prints as unavailable; without a hook nothing is read and nothing is printed.
  const pairsOnce = async sample => {
    if (!api.pairs) return;
    sample.pairs = {};
    for (const i of survivors) {
      try { sample.pairs[i] = await api.pairs.sample(pages[i]); } catch { sample.pairs[i] = null; }
    }
  };
  const tick = () => {
    if (!running) return;
    if (!inflight) {
      inflight = sampleOnce('tick').catch(() => {}).finally(() => { inflight = null; });
      if (++ticks === 1) bridge('first-tick-after-leave');
    }
    timer = setTimeout(tick, intervalMs);
    if (timer.unref) timer.unref();
  };
  const api = {
    printed: false,
    bridge: null,
    pairs: null,
    samples, marks,
    async install() {
      for (const i of survivors) {
        try { await pages[i].evaluate(pageInstall, ERROR_NAMES); } catch (e) { marks.push({ at: new Date().toISOString(), name: 'install-failed', page: i, data: errorName(e) }); }
      }
    },
    sample: label => sampleOnce(label).catch(() => {}),
    mark(name, page = null, data = null) { marks.push({ at: new Date().toISOString(), name, page, data }); },
    // A boundary Q9 compares against page events: stamped on each named page's own clock as
    // well, because the Node clock and a page's clock can differ by milliseconds. A page that
    // cannot be read gets no stamp, and Q9 then answers n/a for it.
    async markPage(name, page = null, data = null) {
      const pageAt = {};
      for (const i of page === null ? survivors : [page]) {
        try { pageAt[i] = await pages[i].evaluate(pageNow); } catch {}
      }
      marks.push({ at: new Date().toISOString(), name, page, data, pageAt });
    },
    run() { running = true; timer = setTimeout(tick, intervalMs); if (timer.unref) timer.unref(); },
    stop() { running = false; clearTimeout(timer); },
    print(kind, error) {
      api.printed = true;
      const lines = [`B3-MEDIA-1 diagnostics (${kind}${error ? `: ${errorName(error)}` : ''}); ${samples.length} samples, survivors ${survivors.map(i => `b${i}`).join(',')}`];
      for (const m of marks) lines.push(`B3 mark ${m.at} ${m.name}${m.page !== null ? ` b${m.page}` : ''}${m.data !== null ? ` ${JSON.stringify(m.data)}` : ''}`);
      lines.push(...timelineLines(samples, survivors, api.pairs));
      for (const i of survivors) for (const a of nineQuestions(samples, marks, i)) lines.push(`B3Q b${i} ${a.q}: ${a.answer} :: ${a.evidence}`);
      for (const l of lines) log(redact(l));
    },
    // For the smoke's failure path: prints once and never throws over the original error.
    printOnce(kind, error) {
      if (api.printed) return;
      try { api.print(kind, error); } catch {}
    },
    // End of capture: stop the timer, wait for a sample still collecting, take a final drain of
    // every survivor (so events applied after the last periodic sample are read), then print.
    async finish(kind, error) {
      running = false;
      clearTimeout(timer);
      bridge(kind === 'pass' ? 'window-end' : 'fail');
      if (inflight) await inflight;
      await sampleOnce('final').catch(() => {});
      api.mark('capture-end');
      api.print(kind, error);
    },
    // The failure path's form of finish: runs at most once and never rejects, so the smoke's
    // original error is the one that propagates.
    async finishOnce(kind, error) {
      if (api.printed) return;
      try { await api.finish(kind, error); } catch { api.printOnce(kind, error); }
    },
  };
  return api;
}

// TB1-SHARE-FAIL-1: one line about a sharers-phase (T-B1) failure, built only from the closed vocabulary
// of the smoke's own T-B1 messages: which sharer, which receiver, which check, and the measured values
// as integers or closed words. The message text itself is never printed; a message that is not one of
// the seven T-B1 templates yields null and nothing is printed. The line is redacted as a second layer.
const TB1_NAMES = { 'browser 0': 'b0', 'browser 1': 'b1', 'Sharer A': 'sharer-a', 'Sharer B': 'sharer-b' };
const TB1_TEMPLATES = [
  ['share-stream', /^(Sharer [AB]): no outbound share stream on sa and sv \((.*)\)$/s],
  ['never-received', /^(browser [01]|Sharer [AB]) never received (Sharer [AB])'s share: (.*)$/s],
  ['sound-off-slot', /^(browser [01]|Sharer [AB]) got (Sharer [AB])'s share sound off a share slot: (.*)$/s],
  ['video-off-slot', /^(browser [01]|Sharer [AB]) got (Sharer [AB])'s share video off a share slot: (.*)$/s],
  ['sound-not-playing', /^(browser [01]|Sharer [AB]) is not playing (Sharer [AB])'s share sound: (.*)$/s],
  ['no-single-element', /^(browser [01]|Sharer [AB]) has no one unmuted element playing (Sharer [AB])'s share sound: (.*)$/s],
  ['video-not-decoding', /^(browser [01]|Sharer [AB]) is not decoding (Sharer [AB])'s share video: (.*)$/s],
];
const tb1Int = v => (num(v) ? Math.round(v) : NA);
const tb1Mid = (m, kind) => (typeof m !== 'string' ? 'none' : new RegExp(`^s\\d+${kind}$`).test(m) ? 'slot' : 'other');
// One reading of shareSlotStats, as counts: samples, level in thousandths, frames, slot or not, key
// present, element count and whether the first element is playing.
const tb1Reading = r => {
  if (!r || typeof r !== 'object') return 'none';
  const a = r.audio && typeof r.audio === 'object' ? r.audio : null;
  const v = r.video && typeof r.video === 'object' ? r.video : null;
  const el = a && Array.isArray(a.els) ? a.els[0] : null;
  const playing = el && typeof el === 'object' && !el.paused && !el.muted && num(el.readyState) && el.readyState >= 2 ? 1 : 0;
  return [`samples:${a ? tb1Int(a.samples) : NA}`, `level:${a && num(a.level) ? Math.round(a.level * 1000) : NA}`,
    `frames:${v ? tb1Int(v.frames) : NA}`, `amid:${a ? tb1Mid(a.mid, 'a') : 'none'}`, `vmid:${v ? tb1Mid(v.mid, 'v') : 'none'}`,
    `key:${a ? (a.decodedKey ? 1 : 0) : NA}`, `els:${a && Array.isArray(a.els) ? a.els.length : NA}`, `play:${playing}`].join(',');
};
// `redactLine` is a parameter only so a test can observe that the finished line goes through the
// redactor (every field is an integer or a closed word, so output alone cannot show the call).
function tb1Failure(error, now = () => new Date(), redactLine = redact) {
  let message;
  try { message = error && typeof error.message === 'string' ? error.message : null; } catch { message = null; }
  if (!message) return null;
  for (const [check, re] of TB1_TEMPLATES) {
    const m = re.exec(message);
    if (!m) continue;
    const iso = now().toISOString();
    const at = `${iso.slice(0, 10)} ${iso.slice(11, 23)} UTC`;
    let data = null;
    try { data = JSON.parse(m[m.length - 1]); } catch { data = null; }
    const parts = [`T-B1 failure at=${at}`, `check=${check}`];
    if (check === 'share-stream') {
      parts.push(`sharer=${TB1_NAMES[m[1]] || 'unknown'}`, 'receiver=n/a',
        `sa=${data && data.sa ? 1 : 0}`, `sv=${data && data.sv ? 1 : 0}`);
    } else {
      parts.push(`sharer=${TB1_NAMES[m[2]] || 'unknown'}`, `receiver=${TB1_NAMES[m[1]] || 'unknown'}`,
        `before=${tb1Reading(data && data.before)}`, `prev=${tb1Reading(data && data.prev)}`, `now=${tb1Reading(data && data.now)}`);
    }
    return redactLine(parts.join(' '));
  }
  return null;
}

module.exports = { create, FIELDS, tb1Failure, counterDelta, diffEntries, e2eeDelta, videoReceivers, nineQuestions, offerAnswer, timelineLines, transportRows, redact, errorName, ERROR_NAMES, pageInstall, pageSample };
