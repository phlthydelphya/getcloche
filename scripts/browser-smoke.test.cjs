const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// The smoke needs Docker, so its own checks are guarded here: a weakened wait would still pass it.
const smoke = readFileSync(join(__dirname, 'browser-smoke.cjs'), 'utf8');

function phase(n) {
  const start = smoke.indexOf(`// ${n}. `);
  const end = smoke.indexOf(`PASS: phase ${n}:`);
  assert.ok(start >= 0 && end > start, `phase ${n} block not found`);
  return smoke.slice(start, end);
}

test('phase 1 waits on the verified pill itself, not on page text (M6)', () => {
  const waits = phase(1).split('waitForFunction(').slice(1).map(w => w.slice(0, w.indexOf('}, null')));
  const wait = waits.find(w => w.includes("'Encrypted'"));
  assert.ok(wait, 'phase 1 must wait for "Encrypted"');
  assert.match(wait, /const pill = document\.querySelector\('\[data-security="verified"\]'\);/);
  assert.match(wait, /return pill\?\.textContent === 'Encrypted';/);
  assert.doesNotMatch(wait, /document\.body|innerText/);
});

test('phase 4 asserts browser 3 was watched and never verified, with a flag that starts false', () => {
  const block = phase(4);
  assert.match(block, /let verifiedSeen = false;/);
  assert.match(block, /assert\.ok\(observers >= 1,/);
  assert.match(block, /assert\.equal\(verifiedSeen, false,/);
  assert.doesNotMatch(block, /__everVerified/);
});

test('phase 1b runs by default: SMOKE_BLUR unset, empty, 1 or a typo runs it; only 0 skips, with a SKIP line', () => {
  const { blurStage } = require('./lib/smoke-blur.cjs');
  for (const env of [{}, { SMOKE_BLUR: '' }, { SMOKE_BLUR: '1' }, { SMOKE_BLUR: 'off' }]) {
    assert.deepEqual(blurStage(env), { run: true }, JSON.stringify(env));
  }
  assert.deepEqual(blurStage({ SMOKE_BLUR: '0' }), { run: false, line: 'SKIP: phase 1b (SMOKE_BLUR=0)' });
});

test('the smoke takes phase 1b from blurStage and prints the SKIP line when it skips', () => {
  assert.match(smoke, /^const \{ blurStage \} = require\('\.\/lib\/smoke-blur\.cjs'\);$/m);
  assert.match(smoke, /const blurMode = blurStage\(process\.env\);\n {4}const smokeBlur = blurMode\.run;/);
  assert.doesNotMatch(smoke, /process\.env\.SMOKE_BLUR|env\[['"]SMOKE_BLUR/);
  const block = smoke.slice(smoke.indexOf('PASS: phase 1:'), smoke.indexOf('// 2. '));
  assert.match(block, /\n {4}if \(smokeBlur\) \{\n/);
  assert.match(block, /PASS: phase 1b: [^\n]*\n {4}\} else \{\n {6}console\.log\(blurMode\.line\);\n {4}\}\n/);
});

// B3-MEDIA-1: the phase 5 diagnostics are logging only. With every b3 line removed, phase 5 and
// the failure dump are byte-identical to ec8cf4a, so no wait, timeout, order or assertion moved.
const { createHash } = require('node:crypto');
const sha256 = text => createHash('sha256').update(text).digest('hex');
const withoutB3 = text => text.split('\n').filter(line => !/^\s*(await\s+)?b3\??\./.test(line)).join('\n');

test('B3-MEDIA-1: phase 5 without its b3 lines is phase 5 at ec8cf4a', () => {
  assert.equal(sha256(withoutB3(phase(5))), 'f89a2b3e6ef6c519edb1b082cc9d4295decdae36d31c2d1d84ca918e82fb0887');
});

// SE3 (Kit B): the only changes to the failure dump are its status/log and candidate outputs. Each
// approved expression is masked by a fixed sentinel; the constants come from the same masking of
// the dump at b334b23 (artifacts/b3-media-1-se3-redaction/derive-baselines.cjs).
const SE3_NEW = {
  status: '`browser ${i} status and log: not printed (SE3)`',
  candidates: '`browser ${i} remote ICE candidates: ${candidateSummary(pages[i].__candidates)}`',
  pageerror: '`browser ${index}: page error (${b3diag.errorName(e)})`',
  outer: '`browser smoke failed (${b3diag.errorName(error)})`',
};
const maskOnce = (text, from, to) => {
  assert.equal(text.split(from).length - 1, 1, `${to}: approved expression not found exactly once`);
  return text.replace(from, () => to);
};
const failureDump = () => {
  const end = smoke.indexOf('    throw error;\n  } finally {');
  const start = smoke.lastIndexOf('  } catch (error) {\n', end);
  assert.ok(start >= 0 && end > start, 'failure dump not found');
  return smoke.slice(start, end);
};
const maskDump = block => maskOnce(maskOnce(block, SE3_NEW.status, '@@SE3-STATUS-LOG@@'), SE3_NEW.candidates, '@@SE3-CANDIDATES@@');
const smokeLine = needle => {
  const lines = smoke.split('\n').filter(line => line.includes(needle));
  assert.equal(lines.length, 1, `${needle}: expected exactly one line`);
  return lines[0];
};

// TB1-SHARE-FAIL-1 re-pinned both hashes: the dump gained one comment and two lines right after
// `b3?.stop();` (`const tb1 = b3diag.tb1Failure(error);` and `if (tb1) console.log(tb1);`) and nothing
// else; the test below this one checks that the dump minus exactly those three lines is still the
// ec8cf4a / b334b23 text, so the guarded behaviour is unchanged.
// B3-PAIR-LABELS-1 re-pinned both hashes again (43c5de50... and f1394017... at 2d6376e7): the dump
// gained exactly one line right after `await b3?.finishOnce('fail', error);` (PAIR_DUMP_LINES) and
// nothing else. The B3-PAIR-LABELS-1 dump test below checks that the dump minus exactly that line
// is still the 2d6376e7 text, and the TB1-SHARE-FAIL-1 test reads the dump without that line, so
// its ec8cf4a / b334b23 constants stand unchanged.
const PAIR_DUMP_LINES = ["    await pairLog.print(pages, 'failure');"];
const withoutPairDump = text => text.split('\n').filter(line => !PAIR_DUMP_LINES.includes(line)).join('\n');
test('B3-MEDIA-1/SE3: the failure dump, with only its status/log and candidate outputs masked, is the dump at ec8cf4a without its b3 lines, and at b334b23 with them (plus the TB1-SHARE-FAIL-1 and B3-PAIR-LABELS-1 lines)', () => {
  assert.equal(sha256(maskDump(withoutB3(failureDump()))), '68d7ec87adc7be6749303bc123eb2fd7bf313882fa31cfe840b1a0460963162b');
  assert.equal(sha256(maskDump(failureDump())), 'cd273ca7dbecf5745673f1fde743d21fff95a9043871e0113c372d21a52c084b');
});

const TB1_LINES = [
  '    // TB1-SHARE-FAIL-1: a sharers-phase failure prints which sharer, receiver and check tripped and the',
  '    // measured counts (b3diag.tb1Failure, closed vocabulary only); any other error prints nothing here.',
  '    const tb1 = b3diag.tb1Failure(error);',
  '    if (tb1) console.log(tb1);',
];
const withoutTb1 = text => text.split('\n').filter(line => !TB1_LINES.includes(line)).join('\n');

test('TB1-SHARE-FAIL-1: the failure dump minus its three new lines is byte-identical to the dump at ec8cf4a (without b3 lines) and at b334b23 (with them)', () => {
  // Read without the B3-PAIR-LABELS-1 line (exactly PAIR_DUMP_LINES; its own test proves that is the only other change).
  const dump = withoutPairDump(failureDump());
  assert.equal(dump.split('\n').length - withoutTb1(dump).split('\n').length, TB1_LINES.length);
  assert.equal(sha256(maskDump(withoutB3(withoutTb1(dump)))), '69043408f2359fb74fa9109ef11c439a7ea98c88d56c3d533176e29525c6f75f');
  assert.equal(sha256(maskDump(withoutTb1(dump))), 'd9050272bfe8094b8419d7b986107e899477f34fc21ec1d1f6930f4abe410e9e');
  // The new lines sit right after b3?.stop() and before the per-browser loop, and print through console.log.
  assert.match(dump, /b3\?\.stop\(\);\n {4}\/\/ TB1-SHARE-FAIL-1[^\n]*\n[^\n]*\n {4}const tb1 = b3diag\.tb1Failure\(error\);\n {4}if \(tb1\) console\.log\(tb1\);\n {4}for \(let i = 0;/);
});

test('B3-PAIR-LABELS-1: the failure dump minus exactly its one new line is byte-identical to the dump pinned at 2d6376e7, and the line sits right after finishOnce', () => {
  const dump = failureDump();
  assert.equal(dump.split('\n').length - withoutPairDump(dump).split('\n').length, PAIR_DUMP_LINES.length);
  assert.equal(sha256(maskDump(withoutB3(withoutPairDump(dump)))), '43c5de50fbdda93da633bf4a1853f3f7da8d27958acc865ce28cbf79116ceffc');
  assert.equal(sha256(maskDump(withoutPairDump(dump))), 'f1394017fe5b86028a0207639c41abb4ad94ecf61b2db9a9763303f20fa8b710');
  // After the b3 capture has printed and before the rethrow; outside the per-browser loop that the SE3 dump test runs.
  assert.match(dump, /\n {4}await b3\?\.finishOnce\('fail', error\);\n {4}await pairLog\.print\(pages, 'failure'\);\n$/);
  assert.ok(!PAIR_DUMP_LINES.some(line => line.includes('console.error(')), 'the pair rows go to stdout');
});

test('TB1-SHARE-FAIL-1: tb1Failure names the sharer, receiver and check and prints the readings as counts, never the message', () => {
  const addr = `${[10, 0, 0, 9].join('.')}:4443`;
  const token = 'Qz7kLm2pX9';
  const reading = (mid, samples, level, frames, els, key = true) => ({ audio: { mid, samples, level, decodedKey: key, els }, video: { mid: mid.replace('a', 'v'), frames } });
  const seen = JSON.stringify({
    before: reading('s1a', 1200, 0.0421, 30, [{ paused: false, muted: false, readyState: 4, time: 1.5 }]),
    prev: null,
    now: reading(`sa ${addr} ${token}`, 1300.6, 0, 31, [], false),
  });
  const now = () => new Date('2026-10-25T08:30:00.123Z');
  const line = b3diag.tb1Failure({ message: `browser 1 is not decoding Sharer A's share video: ${seen}` }, now);
  assert.equal(line, 'T-B1 failure at=2026-10-25 08:30:00.123 UTC check=video-not-decoding sharer=sharer-a receiver=b1 before=samples:1200,level:42,frames:30,amid:slot,vmid:slot,key:1,els:1,play:1 prev=none now=samples:1301,level:0,frames:31,amid:other,vmid:other,key:0,els:0,play:0');
  for (const s of [addr, token, 'is not decoding', seen.slice(0, 20)]) assert.ok(!line.includes(s), `leaked ${s}`);
  assert.equal(b3diag.tb1Failure({ message: `Sharer B: no outbound share stream on sa and sv ({"sa":${token.length}})` }, now), 'T-B1 failure at=2026-10-25 08:30:00.123 UTC check=share-stream sharer=sharer-b receiver=n/a sa=1 sv=0');
  assert.equal(b3diag.tb1Failure({ message: `Sharer A never received Sharer B's share: not json` }, now), 'T-B1 failure at=2026-10-25 08:30:00.123 UTC check=never-received sharer=sharer-b receiver=sharer-a before=none prev=none now=none');
  for (const check of ['sound-off-slot', 'video-off-slot', 'sound-not-playing', 'no-single-element']) {
    const text = { 'sound-off-slot': "got Sharer A's share sound off a share slot", 'video-off-slot': "got Sharer A's share video off a share slot", 'sound-not-playing': "is not playing Sharer A's share sound", 'no-single-element': "has no one unmuted element playing Sharer A's share sound" }[check];
    assert.match(b3diag.tb1Failure({ message: `browser 0 ${text}: {}` }, now), new RegExp(`^T-B1 failure at=\\S+ \\S+ UTC check=${check} sharer=sharer-a receiver=b0 before=none prev=none now=none$`));
  }
  // The finished line goes through the redactor: an injected one sees exactly the line, and its result is what comes back.
  const seenByRedactor = [];
  const spy = l => { seenByRedactor.push(l); return `R:${l.length}`; };
  assert.equal(b3diag.tb1Failure({ message: `browser 0 never received Sharer B's share: {}` }, now, spy), `R:${seenByRedactor[0].length}`);
  assert.deepEqual(seenByRedactor, ['T-B1 failure at=2026-10-25 08:30:00.123 UTC check=never-received sharer=sharer-b receiver=b0 before=none prev=none now=none']);
  assert.equal(b3diag.tb1Failure({ message: `something else with ${addr}` }), null);
  assert.equal(b3diag.tb1Failure(new TypeError('x')), null);
  assert.equal(b3diag.tb1Failure(null), null);
  assert.equal(b3diag.tb1Failure({ get message() { throw new Error('no'); } }), null);
});

test('SE3: the media stats and e2ee drop stats statements are byte-identical to b334b23', () => {
  const dump = failureDump();
  const start = dump.indexOf('        console.error(`browser ${i} media stats:');
  const end = dump.indexOf('}))}`);\n', start);
  assert.ok(start >= 0 && end > start, 'media stats statement not found');
  assert.equal(sha256(dump.slice(start, end + '}))}`);\n'.length)), 'ccf1b88ba9629ded814f9d95655a7748e9ccef924fff03986b5237328d9716f7');
  assert.equal(sha256(`${smokeLine('        console.error(`browser ${i} e2ee drop stats:')}\n`), '02b8fd85cfe83a0a7d0b8e0f237197449a71e7f14cb8e65f913746fc5d29de3a');
});

test('SE3: the pageerror handler and the outer catch differ from b334b23 only by the approved safe formatting', () => {
  assert.equal(maskOnce(smokeLine("page.on('pageerror'"), SE3_NEW.pageerror, '@@SE3-PAGEERROR@@'), "    page.on('pageerror', e => console.error(@@SE3-PAGEERROR@@));");
  assert.equal(maskOnce(smokeLine('})().catch('), SE3_NEW.outer, '@@SE3-OUTER@@'), '})().catch(error => { console.error(@@SE3-OUTER@@); process.exitCode = 1; });');
});

test('SE3: the smoke writes to stderr only at its six reviewed console.error sites', () => {
  assert.equal(smoke.split('console.error(').length - 1, 6);
  for (const needle of ["page.on('pageerror'", '`browser ${i} status and log:', '`browser ${i} remote ICE candidates:', '`browser ${i} media stats:', '`browser ${i} e2ee drop stats:', '})().catch(']) {
    assert.ok(smokeLine(needle).includes('console.error('), `${needle}: not a console.error site`);
  }
  assert.doesNotMatch(smoke, /process\.stderr|console\.(warn|trace|dir|assert)\(|\.on\(['"]console['"]/);
});

test('B3-MEDIA-1: the B3 measure itself is unchanged', () => {
  assert.match(smoke, /\n {2}const FRESH_FRAMES = 15; \/\/ ~0\.6s of video at the fake device's rate\.\n/);
  assert.match(smoke, /if \(entry\.type === 'inbound-rtp' && entry\.kind === 'video'\) byStream\[entry\.ssrc\] = entry\.framesDecoded \|\| 0;/);
});

test('B3-MEDIA-1: the diagnostics module has no waits or assertions and reads no descriptions, candidates or credentials', () => {
  const code = readFileSync(join(__dirname, 'lib', 'b3-diag.cjs'), 'utf8').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
  for (const word of ['waitFor', 'assert', 'localDescription', 'remoteDescription', '.sdp', 'candidate', 'ufrag', 'networkInterfaces', 'page.url']) {
    assert.ok(!code.includes(word), `b3-diag.cjs must not use ${word}`);
  }
});

const b3diag = require('./lib/b3-diag.cjs');

test('B3-MEDIA-1: a counter that falls is a reset and a missing reading is n/a, never a zero', () => {
  assert.equal(b3diag.counterDelta(5, 9), 4);
  assert.equal(b3diag.counterDelta(9, 5), 'reset(9->5)');
  assert.equal(b3diag.counterDelta('n/a', 3), 'n/a');
  assert.equal(b3diag.counterDelta(undefined, 3), 'n/a');
});

test('B3-MEDIA-1: stats entries that appear or disappear are reported as new or gone', () => {
  const s = (...ids) => ({ pcs: [{ pc: 'pc1', inbound: ids.map(id => ({ statsId: id, ssrc: id, kind: 'video', framesDecoded: 10 })) }] });
  const rows = b3diag.diffEntries(s('A', 'B'), s('B', 'C'), 'inbound', ['framesDecoded']);
  assert.deepEqual(rows.map(r => [r.statsId, r.status]).sort(), [['A', 'gone'], ['B', 'same'], ['C', 'new']]);
  assert.equal(rows.find(r => r.statsId === 'B').framesDecoded, 0);
  assert.equal(rows.find(r => r.statsId === 'C').framesDecoded, 'n/a');
});

// Synthetic samples for one survivor (browser 0): the receiver, track and SSRC are replaced
// during the window, the harness keeps watching the old SSRC, and the epoch moves 2 -> 3.
function synthetic({ replace, e2ee = { decoded: 10, unknownEpoch: 0 }, epochAfter = '3' }) {
  const recv = (rx, track, ssrc, decoded, packets) => ({
    pc: 'pc1', signaling: 'stable', connection: 'connected',
    transceivers: [{ tr: 'tr1', mid: 'r0v', rx, rxTrack: track, rxKind: 'video', rxState: 'live', rxMuted: false, direction: 'recvonly', current: 'recvonly' }],
    inbound: [{ statsId: `IT${ssrc}`, ssrc, kind: 'video', mid: 'r0v', track, packetsReceived: packets, framesReceived: decoded, framesDecoded: decoded, keyFramesDecoded: 1 }],
    outbound: [],
  });
  const at = s => `2026-10-13T20:00:${s}${s.includes('.') ? '00' : '.000'}Z`;
  const ms = s => Date.parse(at(s));
  const sample = (s, label, pc, epoch, extra = {}) => ({ at: at(s), label, host: { busyPct: 50, freeMB: 1000 }, per: { 0: { t: 0, epoch, pcCount: 1, pcs: [pc], e2ee: extra.e2ee ?? e2ee, events: extra.events ?? [], drainedAt: ms(s) } } });
  const later = replace ? recv('rx2', 'track2', 222, 50, 900) : recv('rx1', 'track1', 111, 160, 1900);
  return {
    samples: [
      sample('10', 'pre-leave', recv('rx1', 'track1', 111, 100, 1000), '2', { events: [{ t: ms('10'), ev: 'watch', pc: 'pc1', state: 'stable' }] }),
      sample('12', 'tick', recv('rx1', 'track1', 111, 120, 1200), epochAfter, { events: [{ t: ms('11.2'), ev: 'remote-applied', pc: 'pc1', type: 'offer', ok: true, state: 'have-remote-offer' }, { t: ms('11.3'), ev: 'local-applied', pc: 'pc1', type: 'implicit', ok: true, state: 'stable' }] }),
      sample('14', 'tick', later, epochAfter, { e2ee: e2ee === null ? null : { decoded: 40, unknownEpoch: 1 } }),
      sample('16', 'final', later, epochAfter, { e2ee: e2ee === null ? null : { decoded: 40, unknownEpoch: 1 } }),
    ],
    marks: [
      { at: at('10.5'), name: 'capture-start', page: null, data: null, pageAt: { 0: ms('10.5') } },
      { at: at('11'), name: 'leave-clicked', page: null, data: null },
      { at: at('11.5'), name: 'epoch-page0', page: 0, data: 3 },
      { at: at('11.9'), name: 'window-start', page: 0, data: { 111: 120 } },
      { at: at('15'), name: 'window-end', page: 0, data: { best: 0, fresh: 0 }, pageAt: { 0: ms('15') } },
    ],
  };
}
const answers = run => Object.fromEntries(b3diag.nineQuestions(run.samples, run.marks, 0).map(a => [a.q.split(' ')[0], a.answer]));

test('B3-MEDIA-1: replaced receiver, track and SSRC are reported as changed, and the old SSRC is not read as a zero', () => {
  const a = answers(synthetic({ replace: true }));
  assert.equal(a.Q1, 'yes');
  assert.equal(a.Q2, 'yes');
  assert.equal(a.Q3, 'no');
  assert.equal(a.Q4, 'yes');
  assert.match(a.Q5, /^no same-object reading/);
  assert.match(a.Q6, /^no same-object reading/);
  assert.equal(a.Q7, 'yes');
  assert.equal(a.Q8, 'yes');
  assert.equal(a.Q9, 'yes');
});

test('B3-MEDIA-1: a stable receiver that keeps decoding answers no change and yes to Q5 and Q6', () => {
  const a = answers(synthetic({ replace: false }));
  assert.deepEqual([a.Q1, a.Q2, a.Q3, a.Q4, a.Q5, a.Q6], ['no', 'no', 'no', 'no', 'yes', 'yes']);
});

test('B3-MEDIA-1: missing E2EE stats and a missing epoch are n/a, never a change or a completed transition', () => {
  const run = synthetic({ replace: false, e2ee: null, epochAfter: null });
  const a = answers(run);
  assert.equal(a.Q7, 'n/a');
  assert.equal(a.Q8, 'n/a');
});

test('B3-MEDIA-1: printed lines carry no private IPv4 literal', () => {
  // Built at run time so this file holds no private IPv4 literal for the repository scrub.
  const [a, b, c] = [[192, 168, 1, 50], [10, 0, 0, 7], [172, 20, 3, 4]].map(parts => parts.join('.'));
  assert.equal(b3diag.redact(`x ${a} y ${b} z ${c} w 8.8.8.8`), 'x [LAN-REDACTED] y [LAN-REDACTED] z [LAN-REDACTED] w 8.8.8.8');
});

// B3R-02 (Head PM review of 94ab5b3): Q9 must pair an offer and an answer on the same actual
// connection inside the removal interval, and must say n/a when coverage is missing.
const q9at = s => `2026-10-13T21:00:${s}Z`;
const q9ms = s => Date.parse(q9at(s));
function q9(pcs, events, { start = true, final = true, finalAt = '15.500', dropped = 0 } = {}) {
  const own = [
    { at: q9at('10.000'), label: 'pre-leave', d: { pcs: pcs.map(pc => ({ pc })), events: events.filter(e => e.t < q9ms('11.000')), eventsDropped: 0 } },
    { at: q9at(finalAt), label: final ? 'final' : 'tick', d: { pcs: pcs.map(pc => ({ pc })), events: events.filter(e => e.t >= q9ms('11.000')), eventsDropped: dropped, drainedAt: q9ms(finalAt) } },
  ];
  const marks = [{ at: q9at('11.000'), name: 'leave-clicked', page: null, data: null }, { at: q9at('15.000'), name: 'window-end', page: 0, data: null, pageAt: { 0: q9ms('15.000') } }];
  if (start) marks.unshift({ at: q9at('10.500'), name: 'capture-start', page: null, data: null, pageAt: { 0: q9ms('10.500') } });
  return b3diag.offerAnswer(own, marks, 0);
}
const watch = (pc, s = '10.000') => ({ t: q9ms(s), ev: 'watch', pc, state: 'stable' });
const applied = (pc, s, ev, type, ok = true) => ({ t: q9ms(s), ev, pc, type, ok, ...(ok ? {} : { error: 'InvalidStateError' }) });

test('B3R-02: an offer on one connection and an answer or rollback on another is not an applied offer/answer', () => {
  const crossAnswer = q9(['pc1', 'pc2'], [watch('pc1'), watch('pc2'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc2', '12.300', 'local-applied', 'answer')]);
  assert.equal(crossAnswer.answer, 'no');
  assert.match(crossAnswer.evidence, /pc1 unanswered/);
  const crossRollback = q9(['pc1', 'pc2'], [watch('pc1'), watch('pc2'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc2', '12.300', 'remote-applied', 'rollback')]);
  assert.equal(crossRollback.answer, 'no');
});

test('B3R-02: no peer connection observed is n/a, never no', () => {
  assert.equal(q9([], []).answer, 'n/a');
  assert.match(q9([], []).evidence, /no peer connection observed/);
});

test('B3R-02: an offer then an answer on the same connection is an applied offer/answer', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.200', 'local-applied', 'implicit')]);
  assert.equal(r.answer, 'yes');
  assert.match(r.evidence, /pc1 offer 21:00:12\.000 answer 21:00:12\.200/);
});

test('B3R-02: a rolled-back offer is not an applied offer/answer, even if the connection then applies a local description', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.100', 'remote-applied', 'rollback'), applied('pc1', '12.200', 'local-applied', 'implicit')]);
  assert.equal(r.answer, 'no');
  assert.match(r.evidence, /pc1 rolled back/);
});

test('B3R-02: a failed answer is not an applied offer/answer', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.200', 'local-applied', 'implicit', false)]);
  assert.equal(r.answer, 'no');
});

test('B3R-02: a connection watched only after capture start, or dropped events, make absence n/a', () => {
  const late = q9(['pc1'], [watch('pc1', '11.500')]);
  assert.equal(late.answer, 'n/a');
  assert.match(late.evidence, /after capture start/);
  const dropped = q9(['pc1'], [watch('pc1')], { dropped: 3 });
  assert.equal(dropped.answer, 'n/a');
  assert.match(dropped.evidence, /events dropped/);
});

test('B3R-FP-01: without a capture-start mark there is no interval start, so Q9 is n/a', () => {
  const r = q9(['pc1'], [watch('pc1')], { start: false });
  assert.equal(r.answer, 'n/a');
  assert.match(r.evidence, /capture start not marked/);
});

test('B3R-FP-01: a final drain taken before the interval end does not count as full observation', () => {
  const r = q9(['pc1'], [watch('pc1')], { finalAt: '14.000' });
  assert.equal(r.answer, 'n/a');
  assert.match(r.evidence, /precedes the interval end/);
});

test('B3R-FP-01: without a final drain after the interval end, full observation cannot be claimed', () => {
  const r = q9(['pc1'], [watch('pc1')], { final: false });
  assert.equal(r.answer, 'n/a');
  assert.match(r.evidence, /no final drain of this page/);
});

test('B3R-02: a fully watched connection with no offer in the interval is no', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '09.000', 'remote-applied', 'offer'), applied('pc1', '09.100', 'local-applied', 'implicit')]);
  assert.equal(r.answer, 'no');
  assert.match(r.evidence, /fully observed/);
});

test('B3R-02: the page collector records which description type was applied, never the description', async () => {
  const pc = {
    signalingState: 'stable',
    addEventListener() {},
    getTransceivers: () => [],
    setRemoteDescription(desc) { this.signalingState = 'have-remote-offer'; return Promise.resolve(desc && 'applied'); },
    setLocalDescription() { this.signalingState = 'stable'; return Promise.resolve(); },
  };
  const hadWindow = 'window' in globalThis;
  globalThis.window = { __testPCs: [pc] };
  try {
    b3diag.pageInstall();
    assert.equal(await pc.setRemoteDescription({ type: 'offer', sdp: 'v=0 PRIVATE-DESCRIPTION-TEXT' }), 'applied');
    await pc.setLocalDescription();
    await new Promise(resolve => setTimeout(resolve, 0));
    const events = window.__b3.events;
    assert.deepEqual(events.map(e => [e.ev, e.pc, e.type, e.ok]), [['watch', 'pc1', undefined, undefined], ['remote-applied', 'pc1', 'offer', true], ['local-applied', 'pc1', 'implicit', true]]);
    assert.ok(!JSON.stringify(events).includes('PRIVATE-DESCRIPTION-TEXT'), 'the description text must never be recorded');
  } finally {
    if (hadWindow) delete globalThis.window.__b3; else delete globalThis.window;
  }
});

// B3R-FP-01: lifecycle of the real create()/finish() with a fake page whose evaluate runs the
// collector in this process, so the capture boundaries are exercised end to end.
class FakePC extends EventTarget {
  constructor() { super(); this.signalingState = 'stable'; this.connectionState = 'connected'; }
  getTransceivers() { return []; }
  async getStats() { return new Map(); }
  async setRemoteDescription(desc) { this.signalingState = desc && desc.type === 'rollback' ? 'stable' : 'have-remote-offer'; }
  async setLocalDescription() { this.signalingState = 'stable'; }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// Like Playwright, run a page function from its source text in a separate context that has only
// the page's globals, so page code that reaches for a Node-side helper fails here as in Chrome.
const vm = require('node:vm');
const inPage = (fn, arg) => vm.runInContext(`(${fn.toString()})`, vm.createContext({ window: globalThis.window, document: globalThis.document, performance: globalThis.performance }))(arg);
async function withFakePage(body, { hold = null, log = null } = {}) {
  const hadWindow = 'window' in globalThis, hadDocument = 'document' in globalThis;
  const pc = new FakePC();
  globalThis.window = { __testPCs: [pc] };
  globalThis.document = { querySelector: () => ({ getAttribute: () => '3' }) };
  const lines = [];
  const page = {
    async evaluate(fn, arg) {
      const result = await inPage(fn, arg);
      // A held sample has already drained the page's events and is still collecting.
      if (hold && hold.armed && fn === b3diag.pageSample) { hold.armed = false; await new Promise(resolve => { hold.release = resolve; }); }
      return result;
    },
  };
  const api = b3diag.create({ pages: [page], survivors: [0], intervalMs: 5, log: log || (line => lines.push(line)) });
  try {
    await body({ pc, api, lines });
  } finally {
    api.stop();
    if (!hadWindow) delete globalThis.window;
    if (!hadDocument) delete globalThis.document;
  }
}
const q9Line = lines => lines.find(line => line.startsWith('B3Q b0 Q9'));
const negotiate = async pc => { await pc.setRemoteDescription({ type: 'offer' }); await pc.setLocalDescription(); await pause(2); };

test('B3R-FP-01: negotiation the leave triggers before the click resolves is inside the interval', async () => {
  await withFakePage(async ({ pc, api, lines }) => {
    await api.install();
    await api.sample('pre-leave');
    await api.markPage('capture-start');
    await pause(5);
    await negotiate(pc); // the server re-offers while the click is still resolving
    api.mark('leave-clicked');
    await pause(5);
    await api.markPage('window-end', 0);
    await api.finish('test');
    assert.match(q9Line(lines), /: yes :: pc1 offer /);
  });
});

test('B3R-FP-01: events applied after the last periodic sample are read by the final drain', async () => {
  await withFakePage(async ({ pc, api, lines }) => {
    await api.install();
    await api.sample('pre-leave');
    await api.markPage('capture-start');
    api.mark('leave-clicked');
    await api.sample('tick'); // the last periodic sample
    await pause(5);
    await negotiate(pc);
    await api.markPage('window-end', 0);
    await api.finish('test');
    assert.match(q9Line(lines), /: yes :: pc1 offer /);
    assert.equal(api.samples.at(-1).label, 'final');
  });
});

test('B3R-FP-01: a sample still collecting when capture ends is awaited before the final drain and print', async () => {
  const hold = { armed: false, release: null };
  await withFakePage(async ({ pc, api, lines }) => {
    await api.install();
    await api.sample('pre-leave');
    await api.markPage('capture-start');
    api.mark('leave-clicked');
    await pause(5);
    await negotiate(pc);
    hold.armed = true;
    api.run();
    while (!hold.release) await pause(2); // a tick has drained the events and is still collecting
    await api.markPage('window-end', 0);
    const done = api.finish('test');
    await pause(10);
    hold.release();
    await done;
    assert.deepEqual(api.samples.map(s => s.label).slice(-2), ['tick', 'final']);
    assert.match(q9Line(lines), /: yes :: pc1 offer /);
  }, { hold });
});

test('B3R-FP-01: finishOnce never rejects, so the smoke rethrows its own error', async () => {
  let calls = 0;
  await withFakePage(async ({ api }) => {
    await api.install();
    await api.sample('pre-leave');
    await assert.doesNotReject(api.finishOnce('fail', new Error('original smoke error')));
    assert.ok(calls > 0, 'printing was attempted');
  }, { log: () => { calls++; if (calls === 1) throw new Error('log failed'); } });
});

test('OD57: the timeline prints per-sample PLI and FIR deltas for inbound and outbound RTP, and keyframes encoded for outbound', () => {
  const sample = (pli, fir, kfe) => ({
    at: '2026-10-13T21:00:00.000Z', label: 'tick', host: { busyPct: 1, freeMB: 1 },
    per: { 0: { epoch: '3', pcCount: 1, e2ee: null, events: [], pcs: [{
      pc: 'pc1', signaling: 'stable', connection: 'connected', transceivers: [],
      inbound: [{ statsId: 'IT1', ssrc: 1, kind: 'video', mid: 'r0v', track: 'track1', packetsReceived: 0, framesReceived: 0, framesDecoded: 0, framesDropped: 0, keyFramesDecoded: 0, pliCount: pli, firCount: fir }],
      outbound: [{ statsId: 'OT1', ssrc: 2, kind: 'video', mid: 'video', packetsSent: 0, framesEncoded: 0, framesSent: 0, keyFramesEncoded: kfe, pliCount: pli + 1, firCount: 'n/a', qualityLimitationReason: 'none' }],
    }] } },
  });
  const lines = b3diag.timelineLines([sample(3, 0, 10), sample(5, 1, 12)], [0]);
  const inbound = lines.filter(line => line.startsWith('B3   in ')).at(-1);
  const outbound = lines.filter(line => line.startsWith('B3   out ')).at(-1);
  assert.match(inbound, / pli=2 fir=1(\s|$)/);
  assert.match(outbound, / kfe=2 pli=2 fir=n\/a(\s|$)/);
});

// B3-CAP-SEC-01 (sec rev first pass, Head PM challenge at b15b284): the page drains its event
// buffer last, after the sample's awaits, and Q9 uses that drain stamp as the interval end when
// the page never reached window-end.
test('B3-CAP-SEC-01: events applied while the final sample awaits stats are in that sample, also without a window-end', async () => {
  await withFakePage(async ({ pc, api, lines }) => {
    await api.install();
    await api.sample('pre-leave');
    await pause(5);
    await api.markPage('capture-start');
    api.mark('leave-clicked');
    // The smoke fails before window-end; during the final sample's getStats the page applies an
    // offer and its answer.
    let releaseStats;
    pc.getStats = () => new Promise(resolve => { releaseStats = () => resolve(new Map()); });
    const done = api.finish('fail');
    while (!releaseStats) await pause(1);
    await negotiate(pc);
    releaseStats();
    await done;
    assert.ok(api.samples.at(-1).per[0].events.some(e => e.ev === 'local-applied'), 'the answer is in the final sample');
    assert.match(q9Line(lines), /: yes :: pc1 offer /);
  });
});

test('B3-CAP-SEC-01: a final sample without a recorded drain time cannot claim full observation', () => {
  const r = q9(['pc1'], [watch('pc1')]);
  assert.equal(r.answer, 'no');
  const own = [
    { at: q9at('10.000'), label: 'pre-leave', d: { pcs: [{ pc: 'pc1' }], events: [watch('pc1')], eventsDropped: 0 } },
    { at: q9at('15.500'), label: 'final', d: { pcs: [{ pc: 'pc1' }], events: [], eventsDropped: 0 } },
  ];
  const marks = [{ at: q9at('10.500'), name: 'capture-start', page: null, data: null, pageAt: { 0: q9ms('10.500') } }, { at: q9at('15.000'), name: 'window-end', page: 0, data: null, pageAt: { 0: q9ms('15.000') } }];
  const missing = b3diag.offerAnswer(own, marks, 0);
  assert.equal(missing.answer, 'n/a');
  assert.match(missing.evidence, /final drain time not recorded/);
});

test('B3-CAP-SEC-01: with two survivors, a page drained before the other finishes ends its interval at its own drain', async () => {
  const hadWindow = 'window' in globalThis, hadDocument = 'document' in globalThis;
  const pcs = [new FakePC(), new FakePC()];
  const windows = pcs.map(pc => ({ __testPCs: [pc] }));
  globalThis.document = { querySelector: () => ({ getAttribute: () => '3' }) };
  const pages = windows.map(win => ({ async evaluate(fn, arg) { globalThis.window = win; return inPage(fn, arg); } }));
  const lines = [];
  const api = b3diag.create({ pages, survivors: [0, 1], intervalMs: 5, log: line => lines.push(line) });
  try {
    await api.install();
    await api.sample('pre-leave');
    await pause(5);
    await api.markPage('capture-start');
    api.mark('leave-clicked');
    let releaseStats;
    pcs[1].getStats = () => new Promise(resolve => { releaseStats = () => resolve(new Map()); });
    const done = api.finish('fail'); // no window-end: the smoke failed earlier
    while (!releaseStats) await pause(1); // page 0 is already drained; page 1 is still collecting
    const negotiatedFrom = performance.timeOrigin + performance.now(); // the page clock, as Q9 uses
    await negotiate(pcs[0]); // too late for page 0's drain
    releaseStats();
    await done;
    const line = lines.find(l => l.startsWith('B3Q b0 Q9'));
    const end = Date.parse(/\.\.(\S+) \(final drain\)/.exec(line)[1]);
    assert.ok(end < negotiatedFrom, 'page 0 interval ends at its own drain, before the late negotiation');
    assert.match(line, /: no :: fully observed: no offer applied/);
  } finally {
    api.stop();
    if (!hadWindow) delete globalThis.window;
    if (!hadDocument) delete globalThis.document;
  }
});

test('B3-CAP-SEC-01: Q9 compares only page-clock stamps; a boundary without one on this page is n/a or a gap', () => {
  const own = [
    { at: q9at('10.000'), label: 'pre-leave', d: { pcs: [{ pc: 'pc1' }], events: [watch('pc1')], eventsDropped: 0 } },
    { at: q9at('15.500'), label: 'final', d: { pcs: [{ pc: 'pc1' }], events: [], eventsDropped: 0, drainedAt: q9ms('15.500') } },
  ];
  const start = { at: q9at('10.500'), name: 'capture-start', page: null, data: null, pageAt: { 0: q9ms('10.500') } };
  const end = { at: q9at('15.000'), name: 'window-end', page: 0, data: null, pageAt: { 0: q9ms('15.000') } };
  assert.equal(b3diag.offerAnswer(own, [start, end], 0).answer, 'no');
  const startOnly = b3diag.offerAnswer(own, [{ ...start, pageAt: {} }, end], 0);
  assert.equal(startOnly.answer, 'n/a');
  assert.match(startOnly.evidence, /capture start not stamped on this page/);
  const endOnly = b3diag.offerAnswer(own, [start, { ...end, pageAt: {} }], 0);
  assert.equal(endOnly.answer, 'n/a');
  assert.match(endOnly.evidence, /window end not stamped on this page/);
});

test('B3-CAP-SEC-01: boundaries are stamped on the page clock, so a page clock 60 s behind Node still pairs its events', async () => {
  const realPerformance = globalThis.performance;
  // The page's clock (events, drains, boundary stamps) runs 60 s behind this process's Date.
  const skewed = { timeOrigin: realPerformance.timeOrigin - 60000, now: () => realPerformance.now() };
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: skewed });
  try {
    await withFakePage(async ({ pc, api, lines }) => {
      await api.install();
      await api.sample('pre-leave');
      await api.markPage('capture-start');
      api.mark('leave-clicked');
      await pause(5);
      await negotiate(pc);
      await api.markPage('window-end', 0);
      await api.finish('test');
      assert.match(q9Line(lines), /: yes :: pc1 offer /);
    });
  } finally {
    Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: realPerformance });
  }
});

// B3-SEC01-F1 (sec rev at e4eb6c9): error text and URLs never reach the diagnostic output.
// Synthetic markers only; nothing here is a real invite, token or address.
const SYNTHETIC_LINK = ['https:', '', 'example.invalid', 'room', 'abc#v1SYNTHETICFRAGMENT'].join('/');
const SYNTHETIC_SECRET = 'SYNTHETIC_SECRET_VALUE';
const leaked = text => ['example.invalid', 'SYNTHETICFRAGMENT', SYNTHETIC_SECRET].filter(marker => text.includes(marker));

test('B3-SEC01-F1: the redactor removes URLs, invite fragments and token-like pairs', () => {
  const out = b3diag.redact(`navigation failed: ${SYNTHETIC_LINK} then #v1SYNTHETICFRAGMENT and token=${SYNTHETIC_SECRET}`);
  assert.deepEqual(leaked(out), []);
  assert.match(out, /\[URL-REDACTED\]/);
  assert.match(out, /token=\[REDACTED\]/);
});

test('B3-SEC01-F1: a failing smoke error and a failing page read print only error class names', async () => {
  await withFakePage(async ({ api, lines }) => {
    await api.install();
    await api.sample('pre-leave');
    await api.markPage('capture-start');
    // From here the page cannot be read, with an error whose message carries a link and a token.
    const failing = new TypeError(`page closed while at ${SYNTHETIC_LINK} token=${SYNTHETIC_SECRET}`);
    const original = new Error(`navigation failed: ${SYNTHETIC_LINK}?token=${SYNTHETIC_SECRET}`);
    globalThis.window.__testPCs = { [Symbol.iterator]() { throw failing; } };
    await api.finishOnce('fail', original);
    const text = lines.join('\n');
    assert.deepEqual(leaked(text), []);
    assert.match(lines[0], /\(fail: Error\)/);
    assert.match(text, /unavailable: TypeError/);
  });
});

test('B3-SEC01-F1: errorName returns a plain class name and nothing else', () => {
  assert.equal(b3diag.errorName(new TypeError('x')), 'TypeError');
  assert.equal(b3diag.errorName(Object.assign(new Error('x'), { name: `Error ${SYNTHETIC_LINK}` })), 'Error');
  assert.equal(b3diag.errorName('a string'), 'Error');
});

// B3-SEC01-F2: a completed offer/answer stays recorded when a later offer follows.
test('B3-SEC01-F2: a completed offer/answer followed by another offer is still an applied offer/answer', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.200', 'local-applied', 'answer'), applied('pc1', '13.000', 'remote-applied', 'offer')]);
  assert.equal(r.answer, 'yes');
  assert.match(r.evidence, /pc1 offer 21:00:12\.000 answer 21:00:12\.200 \(then offer 21:00:13\.000 unanswered\)/);
  const two = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.200', 'local-applied', 'answer'), applied('pc1', '13.000', 'remote-applied', 'offer'), applied('pc1', '13.100', 'local-applied', 'implicit')]);
  assert.equal(two.answer, 'yes');
  assert.match(two.evidence, /answer 21:00:12\.200, pc1 offer 21:00:13\.000 answer 21:00:13\.100/);
});

test('B3-SEC01-F1: in-page stats and apply errors keep only a class name, also for thrown strings and nameless errors', async () => {
  for (const thrown of [`${SYNTHETIC_LINK} token=${SYNTHETIC_SECRET}`, { message: SYNTHETIC_SECRET }, Object.assign(new Error('x'), { name: SYNTHETIC_LINK })]) {
    await withFakePage(async ({ pc, api, lines }) => {
      pc.getStats = async () => { throw thrown; };
      pc.setRemoteDescription = async () => { throw thrown; };
      await api.install();
      await api.sample('pre-leave');
      await api.markPage('capture-start');
      await pc.setRemoteDescription({ type: 'offer' }).catch(() => {});
      await pause(2);
      await api.finish('test');
      const text = lines.join('\n');
      assert.deepEqual(leaked(text), [], JSON.stringify(thrown).slice(0, 40));
      assert.match(text, /stats-error:Error/, 'the page sample itself completed, with the error reduced to a class name');
      assert.match(text, /remote-applied pc1:offer:failed\(Error\)/);
    });
  }
});

test('B3-SEC01-F2: a completed pair followed by an offer that rolls back is still yes, with the rollback noted', () => {
  const r = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.200', 'local-applied', 'answer'), applied('pc1', '13.000', 'remote-applied', 'offer'), applied('pc1', '13.500', 'local-applied', 'rollback')]);
  assert.equal(r.answer, 'yes');
  assert.match(r.evidence, /pc1 offer 21:00:12\.000 answer 21:00:12\.200 \(then an offer rolled back\)/);
});

test('B3-SEC01-F2: a provisional answer neither completes a pair nor duplicates the final answer', () => {
  const both = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.100', 'local-applied', 'pranswer'), applied('pc1', '12.200', 'local-applied', 'answer')]);
  assert.equal(both.answer, 'yes');
  assert.equal((both.evidence.match(/pc1 offer /g) || []).length, 1);
  assert.match(both.evidence, /pc1 offer 21:00:12\.000 answer 21:00:12\.200;/);
  const provisional = q9(['pc1'], [watch('pc1'), applied('pc1', '12.000', 'remote-applied', 'offer'), applied('pc1', '12.100', 'local-applied', 'pranswer')]);
  assert.equal(provisional.answer, 'no');
  assert.match(provisional.evidence, /pc1 unanswered/);
});

// B3-F1F2-SEC-FP-01 (sec rev at 7e221d1): only a standard error class name is ever printed. A name
// that merely looks like one (letters and digits) can be a value from the room, so it prints as
// Error. Synthetic marker only, built at run time.
const NAME_MARKER = ['SYNTHETIC', 'ALPHANUMERIC', 'TOKEN'].join('');
const STANDARD_NAMES = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError',
  'AggregateError', 'TimeoutError', 'AbortError', 'InvalidStateError', 'NotAllowedError', 'NotFoundError', 'NetworkError',
  'OperationError', 'DataError', 'SecurityError', 'AssertionError'];
const named = name => Object.assign(new Error('synthetic'), { name });
// Inputs that must all print as Error: token-like and near-miss names, nameless and non-error
// values, a name that is not a string, and names whose read throws.
const oddErrors = () => [
  ['token-like name', named(NAME_MARKER)],
  ['lower-case standard name', named('typeerror')],
  ['standard name with a suffix', named(`TypeError${NAME_MARKER}`)],
  ['standard name with a space', named('TypeError ')],
  ['name as a String object', named(new String('TypeError'))],
  ['nameless object', { message: NAME_MARKER }],
  ['thrown string', NAME_MARKER],
  ['null', null],
  ['undefined', undefined],
  ['number', 7],
  ['throwing getter', { get name() { throw new Error(NAME_MARKER); } }],
  ['throwing proxy', new Proxy({}, { get() { throw new Error(NAME_MARKER); } })],
];
// The name a check returns, or "threw" if the check itself throws, so a throw fails the assertion.
const nameOrThrow = (check, value) => { try { return check(value); } catch { return 'threw'; } };

test('B3-F1F2-SEC-FP-01: the printable error names are exactly the standard list', () => {
  assert.deepEqual([...b3diag.ERROR_NAMES], STANDARD_NAMES);
  assert.ok(Object.isFrozen(b3diag.ERROR_NAMES));
});

test('B3-F1F2-SEC-FP-01: errorName prints a standard name only, and Error for anything else', () => {
  for (const name of STANDARD_NAMES) assert.equal(b3diag.errorName(named(name)), name);
  for (const [label, value] of oddErrors()) assert.equal(nameOrThrow(b3diag.errorName, value), 'Error', label);
});

test('B3-F1F2-SEC-FP-01: the page-side check gives the same answer as errorName, and fails closed without the list', () => {
  const hadWindow = 'window' in globalThis, saved = globalThis.window;
  try {
    globalThis.window = { __testPCs: [] };
    inPage(b3diag.pageInstall, b3diag.ERROR_NAMES);
    const pageName = globalThis.window.__b3.errName;
    for (const name of STANDARD_NAMES) assert.equal(pageName(named(name)), name);
    for (const [label, value] of oddErrors()) {
      const page = nameOrThrow(pageName, value);
      assert.equal(page, 'Error', label);
      assert.equal(page, nameOrThrow(b3diag.errorName, value), `parity: ${label}`);
    }
    globalThis.window = { __testPCs: [] };
    inPage(b3diag.pageInstall);
    assert.equal(globalThis.window.__b3.errName(named('TypeError')), 'Error', 'no list passed: nothing is printable');
  } finally {
    if (hadWindow) globalThis.window = saved; else delete globalThis.window;
  }
});

test('B3-F1F2-SEC-FP-01: a token-like error name never reaches the header, the stats error, the apply error or a failed read', async () => {
  for (const [label, thrown] of [['token-like name', named(NAME_MARKER)], oddErrors().find(([label]) => label === 'throwing getter')]) {
    await withFakePage(async ({ pc, api, lines }) => {
      pc.getStats = async () => { throw thrown; };
      pc.setRemoteDescription = async () => { throw thrown; };
      await api.install();
      await api.sample('pre-leave');
      await api.markPage('capture-start');
      await pc.setRemoteDescription({ type: 'offer' }).catch(() => {});
      await pause(2);
      await api.sample('in-window');
      // From here the page cannot be read at all.
      globalThis.window.__testPCs = { [Symbol.iterator]() { throw thrown; } };
      await api.finishOnce('fail', named(NAME_MARKER));
      const text = lines.join('\n');
      assert.ok(!text.includes(NAME_MARKER), label);
      assert.match(lines[0], /\(fail: Error\)/, label);
      assert.match(text, /stats-error:Error/, label);
      assert.match(text, /remote-applied pc1:offer:failed\(Error\)/, label);
      assert.match(text, /unavailable: Error/, label);
    });
  }
});

test('B3-F1F2-SEC-FP-01: a standard error name is still printed by the page and by a failed install', async () => {
  await withFakePage(async ({ pc, api, lines }) => {
    pc.getStats = async () => { throw named('InvalidStateError'); };
    pc.setRemoteDescription = async () => { throw named('OperationError'); };
    await api.install();
    await api.sample('pre-leave');
    await api.markPage('capture-start');
    await pc.setRemoteDescription({ type: 'offer' }).catch(() => {});
    await pause(2);
    await api.finish('test');
    const text = lines.join('\n');
    assert.match(text, /stats-error:InvalidStateError/);
    assert.match(text, /remote-applied pc1:offer:failed\(OperationError\)/);
  });
  for (const [thrown, expected] of [[named('TimeoutError'), 'TimeoutError'], [named(NAME_MARKER), 'Error']]) {
    const lines = [];
    const page = { async evaluate() { throw thrown; } };
    const api = b3diag.create({ pages: [page], survivors: [0], intervalMs: 5, log: line => lines.push(line) });
    await api.install();
    api.print('test');
    const mark = lines.find(line => line.includes('install-failed'));
    assert.ok(mark && mark.endsWith(` b0 "${expected}"`), `${expected}: ${mark}`);
    assert.ok(!lines.join('\n').includes(NAME_MARKER));
  }
});

// SE3 (Kit B): page text, Playwright error text, candidates and credentials never reach stderr.
// Each site runs from the smoke's own source with fakes; every address-like value is built here
// at run time from documentation ranges, and a failed check names the item, never the output.
const se3Synthetic = () => {
  const v4 = [203, 0, 113, 77].join('.'), v4b = [198, 51, 100, 23].join('.'), v6 = ['2001', 'db8', '', '5e3'].join(':');
  const mdns = `${'5e3a'.repeat(4)}-synthetic.local`, ufrag = ['SYNTH', 'UFRAG', 'Q7'].join(''), pwd = ['SYNTH', 'PWD', 'X9Z'].join('');
  const turnUser = ['SYNTH', 'TURNUSER'].join(''), turnPass = ['SYNTH', 'TURNPASS'].join('');
  const url = ['https:', '', 'example.invalid', 'r', `SYNTHROOM#v1${'SYNTHINVITE'}`].join('/');
  const marker = ['SYNTHETIC', 'PAGE', 'TEXT'].join('');
  const candidates = [
    `a=candidate:1 1 udp 2122260223 ${v4} 54400 typ host generation 0 ufrag ${ufrag} network-id 1`,
    `a=candidate:2 1 UDP 1686052607 ${v4b} 61000 typ srflx raddr ${v4} rport 54400 generation 0 ufrag ${ufrag}`,
    `a=candidate:3 1 tcp 1518280447 ${v6} 9 typ host tcptype active generation 0`,
    `a=candidate:4 1 udp 2122194687 ${mdns} 50000 typ host generation 0`,
    `a=candidate:5 1 udp 41885439 ${v4b} 3478 typ relay raddr ${v4} rport 54400 ufrag ${ufrag} pwd ${pwd}`,
    `a=candidate:6 1 turns:${turnUser}:${turnPass}@${v4} 1 ${url} 1 typ ${marker}`,
    'a=candidate:7 1 udp',
    { toString: () => `${marker} ${v4}` },
  ];
  const text = `${marker} ${url} ${v4} ${v6} ${mdns} password=${pwd} ufrag=${ufrag}`;
  const items = [v4, v4b, v6, mdns, ufrag, pwd, turnUser, turnPass, url, 'example.invalid', 'SYNTHROOM', 'SYNTHINVITE', marker,
    '54400', '61000', '3478', '50000', '2122260223', 'a=candidate', 'raddr', 'rport', 'password'];
  return { candidates, text, items };
};
const assertNoSynthetic = (output, items, where) => {
  items.forEach((item, n) => assert.ok(!output.includes(item), `${where}: synthetic item ${n} reached stderr`));
};
const sameLine = (actual, expected, what) => assert.ok(actual === expected, `${what}: the printed line is not the expected safe line (not echoed)`);
const smokeCandidateSummary = () => {
  const start = smoke.indexOf('const CANDIDATE_TRANSPORTS = ');
  const end = smoke.indexOf('\n};\n', smoke.indexOf('const candidateSummary = '));
  assert.ok(start >= 0 && end > start, 'candidate summary not found');
  return vm.runInNewContext(`${smoke.slice(start, end + 3)}\ncandidateSummary`, {});
};
const se3Errors = text => [
  ['TypeError from the page', new TypeError(text), 'TypeError'],
  ['AssertionError', new assert.AssertionError({ message: text }), 'AssertionError'],
  ['Playwright-style TimeoutError', Object.assign(new Error(text), { name: 'TimeoutError' }), 'TimeoutError'],
  ['advertise-IP style Error', new Error(text), 'Error'],
  ['name carrying page text', Object.assign(new Error(text), { name: text }), 'Error'],
  ...oddErrors().map(([label, value]) => [label, value, 'Error']),
];

test('SE3: remote ICE candidates print only a count by transport and type from closed sets', () => {
  const summarise = smokeCandidateSummary();
  const candidateSummary = list => { try { return summarise(list); } catch { return 'threw'; } };
  const { candidates, items } = se3Synthetic();
  const summary = candidateSummary(candidates);
  assertNoSynthetic(summary, items, 'candidate summary');
  sameLine(summary, '8 (udp host 2, udp srflx 1, tcp host 1, udp relay 1, other other 2, udp other 1)', 'candidate summary');
  sameLine(candidateSummary(undefined), 'none captured', 'no candidates captured');
  sameLine(candidateSummary([]), '0', 'empty candidate list');
});

test('SE3: the failure dump prints no status, log or candidate text, and keeps the media and e2ee stats', async () => {
  const candidateSummary = smokeCandidateSummary();
  const { candidates, text, items } = se3Synthetic();
  const dump = failureDump();
  const loop = dump.slice(dump.indexOf('    for (let i = 0; i < pages.length; i++) {'), dump.indexOf('    await b3?.finishOnce'));
  assert.ok(loop.startsWith('    for (') && loop.includes('e2ee drop stats'), 'failure dump loop not found');
  const page = list => ({
    locator: selector => ({ textContent: async () => `${selector} ${text}` }),
    __candidates: list,
    evaluate: async fn => (String(fn).includes('__testPCs') ? [{ type: 'candidate-pair', state: 'succeeded', packetsSent: 5 }] : { decoded: 9, unknownEpoch: 0 }),
  });
  const lines = [];
  await vm.runInNewContext(`(async () => {\n${loop}})()`, { pages: [page(candidates), page(undefined)], candidateSummary, console: { error: (...a) => lines.push(a.join(' ')) } });
  assertNoSynthetic(lines.join('\n'), items, 'failure dump');
  assert.equal(lines.length, 8);
  sameLine(lines[0], 'browser 0 status and log: not printed (SE3)', 'status and log');
  sameLine(lines[1], 'browser 0 remote ICE candidates: 8 (udp host 2, udp srflx 1, tcp host 1, udp relay 1, other other 2, udp other 1)', 'candidates');
  sameLine(lines[2], 'browser 0 media stats: [{"type":"candidate-pair","state":"succeeded","packetsSent":5}]', 'media stats');
  sameLine(lines[3], 'browser 0 e2ee drop stats: {"decoded":9,"unknownEpoch":0}', 'e2ee stats');
  sameLine(lines[5], 'browser 1 remote ICE candidates: none captured', 'no candidates');
});

test('SE3: a page error prints only a closed-list class name, never its message', () => {
  const { text, items } = se3Synthetic();
  for (const [label, thrown, expected] of se3Errors(text)) {
    const handlers = {}, lines = [];
    vm.runInNewContext(smokeLine("page.on('pageerror'"), { page: { on: (event, fn) => { handlers[event] = fn; } }, index: 2, b3diag, console: { error: (...a) => lines.push(a.join(' ')) } });
    try { handlers.pageerror(thrown); } catch { lines.push('threw'); }
    assertNoSynthetic(lines.join('\n'), [...items, NAME_MARKER], label);
    sameLine(lines.join('\n'), `browser 2: page error (${expected})`, label);
  }
});

test('SE3: the outer catch prints only a closed-list class name and still fails the run', () => {
  const { text, items } = se3Synthetic();
  const line = smokeLine('})().catch(');
  const handler = line.slice(line.indexOf('error => {'), line.lastIndexOf(');'));
  for (const [label, thrown, expected] of se3Errors(text)) {
    const lines = [], proc = { exitCode: 0 };
    const onError = vm.runInNewContext(`(${handler})`, { b3diag, process: proc, console: { error: (...a) => lines.push(a.join(' ')) } });
    try { onError(thrown); } catch { lines.push('threw'); }
    assertNoSynthetic(lines.join('\n'), [...items, NAME_MARKER], label);
    sameLine(lines.join('\n'), `browser smoke failed (${expected})`, label);
    assert.equal(proc.exitCode, 1, label);
  }
});

// SMOKE-READY-1: the preflight the smoke runs before Chrome launches (scripts/lib/smoke-preflight.cjs).
// Each test gathers every case into one table and compares it whole, so a single failing case
// shows the full diff and every case is behind the test's one assertion.
const preflight = require('./lib/smoke-preflight.cjs');
const http = require('node:http');

const SR1_OUT = [
  /^preflight: test URL port \d+ matches HTTP_PORT \((environment|\.env|default)\)$/,
  /^preflight: meet-signal ready after \d+ ms$/,
];
const SR1_ERR = [
  /^preflight failed: port-mismatch \(test URL port \d+, HTTP_PORT \d+ from (environment|\.env|default)\)$/,
  /^preflight failed: port-config \((environment HTTP_PORT is not a port|\.env assigns HTTP_PORT more than once|\.env HTTP_PORT is not a plain HTTP_PORT=<port> line)\)$/,
  /^preflight failed: test-url \((not a valid URL|not http or https)\)$/,
  /^preflight failed: not-latch$/,
  /^preflight failed: not ready within 60 s \(last: (refused|timeout|network)\)$/,
  /^preflight failed: internal$/,
];
// The value a call returns, or the message it throws, so every case can sit in one table.
const outcome = f => { try { return f(); } catch (e) { return `throws: ${e && e.message}`; } };
const settle = async promise => { try { return await promise; } catch (e) { return `throws: ${e && e.message}`; } };

// A fake clock and fetch. Each scripted answer is a function of the path; anything thrown is a
// network failure. Requests cost `cost` ms and sleep advances the clock, so waits end on the deadline.
const fakeIo = (answer, { cost = 0 } = {}) => {
  const io = { t: 1000, calls: [], timeouts: [], sleeps: [] };
  io.now = () => io.t;
  io.sleep = async ms => { io.sleeps.push(ms); io.t += ms; };
  io.signalFor = ms => { io.timeouts.push(ms); return undefined; };
  io.fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    io.calls.push({ path, redirect: init.redirect });
    io.t += cost;
    const a = answer(path, io.calls.length);
    if (a instanceof Error) throw a;
    const body = Buffer.from(a.body || '');
    return { status: a.status, headers: { get: k => (k === 'content-type' ? a.type || null : null) }, arrayBuffer: async () => body };
  };
  return io;
};
const refused = () => Object.assign(new TypeError('fetch failed SECRET-TEXT'), { cause: { code: 'ECONNREFUSED' } });
const LATCH_PAGE = { status: 200, type: 'text/html; charset=utf-8', body: '<!doctype html><title>Cloche</title><div id="root"></div>' };
const latch = path => (path === '/healthz' ? { status: 200, body: '' } : LATCH_PAGE);
const healthy = page => path => (path === '/healthz' ? { status: 200, body: '' } : page);

test('SMOKE-READY-1: the expected port follows Compose: a defined shell HTTP_PORT wins even when empty, then .env, then 8080', () => {
  const cases = {
    'shell beats .env': [{ HTTP_PORT: '18089' }, 'HTTP_PORT=9000\n'],
    'empty shell is the default and skips .env': [{ HTTP_PORT: '' }, 'HTTP_PORT=18089\n'],
    '.env': [{}, 'JVB_PORT=11000\nHTTP_PORT=18089\n'],
    '.env with CRLF': [{}, 'JVB_PORT=11000\r\nHTTP_PORT=18089\r\n'],
    'empty .env file': [{}, ''],
    'commented and other keys only': [{}, '# HTTP_PORT=18089\n  #HTTP_PORT=18089\nXHTTP_PORT=1\n'],
  };
  const got = Object.fromEntries(Object.entries(cases).map(([k, [env, text]]) => [k, outcome(() => preflight.expectedPort(env, text))]));
  assert.deepEqual({ ...got, defaultPort: preflight.COMPOSE_DEFAULT_PORT }, {
    'shell beats .env': { port: 18089, source: 'environment' },
    'empty shell is the default and skips .env': { port: 8080, source: 'default' },
    '.env': { port: 18089, source: '.env' },
    '.env with CRLF': { port: 18089, source: '.env' },
    'empty .env file': { port: 8080, source: 'default' },
    'commented and other keys only': { port: 8080, source: 'default' },
    defaultPort: 8080,
  });
});

test('SMOKE-READY-1: an HTTP_PORT that is not one plain decimal port fails closed instead of being guessed', () => {
  const plain = 'throws: preflight failed: port-config (.env HTTP_PORT is not a plain HTTP_PORT=<port> line)';
  const shell = 'throws: preflight failed: port-config (environment HTTP_PORT is not a port)';
  const fromEnv = ['HTTP_PORT=', ' HTTP_PORT=18089', 'HTTP_PORT=18089 ', 'HTTP_PORT = 18089', 'HTTP_PORT="18089"', "HTTP_PORT='18089'",
    'export HTTP_PORT=18089', 'HTTP_PORT: 18089', 'HTTP_PORT=18089 # local', 'HTTP_PORT=0', 'HTTP_PORT=08080', 'HTTP_PORT=65536', 'HTTP_PORT=18089x',
    'HTTP_PORT=65535', 'HTTP_PORT=1'];
  const fromShell = ['abc', ' 18089', '0', '65536', '018089', '18089.0', '65535', '1'];
  const got = {
    env: Object.fromEntries(fromEnv.map(line => [line, outcome(() => preflight.expectedPort({}, `JVB_PORT=11000\n${line}\n`))])),
    shell: Object.fromEntries(fromShell.map(v => [v, outcome(() => preflight.expectedPort({ HTTP_PORT: v }, ''))])),
    duplicate: outcome(() => preflight.expectedPort({}, 'HTTP_PORT=18089\nHTTP_PORT=18089\n')),
  };
  assert.deepEqual(got, {
    env: { ...Object.fromEntries(fromEnv.slice(0, -2).map(line => [line, plain])), 'HTTP_PORT=65535': { port: 65535, source: '.env' }, 'HTTP_PORT=1': { port: 1, source: '.env' } },
    shell: { ...Object.fromEntries(fromShell.slice(0, -2).map(v => [v, shell])), 65535: { port: 65535, source: 'environment' }, 1: { port: 1, source: 'environment' } },
    duplicate: 'throws: preflight failed: port-config (.env assigns HTTP_PORT more than once)',
  });
});

test('SMOKE-READY-1: the test port is the URL\'s explicit port or its scheme\'s; anything but http or https fails closed', () => {
  const urls = [preflight.DEFAULT_TEST_URL, 'http://example.test/room/x', 'https://example.test', 'https://example.test:8443/',
    'localhost:18089', 'not a url', '', 'ftp://example.test:18089', 'ws://localhost:18089', 'file:///C:/x'];
  const notHttp = 'throws: preflight failed: test-url (not http or https)', invalid = 'throws: preflight failed: test-url (not a valid URL)';
  assert.deepEqual({
    targets: urls.map(url => outcome(() => preflight.testTarget(url))),
    defaultUrl: preflight.DEFAULT_TEST_URL,
    smokeUrl: smokeLine('const url = process.env.LATCH_TEST_URL ||'),
  }, {
    targets: [{ origin: 'http://localhost:18089', port: 18089 }, { origin: 'http://example.test', port: 80 }, { origin: 'https://example.test', port: 443 },
      { origin: 'https://example.test:8443', port: 8443 }, notHttp, invalid, invalid, notHttp, notHttp, notHttp],
    defaultUrl: 'http://localhost:18089',
    smokeUrl: "  const url = process.env.LATCH_TEST_URL || 'http://localhost:18089';",
  });
});

test('SMOKE-READY-1: a port mismatch fails before any request, naming only the two ports and the source', async () => {
  const mismatch = async (env, text) => {
    const out = [], err = [], io = fakeIo(latch);
    let thrown = null;
    try { await preflight.smokePreflight('http://localhost:18089', env, text, { ...io, log: l => out.push(l), warn: l => err.push(l) }); } catch (e) {
      thrown = { name: e.name, message: e.message, preflightError: e instanceof preflight.PreflightError };
    }
    return { out, err, thrown, requests: io.calls.length };
  };
  const failed = { name: 'Error', message: 'preflight failed', preflightError: false };
  assert.deepEqual([await mismatch({}, '# HTTP_PORT=8080\n'), await mismatch({ HTTP_PORT: '' }, 'HTTP_PORT=18089\n')], [
    { out: [], err: ['preflight failed: port-mismatch (test URL port 18089, HTTP_PORT 8080 from default)'], thrown: failed, requests: 0 },
    { out: [], err: ['preflight failed: port-mismatch (test URL port 18089, HTTP_PORT 8080 from default)'], thrown: failed, requests: 0 },
  ]);
});

test('SMOKE-READY-1: a matching port and a ready Latch service pass with one line for each check', async () => {
  const out = [], err = [];
  const io = fakeIo(latch, { cost: 7 });
  const result = await settle(preflight.smokePreflight('http://localhost:18089/', {}, 'HTTP_PORT=18089\n', { ...io, log: l => out.push(l), warn: l => err.push(l) }));
  assert.deepEqual({ result, out, err, calls: io.calls, timeouts: io.timeouts }, {
    result: undefined,
    out: ['preflight: test URL port 18089 matches HTTP_PORT (.env)', 'preflight: meet-signal ready after 14 ms'],
    err: [],
    calls: [{ path: '/healthz', redirect: 'manual' }, { path: '/', redirect: 'manual' }],
    timeouts: [2000, 2000],
  });
});

test('SMOKE-READY-1: readiness polls /healthz at most every 500 ms until it answers, on a 60 s deadline', async () => {
  const wait = io => settle(preflight.waitReady('http://localhost:18089', io));
  const notReady = 'throws: preflight failed: not ready within 60 s (last: refused)';
  const soon = fakeIo((path, n) => (n <= 4 ? refused() : latch(path)));
  const never = fakeIo(() => refused());
  const slow = fakeIo(() => refused(), { cost: 1700 }); // each request's timeout is min(2 s, time left)
  const tail = fakeIo(() => refused(), { cost: 200 }); // 300 ms left after the last request: sleeps 300, not 500
  const late = fakeIo(latch, { cost: 60001 }); // /healthz answers after the deadline: not ready, / not requested
  const fractional = fakeIo(() => refused(), { cost: 0.3 }); // AbortSignal.timeout takes only whole milliseconds
  const got = {
    constants: [preflight.DEADLINE_MS, preflight.INTERVAL_MS, preflight.REQUEST_TIMEOUT_MS],
    soon: { result: await wait(soon), sleeps: soon.sleeps, healthz: soon.calls.filter(c => c.path === '/healthz').length },
    never: { result: await wait(never), requests: never.calls.length, elapsed: never.t - 1000,
      sleepsWithin500: never.sleeps.every(ms => ms > 0 && ms <= 500), timeoutsWithin2s: never.timeouts.every(ms => ms > 0 && ms <= 2000) },
    slow: { result: await wait(slow), elapsed: slow.t - 1000, firstTimeout: slow.timeouts[0], lastTimeout: slow.timeouts[slow.timeouts.length - 1] },
    tail: { result: await wait(tail), elapsed: tail.t - 1000, lastSleep: tail.sleeps[tail.sleeps.length - 1] },
    late: { result: await wait(late), paths: late.calls.map(c => c.path) },
    fractional: { manyRequests: (await wait(fractional), fractional.timeouts.length > 100), wholeMs: fractional.timeouts.every(ms => Number.isInteger(ms) && ms >= 1) },
  };
  assert.deepEqual(got, {
    constants: [60000, 500, 2000],
    soon: { result: 2000, sleeps: [500, 500, 500, 500], healthz: 5 },
    never: { result: notReady, requests: 120, elapsed: 60000, sleepsWithin500: true, timeoutsWithin2s: true },
    slow: { result: notReady, elapsed: 61100, firstTimeout: 2000, lastTimeout: 600 },
    tail: { result: notReady, elapsed: 60000, lastSleep: 300 },
    late: { result: 'throws: preflight failed: not ready within 60 s (last: timeout)', paths: ['/healthz'] },
    fractional: { manyRequests: true, wholeMs: true },
  });
});

test('SMOKE-READY-1: network failures are classed only as refused, timeout or network', async () => {
  const cases = [
    [Object.assign(new TypeError('x'), { cause: { code: 'ECONNREFUSED' } }), 'refused'],
    [Object.assign(new Error('x'), { name: 'TimeoutError' }), 'timeout'],
    [Object.assign(new Error('x'), { name: 'AbortError' }), 'timeout'],
    [Object.assign(new TypeError('x'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), 'timeout'],
    [Object.assign(new TypeError('x'), { cause: { code: 'ETIMEDOUT' } }), 'timeout'],
    [Object.assign(new TypeError('x'), { cause: { code: 'ECONNRESET' } }), 'network'],
    [Object.assign(new TypeError('x'), { cause: { code: 'UND_ERR_SOCKET' } }), 'network'],
    [new Error('anything'), 'network'], [null, 'network'], [undefined, 'network'],
    [{ get name() { throw new Error('boom'); } }, 'network'],
  ];
  const lastClass = [];
  for (const [e] of cases.slice(0, 7)) lastClass.push(await settle(preflight.waitReady('http://localhost:18089', fakeIo(() => e))));
  assert.deepEqual({ classes: cases.map(([e]) => outcome(() => preflight.networkClass(e))), lastClass }, {
    classes: cases.map(([, want]) => want),
    lastClass: cases.slice(0, 7).map(([, want]) => `throws: preflight failed: not ready within 60 s (last: ${want})`),
  });
});

test('SMOKE-READY-1: another service on the port fails at once as not-latch, never as ready', async () => {
  const foreign = {
    'healthz 404': path => (path === '/healthz' ? { status: 404, body: '' } : LATCH_PAGE),
    'healthz 503': path => (path === '/healthz' ? { status: 503, body: '' } : LATCH_PAGE),
    'healthz redirect': path => (path === '/healthz' ? { status: 302, body: '' } : LATCH_PAGE),
    'healthz with a body': path => (path === '/healthz' ? { status: 200, body: 'ok' } : LATCH_PAGE),
    'root 404': healthy({ ...LATCH_PAGE, status: 404 }),
    'root redirect': healthy({ ...LATCH_PAGE, status: 301 }),
    'root not html': healthy({ ...LATCH_PAGE, type: 'text/plain' }),
    'root no content type': healthy({ ...LATCH_PAGE, type: undefined }),
    'root without the title': healthy({ ...LATCH_PAGE, body: '<title>Other</title><div id="root"></div>' }),
    'root without the root element': healthy({ ...LATCH_PAGE, body: '<title>Cloche</title><div id="app"></div>' }),
    'root too large': healthy({ ...LATCH_PAGE, body: LATCH_PAGE.body + ' '.repeat(1 << 20) }),
    'root request fails': path => (path === '/healthz' ? { status: 200, body: '' } : refused()),
  };
  const got = {};
  for (const [label, answer] of Object.entries(foreign)) {
    // Requests cost 1 ms, so a loop that kept polling would end on the deadline instead of hanging.
    const io = fakeIo(answer, { cost: 1 });
    got[label] = { result: await settle(preflight.waitReady('http://localhost:18089', io)), requests: io.calls.length };
  }
  const want = Object.fromEntries(Object.keys(foreign).map(label => [label, { result: 'throws: preflight failed: not-latch', requests: label.startsWith('healthz') ? 1 : 2 }]));
  assert.deepEqual(got, want);
});

test('SMOKE-READY-1: the Latch markers are the ones client/index.html carries', () => {
  const index = readFileSync(join(__dirname, '..', 'client', 'index.html'), 'utf8');
  assert.deepEqual({ markers: [...preflight.LATCH_MARKERS], inIndex: preflight.LATCH_MARKERS.map(m => index.includes(m)) },
    { markers: ['<title>Cloche</title>', 'id="root"'], inIndex: [true, true] });
});

test('SMOKE-READY-1: every preflight line is a fixed template; no host, URL, .env text or error text is printed', async () => {
  const secretEnv = 'JVB_ADVERTISE_IPS=192.0.2.40\nTOKEN=SECRET-ENV\nHTTP_PORT=18089\n';
  const throwingClock = { ...fakeIo(latch), now: () => { throw new Error('SECRET-INTERNAL'); } };
  const runs = {
    ready: ['https://secret-host.example:18089/room#v1secret', {}, secretEnv, fakeIo(latch)],
    refused: ['http://secret-host.example:18089', {}, secretEnv, fakeIo(() => refused())],
    timeout: ['http://secret-host.example:18089', {}, secretEnv, fakeIo(() => Object.assign(new Error('SECRET-TEXT'), { name: 'TimeoutError' }))],
    'foreign healthz': ['http://secret-host.example:18089', {}, secretEnv, fakeIo(path => (path === '/healthz' ? { status: 200, body: 'SECRET-BODY' } : LATCH_PAGE))],
    'foreign page': ['http://secret-host.example:18089', {}, secretEnv, fakeIo(healthy({ ...LATCH_PAGE, body: 'SECRET-PAGE' }))],
    mismatch: ['http://secret-host.example:9999', {}, secretEnv, fakeIo(latch)],
    'bad .env port': ['http://secret-host.example:18089', {}, `${secretEnv}HTTP_PORT=SECRET-PORT\n`, fakeIo(latch)],
    'bad shell port': ['http://secret-host.example:18089', { HTTP_PORT: 'SECRET-PORT' }, secretEnv, fakeIo(latch)],
    'bad URL': ['SECRET-URL', {}, secretEnv, fakeIo(latch)],
    'bad scheme': ['gopher://secret-host.example:18089', {}, secretEnv, fakeIo(latch)],
    internal: ['http://localhost:18089', {}, 'HTTP_PORT=18089', throwingClock],
  };
  const got = {};
  for (const [label, [url, env, text, io]] of Object.entries(runs)) {
    const out = [], err = [];
    const result = await settle(preflight.smokePreflight(url, env, text, { ...io, log: l => out.push(l), warn: l => err.push(l) }));
    got[label] = {
      result, stdout: out.length, stderr: err.length,
      secretFree: !/SECRET|secret-host|192\.0\.2\.40|#v1|https?:|localhost/i.test([...out, ...err].join('\n')),
      templated: out.every(l => SR1_OUT.some(re => re.test(l))) && err.every(l => SR1_ERR.some(re => re.test(l))),
    };
  }
  const failed = { result: 'throws: preflight failed', stdout: 0, stderr: 1, secretFree: true, templated: true };
  assert.deepEqual({ ...got, internalLine: await (async () => {
    const err = [];
    await settle(preflight.smokePreflight('http://localhost:18089', {}, 'HTTP_PORT=18089', { ...throwingClock, log: () => {}, warn: l => err.push(l) }));
    return err;
  })() }, {
    ready: { result: undefined, stdout: 2, stderr: 0, secretFree: true, templated: true },
    refused: { ...failed, stdout: 1 }, timeout: { ...failed, stdout: 1 }, 'foreign healthz': { ...failed, stdout: 1 }, 'foreign page': { ...failed, stdout: 1 },
    mismatch: failed, 'bad .env port': failed, 'bad shell port': failed, 'bad URL': failed, 'bad scheme': failed, internal: { ...failed, stdout: 1 },
    internalLine: ['preflight failed: internal'],
  });
});

test('SMOKE-READY-1: the smoke runs the preflight after the advertise-IP check and before Chrome launches, and a failed preflight launches nothing', async () => {
  const start = smoke.indexOf('(async () => {\n');
  const end = smoke.indexOf('  const browser = await chromium.launch(');
  const prelude = start >= 0 && end > start ? smoke.slice(start, end) : '';
  const run = async (problem, preflightFails) => {
    const calls = [];
    const context = {
      process: { env: { LATCH_TEST_URL: 'http://localhost:18089', HTTP_PORT: '18089' } }, __dirname: 'x',
      readFileSync: () => 'HTTP_PORT=18089\n', networkInterfaces: () => ({}),
      advertiseIpProblem: () => { calls.push('advertise'); return problem; },
      smokePreflight: async (url, env, text) => {
        await null;
        calls.push(['preflight', url, env.HTTP_PORT, text]);
        if (preflightFails) throw new Error('preflight failed');
      },
      launch: () => calls.push('launch'),
    };
    const failed = await vm.runInNewContext(`${prelude}  launch();\n})()`, context).then(() => null, e => e.message);
    return { calls, failed };
  };
  const preflightCall = ['preflight', 'http://localhost:18089', '18089', 'HTTP_PORT=18089\n'];
  assert.deepEqual({
    preludeFound: prelude.length > 0, preflightCalls: smoke.split('smokePreflight(').length - 1,
    passes: await run(null, false), fails: await run(null, true), staleAdvertise: await run('stale advertise IP', false),
  }, {
    preludeFound: true, preflightCalls: 1,
    passes: { calls: ['advertise', preflightCall, 'launch'], failed: null },
    fails: { calls: ['advertise', preflightCall], failed: 'preflight failed' },
    staleAdvertise: { calls: ['advertise'], failed: 'stale advertise IP' },
  });
});

test('SMOKE-READY-1: against real HTTP servers, a Latch-shaped service is ready, a foreign one is not-latch, a closed port is refused', async () => {
  const serve = handler => new Promise(resolve => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
  const origin = s => `http://127.0.0.1:${s.address().port}`;
  const quick = { deadlineMs: 1500, intervalMs: 100, requestTimeoutMs: 500 };
  const latchServer = await serve((req, res) => {
    if (req.url === '/healthz') { res.writeHead(200); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(LATCH_PAGE.body);
  });
  const foreignServer = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  const closed = await serve(() => {});
  const closedOrigin = origin(closed);
  await new Promise(r => closed.close(r));
  try {
    const ready = await settle(preflight.waitReady(origin(latchServer), quick));
    assert.deepEqual({
      ready: typeof ready === 'number' ? 'ready' : ready,
      foreign: await settle(preflight.waitReady(origin(foreignServer), quick)),
      closed: await settle(preflight.waitReady(closedOrigin, quick)),
    }, {
      ready: 'ready',
      foreign: 'throws: preflight failed: not-latch',
      closed: 'throws: preflight failed: not ready within 1.5 s (last: refused)',
    });
  } finally {
    latchServer.close(); foreignServer.close();
  }
});

// TB1-TEMPLATE-GUARD-1: tb1Failure prints nothing for a T-B1 message that matches none of its seven
// templates, so a reworded throw site in the smoke would silently lose the diagnostic. This reads the
// smoke's T-B1 assertion messages as text (the ones carrying a readings placeholder), fills each
// placeholder with a value from the closed vocabulary, and requires every one to map to its check.
const TB1_SITE_PLACEHOLDERS = { '${receiver}': 'browser 0', '${s.name}': 'Sharer A', '${seen}': '{}', '${JSON.stringify(s.ssrcs)}': '{}' };
const TB1_EXPECTED_CHECKS = ['share-stream', 'never-received', 'sound-off-slot', 'video-off-slot', 'sound-not-playing', 'no-single-element', 'video-not-decoding'];
const tb1MessageSites = text => {
  const sites = [];
  for (const m of text.matchAll(/assert\.\w+\([^\n]*?`([^`\n]*)`\);$/gm)) {
    const template = m[1];
    if (!template.includes('${seen}') && !template.includes('${JSON.stringify(s.ssrcs)}')) continue;
    const unknown = [...template.matchAll(/\$\{[^}]*\}/g)].map(x => x[0]).filter(p => !(p in TB1_SITE_PLACEHOLDERS));
    assert.deepEqual(unknown, [], `T-B1 message site has a placeholder the guard cannot fill: ${template}`);
    const message = Object.entries(TB1_SITE_PLACEHOLDERS).reduce((acc, [p, v]) => acc.split(p).join(v), template);
    sites.push({ template, message });
  }
  return sites;
};

test('TB1-TEMPLATE-GUARD-1: every T-B1 assertion message in the smoke maps to its tb1Failure check, in order, and there are exactly seven', () => {
  const sites = tb1MessageSites(smoke);
  assert.equal(sites.length, TB1_EXPECTED_CHECKS.length, `expected ${TB1_EXPECTED_CHECKS.length} T-B1 message sites, found ${sites.length}: ${sites.map(x => x.template).join(' | ')}`);
  const now = () => new Date('2026-10-25T16:00:00.000Z');
  sites.forEach((site, i) => {
    const line = b3diag.tb1Failure({ message: site.message }, now);
    assert.ok(line, `T-B1 message site ${i} matches no tb1Failure template: ${site.template}`);
    const check = /check=(\S+)/.exec(line)[1];
    assert.equal(check, TB1_EXPECTED_CHECKS[i], `site ${i} (${site.template}) mapped to ${check}`);
    assert.match(line, /^T-B1 failure at=\S+ \S+ UTC check=\S+ sharer=sharer-a receiver=(b0|n\/a) /);
  });
});

// --- B3-PAIR-LABELS-1 (OD92): candidate-pair labels, scripts/lib/b3-pairs.cjs ---------------------
const b3pairs = require('./lib/b3-pairs.cjs');
const codeOnly = text => text.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
const pairsCode = () => codeOnly(readFileSync(join(__dirname, 'lib', 'b3-pairs.cjs'), 'utf8'));

// Synthetic stats for one connection. Every address-like value is built here at run time, from the
// documentation ranges or as a private or mDNS form, so this file holds no such literal. Ids,
// ufrags, foundations, priorities, ports and the url are distinctive, so each one can be counted
// in what leaves the page and in what is printed. Pair 2 is nominated, selected and receives
// nothing while pair 1 receives (the B2 shape); pair 3 has no counters.
const pairFixture = () => {
  const v4 = [203, 0, 113, 77].join('.'), v4b = [198, 51, 100, 23].join('.'), v6 = ['2001', 'db8', '', '7a'].join(':');
  const lan = [10, 20, 30, 40].join('.'), mdns = `${['5f3c2a1b', '9d4e', '4f6a', '8b7c', '0e1d2c3b4a59'].join('-')}.local`;
  const ids = { lc1: 'IqLocAlpha1', lc2: 'IqLocBravo2', rc1: 'IqRemAlpha3', rc2: 'IqRemBravo4', p1: 'CPqAlpha1_qAlpha3',
    p2: 'CPqAlpha1_qBravo4', p3: 'CPqBravo2_qBravo4', t: 'TqTransport01', rtp: 'ITqInboundVideo77' };
  const ufrag = ['SYNTH', 'REMOTEUFRAG'].join(''), lufrag = ['SYNTH', 'LOCALUFRAG'].join('');
  const url = ['stun:stun', 'example', 'invalid:3478'].join('.');
  const cand = (id, type, address, port, candidateType, extra = {}) => ({ id, type, transportId: ids.t, address, ip: address, port,
    protocol: 'udp', candidateType, ...extra });
  const entries = [
    cand(ids.lc1, 'local-candidate', mdns, 49731, 'host', { priority: 2122260223, foundation: '3814159126', usernameFragment: lufrag }),
    cand(ids.lc2, 'local-candidate', v4, 40917, 'srflx', { relatedAddress: lan, relatedPort: 51877, url, priority: 1686052607, foundation: '2207135438', usernameFragment: lufrag }),
    cand(ids.rc1, 'remote-candidate', v4b, 47113, 'host', { priority: 2130706431, foundation: '1984615372', usernameFragment: ufrag }),
    cand(ids.rc2, 'remote-candidate', v6, 47114, 'srflx', { relatedAddress: v4b, relatedPort: 47113, priority: 1694498815, foundation: '842163049', usernameFragment: ufrag }),
    { id: ids.p1, type: 'candidate-pair', transportId: ids.t, localCandidateId: ids.lc1, remoteCandidateId: ids.rc1, state: 'succeeded', nominated: false,
      packetsSent: 120, packetsReceived: 2853, bytesReceived: 3141592, requestsSent: 13, responsesReceived: 13, priority: 7962782577453055 },
    { id: ids.p2, type: 'candidate-pair', transportId: ids.t, localCandidateId: ids.lc1, remoteCandidateId: ids.rc2, state: 'succeeded', nominated: true,
      packetsSent: 2065, packetsReceived: 0, bytesReceived: 0, requestsSent: 13, responsesReceived: 13 },
    { id: ids.p3, type: 'candidate-pair', transportId: ids.t, localCandidateId: ids.lc2, remoteCandidateId: ids.rc2, state: 'in-progress', nominated: false },
    { id: ids.t, type: 'transport', selectedCandidatePairId: ids.p2, dtlsState: 'connected', iceState: 'connected', iceLocalUsernameFragment: lufrag, packetsReceived: 9999 },
    { id: ids.rtp, type: 'inbound-rtp', ssrc: 4242, kind: 'video', transportId: ids.t, packetsReceived: 8888 },
  ];
  const items = { v4, v4b, v6, lan, mdns, ufrag, lufrag, url, stun: 'example.invalid', ...ids,
    port1: '49731', port2: '40917', port3: '51877', port4: '47113', port5: '47114',
    prio1: '2122260223', prio2: '1686052607', prio3: '2130706431', prio4: '1694498815', prio5: '7962782577453055',
    found1: '3814159126', found2: '2207135438', found3: '1984615372', found4: '842163049', rtpCount: '8888', xportCount: '9999' };
  return { entries, ids, items };
};
const pairStats = entries => new Map(entries.map(e => [e.id, e]));
// A fake page: its own window, run like Playwright (page code from its source text in a context
// with only the page's globals; argument and result cross as JSON).
const pairPage = win => ({
  closed: false,
  isClosed() { return this.closed; },
  async evaluate(fn, arg) {
    const had = 'window' in globalThis, old = globalThis.window;
    globalThis.window = win;
    try {
      const result = await inPage(fn, JSON.parse(JSON.stringify(arg === undefined ? null : arg)));
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    } finally {
      if (had) globalThis.window = old; else delete globalThis.window;
    }
  },
});
const pairWindow = (...reports) => ({ __testPCs: reports.map(report => ({ getStats: async () => report })) });
const countIn = (text, needle) => text.split(String(needle)).length - 1;
const leakCounts = (text, items) => Object.fromEntries(Object.entries(items).map(([k, v]) => [k, countIn(text, v)]));
const zeroCounts = items => Object.fromEntries(Object.keys(items).map(k => [k, 0]));
const printed = async (pages, point) => {
  const lines = [];
  await b3pairs.create({ log: line => lines.push(line) }).print(pages, point);
  return lines;
};

test('B3-PAIR-LABELS-1 (a): b3-pairs.cjs reads no address, ip, port, related address, url, foundation, priority or ufrag, and has no waits, assertions or descriptions', () => {
  const banned = ['address', 'ip', 'port', 'relatedAddress', 'relatedPort', 'url', 'foundation', 'priority', 'usernameFragment'];
  const reads = word => new RegExp(`\\b${word}\\b`);
  // The matcher itself: property access, string keys and destructuring are found; words that only
  // contain a banned one are not.
  assert.ok(reads('address').test('x = s.address;') && reads('port').test("s['port']") && reads('ip').test('const { ip } = s;') && reads('url').test('"url"'));
  for (const word of ['transport', 'report', 'exports', 'description', 'priorityless']) assert.ok(!banned.some(b => reads(b).test(word)), word);
  const code = pairsCode();
  for (const word of banned) assert.ok(!reads(word).test(code), `b3-pairs.cjs must not read ${word}`);
  for (const word of ['waitFor', 'assert', 'localDescription', 'remoteDescription', '.sdp', 'ufrag', 'networkInterfaces']) {
    assert.ok(!code.includes(word), `b3-pairs.cjs must not use ${word}`);
  }
});

test('B3-PAIR-LABELS-1 (c): the collector reads only the four stats types and fourteen fields, and the lists are pinned', async () => {
  assert.deepEqual([...b3pairs.STATS_TYPES], ['candidate-pair', 'local-candidate', 'remote-candidate', 'transport']);
  assert.deepEqual([...b3pairs.STATS_FIELDS], ['id', 'type', 'candidateType', 'protocol', 'localCandidateId', 'remoteCandidateId',
    'selectedCandidatePairId', 'state', 'nominated', 'packetsSent', 'packetsReceived', 'bytesReceived', 'requestsSent', 'responsesReceived']);
  const reads = [];
  const { entries } = pairFixture();
  const watched = entries.map(e => new Proxy(e, { get(target, key, receiver) { if (typeof key === 'string') reads.push([target.type, key]); return Reflect.get(target, key, receiver); } }));
  const report = pairStats([]);
  watched.forEach((p, i) => report.set(entries[i].id, p));
  const win = { __testPCs: [{ getStats: async () => report }] };
  const had = 'window' in globalThis, old = globalThis.window;
  globalThis.window = win;
  try {
    await inPage(b3pairs.pageCollect, { gen: 1, types: [...b3pairs.CANDIDATE_TYPES], protos: [...b3pairs.PROTOCOLS], states: [...b3pairs.PAIR_STATES], names: [] });
  } finally {
    if (had) globalThis.window = old; else delete globalThis.window;
  }
  assert.ok(reads.length > 0, 'the collector read the stats');
  const outside = [...new Set(reads.filter(([, key]) => !b3pairs.STATS_FIELDS.includes(key)).map(([, key]) => key))];
  assert.deepEqual(outside, [], 'fields read outside the pinned list');
  const otherTypes = [...new Set(reads.filter(([type, key]) => !b3pairs.STATS_TYPES.includes(type) && key !== 'type').map(([type, key]) => `${type}.${key}`))];
  assert.deepEqual(otherTypes, [], 'an entry of another stats type was read beyond its type');
  // Every pinned field is read somewhere, so the list is not wider than the collector.
  assert.deepEqual([...new Set(reads.map(([, key]) => key))].sort(), [...b3pairs.STATS_FIELDS].sort());
});

test('B3-PAIR-LABELS-1 (b), SE3: no address, port, related address, url, foundation, priority, ufrag, candidate id, pair id or raw stats id leaves the page or is printed', async () => {
  const { entries, items } = pairFixture();
  const page = pairPage(pairWindow(pairStats(entries)));
  const fromPage = await b3pairs.create({ log: () => {} }).sample(page);
  assert.deepEqual(leakCounts(JSON.stringify(fromPage), items), zeroCounts(items), 'what leaves the page');
  const table = await printed([page], 'phase 3');
  assert.deepEqual(leakCounts(table.join('\n'), items), zeroCounts(items), 'the printed table');
  // The phase-5 rows printed by b3-diag through the hook.
  const lines = [];
  const b3page = { evaluate: async (fn, arg) => (fn === b3diag.pageInstall ? true : fn === b3diag.pageSample ? { t: 1, epoch: '1', pcCount: 0, pcs: [], e2ee: null, events: [], eventsDropped: 0, drainedAt: 1 } : page.evaluate(fn, arg)) };
  const api = b3diag.create({ pages: [b3page], survivors: [0], log: line => lines.push(line) });
  api.pairs = b3pairs.create({ log: () => {} });
  await api.sample('pre-leave');
  await api.finish('pass');
  assert.ok(lines.some(l => l.startsWith('B3   pairs g1.pc1 ')), 'pair rows were printed');
  assert.deepEqual(leakCounts(lines.join('\n'), items), zeroCounts(items), 'the phase-5 timeline');
});

const PAIR_TABLE_FIXTURE = [
  'B3P phase 3: candidate pairs of 1 browser(s); labels are per document (g<N>), logging only',
  'B3P phase 3 b0 g1.pc1 pairs=3 selected=g1.pair2',
  'B3P phase 3 b0 g1.pc1 g1.pair1 g1.lc1 host/udp -> g1.rc1 host/udp state=succeeded nominated=false selected=false sent=120 recv=2853 recvBytes=3141592 req=13 resp=13',
  'B3P phase 3 b0 g1.pc1 g1.pair2 g1.lc1 host/udp -> g1.rc2 srflx/udp state=succeeded nominated=true selected=true sent=2065 recv=0 recvBytes=0 req=13 resp=13',
  'B3P phase 3 b0 g1.pc1 g1.pair3 g1.lc2 srflx/udp -> g1.rc2 srflx/udp state=in-progress nominated=false selected=false sent=n/a recv=n/a recvBytes=n/a req=n/a resp=n/a',
];

test('B3-PAIR-LABELS-1: the page returns labels, closed-set words, numbers and n/a only, and the table prints them as one row per pair', async () => {
  const { entries } = pairFixture();
  const page = pairPage(pairWindow(pairStats(entries)));
  const fromPage = await b3pairs.create({ log: () => {} }).sample(page);
  const row = (pair, lc, lcType, rc, rcType, state, nominated, selected, counters) => ({ pair, lc, lcType, lcProto: 'udp', rc, rcType, rcProto: 'udp', state, nominated, selected,
    packetsSent: counters[0], packetsReceived: counters[1], bytesReceived: counters[2], requestsSent: counters[3], responsesReceived: counters[4] });
  assert.deepEqual(fromPage, { gen: 1, pcs: [{ pc: 'g1.pc1', error: null, selected: ['g1.pair2'], pairs: [
    row('g1.pair1', 'g1.lc1', 'host', 'g1.rc1', 'host', 'succeeded', false, false, [120, 2853, 3141592, 13, 13]),
    row('g1.pair2', 'g1.lc1', 'host', 'g1.rc2', 'srflx', 'succeeded', true, true, [2065, 0, 0, 13, 13]),
    row('g1.pair3', 'g1.lc2', 'srflx', 'g1.rc2', 'srflx', 'in-progress', false, false, ['n/a', 'n/a', 'n/a', 'n/a', 'n/a']),
  ] }] });
  assert.deepEqual(await printed([pairPage(pairWindow(pairStats(entries)))], 'phase 3'), PAIR_TABLE_FIXTURE);
});

test('B3-PAIR-LABELS-1: a missing counter is n/a, never 0, in the table and in the per-sample deltas', async () => {
  const { entries } = pairFixture();
  const page = pairPage(pairWindow(pairStats(entries)));
  const hook = b3pairs.create({ log: () => {} });
  const first = await hook.sample(page);
  const p3 = first.pcs[0].pairs.find(x => x.pair === 'g1.pair3');
  assert.ok(p3, 'the pair without counters is listed under its label');
  for (const f of ['packetsSent', 'packetsReceived', 'bytesReceived', 'requestsSent', 'responsesReceived']) assert.equal(p3[f], 'n/a', f);
  const line = b3pairs.tableLines(first).find(l => l.startsWith('g1.pc1 g1.pair3 '));
  assert.ok(typeof line === 'string', 'the table has a row for the pair without counters');
  assert.match(line, / sent=n\/a recv=n\/a recvBytes=n\/a req=n\/a resp=n\/a$/);
  const deltas = b3pairs.rows(first, await hook.sample(page)).find(l => l.startsWith('g1.pc1 g1.pair3 '));
  assert.ok(typeof deltas === 'string', 'the per-sample rows have a row for the pair without counters');
  assert.match(deltas, / sent=n\/a\(n\/a\) recv=n\/a\(n\/a\) recvBytes=n\/a\(n\/a\) req=n\/a\(n\/a\) resp=n\/a\(n\/a\)$/);
  // Node prints n/a for anything that is not a finite number, even if the page sent it.
  const hostile = { gen: 1, pcs: [{ pc: 'g1.pc1', selected: 'n/a', pairs: [{ pair: 'g1.pair1', packetsSent: '12', packetsReceived: null, bytesReceived: NaN, requestsSent: Infinity }] }] };
  assert.match(b3pairs.tableLines(hostile)[1], / sent=n\/a recv=n\/a recvBytes=n\/a req=n\/a resp=n\/a$/);
});

test('B3-PAIR-LABELS-1: types, protocols and states outside their closed sets print as other, missing ones as n/a, in the page and again in Node', async () => {
  const weird = [['candidateType', 'weirdtype'], ['protocol', 'quicproto'], ['state', 'checkingstate']];
  const entries = [
    { id: 'L1', type: 'local-candidate', candidateType: 'weirdtype', protocol: 'quicproto' },
    { id: 'R1', type: 'remote-candidate' },
    { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'checkingstate', nominated: 'yes' },
    { id: 'P2', type: 'candidate-pair', localCandidateId: 'Lmissing', remoteCandidateId: 'R1' },
  ];
  const fromPage = await b3pairs.create({ log: () => {} }).sample(pairPage(pairWindow(pairStats(entries))));
  const [p1, p2] = fromPage.pcs[0].pairs;
  assert.deepEqual([p1.lcType, p1.lcProto, p1.rcType, p1.rcProto, p1.state, p1.nominated], ['other', 'other', 'n/a', 'n/a', 'other', 'n/a']);
  assert.deepEqual([p2.lcType, p2.lcProto, p2.state, p2.nominated], ['n/a', 'n/a', 'n/a', 'n/a']);
  for (const [, raw] of weird) assert.equal(countIn(JSON.stringify(fromPage), raw), 0, `${raw} left the page`);
  // A page that sends raw values anyway: Node maps them to other or n/a and checks every label.
  const hostile = { gen: 1, pcs: [{ pc: 'IqRawPc', selected: ['CPrawSelected'], error: 'SYNTHTOKENERROR', pairs: [{ pair: 'CPrawPair', lc: 'IqRawLocal', lcType: 'weirdtype', lcProto: 'quicproto',
    rc: 'g1.rc1', rcType: 'host', rcProto: 'udp', state: 'checkingstate', nominated: 'yes', selected: 'maybe', responsesReceived: 5 }] }] };
  const lines = b3pairs.tableLines(hostile);
  assert.deepEqual(lines, ['n/a pairs=1 selected=n/a stats-error=Error',
    'n/a n/a n/a other/other -> g1.rc1 host/udp state=other nominated=n/a selected=n/a sent=n/a recv=n/a recvBytes=n/a req=n/a resp=5']);
  for (const raw of ['IqRawPc', 'CPrawSelected', 'SYNTHTOKENERROR', 'CPrawPair', 'IqRawLocal', 'weirdtype', 'quicproto', 'checkingstate', 'maybe']) {
    assert.equal(countIn(lines.join('\n'), raw), 0, `${raw} was printed`);
  }
  assert.deepEqual([...b3pairs.CANDIDATE_TYPES], ['host', 'srflx', 'prflx', 'relay']);
  assert.deepEqual([...b3pairs.PROTOCOLS], ['udp', 'tcp']);
  assert.deepEqual([...b3pairs.PAIR_STATES], ['frozen', 'waiting', 'in-progress', 'failed', 'succeeded']);
});

test('B3-PAIR-LABELS-1: selected comes from the transport entry through the same pair map, and is n/a when no transport names a pair', async () => {
  const { entries, ids } = pairFixture();
  const sel = async list => (await b3pairs.create({ log: () => {} }).sample(pairPage(pairWindow(pairStats(list))))).pcs[0];
  const named = await sel(entries);
  assert.deepEqual(named.pairs.map(x => [x.pair, x.selected]), [['g1.pair1', false], ['g1.pair2', true], ['g1.pair3', false]]);
  assert.deepEqual(named.selected, ['g1.pair2']);
  // The transport names pair 1 instead: the flag follows it.
  const moved = await sel(entries.map(e => (e.type === 'transport' ? { ...e, selectedCandidatePairId: ids.p1 } : e)));
  assert.deepEqual(moved.pairs.map(x => [x.pair, x.selected]), [['g1.pair1', true], ['g1.pair2', false], ['g1.pair3', false]]);
  // No transport entry, or one without a selected pair: unknown, never false.
  for (const list of [entries.filter(e => e.type !== 'transport'), entries.map(e => (e.type === 'transport' ? { id: e.id, type: 'transport' } : e))]) {
    const none = await sel(list);
    assert.deepEqual([none.selected, ...none.pairs.map(x => x.selected)], ['n/a', 'n/a', 'n/a', 'n/a']);
  }
  // A selected pair the report does not list gets its own label, and no listed pair is selected.
  const absent = await sel(entries.map(e => (e.type === 'transport' ? { ...e, selectedCandidatePairId: 'CPqNotListed' } : e)));
  assert.deepEqual([absent.selected, ...absent.pairs.map(x => x.selected)], [['g1.pair4'], false, false, false]);
  assert.equal(b3pairs.tableLines({ gen: 1, pcs: [absent] })[0], 'g1.pc1 pairs=3 selected=g1.pair4');
});

test('B3-PAIR-LABELS-1: labels stay the same for one object across samples, and a new object gets a new label', async () => {
  const { entries, ids } = pairFixture();
  const report = pairStats(entries);
  const page = pairPage(pairWindow(report));
  const hook = b3pairs.create({ log: () => {} });
  const labelsOf = data => data.pcs.flatMap(p => [p.pc, ...p.pairs.flatMap(x => [x.pair, x.lc, x.rc])]);
  const a = await hook.sample(page);
  const b = await hook.sample(page);
  assert.deepEqual(labelsOf(b), labelsOf(a));
  // A new pair object (a new stats id) between the same candidates: a new label; the others keep theirs.
  report.set('CPqAlpha1_qAlpha3_new', { ...entries.find(e => e.id === ids.p1), id: 'CPqAlpha1_qAlpha3_new' });
  report.delete(ids.p1);
  const c = await hook.sample(page);
  assert.deepEqual(c.pcs[0].pairs.map(x => x.pair), ['g1.pair2', 'g1.pair3', 'g1.pair4']);
  assert.equal(c.pcs[0].pairs[2].lc, 'g1.lc1');
  // The per-sample rows: the old pair is gone, the new one new, the rest the same with deltas.
  const rows = b3pairs.rows(b, c);
  assert.deepEqual(rows.map(r => r.split(' ').slice(0, 3).join(' ')), ['g1.pc1 pairs=3 selected=g1.pair2', 'g1.pc1 g1.pair2 same', 'g1.pc1 g1.pair3 same', 'g1.pc1 g1.pair4 new', 'g1.pc1 g1.pair1 gone']);
  assert.match(rows[1], / sent=2065\(\+0\) recv=0\(\+0\) recvBytes=0\(\+0\) req=13\(\+0\) resp=13\(\+0\)$/);
  assert.match(rows[3], / sent=120\(n\/a\) /);
  // Two connections in one page: labels never collide across them, even for equal stats ids.
  const two = await b3pairs.create({ log: () => {} }).sample(pairPage(pairWindow(pairStats(entries), pairStats(entries))));
  const all = labelsOf(two);
  assert.deepEqual(two.pcs.map(p => p.pc), ['g1.pc1', 'g1.pc2']);
  assert.equal(new Set(two.pcs.flatMap(p => p.pairs.map(x => x.pair))).size, 6);
  assert.ok(all.length > 0);
});

test('B3-PAIR-LABELS-1: a page that navigates gets the next install generation from Node, so a restarted label never names a different object', async () => {
  const { entries } = pairFixture();
  const hook = b3pairs.create({ log: () => {} });
  const win = pairWindow(pairStats(entries));
  const page = pairPage(win);
  const first = await hook.sample(page);
  assert.equal(first.gen, 1);
  // Navigation: a new document has no collector and new connection objects, with the same stats ids.
  delete win.__b3pairs;
  win.__testPCs = pairWindow(pairStats(entries)).__testPCs;
  const second = await hook.sample(page);
  assert.equal(second.gen, 2);
  const labels = data => data.pcs.flatMap(p => [p.pc, ...p.selected, ...p.pairs.flatMap(x => [x.pair, x.lc, x.rc])]);
  assert.ok(labels(second).every(l => l.startsWith('g2.')), 'every label after the navigation is of generation 2');
  assert.equal(labels(second).filter(l => labels(first).includes(l)).length, 0, 'no label of generation 1 is reused');
  assert.deepEqual(b3pairs.rows(first, second).filter(r => / (new|gone)$| new /.test(r)).map(r => r.split(' ').slice(0, 3).join(' ')),
    ['g2.pc1 g2.pair1 new', 'g2.pc1 g2.pair2 new', 'g2.pc1 g2.pair3 new', 'g1.pc1 g1.pair1 gone', 'g1.pc1 g1.pair2 gone', 'g1.pc1 g1.pair3 gone']);
  // Generations are per page; and a page already installed at a higher generation moves Node's count past it.
  const other = pairPage(pairWindow(pairStats(entries)));
  assert.equal((await hook.sample(other)).gen, 1);
  const late = pairWindow(pairStats(entries));
  late.__b3pairs = { gen: 3, pcs: new WeakMap(), next: { pc: 0, pair: 0, lc: 0, rc: 0 } };
  const latePage = pairPage(late);
  assert.equal((await hook.sample(latePage)).gen, 3);
  delete late.__b3pairs;
  assert.equal((await hook.sample(latePage)).gen, 4);
});

test('B3-PAIR-LABELS-1: b3-diag prints the pair rows in every phase-5 sample, right after its transport rows, with deltas, and nothing without the hook', async () => {
  const { entries, ids } = pairFixture();
  const report = pairStats(entries);
  const page = pairPage(pairWindow(report));
  const b3page = { evaluate: async (fn, arg) => (fn === b3diag.pageInstall ? true : fn === b3diag.pageSample ? { t: 1, epoch: '1', pcCount: 1, pcs: [], e2ee: null, events: [], eventsDropped: 0, drainedAt: 1 } : page.evaluate(fn, arg)) };
  const lines = [];
  const api = b3diag.create({ pages: [b3page], survivors: [0], log: line => lines.push(line) });
  api.pairs = b3pairs.create({ log: () => {} });
  await api.install();
  await api.sample('pre-leave');
  report.set(ids.p2, { ...report.get(ids.p2), packetsSent: 2095 });
  await api.sample('tick');
  report.delete(ids.p1);
  await api.finish('pass');
  const at = lines.map((l, i) => [l, i]).filter(([l]) => l.startsWith('B3   pairs '));
  assert.equal(at.length, 3, 'one pairs line per sample (pre-leave, tick, final)');
  for (const [, i] of at) assert.ok(lines[i - 1].startsWith('B3   xport '), 'the pairs line follows the transport line');
  assert.match(at[0][0], /^B3   pairs g1\.pc1 pairs=3 selected=g1\.pair2 \| g1\.pc1 g1\.pair1 new g1\.lc1 host\/udp -> g1\.rc1 host\/udp state=succeeded nominated=false selected=false sent=120\(n\/a\) /);
  assert.match(at[1][0], / \| g1\.pc1 g1\.pair2 same g1\.lc1 host\/udp -> g1\.rc2 srflx\/udp state=succeeded nominated=true selected=true sent=2095\(\+30\) recv=0\(\+0\) recvBytes=0\(\+0\) req=13\(\+0\) resp=13\(\+0\) \| /);
  assert.match(at[2][0], / \| g1\.pc1 g1\.pair1 gone$/);
  // Without the hook the timeline is exactly the one with the hook minus its pairs lines.
  assert.deepEqual(b3diag.timelineLines(api.samples, [0]), b3diag.timelineLines(api.samples, [0], api.pairs).filter(l => !l.startsWith('B3   pairs ')));
  assert.equal(b3diag.timelineLines(api.samples, [0]).filter(l => l.startsWith('B3   pairs')).length, 0);
  // A hook that throws never reaches the sampler or the print: its rows print as unavailable.
  for (const hook of [{ sample: async () => { throw new TypeError('down'); }, rows: b3pairs.rows }, { sample: async () => ({ gen: 1, pcs: [] }), rows: () => { throw new Error('bad'); } }]) {
    const out = [];
    const failing = b3diag.create({ pages: [b3page], survivors: [0], log: line => out.push(line) });
    failing.pairs = hook;
    await failing.sample('pre-leave');
    await failing.finishOnce('fail', new Error('smoke failed'));
    assert.equal(failing.printed, true);
    assert.deepEqual(out.filter(l => l.startsWith('B3   pairs')), ['B3   pairs unavailable', 'B3   pairs unavailable']);
  }
});

const PAIR_SMOKE_LINES = [
  "const b3pairs = require('./lib/b3-pairs.cjs'); // B3-PAIR-LABELS-1: candidate-pair labels per browser, logging only, on stdout.",
  'const pairLog = b3pairs.create();',
  "    await pairLog.print(pages, 'phase 3');",
  "    await pairLog.print(pages, 'phase 4');",
  '    b3.pairs = pairLog;',
  "    await pairLog.print(pages, 'phase 5');",
  ...PAIR_DUMP_LINES,
];
// Room redesign (owner, 2026-11-21): every tile tool moved into the tile's one "more" menu, so
// phase 3b opens that menu before it looks for Spotlight. These lines are only added, all in
// phase 3b, and are taken out before the pins below, so the original phase text still holds.
const ROOM_REDESIGN_SMOKE_LINES = [
  '    // Every tile tool sits in the tile\'s one "more" menu (owner, 2026-11-21): open it first.',
  '    await pages[1].locator(\'button[aria-label^="Options for "]\').first().click();',
  "    await pages[1].getByRole('menu').waitFor();",
  "    await pages[1].keyboard.press('Escape');",
  "    await pages[1].getByRole('menu').waitFor({ state: 'detached' });",
  '    await pages[0].locator(\'button[aria-label^="Options for "]\').first().click();',
];
// The landing from the Canva board (5755cdda) shows its button twice, so phase 1 clicks the first.
// The main button is "Pull up a chair" everywhere (owner, 2026-11-26), on the landing and in
// Getting ready. Each line is mapped back to its old text before the pins below, so the original
// phase text still holds.
const LANDING_SMOKE_RENAMES = [
  ["    await page0.getByRole('button', { name: 'Pull up a chair' }).first().click();", "    await page0.getByRole('button', { name: 'Open a room' }).click();"],
  ["    await page0.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();", "    await page0.locator('.latch-prejoin').getByRole('button', { name: 'Open a room', exact: true }).click();"],
];
// Getting ready in Cloche Lines (owner, 2026-12-04): the name field's label is "Your name", and
// Blur background is a switch in the Camera effects panel, opened first. Each line is mapped back
// to its old text before the pins below, so the original phase text still holds.
const GETTING_READY_SMOKE_RENAMES = [
  ["      const b = [...document.querySelectorAll('.latch-prejoin [role=\"switch\"]')].find(s => s.textContent.trim() === 'Blur background');", "      const b = document.querySelector('.latch-prejoin button[aria-label=\"Blur\"]');"],
  ["      return b && !b.disabled && b.getAttribute('aria-checked') === want;", "      return b && !b.disabled && b.getAttribute('aria-pressed') === want;"],
  ["      throw new Error(`phase 1b (${step}): no enabled Blur background switch with aria-checked=\"${pressed}\"`);", "      throw new Error(`phase 1b (${step}): no enabled Blur button with aria-pressed=\"${pressed}\"`);"],
  ["    await page0.getByLabel('Your name').fill('Browser 0');", "    await page0.getByLabel('Display name').fill('Browser 0');"],
  ["      await page0.locator('.latch-prejoin').getByRole('button', { name: 'Camera effects', exact: true }).click();", "      await blurButton('false', 'a');"],
  ["      await page0.locator('.latch-prejoin').getByRole('switch', { name: 'Blur background', exact: true }).click();", "      await page0.locator('.latch-prejoin').getByRole('button', { name: 'Blur', exact: true }).click();"],
  ["    await page1.getByLabel('Your name').fill('Browser 1');", "    await page1.getByLabel('Display name').fill('Browser 1');"],
  ["    await page2.getByLabel('Your name').fill('Browser 2');", "    await page2.getByLabel('Display name').fill('Browser 2');"],
  ["    await page3.getByLabel('Your name').fill('Browser 3');", "    await page3.getByLabel('Display name').fill('Browser 3');"],
  ["    await page1.getByLabel('Your name').fill('Browser 1 Rejoin');", "    await page1.getByLabel('Display name').fill('Browser 1 Rejoin');"],
  ["      await page.getByLabel('Your name').fill(name);", "      await page.getByLabel('Display name').fill(name);"],
  ["    await page3.getByLabel('Your name').fill('Browser 3 Retry');", "    await page3.getByLabel('Display name').fill('Browser 3 Retry');"],
];
// Slice 8 (pooled receive slots shipped): the bridge rewrites SSRCs per receiver, so T-B1 finds
// each share at a receiver by its page-map (the page records its clientId and latest page-map
// from /ws), checks the slot cleared on the SSRCs that receiver saw, and has browsers 0 and 1 pick
// Both, since a receiver gets only the share video it has on show. Two blocks changed: the /ws
// hook with the share helpers, and the T-B1 receive and clear checks. Each is mapped back to its
// old text before the pins below, so the original phase text still holds.
const SLICE8_SMOKE_BLOCKS = [
  {
    now: [
      "          // T-B1 (Slice 8, pooled receive slots): the bridge rewrites SSRCs per receiver, so a",
      "          // receiver finds a share by the page-map, which names the client on each share mid.",
      "          if (message.type === 'joined' && message.clientId) page.__clientId = message.clientId;",
      "          if (message.type === 'page-map') page.__pageMap = message.slots ?? [];",
      "        } catch {}",
      "      });",
      "    });",
      "    return page;",
      "  };",
      "",
      "  const getEpoch = async page => {",
      "    // CALL-01: the pill carries the epoch in data-epoch, and only once verified.",
      "    const epoch = await page.locator('[data-security=\"verified\"]').getAttribute('data-epoch');",
      "    assert.match(epoch ?? '', /^\\d+$/, `data-epoch must be an integer, got ${JSON.stringify(epoch)}`);",
      "    return parseInt(epoch, 10);",
      "  };",
      "  const epochAbove = (page, prev) => page.waitForFunction(prev => {",
      "    const e = document.querySelector('[data-security=\"verified\"]')?.getAttribute('data-epoch') ?? '';",
      "    return /^\\d+$/.test(e) && parseInt(e, 10) > prev;",
      "  }, prev, { timeout: 20000 });",
      "  const epochAt = (page, target) => page.waitForFunction(target => {",
      "    const e = document.querySelector('[data-security=\"verified\"]')?.getAttribute('data-epoch') ?? '';",
      "    return /^\\d+$/.test(e) && parseInt(e, 10) === target;",
      "  }, target, { timeout: 20000 });",
      "",
      "  // T-B1: the SSRCs a sharer sends its share on, from its sa and sv senders. Receivers see",
      "  // other SSRCs: the bridge rewrites them per receiver (pooled receive slots, Slice 8).",
      "  const shareSsrcs = page => page.evaluate(async () => {",
      "    const out = {};",
      "    for (const pc of window.__testPCs || []) for (const t of pc.getTransceivers()) {",
      "      if (t.mid !== 'sa' && t.mid !== 'sv') continue;",
      "      for (const entry of (await t.sender.getStats()).values()) if (entry.type === 'outbound-rtp') out[t.mid] = entry.ssrc;",
      "    }",
      "    return out;",
      "  });",
      "  // T-B1: one share as a receiver gets it, read on that receiver's share slot. Chrome",
      "  // reports no totalSamplesDecoded (artifacts/2026-10-02-screen-01-19a/stats-probe.log), so",
      "  // samples that are not concealment stand for decoded sound; they count only while an",
      "  // element plays the track, so they also show the receiver audio guard let it through.",
      "  // Each run logs whether the key exists, and reads the elements that play the slot's track.",
      "  // mids are the receiver's share mids the page-map gives the sharer; on each, the entry read is",
      "  // the one on the SSRC the receiver's current offer carries there.",
      "  const shareMids = (page, sharer) => {",
      "    const slots = (page.__pageMap ?? []).filter(slot => sharer.page.__clientId && slot.clientId === sharer.page.__clientId);",
      "    const sa = slots.find(slot => /^s\\d+a$/.test(slot.mid))?.mid;",
      "    const sv = slots.find(slot => /^s\\d+v$/.test(slot.mid))?.mid;",
      "    return sa && sv ? { sa, sv } : null;",
      "  };",
      "  const shareSlotStats = (page, mids) => page.evaluate(async ({ sa, sv }) => {",
      "    const out = {};",
      "    for (const pc of window.__testPCs || []) {",
      "      const offered = {};",
      "      let mid = '';",
      "      for (const line of (pc.remoteDescription?.sdp ?? '').split('\\r\\n')) {",
      "        if (line.startsWith('a=mid:')) mid = line.slice(6);",
      "        const m = /^a=ssrc:(\\d+) cname:/.exec(line);",
      "        if (m) offered[mid] = Number(m[1]);",
      "      }",
      "      for (const entry of (await pc.getStats()).values()) {",
      "        if (entry.type !== 'inbound-rtp' || entry.ssrc !== offered[entry.mid]) continue;",
      "        if (entry.mid === sa) {",
      "          const track = pc.getTransceivers().find(t => t.mid === entry.mid)?.receiver.track;",
      "          // 'audio, video': a video element holding the share track would also play its sound.",
      "          const els = [...document.querySelectorAll('audio, video')].filter(el => track && el.srcObject?.getTracks?.().includes(track));",
      "          out.audio = {",
      "            mid: entry.mid, samples: (entry.totalSamplesReceived || 0) - (entry.concealedSamples || 0), level: entry.audioLevel || 0,",
      "            decodedKey: 'totalSamplesDecoded' in entry, ssrc: entry.ssrc,",
      "            els: els.map(el => ({ paused: el.paused, muted: el.muted, readyState: el.readyState, time: el.currentTime })),",
      "          };",
      "        }",
      "        if (entry.mid === sv) out.video = { mid: entry.mid, frames: entry.framesDecoded || 0, ssrc: entry.ssrc };",
      "      }",
      "    }",
      "    return out;",
      "  }, mids);",
      ],
    was: [
      "        } catch {}",
      "      });",
      "    });",
      "    return page;",
      "  };",
      "",
      "  const getEpoch = async page => {",
      "    // CALL-01: the pill carries the epoch in data-epoch, and only once verified.",
      "    const epoch = await page.locator('[data-security=\"verified\"]').getAttribute('data-epoch');",
      "    assert.match(epoch ?? '', /^\\d+$/, `data-epoch must be an integer, got ${JSON.stringify(epoch)}`);",
      "    return parseInt(epoch, 10);",
      "  };",
      "  const epochAbove = (page, prev) => page.waitForFunction(prev => {",
      "    const e = document.querySelector('[data-security=\"verified\"]')?.getAttribute('data-epoch') ?? '';",
      "    return /^\\d+$/.test(e) && parseInt(e, 10) > prev;",
      "  }, prev, { timeout: 20000 });",
      "  const epochAt = (page, target) => page.waitForFunction(target => {",
      "    const e = document.querySelector('[data-security=\"verified\"]')?.getAttribute('data-epoch') ?? '';",
      "    return /^\\d+$/.test(e) && parseInt(e, 10) === target;",
      "  }, target, { timeout: 20000 });",
      "",
      "  // T-B1: the SSRCs a sharer sends its share on, from its sa and sv senders.",
      "  const shareSsrcs = page => page.evaluate(async () => {",
      "    const out = {};",
      "    for (const pc of window.__testPCs || []) for (const t of pc.getTransceivers()) {",
      "      if (t.mid !== 'sa' && t.mid !== 'sv') continue;",
      "      for (const entry of (await t.sender.getStats()).values()) if (entry.type === 'outbound-rtp') out[t.mid] = entry.ssrc;",
      "    }",
      "    return out;",
      "  });",
      "  // T-B1: one share as a receiver gets it, read on that receiver's share slot. Chrome",
      "  // reports no totalSamplesDecoded (artifacts/2026-10-02-screen-01-19a/stats-probe.log), so",
      "  // samples that are not concealment stand for decoded sound; they count only while an",
      "  // element plays the track, so they also show the receiver audio guard let it through.",
      "  // Each run logs whether the key exists, and reads the elements that play the slot's track.",
      "  const shareSlotStats = (page, ssrcs) => page.evaluate(async ({ sa, sv }) => {",
      "    const out = {};",
      "    for (const pc of window.__testPCs || []) for (const entry of (await pc.getStats()).values()) {",
      "      if (entry.type !== 'inbound-rtp') continue;",
      "      if (entry.ssrc === sa) {",
      "        const track = pc.getTransceivers().find(t => t.mid === entry.mid)?.receiver.track;",
      "        // 'audio, video': a video element holding the share track would also play its sound.",
      "        const els = [...document.querySelectorAll('audio, video')].filter(el => track && el.srcObject?.getTracks?.().includes(track));",
      "        out.audio = {",
      "          mid: entry.mid, samples: (entry.totalSamplesReceived || 0) - (entry.concealedSamples || 0), level: entry.audioLevel || 0,",
      "          decodedKey: 'totalSamplesDecoded' in entry,",
      "          els: els.map(el => ({ paused: el.paused, muted: el.muted, readyState: el.readyState, time: el.currentTime })),",
      "        };",
      "      }",
      "      if (entry.ssrc === sv) out.video = { mid: entry.mid, frames: entry.framesDecoded || 0 };",
      "    }",
      "    return out;",
      "  }, ssrcs);",
      ],
  },
  {
    now: [
      "    // Slice 8: with pooled receive slots a receiver gets the video only of the shares it has on",
      "    // show (it asks the bridge per tile), and the share view shows one share until Both is picked.",
      "    // Browsers 0 and 1 see two shares, so each picks Both, as a user does to see them side by",
      "    // side; each sharer sees only the other's share, which shows on its own.",
      "    for (const p of [page0, page1]) {",
      "      await p.getByRole('group', { name: 'Shared screens' }).getByRole('button', { name: 'Both' }).click({ timeout: 20000 });",
      "      await p.waitForFunction(() => [...document.querySelectorAll('[aria-label=\"Shared screens\"] button')]",
      "        .some(b => b.textContent.trim() === 'Both' && b.getAttribute('aria-pressed') === 'true'), null, { timeout: 10000 });",
      "    }",
      "",
      "    // R1(d): each share decodes at the host, browser 1 and the other sharer.",
      "    const receiversOf = s => [['browser 0', page0], ['browser 1', page1],",
      "      ...sharers.filter(o => o !== s).map(o => [o.name, o.page])];",
      "    const decodedKey = [];",
      "    for (const s of sharers) for (const [receiver, p] of receiversOf(s)) {",
      "      const deadline = Date.now() + 20000;",
      "      let before = null, prev = null, now = {};",
      "      const sound = () => before && now.audio && now.audio.samples > before.audio.samples && now.audio.level > 0;",
      "      const video = () => before && now.video && now.video.frames - before.video.frames >= FRESH_FRAMES;",
      "      do {",
      "        await p.waitForTimeout(250);",
      "        prev = now;",
      "        const mids = shareMids(p, s);",
      "        now = mids ? await shareSlotStats(p, mids) : {};",
      "        if (!before && now.audio && now.video) before = now;",
      "      } while (!(sound() && video() && sharePlaying(prev, now)) && Date.now() < deadline);",
      "      const seen = JSON.stringify({ before, prev, now });",
      "      assert.ok(before, `${receiver} never received ${s.name}'s share: ${seen}`);",
      "      assert.match(now.audio?.mid ?? '', /^s\\d+a$/, `${receiver} got ${s.name}'s share sound off a share slot: ${seen}`);",
      "      assert.match(now.video?.mid ?? '', /^s\\d+v$/, `${receiver} got ${s.name}'s share video off a share slot: ${seen}`);",
      "      assert.ok(sound(), `${receiver} is not playing ${s.name}'s share sound: ${seen}`);",
      "      assert.ok(sharePlaying(prev, now), `${receiver} has no one unmuted element playing ${s.name}'s share sound: ${seen}`);",
      "      assert.ok(video(), `${receiver} is not decoding ${s.name}'s share video: ${seen}`);",
      "      decodedKey.push(`${receiver}<-${s.name}:${now.audio.decodedKey}`);",
      "      (s.seen ??= new Map()).set(receiver, { sa: now.audio.ssrc, sv: now.video.ssrc });",
      "    }",
      "    console.log(`T-B1: inbound-rtp totalSamplesDecoded key present (receiver<-sharer): ${decodedKey.join(', ')}`);",
      "    console.log('T-B1: both shares, sound and video, decode and play at all 3 of their receivers (host, browser 1, the other sharer)');",
      "",
      "    // Closing the source tab is the browser's own stop: Chrome ends the capture tracks",
      "    // (artifacts/2026-10-02-screen-01-19a/close-probe.log), and onended sends share-stop.",
      "    for (const s of sharers) {",
      "      await s.source.close();",
      "      await s.page.waitForFunction(() => window.__shareCapture.ended, null, { timeout: 10000 });",
      "      for (const [receiver, p] of receiversOf(s)) {",
      "        // The SSRCs this receiver got the share on leave its offer, and its page-map stops",
      "        // naming the sharer on a share mid.",
      "        await p.waitForFunction(({ sa, sv }) => (window.__testPCs || []).every(pc => {",
      "          const sdp = pc.remoteDescription?.sdp ?? '';",
      "          return !sdp.includes(`a=ssrc:${sa} `) && !sdp.includes(`a=ssrc:${sv} `);",
      "        }), s.seen.get(receiver), { timeout: 20000 }).catch(() => { throw new Error(`${receiver} still has ${s.name}'s share slot`); });",
      "        const deadline = Date.now() + 10000;",
      "        while (shareMids(p, s) && Date.now() < deadline) await p.waitForTimeout(250);",
      "        assert.equal(shareMids(p, s), null, `${receiver}'s page-map still names ${s.name} on a share mid`);",
      ],
    was: [
      "    // R1(d): each share decodes at the host, browser 1 and the other sharer.",
      "    const receiversOf = s => [['browser 0', page0], ['browser 1', page1],",
      "      ...sharers.filter(o => o !== s).map(o => [o.name, o.page])];",
      "    const decodedKey = [];",
      "    for (const s of sharers) for (const [receiver, p] of receiversOf(s)) {",
      "      const deadline = Date.now() + 20000;",
      "      let before = null, prev = null, now = {};",
      "      const sound = () => before && now.audio && now.audio.samples > before.audio.samples && now.audio.level > 0;",
      "      const video = () => before && now.video && now.video.frames - before.video.frames >= FRESH_FRAMES;",
      "      do {",
      "        await p.waitForTimeout(250);",
      "        prev = now;",
      "        now = await shareSlotStats(p, s.ssrcs);",
      "        if (!before && now.audio && now.video) before = now;",
      "      } while (!(sound() && video() && sharePlaying(prev, now)) && Date.now() < deadline);",
      "      const seen = JSON.stringify({ before, prev, now });",
      "      assert.ok(before, `${receiver} never received ${s.name}'s share: ${seen}`);",
      "      assert.match(now.audio?.mid ?? '', /^s\\d+a$/, `${receiver} got ${s.name}'s share sound off a share slot: ${seen}`);",
      "      assert.match(now.video?.mid ?? '', /^s\\d+v$/, `${receiver} got ${s.name}'s share video off a share slot: ${seen}`);",
      "      assert.ok(sound(), `${receiver} is not playing ${s.name}'s share sound: ${seen}`);",
      "      assert.ok(sharePlaying(prev, now), `${receiver} has no one unmuted element playing ${s.name}'s share sound: ${seen}`);",
      "      assert.ok(video(), `${receiver} is not decoding ${s.name}'s share video: ${seen}`);",
      "      decodedKey.push(`${receiver}<-${s.name}:${now.audio.decodedKey}`);",
      "    }",
      "    console.log(`T-B1: inbound-rtp totalSamplesDecoded key present (receiver<-sharer): ${decodedKey.join(', ')}`);",
      "    console.log('T-B1: both shares, sound and video, decode and play at all 3 of their receivers (host, browser 1, the other sharer)');",
      "",
      "    // Closing the source tab is the browser's own stop: Chrome ends the capture tracks",
      "    // (artifacts/2026-10-02-screen-01-19a/close-probe.log), and onended sends share-stop.",
      "    for (const s of sharers) {",
      "      await s.source.close();",
      "      await s.page.waitForFunction(() => window.__shareCapture.ended, null, { timeout: 10000 });",
      "      for (const [receiver, p] of receiversOf(s)) {",
      "        await p.waitForFunction(({ sa, sv }) => (window.__testPCs || []).every(pc => {",
      "          const sdp = pc.remoteDescription?.sdp ?? '';",
      "          return !sdp.includes(`a=ssrc:${sa} `) && !sdp.includes(`a=ssrc:${sv} `);",
      "        }), s.ssrcs, { timeout: 20000 }).catch(() => { throw new Error(`${receiver} still has ${s.name}'s share slot`); });",
      ],
  },
];
const withSlice8Undone = text => SLICE8_SMOKE_BLOCKS.reduce((t, { now, was }) => t.replace(now.join('\n'), () => was.join('\n')), text);
// Send to waiting room (plan 2026-11-25) added phase 6b, which moves the room to a later epoch, so
// T-B1's first wait counts from phase 6b's epoch. The line is mapped back to its old text before
// the pins below, so the original phase text still holds.
const SEND_TO_WAITING_SMOKE_RENAMES = [
  ['    await epochAbove(page0, epochPhase6b);', '    await epochAbove(page0, epochPhase6);'],
];
// The host's menu takes BRAND.md's words (owner, 2026-12-04): Send to waiting room is Back to the door.
const HOST_WORDS_SMOKE_RENAMES = [
  ["    await page0.getByRole('menuitem', { name: 'Back to the door' }).click();", "    await page0.getByRole('menuitem', { name: 'Send to waiting room' }).click();"],
];
const withLandingUndone = text => withSlice8Undone(text).split('\n').map(line => [...LANDING_SMOKE_RENAMES, ...SEND_TO_WAITING_SMOKE_RENAMES, ...GETTING_READY_SMOKE_RENAMES, ...HOST_WORDS_SMOKE_RENAMES].find(([now]) => now === line)?.[1] ?? line).join('\n');
// Host Step out (2b02267a): with people in the room the host's Step out asks first, so phase 7
// confirms with Step out anyway. These lines are only added, all in phase 7, and are taken out
// before the pins below, so the original phase text still holds.
const HOST_STEP_OUT_SMOKE_LINES = [
  "    //    With people in the room the host's Step out asks first; Step out anyway leaves the",
  '    //    room running.',
  "    await page0.getByRole('dialog', { name: 'Step out' }).getByRole('button', { name: 'Step out anyway' }).click();",
];
const withoutRoomRedesign = text => withLandingUndone(text).split('\n').filter(line => !ROOM_REDESIGN_SMOKE_LINES.includes(line) && !HOST_STEP_OUT_SMOKE_LINES.includes(line)).join('\n');

test('host Step out: the smoke adds only its confirm lines, each once and inside phase 7', () => {
  const lines = smoke.split('\n');
  const start = lines.findIndex(line => line.startsWith('    // 7. Host departure freezes the room.'));
  const end = lines.findIndex(line => line.includes('PASS: phase 7:'));
  assert.ok(start > 0 && end > start, 'phase 7 found');
  for (const added of HOST_STEP_OUT_SMOKE_LINES) {
    const at = lines.flatMap((line, i) => (line === added ? [i] : []));
    assert.equal(at.length, 1, `added line not present exactly once: ${added.trim()}`);
    assert.ok(at[0] > start && at[0] < end, `added line outside phase 7: ${added.trim()}`);
  }
});

test('landing rename: phase 1 clicks the landing\'s first Pull up a chair, then Getting ready\'s, each once, and the old lines are gone', () => {
  const lines = smoke.split('\n');
  for (const [now, was] of LANDING_SMOKE_RENAMES) {
    assert.equal(lines.filter(line => line === now).length, 1, `renamed line not present exactly once: ${now.trim()}`);
    assert.equal(lines.filter(line => line === was).length, 0, `old line still present: ${was.trim()}`);
    assert.ok(lines.indexOf(now) < lines.findIndex(line => line.includes('PASS: phase 1:')), 'renamed line outside phase 1');
  }
});

test('Getting ready in Lines: the smoke fills "Your name" and turns blur on with the Blur background switch, each new line once, the old lines gone', () => {
  const lines = smoke.split('\n');
  for (const [now, was] of GETTING_READY_SMOKE_RENAMES) {
    assert.equal(lines.filter(line => line === now).length, 1, `renamed line not present exactly once: ${now.trim()}`);
    assert.equal(lines.filter(line => line === was).length, 0, `old line still present: ${was.trim()}`);
  }
});

test('room redesign: the smoke adds only its tile-menu lines, each once and inside phase 3b', () => {
  const lines = smoke.split('\n');
  const start = lines.findIndex(line => line.startsWith('    // UX-01 C2: the host spotlights someone'));
  const end = lines.findIndex(line => line.includes('PASS: phase 3b:'));
  assert.ok(start > 0 && end > start, 'phase 3b found');
  for (const added of ROOM_REDESIGN_SMOKE_LINES) {
    const at = lines.flatMap((line, i) => (line === added ? [i] : []));
    assert.equal(at.length, 1, `added line not present exactly once: ${added.trim()}`);
    assert.ok(at[0] > start && at[0] < end, `added line outside phase 3b: ${added.trim()}`);
  }
});

// Slice 3 added three marked blocks to the smoke: the chat frame capture and phases 3c and 5c.
// They are taken out, each with the blank line before a phase, so the B3 pin below still holds.
const SLICE3_BLOCKS = [
  ['        // Slice 3: every signaling frame', "        socket.on('framereceived', frame => page.__chatFrames.push(String(frame.payload)));", false],
  ['    // Slice 3 phase 3c:', "    await printE2eeStats('phase 3c');", true],
  ['    // Slice 3 phase 5c:', "    console.log('PASS: phase 5c: survivors exchanged chat after browser 1 left; browser 1 got none and kept none');", true],
  // Direct chats (2026-11-23) added phase 3d right after phase 3c, marked the same way.
  ['    // Direct chats: the host messages browser 2 alone', "    console.log('PASS: phase 3d: the host and browser 2 exchanged direct messages; browser 1 received no direct frame; no plaintext on the wire');", true],
  // Send to waiting room (plan 2026-11-25) added phase 6b right after phase 6, marked the same way.
  ['    // Send to waiting room (plan 2026-11-25):', "    await printE2eeStats('phase 6b');", true],
  // Visible encryption v1 (2026-12-03) added phase 3e right after phase 3, marked the same way.
  ['    // Visible encryption v1: behind each privacy mark', "    console.log('PASS: phase 3e: all 3 browsers showed the same room code for this epoch; the host ask opened the drawer on both guests');", true],
];

test('Slice 8 pooled shares: each changed smoke block is present once; the first before phase 1, the second inside T-B1', () => {
  const lines = smoke.split('\n');
  const at = SLICE8_SMOKE_BLOCKS.map(({ now }) => {
    const text = now.join('\n');
    assert.equal(smoke.split(text).length - 1, 1, `changed block not present exactly once: ${now[0].trim()}`);
    return smoke.slice(0, smoke.indexOf(text)).split('\n').length - 1;
  });
  const phase1 = lines.findIndex(line => line.includes('PASS: phase 1:'));
  const tb1 = lines.findIndex(line => line.startsWith('    // T-B1 (SCREEN-01'));
  const tb1End = lines.findIndex(line => line.includes('PASS: T-B1 (19a)'));
  assert.ok(at[0] < phase1, 'the /ws hook and share helpers come before phase 1');
  assert.ok(at[1] > tb1 && at[1] + SLICE8_SMOKE_BLOCKS[1].now.length < tb1End, 'the receive and clear checks sit inside T-B1');
  assert.equal(withSlice8Undone(smoke).split('\n').length, lines.length
    - SLICE8_SMOKE_BLOCKS.reduce((n, { now, was }) => n + now.length - was.length, 0));
});

test('send to waiting room: phase 6b sits between phase 6 and T-B1, and T-B1 counts from its epoch', () => {
  const lines = smoke.split('\n');
  const phase6 = lines.findIndex(line => line.includes('PASS: phase 6:'));
  const start = lines.findIndex(line => line.startsWith('    // Send to waiting room (plan 2026-11-25):'));
  const end = lines.indexOf("    await printE2eeStats('phase 6b');");
  const tb1 = lines.findIndex(line => line.startsWith('    // T-B1 (SCREEN-01'));
  assert.ok(phase6 > 0 && start > phase6 && end > start && tb1 > end, 'phase 6b between phase 6 and T-B1');
  for (const [now, was] of SEND_TO_WAITING_SMOKE_RENAMES) {
    const at = lines.flatMap((line, i) => (line === now ? [i] : []));
    assert.equal(at.length, 1, `renamed line not present exactly once: ${now.trim()}`);
    assert.ok(at[0] > tb1, `renamed line outside T-B1: ${now.trim()}`);
    assert.ok(!lines.slice(tb1).includes(was), `old line still in T-B1: ${was.trim()}`);
  }
  const block = lines.slice(start, end + 1).join('\n');
  assert.match(block, /getByRole\('menuitem', \{ name: 'Back to the door' \}\)/);
  assert.match(block, /'Back from the room'/);
  assert.match(block, /The host moved you to the waiting room\. Chat from before you stepped out isn't kept\./);
  assert.match(block, /'phase 6b: browser 2 still shows chat from before it was sent out'/);
});
function withoutSlice3(text) {
  const out = [];
  let end = null;
  for (const line of withoutRoomRedesign(text).split('\n')) {
    if (end !== null) {
      if (line === end) end = null;
      continue;
    }
    const block = SLICE3_BLOCKS.find(([start]) => line.startsWith(start));
    if (block) {
      if (block[2] && out[out.length - 1] === '') out.pop();
      end = block[1];
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}
const withoutPairSmoke = text => withoutSlice3(text).split('\n').filter(line => !PAIR_SMOKE_LINES.includes(line)).join('\n');

test('B3-PAIR-LABELS-1: the smoke minus exactly its seven new lines is byte-identical to the smoke at 2d6376e7, each line at its print point and outside the guarded phase blocks', () => {
  assert.equal(withoutSlice3(smoke).split('\n').length - withoutPairSmoke(smoke).split('\n').length, PAIR_SMOKE_LINES.length);
  for (const [start] of SLICE3_BLOCKS) assert.equal(smoke.split('\n').filter(l => l.startsWith(start)).length, 1, `Slice 3 block not present exactly once: ${start.trim()}`);
  for (const line of PAIR_SMOKE_LINES) assert.equal(smoke.split('\n').filter(l => l === line).length, 1, `new line not present exactly once: ${line.trim()}`);
  assert.equal(sha256(withoutPairSmoke(smoke)), '83c547a08bf60471415450bb0b1433a5c5e7412d691afc3e2687d2ae6ce881c2');
  assert.match(smoke, /\nconst jvbdiag = require\('\.\/lib\/jvb-diag\.cjs'\);[^\n]*\nconst b3pairs = require\('\.\/lib\/b3-pairs\.cjs'\);/);
  assert.match(smoke, /\nconst chromeLogs = chromelog\.create\(\);\nconst pairLog = b3pairs\.create\(\);\n/);
  for (const n of [3, 4, 5]) {
    assert.match(smoke, new RegExp(`\\n {4}console\\.log\\([\`']PASS: phase ${n}: [^\\n]*\\n {4}await printE2eeStats\\('phase ${n}'\\);\\n {4}await pairLog\\.print\\(pages, 'phase ${n}'\\);\\n`), `phase ${n} print point`);
  }
  assert.match(smoke, /\n {4}b3\.bridge = jvbdiag\.create\(\);\n {4}b3\.pairs = pairLog;\n/);
  for (const n of [1, 4, 5]) assert.ok(!phase(n).includes('pairLog'), `phase ${n} block gained a pair line`);
  assert.ok(!PAIR_SMOKE_LINES.some(line => line.includes('console.error(')), 'no new stderr site');
});

test('B3-PAIR-LABELS-1: print never rejects: an unreadable, closed or missing page prints one line, and a throwing log is ignored', async () => {
  const lines = await printed([{ evaluate: async () => { throw new TypeError('gone'); } }, { isClosed: () => true }, null,
    { evaluate: async () => { const e = new Error('x'); e.name = 'SYNTHTOKENNAME'; throw e; } }], 'failure');
  assert.deepEqual(lines, ['B3P failure: candidate pairs of 4 browser(s); labels are per document (g<N>), logging only',
    'B3P failure b0 unavailable: TypeError', 'B3P failure b1 closed', 'B3P failure b2 unavailable: TypeError', 'B3P failure b3 unavailable: Error']);
  await b3pairs.create({ log: () => { throw new Error('log down'); } }).print([pairPage(pairWindow(pairStats(pairFixture().entries)))], 'phase 5');
  assert.deepEqual(await printed('not pages', 'Phase X!'), ['B3P other: candidate pairs of 0 browser(s); labels are per document (g<N>), logging only']);
  assert.deepEqual(await printed([pairPage({})], 'phase 4'), ['B3P phase 4: candidate pairs of 1 browser(s); labels are per document (g<N>), logging only', 'B3P phase 4 b0 g1 no peer connection']);
});

test('B3-PAIR-LABELS-1: the rows go to stdout (console.log) by default, never to stderr', async () => {
  const log = console.log, error = console.error;
  const out = [], err = [];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    await b3pairs.create().print([pairPage(pairWindow(pairStats(pairFixture().entries)))], 'phase 3');
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.deepEqual(out, PAIR_TABLE_FIXTURE);
  assert.deepEqual(err, []);
});
