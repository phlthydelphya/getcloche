'use strict';
// Slice 8: judge one ladder run against the kit's bars.
// Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
//
// usage: node scripts/slice8/judge.cjs <results dir>
// The dir holds report.json (pooled-acceptance), jvb.jsonl and sut.jsonl (the system under
// test) and gen-*.jsonl (load machines), as ladder.sh run writes them.
// Prints a PASS/FAIL table, writes judge.json beside the inputs, and exits 0 when every bar
// passes, 1 when the system under test fails one, 2 when the run is invalid (a load machine
// ran out of headroom, or a file is missing), so it says nothing about the system under test.

const fs = require('node:fs');
const path = require('node:path');

// The bars (kit, "Pass criteria").
const BARS = {
  maxLoss: 0.01, // bridge overall_loss, a fraction, at any sample in the run
  minTileFpsP10: 10, // the slowest step's 10th-percentile remote tile, of a 15 fps source
  minTileFpsMedian: 13,
  maxJoinP95Ms: 8000, // admission to first decoded frame, joins and rejoins
  maxEpochMs: 10000, // one verified epoch everywhere after a leave and after a return
  maxGenBusyMean: 70, // load machine CPU %, mean over the run
  maxGenBusyP95: 85,
};

const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const readLines = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

const dir = process.argv[2];
if (!dir) { console.error('usage: judge.cjs <results dir>'); process.exit(2); }
const rows = [];
const bar = (name, ok, value, kind = 'sut') => rows.push({ name, ok, value, kind });

let report;
try { report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')); } catch {
  console.log('INVALID: no report.json');
  process.exit(2);
}
const from = Date.parse(report.started) / 1000; const to = Date.parse(report.finished) / 1000;
const inRun = xs => xs.filter(x => x.t >= from && x.t <= to + 5);

bar('functional checks (a), (b), (c), talkers, shares, churn, decrypt, page errors', report.pass,
  report.pass ? `${report.publishers} publishers, all checks` : `${report.failures.length} failed${report.error ? `; stopped: ${report.error}` : ''}`);

const jvbFile = path.join(dir, 'jvb.jsonl');
if (fs.existsSync(jvbFile)) {
  const jvb = inRun(readLines(jvbFile)).filter(x => !x.error);
  const loss = Math.max(0, ...jvb.map(x => x.overall_loss ?? 0));
  bar(`bridge loss <= ${BARS.maxLoss}`, jvb.length > 0 && loss <= BARS.maxLoss, `max overall_loss ${loss} over ${jvb.length} samples`);
  rows.info = { jvbStressMax: Math.max(0, ...jvb.map(x => x.stress_level ?? 0)), jvbUploadKbpsMax: Math.max(0, ...jvb.map(x => x.bit_rate_upload ?? 0)),
    jvbEndpointsMax: Math.max(0, ...jvb.map(x => x.endpoints ?? 0)), jvbUnhealthy: jvb.filter(x => x.healthy === false).length };
} else bar('bridge loss', false, 'no jvb.jsonl', 'invalid');

const steps = report.steps.filter(s => s.fps.tiles > 0);
const p10 = Math.min(...steps.map(s => s.fps.p10)); const median = Math.min(...steps.map(s => s.fps.median));
bar(`remote tile fps p10 >= ${BARS.minTileFpsP10}, median >= ${BARS.minTileFpsMedian}`, steps.length > 0 && p10 >= BARS.minTileFpsP10 && median >= BARS.minTileFpsMedian,
  `worst step p10 ${p10}, median ${median}`);
// On the wire decides; the bridge's ForwardedSources claim can trail it (kit, finding 2).
const onWire = report.steps.reduce((n, s) => n + (s.video.offPageOnWire ?? NaN), 0);
const claimed = report.steps.reduce((n, s) => n + s.video.offPage, 0);
bar('zero off-page video on the wire', report.steps.length > 0 && onWire === 0,
  `unasked sources carrying video ${onWire}; unasked in ForwardedSources ${claimed} (not a bar)`);

const joins = [...report.joins, ...report.churnRounds.flatMap(r => r.rejoins)];
const video = joins.map(j => j.video);
const missing = video.filter(v => v === null).length;
const p95 = quantile(video.filter(v => v !== null), 0.95);
bar(`join to first frame p95 <= ${BARS.maxJoinP95Ms} ms`, joins.length > 0 && missing === 0 && p95 <= BARS.maxJoinP95Ms,
  `p95 ${p95} ms over ${joins.length - missing}/${joins.length} joins`);
if (report.churn > 0) {
  const worst = report.churnRounds.flatMap(r => [r.leaveMs, r.rejoinMs]);
  bar(`epoch agreed within ${BARS.maxEpochMs} ms after churn`, worst.length > 0 && worst.every(ms => ms !== null && ms <= BARS.maxEpochMs),
    report.churnRounds.map(r => `leave ${r.leaveMs} ms, return ${r.rejoinMs} ms`).join('; ') || 'no churn round');
}

const gens = fs.readdirSync(dir).filter(f => /^gen-\d+\.jsonl$/.test(f)).sort();
if (!gens.length) bar('load machine headroom', false, 'no gen-*.jsonl', 'invalid');
for (const f of gens) {
  const busy = inRun(readLines(path.join(dir, f))).map(x => x.busy);
  const mean = busy.length ? busy.reduce((a, b) => a + b, 0) / busy.length : null;
  bar(`${f.slice(0, -6)} CPU mean <= ${BARS.maxGenBusyMean}%, p95 <= ${BARS.maxGenBusyP95}%`,
    busy.length > 0 && mean <= BARS.maxGenBusyMean && quantile(busy, 0.95) <= BARS.maxGenBusyP95,
    `mean ${mean?.toFixed(1)}%, p95 ${quantile(busy, 0.95)}%, max ${quantile(busy, 1)}%`, 'invalid');
}
const sutFile = path.join(dir, 'sut.jsonl');
const sut = fs.existsSync(sutFile) ? inRun(readLines(sutFile)).map(x => x.busy) : [];
const info = { ...(rows.info ?? {}), sutBusyMean: sut.length ? Number((sut.reduce((a, b) => a + b, 0) / sut.length).toFixed(1)) : null,
  sutBusyP95: quantile(sut, 0.95), sutBusyMax: quantile(sut, 1) };
// Finding 7 diagnostics, when the run had them (ladder S8_CHROME_LOG=1, S8_PCAP=1); not bars.
const chromeLogs = fs.readdirSync(dir).filter(f => /^gen-\d+-chrome-log-\d+\.json$/.test(f))
  .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
if (chromeLogs.length) {
  const sum = pick => chromeLogs.reduce((n, c) => n + pick(c), 0);
  info.chromeLog = { browsers: chromeLogs.length, srtpLines: sum(c => c.srtp.lines),
    srtpFailures: sum(c => Object.values(c.srtp.failuresByRenderer).reduce((a, v) => a + v, 0)),
    demuxLines: sum(c => c.demux.lines), unsignaledLines: sum(c => c.unsignaled.lines) };
}
const pcapFile = path.join(dir, 'pcap-headers.json');
if (fs.existsSync(pcapFile)) {
  try { info.bridgeCaptures = JSON.parse(fs.readFileSync(pcapFile, 'utf8')).length; } catch { info.bridgeCaptures = 'unreadable'; }
}

for (const r of rows) console.log(`${r.ok ? 'PASS' : r.kind === 'invalid' ? 'INVALID' : 'FAIL'}  ${r.name}: ${r.value}`);
console.log(`info: ${JSON.stringify(info)}`);
const invalid = rows.some(r => !r.ok && r.kind === 'invalid');
const failed = rows.some(r => !r.ok && r.kind === 'sut');
const verdict = invalid ? 'INVALID' : failed ? 'FAIL' : 'PASS';
fs.writeFileSync(path.join(dir, 'judge.json'), `${JSON.stringify({ verdict, bars: BARS, rows, info }, null, 2)}\n`);
console.log(`${verdict}: ${report.publishers} publishers`);
process.exit(invalid ? 2 : failed ? 1 : 0);
