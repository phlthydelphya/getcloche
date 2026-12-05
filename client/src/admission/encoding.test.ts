import { describe, expect, test } from 'vitest';
import { concatBytes, constantTimeEqual, lp, utf8 } from './encoding';

// Spec 1.2. Every variable-length field fed to an HMAC, an HKDF `info` or an AEAD
// AAD is wrapped in `LP(x) = uint16be(len) || x`, including the label. The point is
// injectivity: no two different field lists may produce the same byte string, so a
// caller cannot slide a boundary and have one field's tail read as the next field's
// head.
describe('lp', () => {
  test('prefixes the value with its length as two big-endian bytes', () => {
    expect(Array.from(lp(utf8('hi')))).toEqual([0x00, 0x02, 0x68, 0x69]);
  });

  test('encodes an empty value as a bare zero length', () => {
    expect(Array.from(lp(new Uint8Array(0)))).toEqual([0x00, 0x00]);
  });

  test('writes a length above 255 across both bytes', () => {
    const wide = lp(new Uint8Array(300));
    expect([wide[0], wide[1]]).toEqual([0x01, 0x2c]);
    expect(wide.byteLength).toBe(302);
  });

  // The rule only holds while the length fits the field it is written into; a value
  // that overflows uint16 would wrap and silently forge a different framing.
  test('refuses a value too long for a two-byte length', () => {
    expect(() => lp(new Uint8Array(65536))).toThrow(/65535/);
  });

  // This is the property 1.2 exists for, stated as a test: moving a byte from one
  // field to the next must change the encoded bytes.
  test('distinguishes field lists that raw concatenation would collide', () => {
    const shifted = concatBytes(lp(utf8('ab')), lp(utf8('c')));
    const other = concatBytes(lp(utf8('a')), lp(utf8('bc')));
    expect(Array.from(shifted)).not.toEqual(Array.from(other));
  });
});

describe('utf8', () => {
  test('encodes ASCII one byte per character', () => {
    expect(Array.from(utf8('abc'))).toEqual([0x61, 0x62, 0x63]);
  });

  test('encodes a non-ASCII character as its multi-byte UTF-8 form', () => {
    expect(Array.from(utf8('é'))).toEqual([0xc3, 0xa9]);
  });
});

describe('concatBytes', () => {
  test('joins the parts in order', () => {
    const joined = concatBytes(new Uint8Array([1, 2]), new Uint8Array([]), new Uint8Array([3]));
    expect(Array.from(joined)).toEqual([1, 2, 3]);
  });
});

// Spec 1.6/1.7 require the proof and the authenticator to be compared in constant
// time. The comparison being constant-time is not observable from a test, so what is
// asserted here is the part that is: it must agree with a plain comparison, including
// on the near-misses an attacker would actually send.
describe('constantTimeEqual', () => {
  test('accepts two identical byte strings', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
  });

  test('rejects a value that differs only in its last byte', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
  });

  test('rejects a value that differs only in its first byte', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([9, 2, 3]))).toBe(false);
  });

  test('rejects a prefix of the expected value rather than reading past it', () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
  });

  test('accepts two empty byte strings', () => {
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});
