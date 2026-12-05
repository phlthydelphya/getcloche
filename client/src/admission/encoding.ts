/**
 * Byte encoding for S1b admission (spec 1.2).
 *
 * Every value fed to an HMAC, an HKDF `info` or an AEAD AAD goes through these
 * helpers. No raw concatenation of variable-length fields appears anywhere in the
 * admission path: each variable field is wrapped in `LP`, including the label, so
 * that the encoded bytes are injective in their fields. Fixed-width fields
 * (`kpHash` 32, `knockId` 16, `welcomeHash` 32, `decision` 1) are written raw at
 * their stated width and need no prefix.
 */

/**
 * A byte string backed by a plain `ArrayBuffer`, which is what WebCrypto accepts.
 * The default `Uint8Array` may sit on a `SharedArrayBuffer`, which it does not.
 */
export type Bytes = Uint8Array<ArrayBuffer>;

const MAX_LP = 65535;

const encoder = new TextEncoder();

/** Encodes a string as UTF-8 bytes. */
export function utf8(value: string): Bytes {
  return encoder.encode(value);
}

/** Joins byte strings in order. */
export function concatBytes(...parts: Bytes[]): Bytes {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/**
 * `LP(x) = uint16be(byteLength(x)) || x`.
 *
 * A value that will not fit the two-byte length is a programming error rather than
 * an input to reject quietly: truncating the length would forge a different framing
 * that still parses, which is exactly what LP exists to prevent. Nothing S1b encodes
 * comes close — `roomId` and `clientId` are capped at 64 ASCII characters by
 * `ws.go:20` and the labels are literals — so the throw is a guard, not a path.
 */
export function lp(value: Bytes): Bytes {
  if (value.byteLength > MAX_LP) {
    throw new RangeError(`length-prefixed value exceeds ${MAX_LP} bytes`);
  }
  const out = new Uint8Array(2 + value.byteLength);
  out[0] = (value.byteLength >>> 8) & 0xff;
  out[1] = value.byteLength & 0xff;
  out.set(value, 2);
  return out;
}

/**
 * Compares two byte strings without an early exit on the first differing byte.
 *
 * Used for the knock proof (1.7) and the admission authenticator (1.6), where an
 * early exit would let a caller learn a MAC byte at a time. Lengths are compared up
 * front: every value compared here is a fixed-width digest, so its length carries no
 * secret, and folding a length mismatch into the accumulator would mean reading past
 * the end of one of the arrays.
 */
export function constantTimeEqual(a: Bytes, b: Bytes): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
