import { createHmac, hkdfSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { deriveAdmissionKeys } from './keys';
import { lp, utf8 } from './encoding';
import type { Bytes } from './encoding';

// Spec 1.3. Both keys come from S by HKDF-SHA256 salted with the roomId, so the same
// secret pasted into two rooms yields unrelated keys and a proof captured in one room
// is meaningless in the other.
//
// The expectations below are computed with Node's HKDF rather than with this module,
// so they pin the construction against an independent implementation: change the
// salt, the info string or the length here and the tests fail.
const SECRET = new Uint8Array(16).fill(0x2a);
const ROOM = 'room-one';

function reference(label: string, length = 32): Bytes {
  return new Uint8Array(hkdfSync('sha256', SECRET, utf8(ROOM), lp(utf8(label)), length));
}

async function tag(key: CryptoKey, message: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', key, utf8(message));
  return Buffer.from(new Uint8Array(mac)).toString('hex');
}

function referenceTag(label: string, message: string): string {
  return createHmac('sha256', reference(label)).update(message).digest('hex');
}

describe('deriveAdmissionKeys', () => {
  test('derives K_admit as HKDF-SHA256 over S, salted with the roomId', async () => {
    const keys = await deriveAdmissionKeys(SECRET, ROOM);
    expect(await tag(keys.admit, 'anything')).toBe(referenceTag('latch/admit/v1', 'anything'));
  });

  // K_name is an AES-256-GCM key, so it is pinned the way a symmetric key can be:
  // something sealed under the independently derived bytes opens under ours.
  test('derives K_name as a 256-bit AES-GCM key over the same inputs', async () => {
    const keys = await deriveAdmissionKeys(SECRET, ROOM);
    const reference_ = await crypto.subtle.importKey(
      'raw',
      reference('latch/name/v1'),
      'AES-GCM',
      false,
      ['encrypt'],
    );
    const nonce = new Uint8Array(12).fill(7);
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, reference_, utf8('Ada'));
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, keys.name, sealed);
    expect(new TextDecoder().decode(opened)).toBe('Ada');
  });

  // The salt is the whole reason a secret is room-scoped.
  test('gives unrelated keys in two rooms holding the same secret', async () => {
    const here = await deriveAdmissionKeys(SECRET, ROOM);
    const there = await deriveAdmissionKeys(SECRET, 'room-two');
    expect(await tag(there.admit, 'anything')).not.toBe(await tag(here.admit, 'anything'));
  });

  test('gives unrelated keys to two secrets in the same room', async () => {
    const here = await deriveAdmissionKeys(SECRET, ROOM);
    const other = await deriveAdmissionKeys(new Uint8Array(16).fill(0x2b), ROOM);
    expect(await tag(other.admit, 'anything')).not.toBe(await tag(here.admit, 'anything'));
  });

  // The two labels exist so that one key cannot stand in for the other.
  test('separates the admission key from the name key', async () => {
    const keys = await deriveAdmissionKeys(SECRET, ROOM);
    const asAdmit = await crypto.subtle.importKey(
      'raw',
      reference('latch/name/v1'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    expect(await tag(keys.admit, 'anything')).not.toBe(await tag(asAdmit, 'anything'));
  });

  // S is memory-only (1.1) and nothing in the admission path needs the key bytes
  // back, so neither key is exportable: a later bug cannot serialise one into
  // storage, a log or a message.
  test('hands back keys that cannot be exported', async () => {
    const keys = await deriveAdmissionKeys(SECRET, ROOM);
    expect(keys.admit.extractable).toBe(false);
    expect(keys.name.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', keys.name)).rejects.toThrow();
  });

  test('refuses a secret that is not 128 bits', async () => {
    await expect(deriveAdmissionKeys(new Uint8Array(8), ROOM)).rejects.toThrow(/16 bytes/);
  });
});
