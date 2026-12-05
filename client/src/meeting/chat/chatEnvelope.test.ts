import { describe, expect, it } from 'vitest';
import { COMPOSER_MAX_CHARS, MAX_PLAINTEXT, buildGroupEnvelope, neutraliseBody, neutraliseName, parseGroupEnvelope } from './chatEnvelope';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const base = { v: 2, id: 'i1', ts: 5, kind: 'msg', body: 'hi' };

describe('B5.1 build', () => {
  it('pads to a multiple of 256 with JSON whitespace and parses back', () => {
    const bytes = buildGroupEnvelope({ id: 'i1', ts: 5, body: 'hi', name: 'Ada' })!;
    expect(bytes.length % 256).toBe(0);
    expect(parseGroupEnvelope(bytes)).toEqual({ id: 'i1', ts: 5, body: 'hi', name: 'Ada' });
  });
  it('fits the worst composer input under MAX_PLAINTEXT', () => {
    const worst = '😀'.repeat(COMPOSER_MAX_CHARS); // 4 UTF-8 bytes each
    const bytes = buildGroupEnvelope({ id: crypto.randomUUID(), ts: Date.now(), body: worst, name: '"'.repeat(64) })!;
    expect(bytes.length).toBeLessThanOrEqual(MAX_PLAINTEXT);
  });
  it('refuses a body over 4,096 UTF-8 bytes, and an empty one', () => {
    expect(buildGroupEnvelope({ id: 'i', ts: 0, body: 'a'.repeat(4097) })).toBeNull();
    expect(buildGroupEnvelope({ id: 'i', ts: 0, body: '   ' })).toBeNull();
  });
  it('cuts a long name to whole code points within 64 bytes', () => {
    const env = parseGroupEnvelope(buildGroupEnvelope({ id: 'i', ts: 0, body: 'x', name: 'é'.repeat(40) })!)!;
    expect(new TextEncoder().encode(env.name!).length).toBeLessThanOrEqual(64);
    expect(env.name).toBe('é'.repeat(32));
  });
  it('refuses a body within 4,096 bytes whose JSON escapes push the envelope past MAX_PLAINTEXT (build review B4)', () => {
    const body = '"'.repeat(4096); // each quote is one byte, escaped to two in the JSON
    expect(new TextEncoder().encode(body).length).toBe(4096);
    expect(buildGroupEnvelope({ id: 'i', ts: 0, body })).toBeNull();
  });
  it('builds an envelope that pads to exactly MAX_PLAINTEXT, and refuses the next pad size up (re-vet R-B-2)', () => {
    // Every body is 4,096 bytes; each quote adds one escape byte, so the JSON grows one byte per step.
    const build = (quotes: number) => buildGroupEnvelope({ id: 'i', ts: 0, body: '"'.repeat(quotes) + 'a'.repeat(4096 - quotes) });
    let first = 0;
    while (first <= 4096 && build(first) !== null) first++;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(4096);
    expect(build(first - 1)!.length).toBe(MAX_PLAINTEXT);
  });
});

describe('B5.2 parse drops what slice 1 does not accept', () => {
  it.each([
    ['unknown v', { ...base, v: 1 }],
    ['unknown kind', { ...base, kind: 'edit', target: 'x' }],
    ['a group message carrying to', { ...base, to: 'bob' }],
    ['no body', { ...base, body: undefined }],
    ['a blank body', { ...base, body: '  ' }],
    ['a body over 4,096 bytes', { ...base, body: 'a'.repeat(4097) }],
    ['a name over 64 bytes', { ...base, name: 'a'.repeat(65) }],
    ['a non-string id', { ...base, id: 7 }],
    ['an empty id', { ...base, id: '' }],
    ['an id over 64 characters', { ...base, id: 'a'.repeat(65) }],
  ])('%s', (_, env) => {
    expect(parseGroupEnvelope(enc(env))).toBeNull();
  });
  it('accepts an id of 64 characters', () => {
    expect(parseGroupEnvelope(enc({ ...base, id: 'a'.repeat(64) }))?.id).toBe('a'.repeat(64));
  });
  it('drops data over MAX_PLAINTEXT bytes even when it is a valid envelope (build review B7)', () => {
    const padded = (n: number) => {
      const out = new Uint8Array(n).fill(0x20);
      out.set(enc(base));
      return out;
    };
    expect(parseGroupEnvelope(padded(MAX_PLAINTEXT))).not.toBeNull();
    expect(parseGroupEnvelope(padded(MAX_PLAINTEXT + 1))).toBeNull();
  });
  it('drops non-JSON', () => {
    expect(parseGroupEnvelope(new TextEncoder().encode('{nope'))).toBeNull();
  });
  it('drops invalid UTF-8 inside an otherwise valid envelope (build review B5)', () => {
    const bytes = enc({ ...base, body: 'hXi' });
    expect(parseGroupEnvelope(bytes)).not.toBeNull();
    bytes[bytes.indexOf(0x58)] = 0xff; // the only 'X' becomes a byte that is never valid UTF-8
    expect(parseGroupEnvelope(bytes)).toBeNull();
  });
  it('ignores parent', () => {
    expect(parseGroupEnvelope(enc({ ...base, parent: 'p' }))).toEqual({ id: 'i1', ts: 5, body: 'hi' });
  });
});

describe('B5.3 the character rule (amendment §3.2)', () => {
  it('replaces bidi, C0, DEL, C1 and invisible characters in a body, and keeps \\n and U+200D', () => {
    const body = 'a\u202Eb\u2066c\u200Fd\u061Ce\u0007f\u007Fg\u0085h\u200Bi\u2060j\uFEFFk\nl👩\u200D💻';
    expect(neutraliseBody(body)).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf\uFFFDg\uFFFDh\uFFFDi\uFFFDj\uFFFDk\nl👩\u200D💻');
  });
  it('also replaces \\n, U+2028, U+2029 and U+200D in a name', () => {
    expect(neutraliseName('a\nb\u2028c\u2029d\u200De\u202E')).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFD');
  });
});
