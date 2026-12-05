import { expect, it, vi } from 'vitest';
import { concatBytes, utf8 } from './encoding';
import type { Bytes } from './encoding';
import { deriveAdmissionKeys } from './keys';
import { decryptDisplayName } from './name';
import { admitAuth, newKnockId, sha256, verifyKnockProof } from './proof';
import { decodeRoomSecret, formatRoomSecret, generateRoomSecret } from './secret';
import { decisionTag } from './decision';
import {
  MAX_AUTOMATIC_REKNOCKS,
  OUTCOME_STRINGS,
  TAG_LABELS,
  createGuestReceive,
  createKnock,
  createOutcomeGate,
  mayReknock,
  validatePasswordGate,
  waitingText,
} from './guest';

const ROOM = 'room-guest';
const CLIENT = 'guest1';
const NAME = 'Ada Lovelace';

const bytes = (text: string): Bytes => utf8(text);

function containsBytes(haystack: Bytes, needle: Bytes): boolean {
  outer: for (let at = 0; at + needle.byteLength <= haystack.byteLength; at++) {
    for (let i = 0; i < needle.byteLength; i++) if (haystack[at + i] !== needle[i]) continue outer;
    return true;
  }
  return false;
}

async function fixture() {
  const keys = await deriveAdmissionKeys(generateRoomSecret(), ROOM);
  const kpHash = await sha256(bytes('guest key package'));
  const knockId = newKnockId();
  const welcome = bytes('welcome-bytes');
  const memberKey = new Uint8Array(32).fill(3);
  return { keys, kpHash, knockId, welcome, memberKey };
}

function joinStub(overrides: Partial<{ groupId: Bytes; latchHost: Bytes; memberSignatureKeys: Bytes[] }> = {}) {
  const memberKey = new Uint8Array(32).fill(3);
  return {
    groupId: bytes(ROOM),
    latchHost: memberKey,
    memberSignatureKeys: [memberKey],
    ...overrides,
  };
}

async function makeAdmit(
  keys: Awaited<ReturnType<typeof deriveAdmissionKeys>>,
  fields: { roomId: string; clientId: string; kpHash: Bytes; knockId: Bytes },
  welcome: Bytes,
) {
  const welcomeHash = await sha256(welcome);
  return admitAuth(keys, { ...fields, welcomeHash });
}

it('validatePasswordGate: missing S shows the exact 2.3 prompt', () => {
  expect(validatePasswordGate(null)).toEqual({
    type: 'gate',
    message: 'This room has a password. Paste it or type it in.',
  });
});

it('validatePasswordGate: a wrong check character shows the exact 2.3 retry and its typed reason', () => {
  const text = formatRoomSecret(generateRoomSecret()).replace(/-/g, '');
  const bad = text.slice(0, 26) + (text[26] === '0' ? '1' : '0');
  expect(validatePasswordGate(bad)).toEqual({
    type: 'error',
    message: "That password doesn't look right. Check it and try again.",
    reason: 'check',
  });
  expect(validatePasswordGate('ABC')).toEqual({
    type: 'error',
    message: "That password doesn't look right. Check it and try again.",
    reason: 'length',
  });
});

it('validatePasswordGate: a formatted secret proceeds with the 16 bytes decodeRoomSecret yields', () => {
  const secret = generateRoomSecret();
  const result = validatePasswordGate(formatRoomSecret(secret));
  expect(result.type).toBe('proceed');
  if (result.type !== 'proceed') return;
  expect(result.secret).toEqual(decodeRoomSecret(formatRoomSecret(secret)));
  expect(result.secret.byteLength).toBe(16);
});

it('createKnock: proves S, hashes the package, and leaves the name only as nameCt', async () => {
  const { keys, kpHash } = await fixture();
  const keyPackage = bytes('guest key package');
  const knock = await createKnock(keys, ROOM, CLIENT, keyPackage, NAME);

  expect(knock.kpHash).toEqual(kpHash);
  expect(await verifyKnockProof(keys, { roomId: ROOM, clientId: CLIENT, ...knock }, knock.proof)).toBe(true);
  expect(await decryptDisplayName(keys, { roomId: ROOM, clientId: CLIENT }, knock.nameCt)).toBe(NAME);
  for (const field of [knock.knockId, knock.kpHash, knock.proof, knock.nameCt]) {
    expect(containsBytes(field, utf8(NAME))).toBe(false);
  }
  const again = await createKnock(keys, ROOM, CLIENT, keyPackage, NAME);
  expect(again.knockId).not.toEqual(knock.knockId);
  expect(again.nameCt).not.toEqual(knock.nameCt);
});

it('waitingText: the 2.5 late string starts at two minutes', () => {
  expect(waitingText(0)).toBe("You've knocked. Someone inside will let you in.");
  expect(waitingText(119_999)).toBe("You've knocked. Someone inside will let you in.");
  expect(waitingText(120_000)).toBe('Still waiting — the host may be away.');
  expect(waitingText(600_000)).toBe('Still waiting — the host may be away.');
});

it('receive: a valid pair joins once and only then starts the call view', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn((_welcome: Bytes) => joinStub());
  const discardAndReturnToGate = vi.fn();
  const onAdmitted = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted });

  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };
  expect(await receive.receive({ data: welcome, admit })).toBe('admitted');
  expect(joinFromWelcome).toHaveBeenCalledTimes(1);
  expect(joinFromWelcome.mock.calls[0][0]).toEqual(welcome);
  expect(onAdmitted).toHaveBeenCalledTimes(1);
  expect(discardAndReturnToGate).not.toHaveBeenCalled();
  expect(receive.status).toBe('consumed');
});

it('receive: an accepted Welcome reports the accepted sequence number', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const onAdmitted = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome: () => joinStub(), discardAndReturnToGate: vi.fn(), onAdmitted });
  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };

  expect(await receive.receive({ data: welcome, admit, seq: 7 })).toBe('admitted');
  expect(onAdmitted).toHaveBeenCalledWith(7);
});

it('receive: a welcome the authenticator does not cover never touches MLS, and waits on', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const record = vi.fn();
  const joinFromWelcome = vi.fn(() => joinStub());
  const discardAndReturnToGate = vi.fn();
  const onAdmitted = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted, record });

  const auth = await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome);
  const tampered = bytes('welcome-bytes!');
  expect(await receive.receive({ data: tampered, admit: { knockId, admitAuth: auth } })).toBe('waiting');
  expect(joinFromWelcome).not.toHaveBeenCalled();
  expect(onAdmitted).not.toHaveBeenCalled();
  expect(discardAndReturnToGate).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledWith('admit-mismatch');
  expect(receive.status).toBe('open');

  const honest = await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome);
  expect(await receive.receive({ data: welcome, admit: { knockId, admitAuth: honest } })).toBe('admitted');
  expect(joinFromWelcome).toHaveBeenCalledTimes(1);
});

it('receive: an authenticator under a different S is refused before any MLS call', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const other = await deriveAdmissionKeys(generateRoomSecret(), ROOM);
  const joinFromWelcome = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted: vi.fn() });

  const auth = await makeAdmit(other, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome);
  expect(await receive.receive({ data: welcome, admit: { knockId, admitAuth: auth } })).toBe('waiting');
  expect(joinFromWelcome).not.toHaveBeenCalled();
});

it('receive: an authenticator bound to other fields does not admit', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted: vi.fn() });

  const echoed = {
    roomId: 'other-room',
    clientId: 'other-client',
    kpHash: new Uint8Array(32).fill(9),
    knockId,
  };
  const auth = await makeAdmit(keys, echoed, welcome);
  expect(await receive.receive({ data: welcome, admit: { knockId, admitAuth: auth } })).toBe('waiting');
  expect(joinFromWelcome).not.toHaveBeenCalled();
});

it('receive: a welcome without an admit pair is discarded and keeps waiting', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const record = vi.fn();
  const joinFromWelcome = vi.fn(() => joinStub());
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted: vi.fn(), record });

  expect(await receive.receive({ data: welcome })).toBe('waiting');
  expect(joinFromWelcome).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledWith('admit-missing');

  const auth = await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome);
  expect(await receive.receive({ data: welcome, admit: { knockId, admitAuth: auth } })).toBe('admitted');
});

it('receive: a pair for another knock is dropped without spending the open state', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn(() => joinStub());
  const record = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted: vi.fn(), record });

  const foreign = { knockId: newKnockId(), admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };
  expect(await receive.receive({ data: welcome, admit: foreign })).toBe('dropped');
  expect(joinFromWelcome).not.toHaveBeenCalled();

  const auth = await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome);
  expect(await receive.receive({ data: welcome, admit: { knockId, admitAuth: auth } })).toBe('admitted');
});

it('receive: two concurrently delivered copies join exactly once', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn(() => joinStub());
  const onAdmitted = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted });

  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };
  const [first, second] = await Promise.all([
    receive.receive({ data: welcome, admit }),
    receive.receive({ data: welcome, admit }),
  ]);
  expect([first, second].sort()).toEqual(['admitted', 'dropped']);
  expect(joinFromWelcome).toHaveBeenCalledTimes(1);
  expect(onAdmitted).toHaveBeenCalledTimes(1);
});

it('receive: once consumed every later copy is dropped', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn(() => joinStub());
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate: vi.fn(), onAdmitted: vi.fn() });
  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };

  expect(await receive.receive({ data: welcome, admit })).toBe('admitted');
  expect(await receive.receive({ data: welcome, admit })).toBe('dropped');
  expect(joinFromWelcome).toHaveBeenCalledTimes(1);
});

it('receive: after joining, a group id that is not roomId discards the group and returns to the gate', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn(() => joinStub({ groupId: bytes('plant-room') }));
  const discardAndReturnToGate = vi.fn();
  const onAdmitted = vi.fn();
  const record = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted, record });
  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };

  expect(await receive.receive({ data: welcome, admit })).toBe('no-host');
  expect(joinFromWelcome).toHaveBeenCalledTimes(1);
  expect(discardAndReturnToGate).toHaveBeenCalledWith('group-id');
  expect(onAdmitted).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledWith('no-host-group-id');
  expect(receive.status).not.toBe('consumed');
});

it('receive: after joining, a latch_host naming no member discards the group and returns to the gate', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const joinFromWelcome = vi.fn(() => joinStub({ latchHost: new Uint8Array(32).fill(7), memberSignatureKeys: [new Uint8Array(32).fill(3)] }));
  const discardAndReturnToGate = vi.fn();
  const record = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted: vi.fn(), record });
  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };

  expect(await receive.receive({ data: welcome, admit })).toBe('no-host');
  expect(discardAndReturnToGate).toHaveBeenCalledWith('latch-host');
  expect(record).toHaveBeenCalledWith('no-host-latch-host');
});

it('receive: a latch_host naming any current member passes, not only the first', async () => {
  const { keys, kpHash, knockId, welcome } = await fixture();
  const second = new Uint8Array(32).fill(5);
  const joinFromWelcome = vi.fn(() => joinStub({ latchHost: second, memberSignatureKeys: [new Uint8Array(32).fill(3), second] }));
  const discardAndReturnToGate = vi.fn();
  const onAdmitted = vi.fn();
  const receive = createGuestReceive({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted });
  const admit = { knockId, admitAuth: await makeAdmit(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, welcome) };

  expect(await receive.receive({ data: welcome, admit })).toBe('admitted');
  expect(discardAndReturnToGate).not.toHaveBeenCalled();
  expect(onAdmitted).toHaveBeenCalledTimes(1);
});

it('outcomes: every decision maps to one 3.4 string and effect', async () => {
  expect(OUTCOME_STRINGS).toEqual({
    'not-now': "You're still waiting to be let in.",
    password: "That password didn't match",
      'incompatible-client': "This browser couldn't come in. Reloading the page usually sorts it out.",
    denied: "You weren't let in this time.",
    expired: "No one's come to the door yet. Knock again whenever you like.",
    'no-host': "There's no one here to let you in.",
    full: 'This room is full right now',
    'invite-invalid': 'This invite link is no longer valid',
    locked: 'This room is locked right now',
  });
});


it('outcomes: an incompatible client is final, tagged, and returns to the gate', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const tag = await decisionTag(keys, own, 'incompatible-client');
  const outcome = await gate.accept({ knockId, decision: 'incompatible-client', tag });
  expect(outcome).toMatchObject({
    reason: 'incompatible-client',
      message: "This browser couldn't come in. Reloading the page usually sorts it out.",
    tagStatus: 'possessed-s',
    effect: 'gate',
  });
  expect(await gate.accept({ knockId, decision: 'denied', tag })).toBeNull();
});

it('outcomes: a valid tag is labelled as coming from someone who possessed S, never the host', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const tag = await decisionTag(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, 'denied');

  const decision = await gate.accept({ knockId, decision: 'denied', tag });
  expect(decision?.reason).toBe('denied');
  expect(decision?.message).toBe("You weren't let in this time.");
  expect(decision?.tagStatus).toBe('possessed-s');
  expect(decision?.label).toBe(TAG_LABELS['possessed-s']);
  expect(decision?.label).not.toMatch(/host|room/i);
});

it('outcomes: a missing, wrong or foreign tag is only server said, and never a host decision', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };
  const fresh = () => createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });

  expect((await fresh().accept({ knockId, decision: 'denied' }))?.tagStatus).toBe('server-said');
  expect((await fresh().accept({ knockId, decision: 'not-now', tag: new Uint8Array(32) }))?.tagStatus).toBe('server-said');
  const wrongDecision = await decisionTag(keys, own, 'not-now');
  expect((await fresh().accept({ knockId, decision: 'denied', tag: wrongDecision }))?.tagStatus).toBe('server-said');
  const other = await deriveAdmissionKeys(generateRoomSecret(), ROOM);
  const foreignTag = await decisionTag(other, own, 'denied');
  expect((await fresh().accept({ knockId, decision: 'denied', tag: foreignTag }))?.tagStatus).toBe('server-said');
});

it('outcomes: decoy fields echoed on the message never stand in for the guest own fields', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };
  const fresh = () => createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const decoys = { roomId: 'other-room', clientId: 'other', kpHash: new Uint8Array(32).fill(9) };

  const ownTag = await decisionTag(keys, own, 'denied');
  const withOwnTag = { knockId, decision: 'denied', tag: ownTag, ...decoys };
  expect((await fresh().accept(withOwnTag))?.tagStatus).toBe('possessed-s');

  const decoyTag = await decisionTag(keys, { ...decoys, knockId }, 'denied');
  const withDecoyTag = { knockId, decision: 'denied', tag: decoyTag, ...decoys };
  expect((await fresh().accept(withDecoyTag))?.tagStatus).toBe('server-said');
});

it('outcomes: only a verified final decision locks the knock, claimed before any await (owner ruling i)', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };

  // A decision for another knock is ignored outright.
  expect(await gate.accept({ knockId: newKnockId(), decision: 'denied' })).toBeNull();

  // The claim is synchronous: two copies delivered together cannot both pass the
  // check, even though tag verification is async.
  const deniedTag = await decisionTag(keys, own, 'denied');
  const [first, copy] = await Promise.all([
    gate.accept({ knockId, decision: 'denied', tag: deniedTag }),
    gate.accept({ knockId, decision: 'denied', tag: deniedTag }),
  ]);
  expect(first?.reason).toBe('denied');
  expect(first?.tagStatus).toBe('possessed-s');
  expect(copy).toBeNull();

  // Once a verified final decision has landed, later decisions are ignored.
  const passwordTag = await decisionTag(keys, own, 'password');
  expect(await gate.accept({ knockId, decision: 'password', tag: passwordTag })).toBeNull();
});

it('outcomes: a verified not-now followed by a verified denied applies the denied (owner ruling i)', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };

  const notNow = await gate.accept({ knockId, decision: 'not-now', tag: await decisionTag(keys, own, 'not-now') });
  expect(notNow?.reason).toBe('not-now');
  expect(notNow?.tagStatus).toBe('possessed-s');
  expect(notNow?.effect).toBe('stay');

  const denied = await gate.accept({ knockId, decision: 'denied', tag: await decisionTag(keys, own, 'denied') });
  expect(denied?.reason).toBe('denied');
  expect(denied?.tagStatus).toBe('possessed-s');
  expect(denied?.effect).toBe('gate');
});

it('outcomes: an untagged not-now is only server said and leaves a later honest decision free', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const deniedTag = await decisionTag(keys, { roomId: ROOM, clientId: CLIENT, kpHash, knockId }, 'denied');

  const notNow = await gate.accept({ knockId, decision: 'not-now' });
  expect(notNow?.tagStatus).toBe('server-said');
  expect(notNow?.effect).toBe('stay');
  const denied = await gate.accept({ knockId, decision: 'denied', tag: deniedTag });
  expect(denied?.reason).toBe('denied');
  expect(denied?.tagStatus).toBe('possessed-s');
  expect(denied?.effect).toBe('gate');
});

it('outcomes: a server expired after a host not-now still applies and returns to the gate', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const own = { roomId: ROOM, clientId: CLIENT, kpHash, knockId };
  const notNow = await gate.accept({ knockId, decision: 'not-now', tag: await decisionTag(keys, own, 'not-now') });
  expect(notNow?.effect).toBe('stay');

  const expired = await gate.accept({ knockId, decision: 'expired' });
  expect(expired?.reason).toBe('expired');
  expect(expired?.message).toBe("No one's come to the door yet. Knock again whenever you like.");
  expect(expired?.tagStatus).toBe('server-said');
  expect(expired?.effect).toBe('gate');
});

it('outcomes: a decision named like an Object prototype member is ignored and does not lock', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  expect(await gate.accept({ knockId, decision: 'constructor' })).toBeNull();
  expect(await gate.accept({ knockId, decision: 'toString' })).toBeNull();
  expect((await gate.accept({ knockId, decision: 'expired' }))?.reason).toBe('expired');
});

it('outcomes: an unknown decision string is ignored and does not become final', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  expect(await gate.accept({ knockId, decision: 'maybe-later' })).toBeNull();
  expect((await gate.accept({ knockId, decision: 'expired' }))?.reason).toBe('expired');
});

it('outcomes: server-said reasons carry no tag status and their own effects', async () => {
  const { keys, kpHash, knockId } = await fixture();
  const gate = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  const expired = await gate.accept({ knockId, decision: 'expired' });
  expect(expired?.tagStatus).toBe('server-said');
  expect(expired?.label).toBe(TAG_LABELS['server-said']);
  expect(expired?.effect).toBe('gate');

  const gate2 = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  expect((await gate2.accept({ knockId, decision: 'full' }))?.effect).toBe('refused');
  const gate3 = createOutcomeGate({ keys, roomId: ROOM, clientId: CLIENT, kpHash, knockId });
  expect((await gate3.accept({ knockId, decision: 'not-now' }))?.effect).toBe('stay');
});

it('re-knock policy: exactly one automatic re-knock, then the gate', () => {
  expect(MAX_AUTOMATIC_REKNOCKS).toBe(1);
  expect(mayReknock(0)).toBe(true);
  expect(mayReknock(1)).toBe(false);
  expect(mayReknock(2)).toBe(false);
});

it('outcomes a guest sees after a decision never name the host or the room (design/BRAND.md §5)', () => {
  for (const reason of ['not-now', 'denied', 'password', 'incompatible-client', 'expired', 'no-host'] as const) {
    expect(OUTCOME_STRINGS[reason]).not.toMatch(/\b(host|room)\b/i);
  }
  expect(OUTCOME_STRINGS['no-host']).not.toMatch(/for now/i);
});
