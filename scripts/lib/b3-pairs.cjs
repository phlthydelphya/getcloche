'use strict';
// B3-PAIR-LABELS-1 (OD92, B3-MEDIA-1): which ICE candidate pair of each browser carries media,
// printed without any address. Logging only: nothing here waits on the room, checks a result,
// retries or changes what the smoke does. Every line goes to the log passed to create()
// (console.log, so stdout, by default).
//
// For every browser and every peer connection, each candidate pair prints as run-only labels and
// closed-set words, for example
//   g1.pc1 g1.pair3 g1.lc1 host/udp -> g1.rc2 srflx/udp state=succeeded nominated=true selected=false sent=2065 recv=0 recvBytes=0 req=13 resp=13
// The labels come from page-side maps of the stats ids: one object keeps its label for the life of
// the page's document, and a new label means a new object. The g<N> prefix is the page's install
// generation, kept in Node: a page that navigates gets a new document and so a new collector,
// which is installed with the next generation, so a restarted counter never reuses a label.
//
// Only the stats types in STATS_TYPES and the fields in STATS_FIELDS are read. Candidate types,
// protocols and pair states leave the page only as one word of a closed set (or other), counters
// only as finite numbers, flags only as true or false, and anything missing as n/a. No address,
// port, related address, url, foundation, priority, ufrag, candidate id, pair id or raw stats id
// ever leaves the page. Node checks every value again before it prints, and each line goes through
// b3-diag's redactor as a last layer.
//
// Closed sets: RTCIceCandidateType and RTCIceProtocol (W3C webrtc-pc), RTCStatsIceCandidatePairState
// (W3C webrtc-stats); sources and retrieval in artifacts/b3-pair-labels-1/.
const { counterDelta, redact, errorName, ERROR_NAMES } = require('./b3-diag.cjs');

const NA = 'n/a';
const STATS_TYPES = Object.freeze(['candidate-pair', 'local-candidate', 'remote-candidate', 'transport']);
const STATS_FIELDS = Object.freeze(['id', 'type', 'candidateType', 'protocol', 'localCandidateId', 'remoteCandidateId',
  'selectedCandidatePairId', 'state', 'nominated', 'packetsSent', 'packetsReceived', 'bytesReceived', 'requestsSent',
  'responsesReceived']);
const CANDIDATE_TYPES = Object.freeze(['host', 'srflx', 'prflx', 'relay']);
const PROTOCOLS = Object.freeze(['udp', 'tcp']);
const PAIR_STATES = Object.freeze(['frozen', 'waiting', 'in-progress', 'failed', 'succeeded']);
// Printed name, then the stats field it comes from.
const COUNTERS = Object.freeze([['sent', 'packetsSent'], ['recv', 'packetsReceived'], ['recvBytes', 'bytesReceived'],
  ['req', 'requestsSent'], ['resp', 'responsesReceived']]);

// Runs in the page (serialized by page.evaluate, so it must not close over anything). arg.gen is the
// install generation Node chose; with no valid generation an uninstalled page only answers
// { fresh: true }, so Node can choose the next one. arg also carries the closed sets and the
// printable error names. Returns labels, closed-set words, finite numbers, booleans and n/a only.
async function pageCollect(arg) {
  const a = arg && typeof arg === 'object' ? arg : {};
  const words = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : []);
  const types = words(a.types), protos = words(a.protos), states = words(a.states), names = words(a.names);
  const errName = e => {
    let n;
    try { n = e ? e.name : undefined; } catch { n = undefined; }
    return names.find(k => k === n) || 'Error';
  };
  let st = window.__b3pairs;
  if (!st || typeof st !== 'object') {
    if (!Number.isInteger(a.gen) || a.gen < 1) return { fresh: true };
    st = { gen: a.gen, pcs: new WeakMap(), next: { pc: 0, pair: 0, lc: 0, rc: 0 } };
    window.__b3pairs = st;
  }
  // One label per distinct stats id, per connection and kind; the id itself stays in this map.
  const tag = (m, kind, id) => {
    if (typeof id !== 'string' || id === '') return 'n/a';
    if (!m[kind].has(id)) m[kind].set(id, `g${st.gen}.${kind}${++st.next[kind]}`);
    return m[kind].get(id);
  };
  const word = (v, set) => (v === undefined ? 'n/a' : set.find(k => k === v) || 'other');
  const count = v => (typeof v === 'number' && Number.isFinite(v) ? v : 'n/a');
  const flag = v => (v === true || v === false ? v : 'n/a');
  const out = { gen: st.gen, pcs: [] };
  for (const pc of window.__testPCs || []) {
    if (!st.pcs.has(pc)) st.pcs.set(pc, { tag: `g${st.gen}.pc${++st.next.pc}`, pair: new Map(), lc: new Map(), rc: new Map() });
    const m = st.pcs.get(pc);
    const p = { pc: m.tag, error: null, selected: 'n/a', pairs: [] };
    let report = null;
    try { report = await pc.getStats(); } catch (e) { p.error = errName(e); }
    if (report) {
      const ends = { lc: new Map(), rc: new Map() };
      const found = [];
      const chosen = [];
      for (const s of report.values()) {
        const type = s.type;
        if (type === 'local-candidate' || type === 'remote-candidate') {
          const id = s.id;
          if (typeof id === 'string') ends[type === 'local-candidate' ? 'lc' : 'rc'].set(id, { type: word(s.candidateType, types), proto: word(s.protocol, protos) });
        } else if (type === 'candidate-pair') {
          found.push(s);
        } else if (type === 'transport') {
          chosen.push(s.selectedCandidatePairId);
        }
      }
      const rows = found.map(s => {
        const lcId = s.localCandidateId, rcId = s.remoteCandidateId;
        const le = typeof lcId === 'string' ? ends.lc.get(lcId) : undefined;
        const re = typeof rcId === 'string' ? ends.rc.get(rcId) : undefined;
        return {
          pair: tag(m, 'pair', s.id), lc: tag(m, 'lc', lcId), lcType: le ? le.type : 'n/a', lcProto: le ? le.proto : 'n/a',
          rc: tag(m, 'rc', rcId), rcType: re ? re.type : 'n/a', rcProto: re ? re.proto : 'n/a',
          state: word(s.state, states), nominated: flag(s.nominated),
          packetsSent: count(s.packetsSent), packetsReceived: count(s.packetsReceived), bytesReceived: count(s.bytesReceived),
          requestsSent: count(s.requestsSent), responsesReceived: count(s.responsesReceived),
        };
      });
      // The selected pair: the transport's selectedCandidatePairId, mapped through the same pair map.
      // No transport reporting one leaves it unknown (n/a), never false.
      const picked = chosen.filter(id => typeof id === 'string' && id !== '').map(id => tag(m, 'pair', id));
      p.selected = picked.length ? picked : 'n/a';
      for (const r of rows) p.pairs.push({ ...r, selected: picked.length ? picked.includes(r.pair) : 'n/a' });
    }
    out.pcs.push(p);
  }
  return out;
}

// --- Node side: every value is checked again before it is printed -----------------------------

const LABELS = { pc: /^g[1-9]\d*\.pc[1-9]\d*$/, pair: /^g[1-9]\d*\.pair[1-9]\d*$/, lc: /^g[1-9]\d*\.lc[1-9]\d*$/, rc: /^g[1-9]\d*\.rc[1-9]\d*$/ };
const lab = (v, kind) => (typeof v === 'string' && LABELS[kind].test(v) ? v : NA);
const word = (v, set) => (v === undefined || v === NA ? NA : typeof v === 'string' && set.includes(v) ? v : 'other');
const flag = v => (v === true || v === false ? String(v) : NA);
const count = v => (typeof v === 'number' && Number.isFinite(v) ? v : NA);
const usable = data => Boolean(data && typeof data === 'object' && Array.isArray(data.pcs));
const pcsOf = data => data.pcs.filter(p => p && typeof p === 'object');
const pairsOf = p => (Array.isArray(p.pairs) ? p.pairs.filter(x => x && typeof x === 'object') : []);
const genOf = data => (Number.isInteger(data.gen) && data.gen > 0 ? `g${data.gen}` : NA);

const ends = x => `${lab(x.lc, 'lc')} ${word(x.lcType, CANDIDATE_TYPES)}/${word(x.lcProto, PROTOCOLS)} -> ` +
  `${lab(x.rc, 'rc')} ${word(x.rcType, CANDIDATE_TYPES)}/${word(x.rcProto, PROTOCOLS)}`;
const flags = x => `state=${word(x.state, PAIR_STATES)} nominated=${flag(x.nominated)} selected=${flag(x.selected)}`;
const selectedOf = p => {
  if (!Array.isArray(p.selected)) return NA;
  return p.selected.map(v => lab(v, 'pair')).join(',') || 'none';
};
const pcHead = p => `${lab(p.pc, 'pc')} pairs=${pairsOf(p).length} selected=${selectedOf(p)}${p.error ? ` stats-error=${errorName({ name: p.error })}` : ''}`;

// The pair table of one browser at one moment: one line per connection, then one per pair, with
// the counters as they stand.
function tableLines(data) {
  if (!usable(data)) return ['unavailable: no pair data'];
  const pcs = pcsOf(data);
  if (pcs.length === 0) return [`${genOf(data)} no peer connection`];
  const lines = [];
  for (const p of pcs) {
    lines.push(pcHead(p));
    for (const x of pairsOf(p)) {
      lines.push(`${lab(p.pc, 'pc')} ${lab(x.pair, 'pair')} ${ends(x)} ${flags(x)} ${COUNTERS.map(([n, f]) => `${n}=${count(x[f])}`).join(' ')}`);
    }
  }
  return lines;
}

// The pair rows of one browser in one b3-diag sample, with each counter's change since the previous
// sample of the same browser in brackets: +N, n/a when either reading is missing (a new pair), or
// reset(a->b) when it fell. A pair present before and missing now is printed as gone.
function rows(prev, cur) {
  if (!usable(cur)) return ['unavailable'];
  const before = new Map();
  if (usable(prev)) for (const p of pcsOf(prev)) for (const x of pairsOf(p)) before.set(`${lab(p.pc, 'pc')} ${lab(x.pair, 'pair')}`, x);
  const out = [];
  const now = new Set();
  for (const p of pcsOf(cur)) {
    out.push(pcHead(p));
    for (const x of pairsOf(p)) {
      const key = `${lab(p.pc, 'pc')} ${lab(x.pair, 'pair')}`;
      now.add(key);
      const old = before.get(key);
      const counters = COUNTERS.map(([n, f]) => {
        const d = old ? counterDelta(count(old[f]), count(x[f])) : NA;
        return `${n}=${count(x[f])}(${typeof d === 'number' ? `+${d}` : d})`;
      });
      out.push(`${key} ${old ? 'same' : 'new'} ${ends(x)} ${flags(x)} ${counters.join(' ')}`);
    }
  }
  for (const key of before.keys()) if (!now.has(key)) out.push(`${key} gone`);
  return out;
}

const POINT = /^[a-z0-9 ]{1,24}$/;

function create({ log = console.log } = {}) {
  // Per page: the highest install generation seen. A page that answers fresh has a new document.
  const gens = new WeakMap();
  const sets = { types: [...CANDIDATE_TYPES], protos: [...PROTOCOLS], states: [...PAIR_STATES], names: [...ERROR_NAMES] };
  const emit = line => { try { log(redact(line)); } catch {} };
  const sample = async page => {
    let data = await page.evaluate(pageCollect, { ...sets, gen: null });
    if (data && data.fresh === true) {
      const gen = (gens.get(page) || 0) + 1;
      gens.set(page, gen);
      data = await page.evaluate(pageCollect, { ...sets, gen });
    }
    if (data && Number.isInteger(data.gen) && data.gen > (gens.get(page) || 0)) gens.set(page, data.gen);
    return data;
  };
  // One table per browser, for the print points after the PASS lines and in the failure dump.
  // Never rejects: a browser that cannot be read prints one unavailable line with an error class name.
  const print = async (pages, point) => {
    try {
      const at = typeof point === 'string' && POINT.test(point) ? point : 'other';
      const list = Array.isArray(pages) ? pages : [];
      emit(`B3P ${at}: candidate pairs of ${list.length} browser(s); labels are per document (g<N>), logging only`);
      for (let i = 0; i < list.length; i++) {
        let lines;
        try {
          const page = list[i];
          lines = page && typeof page.isClosed === 'function' && page.isClosed() ? ['closed'] : tableLines(await sample(page));
        } catch (e) {
          lines = [`unavailable: ${errorName(e)}`];
        }
        for (const l of lines) emit(`B3P ${at} b${i} ${l}`);
      }
    } catch {}
  };
  return { sample, rows, print };
}

module.exports = { create, pageCollect, tableLines, rows, STATS_TYPES, STATS_FIELDS, CANDIDATE_TYPES, PROTOCOLS, PAIR_STATES, COUNTERS };
