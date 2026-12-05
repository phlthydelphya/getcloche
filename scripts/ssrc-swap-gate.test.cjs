// Unit test for the validity gate in ssrc-swap-trial.cjs.  Runs with no stack:
// the gate decides whether a trial's result may be read at all, so it has to be
// right before any stack time is spent.
const assert = require('node:assert/strict');
const { parseOffer, classify } = require('./ssrc-swap-trial.cjs');

// Minimal shape of what meet-signal emits; see focus.BuildParticipantOffer.
function offer(slots) {
  return slots.map(([mid, kind, dir, ssrc]) =>
    `m=${kind} 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:${mid}\r\na=${dir}\r\n` +
    (ssrc ? `a=ssrc:${ssrc} cname:focus\r\n` : '')
  ).join('').replace(/^m=/, 'v=0\r\nm=');
}
const mids = sdp => ({ t: 0, mids: parseOffer(sdp) });

const A = 1111, B = 2222, Y = 3333;

// parseOffer reads direction and SSRC per mid, and reports 0 for an empty slot.
const parsed = parseOffer(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'inactive', 0]]));
assert.deepEqual(parsed.r0v, { kind: 'video', dir: 'sendonly', ssrc: A });
assert.deepEqual(parsed.r1v, { kind: 'video', dir: 'inactive', ssrc: 0 });

// VALID: slot r1v stays sendonly while only its SSRC changes.  Control r0v holds.
let r = classify([
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', B]])),
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', Y]])),
]);
assert.equal(r.verdict, 'VALID');
assert.equal(r.mid, 'r1v');
assert.equal(r.control, 'r0v');
assert.deepEqual([r.fromSSRC, r.toSSRC], [B, Y]);

// DISCARD: the leave and the join landed in separate offers, so the slot passed
// through inactive.  This is the known bug re-running, not the invariant.
r = classify([
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', B]])),
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'inactive', 0]])),
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', Y]])),
]);
assert.equal(r.verdict, 'DISCARD');
assert.match(r.detail, /sendonly->inactive->sendonly/);

// NO_SWAP: the joiner landed in a different slot, so nothing was tested.
r = classify([
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', B]])),
  mids(offer([['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', B]])),
]);
assert.equal(r.verdict, 'NO_SWAP');

// Audio m-lines must not be mistaken for the slot under test.
r = classify([
  mids(offer([['r0a', 'audio', 'sendonly', 9], ['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', B]])),
  mids(offer([['r0a', 'audio', 'sendonly', 9], ['r0v', 'video', 'sendonly', A], ['r1v', 'video', 'sendonly', Y]])),
]);
assert.equal(r.verdict, 'VALID');
assert.equal(r.mid, 'r1v');

console.log('PASS: validity gate discards inactive transits, keeps pure SSRC changes');
