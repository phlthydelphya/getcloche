import { expect, it } from 'vitest';
import { deriveAdmissionKeys, generateRoomSecret, newKnockId } from './index';
import { DECISION_BYTES, decisionTag, verifyDecisionTag } from './decision';
import type { KnockFields } from './proof';
import type { Bytes } from './encoding';

const ROOM = 'room-decision';
const OWN: KnockFields = {
  roomId: ROOM,
  clientId: 'guest1',
  kpHash: kpBytes(1),
  knockId: knockBytes(2),
};

function kpBytes(fill: number): Bytes {
  return new Uint8Array(32).fill(fill);
}

function knockBytes(fill: number): Bytes {
  return new Uint8Array(16).fill(fill);
}

async function ownKeys() {
  return deriveAdmissionKeys(generateRoomSecret(), ROOM);
}

it('encodes decisions as the fixed bytes of 1.2', () => {
  expect(DECISION_BYTES['not-now']).toBe(0x01);
  expect(DECISION_BYTES.denied).toBe(0x02);
  expect(DECISION_BYTES.password).toBe(0x03);
  expect(DECISION_BYTES['incompatible-client']).toBe(0x04);
});

it('a tag verifies against the fields it was computed over', async () => {
  const keys = await ownKeys();
  const tag = await decisionTag(keys, OWN, 'not-now');
  expect(tag.byteLength).toBe(32);
  expect(await verifyDecisionTag(keys, OWN, 'not-now', tag)).toBe(true);
});

it('a tag for one decision never verifies for another', async () => {
  const keys = await ownKeys();
  const forNotNow = await decisionTag(keys, OWN, 'not-now');
  expect(await verifyDecisionTag(keys, OWN, 'denied', forNotNow)).toBe(false);
  expect(await verifyDecisionTag(keys, OWN, 'password', forNotNow)).toBe(false);
  expect(await verifyDecisionTag(keys, OWN, 'incompatible-client', forNotNow)).toBe(false);
});

it('verifies only against the verifying client field values, never echoed ones', async () => {
  const keys = await ownKeys();
  const echoed: KnockFields = { ...OWN, roomId: 'other-room', clientId: 'other', kpHash: kpBytes(9), knockId: knockBytes(9) };
  const forEchoed = await decisionTag(keys, echoed, 'denied');
  expect(await verifyDecisionTag(keys, OWN, 'denied', forEchoed)).toBe(false);
  const forOwn = await decisionTag(keys, OWN, 'denied');
  expect(await verifyDecisionTag(keys, OWN, 'denied', forOwn)).toBe(true);
});

it('rejects a tag with any single flipped bit', async () => {
  const keys = await ownKeys();
  const tag = await decisionTag(keys, OWN, 'password');
  for (const at of [0, 15, 31]) {
    const tampered = new Uint8Array(tag);
    tampered[at] ^= 1;
    expect(await verifyDecisionTag(keys, OWN, 'password', tampered)).toBe(false);
  }
});

it('rejects a tag computed under a different K_admit', async () => {
  const signer = await deriveAdmissionKeys(generateRoomSecret(), ROOM);
  const verifier = await ownKeys();
  const tag = await decisionTag(signer, OWN, 'not-now');
  expect(await verifyDecisionTag(verifier, OWN, 'not-now', tag)).toBe(false);
});

it('refuses a field of the wrong width rather than framing it', async () => {
  const keys = await ownKeys();
  await expect(decisionTag(keys, { ...OWN, kpHash: new Uint8Array(31) }, 'denied')).rejects.toThrow(RangeError);
  await expect(decisionTag(keys, { ...OWN, knockId: new Uint8Array(15) }, 'denied')).rejects.toThrow(RangeError);
  await expect(
    verifyDecisionTag(keys, { ...OWN, kpHash: new Uint8Array(31) }, 'denied', new Uint8Array(32)),
  ).rejects.toThrow(RangeError);
});

it('is deterministic for one knock: two hosts holding S agree', async () => {
  const secret = generateRoomSecret();
  const a = await deriveAdmissionKeys(secret, ROOM);
  const b = await deriveAdmissionKeys(secret, ROOM);
  const tag = await decisionTag(a, OWN, 'denied');
  expect(await verifyDecisionTag(b, OWN, 'denied', tag)).toBe(true);
  expect(await decisionTag(b, OWN, 'denied')).toEqual(tag);
});

it('a fresh knockId gives a different tag for the same decision', async () => {
  const keys = await ownKeys();
  const other: KnockFields = { ...OWN, knockId: newKnockId() };
  const one = await decisionTag(keys, OWN, 'password');
  const two = await decisionTag(keys, other, 'password');
  expect(one).not.toEqual(two);
});
