/**
 * The two keys admission runs on (spec 1.3).
 *
 * `K_admit` carries knock proofs, admission authenticators and decision tags;
 * `K_name` encrypts display names. Both are HKDF-SHA256 over S, salted with the
 * `roomId`, which is what makes the same secret useless in a different room, and
 * separated by a length-prefixed label, which is what stops one standing in for the
 * other.
 *
 * Neither key is extractable. Nothing in the admission path needs the bytes back,
 * and S itself is memory-only (1.1), so the keys should be no easier to serialise
 * than the secret they came from.
 */

import { lp, utf8 } from './encoding';
import type { Bytes } from './encoding';

const SECRET_BYTES = 16;
const KEY_BITS = 256;

const ADMIT_LABEL = 'latch/admit/v1';
const NAME_LABEL = 'latch/name/v1';

export interface AdmissionKeys {
  /** HMAC-SHA256 key for knock proofs (1.5), `admitAuth` (1.6) and decision tags (1.9). */
  admit: CryptoKey;
  /** AES-256-GCM key for display names (1.4). */
  name: CryptoKey;
}

async function derive(secret: CryptoKey, roomId: string, label: string): Promise<ArrayBuffer> {
  return crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8(roomId), info: lp(utf8(label)) },
    secret,
    KEY_BITS,
  );
}

/** Derives `K_admit` and `K_name` from the room secret. */
export async function deriveAdmissionKeys(
  secret: Bytes,
  roomId: string,
): Promise<AdmissionKeys> {
  if (secret.byteLength !== SECRET_BYTES) {
    throw new RangeError(`a room secret is ${SECRET_BYTES} bytes`);
  }

  const ikm = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const [admitBits, nameBits] = await Promise.all([
    derive(ikm, roomId, ADMIT_LABEL),
    derive(ikm, roomId, NAME_LABEL),
  ]);

  const [admit, name] = await Promise.all([
    crypto.subtle.importKey('raw', admitBits, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]),
    crypto.subtle.importKey('raw', nameBits, 'AES-GCM', false, ['encrypt', 'decrypt']),
  ]);
  return { admit, name };
}
