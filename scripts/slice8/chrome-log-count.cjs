'use strict';
// Slice 8 Finding 7: counts Chrome's own WebRTC failure lines for one load-machine browser.
// Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
//
// chrome-logged.sh pipes the browser's stderr (--enable-logging=stderr, every renderer included)
// into this process. Nothing is written raw: each line is matched in memory and only counts and
// a few scrubbed samples reach the output file (argv[2]), rewritten every 5 s and at end of input.
//   srtp    "Failed to unprotect SRTP packet": libsrtp error codes, and per renderer the highest
//           "previous failure count" (Chrome logs 1 failure in 100, so that number is the total)
//   demux   "Failed to demux RTP packet": per SSRC, PT, MID and renderer (no MID header extension
//           on the pooled offer, so an SSRC the page was not offered cannot be routed)
//   unsignaled  the video channel dropping a packet for an SSRC it will not create a stream for
// Samples keep the message only: no log prefix (time, pid, thread), no address, no long hex.

const fs = require('node:fs');
const readline = require('node:readline');

const out = process.argv[2];
if (!out) throw new Error('usage: chrome-log-count.cjs OUTPUT.json < chrome-stderr');

const SAMPLES = 5;
// [pid:tid:MMDD/HHMMSS.micros:SEVERITY:path/file.cc(line)] message
const PREFIX = /^\[(\d+):\d+:[^:\]]*:([A-Z0-9]+):([^\]]*)\]\s?(.*)$/;
const scrub = text => String(text).slice(0, 300)
  .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<addr>')
  .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b|(?:[0-9a-f]{1,4}:)*[0-9a-f]{0,4}::[0-9a-f:]*[0-9a-f]/gi, '<addr>')
  .replace(/[0-9a-f]{16,}/gi, '<hex>')
  .replace(/\b[\w-]+\.local\b/g, '<mdns>')
  .replace(/\b(?:https?|wss?):\/\/\S+/g, '<url>');

const counts = {
  lines: 0,
  srtp: { lines: 0, noSession: 0, inactive: 0, byErr: {}, failuresByRenderer: {} },
  demux: { lines: 0, bySsrc: {}, byPt: {}, byMid: {}, byRenderer: {} },
  unsignaled: { lines: 0 },
  samples: { srtp: [], demux: [], unsignaled: [] },
};
const renderers = new Map();
const rendererOf = pid => {
  if (!renderers.has(pid)) renderers.set(pid, `r${renderers.size}`);
  return renderers.get(pid);
};
const sample = (kind, severity, file, msg) => {
  const list = counts.samples[kind];
  const line = `${severity} ${file.split('/').pop()} ${scrub(msg)}`;
  if (list.length < SAMPLES && !list.includes(line)) list.push(line);
};
const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

const take = raw => {
  counts.lines++;
  const m = PREFIX.exec(raw);
  if (!m) return;
  const [, pid, severity, file, msg] = m;
  if (msg.startsWith('Failed to unprotect SRTP packet')) {
    counts.srtp.lines++;
    const err = /err=(\d+)/.exec(msg);
    if (err) bump(counts.srtp.byErr, err[1]);
    if (msg.includes('no SRTP Session')) counts.srtp.noSession++;
    const prior = /previous failure count: (\d+)/.exec(msg);
    const r = rendererOf(pid);
    counts.srtp.failuresByRenderer[r] = Math.max(counts.srtp.failuresByRenderer[r] ?? 0, prior ? Number(prior[1]) + 1 : 1);
    sample('srtp', severity, file, msg);
  } else if (msg.startsWith('Dropping packet on non-active SRTP connection')) {
    counts.srtp.inactive++;
    sample('srtp', severity, file, msg);
  } else if (msg.startsWith('Failed to demux RTP packet')) {
    counts.demux.lines++;
    const ssrc = /SSRC[=: ]+(\d+)/i.exec(msg); if (ssrc) bump(counts.demux.bySsrc, ssrc[1]);
    const pt = /PT[=: ]+(\d+)/.exec(msg); if (pt) bump(counts.demux.byPt, pt[1]);
    const mid = /MID[=: ]+([\w-]*)/.exec(msg); if (mid) bump(counts.demux.byMid, mid[1] || '(none)');
    bump(counts.demux.byRenderer, rendererOf(pid));
    sample('demux', severity, file, msg);
  } else if (/unsignall?ed ssrc stream\. Dropping packet/i.test(msg)) {
    counts.unsignaled.lines++;
    rendererOf(pid);
    sample('unsignaled', severity, file, msg);
  }
};

const write = () => {
  counts.renderers = renderers.size;
  const tmp = `${out}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(counts)}\n`);
  fs.renameSync(tmp, out);
};
const timer = setInterval(write, 5000);
readline.createInterface({ input: process.stdin }).on('line', take).on('close', () => { clearInterval(timer); write(); });
