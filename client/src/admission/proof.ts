/**
 * Knock proofs and admission authenticators (spec 1.5, 1.6).
 *
 * Both are HMAC-SHA256 under `K_admit` over length-prefixed fields. The proof says
 * "I hold S"; the authenticator says "an S-holder admitted this guest to this group,
 * at this Welcome". Neither is an admission by itself — only the host's approval
 * admits anyone (1.7) — and neither can be produced by the server, which never sees
 * S.
 */

import { concatBytes, constantTimeEqual, lp, utf8 } from './encoding';
import type { Bytes } from './encoding';
import type { AdmissionKeys } from './keys';

export const KP_HASH_BYTES = 32;
export const KNOCK_ID_BYTES = 16;
export const PROOF_BYTES = 32;
const WELCOME_HASH_BYTES = 32;

const KNOCK_LABEL = 'latch/knock/v1';
const ADMIT_LABEL = 'latch/admit/v1';

/** The fields every knock is bound to. */
export interface KnockFields {
  roomId: string;
  clientId: string;
  /** `SHA-256(KeyPackage bytes)`, 32 bytes. */
  kpHash: Bytes;
  /** 128 random bits, new for every knock including a re-knock. */
  knockId: Bytes;
}

/** A knock plus the Welcome the host is authorising for it. */
export interface AdmitFields extends KnockFields {
  /** `SHA-256(the Welcome bytes exactly as relayed)`, 32 bytes. */
  welcomeHash: Bytes;
}

/** `kpHash` and `welcomeHash` are both this digest. */
export async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** Draws a fresh `knockId`. */
export function newKnockId(): Bytes {
  return crypto.getRandomValues(new Uint8Array(KNOCK_ID_BYTES));
}

/**
 * Fixed-width fields are written raw (1.2), so their width is the only thing holding
 * the encoding injective: a short `kpHash` would let the `knockId` slide into its
 * tail and two different knocks could share one MAC.
 */
function fixed(name: string, value: Bytes, width: number): Bytes {
  if (value.byteLength !== width) throw new RangeError(`${name} is ${width} bytes`);
  return value;
}

function knockInput(label: string, fields: KnockFields, tail: Bytes): Bytes {
  return concatBytes(
    lp(utf8(label)),
    lp(utf8(fields.roomId)),
    lp(utf8(fields.clientId)),
    fixed('kpHash', fields.kpHash, KP_HASH_BYTES),
    fixed('knockId', fields.knockId, KNOCK_ID_BYTES),
    tail,
  );
}

async function mac(keys: AdmissionKeys, input: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', keys.admit, input));
}

/** `proof = HMAC(K_admit, LP("latch/knock/v1") || LP(roomId) || LP(clientId) || kpHash || knockId)`. */
export async function knockProof(keys: AdmissionKeys, fields: KnockFields): Promise<Bytes> {
  return mac(keys, knockInput(KNOCK_LABEL, fields, new Uint8Array(0)));
}

/** The host's check 1 of 1.7, compared in constant time. */
export async function verifyKnockProof(
  keys: AdmissionKeys,
  fields: KnockFields,
  proof: Bytes,
): Promise<boolean> {
  return constantTimeEqual(await knockProof(keys, fields), proof);
}

/**
 * `admitAuth = HMAC(K_admit, LP("latch/admit/v1") || LP(roomId) || LP(clientId) || kpHash || knockId || welcomeHash)`.
 *
 * The trailing `welcomeHash` is what stops a malicious server pairing an honest
 * host's authenticator with a Welcome from its own group: both are addressed to the
 * same guest under the same `kpHash`, and only the Welcome bytes tell them apart.
 */
export async function admitAuth(keys: AdmissionKeys, fields: AdmitFields): Promise<Bytes> {
  const welcomeHash = fixed('welcomeHash', fields.welcomeHash, WELCOME_HASH_BYTES);
  return mac(keys, knockInput(ADMIT_LABEL, fields, welcomeHash));
}

/** The guest's check before it touches MLS state (1.6), compared in constant time. */
export async function verifyAdmitAuth(
  keys: AdmissionKeys,
  fields: AdmitFields,
  auth: Bytes,
): Promise<boolean> {
  return constantTimeEqual(await admitAuth(keys, fields), auth);
}
