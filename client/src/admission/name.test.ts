import { describe, expect, test } from 'vitest';
import { concatBytes, lp, utf8 } from './encoding';
import { deriveAdmissionKeys } from './keys';
import { decryptDisplayName, encryptDisplayName } from './name';

const SECRET = new Uint8Array(16).fill(0x2a);
const ROOM = 'room-one';
const WHO = { roomId: ROOM, clientId: 'guest-7' };

const keys = () => deriveAdmissionKeys(SECRET, ROOM);

// Spec 1.4. The name is decoration; the proof is the security check. So the whole
// module is written to fail soft: every rejection returns no name rather than an
// error, because a host that let a bad name throw would be denying a knock the
// server had merely corrupted.
describe('encryptDisplayName', () => {
  test('round-trips through the host client', async () => {
    const k = await keys();
    expect(await decryptDisplayName(k, WHO, await encryptDisplayName(k, WHO, 'Ada'))).toBe('Ada');
  });

  test('round-trips a name outside ASCII', async () => {
    const k = await keys();
    expect(await decryptDisplayName(k, WHO, await encryptDisplayName(k, WHO, '毅 Þórr'))).toBe(
      '毅 Þórr',
    );
  });

  test('is a 12-byte nonce, then the ciphertext, then a 16-byte tag', async () => {
    const sealed = await encryptDisplayName(await keys(), WHO, 'Ada');
    expect(sealed.byteLength).toBe(12 + 3 + 16);
  });

  // A nonce is drawn fresh for every encryption — every knock, every re-knock, every
  // re-send of the same name. Reuse under one GCM key is the failure that loses both
  // plaintexts at once, so this is the assertion the module exists for.
  test('never reuses a nonce, even for the same name to the same room', async () => {
    const k = await keys();
    const first = await encryptDisplayName(k, WHO, 'Ada');
    const second = await encryptDisplayName(k, WHO, 'Ada');
    expect(Array.from(first.slice(0, 12))).not.toEqual(Array.from(second.slice(0, 12)));
    expect(Array.from(first)).not.toEqual(Array.from(second));
  });
});

describe('decryptDisplayName', () => {
  // The AAD is rebuilt from the host's own roomId and the knocking clientId, never
  // from anything inside nameCt, so a name lifted from one knock cannot be replayed
  // onto another.
  test('discards a name addressed to a different guest', async () => {
    const k = await keys();
    const sealed = await encryptDisplayName(k, WHO, 'Ada');
    expect(await decryptDisplayName(k, { ...WHO, clientId: 'guest-8' }, sealed)).toBeNull();
  });

  test('discards a name sealed for a different room', async () => {
    const k = await keys();
    const sealed = await encryptDisplayName(k, { ...WHO, roomId: 'room-two' }, 'Ada');
    expect(await decryptDisplayName(k, WHO, sealed)).toBeNull();
  });

  test('discards a name sealed under a different secret', async () => {
    const other = await deriveAdmissionKeys(new Uint8Array(16), ROOM);
    const sealed = await encryptDisplayName(other, WHO, 'Ada');
    expect(await decryptDisplayName(await keys(), WHO, sealed)).toBeNull();
  });

  test('discards a name whose ciphertext was altered in flight', async () => {
    const k = await keys();
    const sealed = await encryptDisplayName(k, WHO, 'Ada');
    sealed[13] ^= 1;
    expect(await decryptDisplayName(k, WHO, sealed)).toBeNull();
  });

  test('discards a name whose tag was altered in flight', async () => {
    const k = await keys();
    const sealed = await encryptDisplayName(k, WHO, 'Ada');
    sealed[sealed.byteLength - 1] ^= 1;
    expect(await decryptDisplayName(k, WHO, sealed)).toBeNull();
  });

  // Check 1 of the validation order: a value shorter than a nonce and a tag cannot
  // be split at the fixed offsets at all.
  test.each([0, 12, 27])('discards a %i-byte value as too short to hold a name', async (size) => {
    expect(await decryptDisplayName(await keys(), WHO, new Uint8Array(size))).toBeNull();
  });

  // The plaintext is attacker-chosen when the attacker holds S, so a non-UTF-8
  // plaintext must be discarded like any other bad name rather than surfacing
  // replacement characters as somebody's display name.
  test('discards a plaintext that is not valid UTF-8', async () => {
    const k = await keys();
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const aad = concatBytes(
      lp(utf8('latch/name-aad/v1')),
      lp(utf8(WHO.roomId)),
      lp(utf8(WHO.clientId)),
    );
    const body = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad },
      k.name,
      new Uint8Array([0xff, 0xfe]),
    );
    const sealed = concatBytes(nonce, new Uint8Array(body));
    expect(await decryptDisplayName(k, WHO, sealed)).toBeNull();
  });

  // Stated as its own test because it is the property the knock flow depends on:
  // nothing in here rejects by throwing, so a corrupted name cannot take the knock
  // down with it.
  test('reports every failure as an absent name rather than as an error', async () => {
    const k = await keys();
    await expect(decryptDisplayName(k, WHO, new Uint8Array(40))).resolves.toBeNull();
  });
});
