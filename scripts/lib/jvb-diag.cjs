'use strict';
// B3-MEDIA-1-TRANSPORT-1: the bridge's view of phase 5 of scripts/browser-smoke.cjs. Logging only.
// At pre-leave, at the first B3 tick after the leave, and at window end (or at the failure that
// ends the capture), it GETs the Jitsi Videobridge diagnostic REST that docker-compose.test.yml
// publishes on loopback, records which debug paths exist, and prints per endpoint only ids
// (replaced by synthetic tags: conf1, ep1), states and counters. Every printed line passes
// through redact(): IPv4 and IPv6 literals, host:port pairs, fingerprints and anything that
// looks like a ufrag become [redacted]. A field that is not clearly a state or a counter is
// dropped, never printed. Nothing here waits on the room or changes what the smoke checks.
const http = require('node:http');
const { errorName } = require('./b3-diag.cjs');

const DEFAULT_BASE = 'http://127.0.0.1:18080';
const PATHS = ['/debug', '/debug?full=true', '/colibri/debug', '/colibri/debug?full=true'];
const NA = 'n/a';

// --- Redaction (unit-tested in scripts/jvb-diag.test.cjs) --------------------------------------

const RE_FINGERPRINT = /\b(?:[0-9a-f]{2}:){7,}[0-9a-f]{2}\b/gi;
const RE_V4 = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g;
const RE_V6_BRACKET = /\[[0-9a-f:.%a-z]*:[0-9a-f:.%a-z]*\](?::\d{1,5})?/gi;
// An IPv6 literal: a double colon, or at least seven colons, or at least three hex groups of
// which one carries a letter. Clock times (hh:mm:ss) have two colons and digits only.
const RE_V6 = /(?<![\w:])(?:(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4})(?![\w:])/gi;
const RE_HOST_PORT = /\b(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+):\d{1,5}\b/gi;
// A ufrag or password-like token: four or more of [A-Za-z0-9+/] with a letter and a digit, or a
// + or /. The synthetic tags (conf1, ep1, pair1, xport1, pc1 ...) are exempt, nothing else is.
const RE_TOKEN = /[A-Za-z0-9+/]{4,}/g;
const TAG = /^(?:conf|ep|pair|xport|pc|tr|rx|track|b)\d+$/;
const looksV6 = m => m.includes('::') || (m.split(':').length - 1) >= 7 || (m.split(':').filter(Boolean).length >= 3 && /[a-f]/i.test(m));
const tokenLike = m => !TAG.test(m) && !/^\d+$/.test(m) && (/[+/]/.test(m) || (/[A-Za-z]/.test(m) && /\d/.test(m)));

function redact(line) {
  return String(line)
    .replace(RE_V6_BRACKET, '[redacted]')
    .replace(RE_FINGERPRINT, '[redacted]')
    .replace(RE_V4, '[redacted]')
    .replace(RE_HOST_PORT, '[redacted]')
    .replace(RE_V6, m => (looksV6(m) ? '[redacted]' : m))
    .replace(RE_TOKEN, m => (tokenLike(m) ? '[redacted]' : m));
}

// --- Extraction ---------------------------------------------------------------------------------

// Leaf keys worth printing: states and counters. Anything else under an endpoint is dropped. A
// key is split into its words (camelCase, snake_case, kebab-case) and judged word by word, so
// `transport` is kept while `remoteAddress`, `localPort` and `selectedCandidatePairId` are not.
const OK_WORDS = new Set(['state', 'status', 'packets', 'bytes', 'activity', 'received', 'sent', 'dtls', 'ice', 'expired', 'active',
  'connected', 'rtt', 'lost', 'loss', 'count', 'time', 'age', 'ssrc', 'mode', 'role', 'running', 'nominated', 'succeeded', 'failed',
  'closed', 'writeable', 'oversending', 'dropped', 'discarded', 'accept', 'visitor']);
// Subtrees of an endpoint that are dropped whole: per-node pipeline timings, probing, congestion
// control, message transport and the per-source constraint maps (keyed by source names that carry
// the endpoint id). The receiver's and sender's PacketStreamStats are kept: they are the packets
// in and out of the endpoint on the bridge side. Seen in the JVB debug document at the image
// docker-compose.yml pins (B3-MEDIA-1-TRANSPORT-1 run 3).
const SKIP_DICTS = new Set(['bandwidth_probing', 'message_transport', 'receiver_video_constraints', 'max_receiver_video_constraints',
  'bitrate_allocator', 'packet_handler', 'packet_queue', 'probing_data_sender', 'transport_cc_engine', 'media_sources',
  'stream_information_store', 'speech_activity', 'relays', 'exporter']);
const PIPELINE_PARENTS = new Set(['receiver', 'sender']);
const KEEP_UNDER_PIPELINE = new Set(['PacketStreamStats']);
const BAD_WORDS = new Set(['address', 'addr', 'host', 'port', 'ufrag', 'pwd', 'password', 'fingerprint', 'candidate', 'candidates', 'sdp',
  'url', 'ip', 'name', 'id', 'ids', 'hash', 'token', 'key', 'secret']);
const words = k => String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_-]+/).filter(Boolean);
const keyOk = k => words(k).some(w => OK_WORDS.has(w));
const keyBad = k => words(k).some(w => BAD_WORDS.has(w));
// A string value is printed only when it is a plain word or words (a state such as CONNECTED or
// "Completed"); anything with a digit or punctuation could be an address, id or credential.
const VALUE_WORD = /^[A-Za-z_ -]{1,40}$/;
// A printable path segment: a plain name with no digit (a name with digits is treated as an id,
// such as a source name that embeds the endpoint id), or a pure number (an SSRC or an index).
const SEGMENT_OK = /^[A-Za-z_][A-Za-z_-]{0,40}$|^\d{1,12}$/;

function makeTagger() {
  const ids = new Map();
  let n = 0;
  return (id, prefix) => {
    const key = `${prefix}:${id}`;
    if (!ids.has(key)) ids.set(key, `${prefix}${++n}`);
    return ids.get(key);
  };
}

// Walks the debug document. Under a key named `conferences` the child keys are conference ids;
// under `endpoints` (or `endpoint`) they are endpoint ids; both become tags. Returns one row per
// kept leaf: `conf1.ep2.transport.iceState=CONNECTED`.
function extract(doc, tag = makeTagger(), max = 800) {
  const rows = [];
  // A leaf is judged on its own key name (not the printed segment) and on its value.
  const leaf = (key, v, path, inEndpoint) => {
    if (!inEndpoint || rows.length >= max) return;
    if (!keyOk(key) || keyBad(key)) return;
    if (typeof v === 'number' || typeof v === 'boolean') rows.push(`${path.join('.')}=${v}`);
    else if (typeof v === 'string' && VALUE_WORD.test(v)) rows.push(`${path.join('.')}=${v}`);
  };
  const walk = (v, path, inEndpoint) => {
    if (rows.length >= max || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach((x, i) => (x !== null && typeof x === 'object' ? walk(x, [...path, String(i)], inEndpoint) : leaf(String(i), x, [...path, String(i)], inEndpoint))); return; }
    const parent = path[path.length - 1];
    for (const [k, child] of Object.entries(v)) {
      let seg;
      const isObj = child !== null && typeof child === 'object';
      if (parent === 'conferences') seg = tag(k, 'conf');
      else if (parent === 'endpoints' || parent === 'endpoint') seg = tag(k, 'ep');
      else if (SEGMENT_OK.test(k) && !keyBad(k)) seg = k;
      // An object under an unprintable or forbidden key (an address, a source name, an id) is
      // dropped whole; a leaf under one prints as [k] if its own key and value pass.
      else if (isObj) continue;
      else seg = '[k]';
      const inside = inEndpoint || parent === 'endpoints' || parent === 'endpoint';
      if (isObj && inside && (SKIP_DICTS.has(k) || (PIPELINE_PARENTS.has(parent) && !KEEP_UNDER_PIPELINE.has(k)))) continue;
      if (isObj) walk(child, [...path, seg], inside);
      else leaf(k, child, [...path, seg], inside);
    }
  };
  walk(doc, [], false);
  if (rows.length >= max) rows.push(`...truncated at ${max} rows`);
  return rows;
}

// --- HTTP ---------------------------------------------------------------------------------------

function get(url, timeoutMs = 2000) {
  return new Promise(resolve => {
    const req = http.get(url, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')); });
    req.on('error', e => resolve({ status: 0, error: errorName(e) }));
  });
}

function create({ base = process.env.LATCH_JVB_DIAG_URL || DEFAULT_BASE, log = console.log, fetch = get } = {}) {
  const tag = makeTagger();
  let count = 0;
  // One snapshot: probes every path, prints what exists, then prints the endpoint rows of the
  // first JSON body that yields any. Never rejects; an error prints as its class name only.
  async function snapshot(label) {
    const n = ++count;
    const at = Date.now();
    const lines = [`JVB snapshot ${n} ${label} at=${at}`];
    try {
      let printed = false;
      for (const p of PATHS) {
        const r = await fetch(`${base}${p}`);
        // Printed with dots for slashes: the redactor treats a token with a slash as a possible
        // ICE credential, and these are fixed labels from PATHS above.
        const name = p.slice(1).replace(/\//g, '.');
        lines.push(`JVB   path ${name} status=${r.status}${r.error ? ` error=${r.error}` : ''} bytes=${r.body ? r.body.length : 0}`);
        if (printed || r.status !== 200 || !r.body) continue;
        let doc;
        try { doc = JSON.parse(r.body); } catch (e) { lines.push(`JVB   path ${name} not JSON (${errorName(e)})`); continue; }
        const rows = extract(doc, tag);
        if (!rows.length) { lines.push(`JVB   path ${name} no endpoint rows`); continue; }
        lines.push(`JVB   endpoints from ${name}: ${rows.length} rows`);
        for (const row of rows) lines.push(`JVB   ${row}`);
        printed = true;
      }
      if (!printed) lines.push('JVB   no endpoint view obtained');
    } catch (e) {
      lines.push(`JVB   snapshot error ${errorName(e)}`);
    }
    for (const l of lines) { try { log(redact(l)); } catch {} }
  }
  return { snapshot: label => snapshot(label).catch(() => {}) };
}

module.exports = { create, redact, extract, makeTagger, keyOk, keyBad, PATHS, DEFAULT_BASE };
