import { describe, expect, test } from 'vitest';
import {
  SecretFormatError,
  decodeRoomSecret,
  encodeRoomSecret,
  formatRoomSecret,
  generateRoomSecret,
  normalizeRoomSecret,
} from './secret';

const bytes = (hex: string) =>
  new Uint8Array((hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

// Spec 1.1. S is 128 bits carried in the invite fragment, so its text form is
// something a person may retype from another screen. The encoding is Crockford
// base32: 26 symbols for the value, then one check symbol (mod 37), which is what
// lets a mistyped secret be caught locally before any knock reaches the server.
//
// The 128 bits are read as one big-endian integer and written in 26 symbols, so the
// two spare bits sit at the front as a leading zero rather than as trailing padding.
// The check symbol is that same integer mod 37, which only means anything if the
// symbols are a number; the two conventions are one decision.
const VECTORS: Array<[string, string]> = [
  ['00000000000000000000000000000000', '000000000000000000000000000'],
  ['000000000000000000000000000000ff', '0000000000000000000000007Z~'],
  ['ffffffffffffffffffffffffffffffff', '7ZZZZZZZZZZZZZZZZZZZZZZZZZ*'],
  ['0123456789abcdef0123456789abcdef', '014D2PF2DBSQQG28T5CY4TQKFFK'],
];

describe('encodeRoomSecret', () => {
  test.each(VECTORS)('encodes %s', (hex, text) => {
    expect(encodeRoomSecret(bytes(hex))).toBe(text);
  });

  test('always produces 26 value symbols and one check symbol', () => {
    expect(encodeRoomSecret(generateRoomSecret())).toHaveLength(27);
  });

  test('refuses a secret that is not 128 bits', () => {
    expect(() => encodeRoomSecret(new Uint8Array(15))).toThrow(/16 bytes/);
  });
});

describe('decodeRoomSecret', () => {
  test.each(VECTORS)('decodes back to %s', (hex, text) => {
    expect(Array.from(decodeRoomSecret(text))).toEqual(Array.from(bytes(hex)));
  });

  test('round-trips a freshly generated secret', () => {
    const secret = generateRoomSecret();
    expect(Array.from(decodeRoomSecret(encodeRoomSecret(secret)))).toEqual(Array.from(secret));
  });

  // 1.1 lists the normalizations by name: letters are uppercased, hyphens and spaces
  // are removed, O becomes 0, and I and L become 1. Each is a substitution someone
  // reading a secret aloud or off a screen actually makes.
  test('accepts the display form with its hyphens', () => {
    expect(Array.from(decodeRoomSecret(formatRoomSecret(bytes(VECTORS[3][0]))))).toEqual(
      Array.from(bytes(VECTORS[3][0])),
    );
  });

  test('accepts lower case, stray spaces and the O/I/L look-alikes', () => {
    expect(Array.from(decodeRoomSecret(' oi4d2pf2dbsqqg28t5cy4tqkffk '))).toEqual(
      Array.from(bytes('0123456789abcdef0123456789abcdef')),
    );
  });

  // The whole point of the check symbol. Because 37 is prime and no power of 32 is
  // zero modulo 37, changing any single value symbol always changes the remainder —
  // so every single-symbol typo is caught, not merely most of them.
  test('rejects a secret with one value symbol mistyped', () => {
    expect(() => decodeRoomSecret('114D2PF2DBSQQG28T5CY4TQKFFK')).toThrow(
      expect.objectContaining({ reason: 'check' }),
    );
  });

  test('rejects a secret whose check symbol is wrong', () => {
    expect(() => decodeRoomSecret('014D2PF2DBSQQG28T5CY4TQKFFM')).toThrow(
      expect.objectContaining({ reason: 'check' }),
    );
  });

  test('rejects a secret of the wrong length', () => {
    expect(() => decodeRoomSecret('014D2PF2DBSQQG28T5CY4TQKFF')).toThrow(
      expect.objectContaining({ reason: 'length' }),
    );
  });

  // U is not in the value alphabet — it is reserved so that a mistyped V cannot
  // become a different valid secret — though it is a legal check symbol.
  test('rejects a value symbol outside the Crockford alphabet', () => {
    expect(() => decodeRoomSecret('U14D2PF2DBSQQG28T5CY4TQKFFK')).toThrow(
      expect.objectContaining({ reason: 'symbol' }),
    );
  });

  // 26 symbols hold 130 bits, so a well-formed string can name a number too large to
  // be a 128-bit secret. Truncating it would silently accept a different secret.
  test('rejects a value that does not fit 128 bits', () => {
    expect(() => decodeRoomSecret('80000000000000000000000000')).toThrow(SecretFormatError);
    expect(() => decodeRoomSecret('800000000000000000000000000')).toThrow(
      expect.objectContaining({ reason: 'range' }),
    );
  });
});

describe('formatRoomSecret', () => {
  test('shows the 27 symbols in groups of four', () => {
    expect(formatRoomSecret(bytes(VECTORS[3][0]))).toBe('014D-2PF2-DBSQ-QG28-T5CY-4TQK-FFK');
  });
});

describe('normalizeRoomSecret', () => {
  test('leaves a canonical secret untouched', () => {
    expect(normalizeRoomSecret('014D2PF2DBSQQG28T5CY4TQKFFK')).toBe('014D2PF2DBSQQG28T5CY4TQKFFK');
  });

  test('applies the substitutions without judging the result', () => {
    expect(normalizeRoomSecret('oil-oil')).toBe('011011');
  });
});

describe('generateRoomSecret', () => {
  test('is 128 bits', () => {
    expect(generateRoomSecret()).toHaveLength(16);
  });

  // Not a randomness test — it cannot be one. It catches the mistake that actually
  // happens: a constant or a reused buffer handed back on every call.
  test('does not hand back the same secret twice', () => {
    expect(Array.from(generateRoomSecret())).not.toEqual(Array.from(generateRoomSecret()));
  });
});
