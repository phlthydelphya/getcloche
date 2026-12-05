import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { concatBytes, lp, utf8 } from './encoding';
import type { Bytes } from './encoding';
import { deriveAdmissionKeys } from './keys';
import {
  admitAuth,
  knockProof,
  newKnockId,
  sha256,
  verifyAdmitAuth,
  verifyKnockProof,
} from './proof';

const SECRET = new Uint8Array(16).fill(0x2a);
const ROOM = 'room-one';
const KNOCK = {
  roomId: ROOM,
  clientId: 'guest-7',
  kpHash: new Uint8Array(32).fill(0x11),
  knockId: new Uint8Array(16).fill(0x22),
};
const WELCOME_HASH = new Uint8Array(32).fill(0x33);

const keys = () => deriveAdmissionKeys(SECRET, ROOM);
const hex = (bytes: Bytes) => Buffer.from(bytes).toString('hex');

// Computed from the spec text with Node's primitives rather than with the module
// under test, so the byte layout of 1.5 and 1.6 is pinned rather than merely
// self-consistent.
function referenceMac(label: string, tail: Bytes): string {
  const kAdmit = hkdfSync('sha256', SECRET, utf8(ROOM), lp(utf8('latch/admit/v1')), 32);
  const input = concatBytes(
    lp(utf8(label)),
    lp(utf8(KNOCK.roomId)),
    lp(utf8(KNOCK.clientId)),
    KNOCK.kpHash,
    KNOCK.knockId,
    tail,
  );
  return createHmac('sha256', new Uint8Array(kAdmit)).update(input).digest('hex');
}

describe('sha256', () => {
  test('is the digest kpHash and welcomeHash are both defined as', async () => {
    const digest = await sha256(utf8('key package bytes'));
    expect(hex(digest)).toBe(createHash('sha256').update('key package bytes').digest('hex'));
  });
});

// Spec 1.5. The proof shows the knocker holds S. It admits nobody by itself — only
// the host's approval does that — so what matters here is that it is unforgeable
// without S and that it is bound to this room, this client, this KeyPackage and this
// one knock.
describe('knockProof', () => {
  test('is the MAC the spec writes, over length-prefixed fields', async () => {
    expect(hex(await knockProof(await keys(), KNOCK))).toBe(
      referenceMac('latch/knock/v1', new Uint8Array(0)),
    );
  });

  test.each([
    ['roomId', { ...KNOCK, roomId: 'room-two' }],
    ['clientId', { ...KNOCK, clientId: 'guest-8' }],
    ['kpHash', { ...KNOCK, kpHash: new Uint8Array(32).fill(0x12) }],
    ['knockId', { ...KNOCK, knockId: new Uint8Array(16).fill(0x23) }],
  ])('changes when the %s changes', async (_field, altered) => {
    const k = await keys();
    expect(hex(await knockProof(k, altered))).not.toBe(hex(await knockProof(k, KNOCK)));
  });

  // Fixed-width fields are written raw (1.2), so their width is the only thing
  // keeping the encoding injective. A short kpHash would slide knockId into its
  // tail and two different knocks could share a proof.
  test.each([
    ['a kpHash that is not 32 bytes', { ...KNOCK, kpHash: new Uint8Array(31) }],
    ['a knockId that is not 16 bytes', { ...KNOCK, knockId: new Uint8Array(17) }],
  ])('refuses %s', async (_case, bad) => {
    await expect(knockProof(await keys(), bad)).rejects.toThrow(/bytes/);
  });
});

describe('verifyKnockProof', () => {
  test('accepts the proof the guest computed', async () => {
    const k = await keys();
    expect(await verifyKnockProof(k, KNOCK, await knockProof(k, KNOCK))).toBe(true);
  });

  // This is the host's check 1 of 1.7, and it is the one that costs an attacker S.
  test('rejects a proof from a different room secret', async () => {
    const forged = await knockProof(await deriveAdmissionKeys(new Uint8Array(16), ROOM), KNOCK);
    expect(await verifyKnockProof(await keys(), KNOCK, forged)).toBe(false);
  });

  test('rejects a proof replayed under a different knockId', async () => {
    const k = await keys();
    const proof = await knockProof(k, KNOCK);
    expect(await verifyKnockProof(k, { ...KNOCK, knockId: newKnockId() }, proof)).toBe(false);
  });

  test('rejects a proof with one byte changed', async () => {
    const k = await keys();
    const proof = await knockProof(k, KNOCK);
    proof[31] ^= 1;
    expect(await verifyKnockProof(k, KNOCK, proof)).toBe(false);
  });

  test('rejects a truncated proof rather than matching on its prefix', async () => {
    const k = await keys();
    const proof = await knockProof(k, KNOCK);
    expect(await verifyKnockProof(k, KNOCK, proof.slice(0, 16))).toBe(false);
  });
});

// Spec 1.6. The Welcome alone is not an admit: a guest joins only when the Welcome
// arrives with an authenticator the server cannot produce, bound to the exact
// Welcome bytes.
describe('admitAuth', () => {
  test('is the MAC the spec writes, ending in the welcomeHash', async () => {
    expect(hex(await admitAuth(await keys(), { ...KNOCK, welcomeHash: WELCOME_HASH }))).toBe(
      referenceMac('latch/admit/v1', WELCOME_HASH),
    );
  });

  // The binding that defeats the swap the spec describes: a genuine authenticator
  // from an honest host, paired with a Welcome from the server's own plant group.
  test('does not authorise a different Welcome for the same knock', async () => {
    const k = await keys();
    const mine = await admitAuth(k, { ...KNOCK, welcomeHash: WELCOME_HASH });
    const plant = { ...KNOCK, welcomeHash: new Uint8Array(32).fill(0x34) };
    expect(await verifyAdmitAuth(k, plant, mine)).toBe(false);
  });

  // Both MACs are taken under K_admit over the same knock fields, so only the label
  // keeps a proof from being presented as an authenticator.
  test('is not the knock proof with a hash appended', async () => {
    const k = await keys();
    const zeroed = { ...KNOCK, welcomeHash: new Uint8Array(32) };
    expect(hex(await admitAuth(k, zeroed))).not.toBe(hex(await knockProof(k, KNOCK)));
  });

  test('refuses a welcomeHash that is not 32 bytes', async () => {
    await expect(
      admitAuth(await keys(), { ...KNOCK, welcomeHash: new Uint8Array(16) }),
    ).rejects.toThrow(/bytes/);
  });
});

describe('verifyAdmitAuth', () => {
  test('accepts the authenticator the host computed', async () => {
    const k = await keys();
    const fields = { ...KNOCK, welcomeHash: WELCOME_HASH };
    expect(await verifyAdmitAuth(k, fields, await admitAuth(k, fields))).toBe(true);
  });

  test('rejects an authenticator from a holder of a different secret', async () => {
    const fields = { ...KNOCK, welcomeHash: WELCOME_HASH };
    const forged = await admitAuth(await deriveAdmissionKeys(new Uint8Array(16), ROOM), fields);
    expect(await verifyAdmitAuth(await keys(), fields, forged)).toBe(false);
  });

  test('rejects an authenticator addressed to a different guest', async () => {
    const k = await keys();
    const fields = { ...KNOCK, welcomeHash: WELCOME_HASH };
    const theirs = await admitAuth(k, { ...fields, clientId: 'guest-9' });
    expect(await verifyAdmitAuth(k, fields, theirs)).toBe(false);
  });
});

describe('newKnockId', () => {
  test('is 128 bits', () => {
    expect(newKnockId()).toHaveLength(16);
  });

  // 1.5 requires a new knockId for every knock, including a re-knock, which is what
  // makes each proof usable once.
  test('is different every time', () => {
    expect(hex(newKnockId())).not.toBe(hex(newKnockId()));
  });
});
