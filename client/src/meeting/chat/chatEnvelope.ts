/** UX-04 slice 1: the group-chat envelope (meeting-controls amendment §3.1, a subset) and the
    display rule's character pass (§3.2). Pure functions: no MLS, no store, no network. */

export const MAX_BODY_BYTES = 4096;
export const MAX_NAME_BYTES = 64;
/** 1024 code points at 4 UTF-8 bytes each can never pass MAX_BODY_BYTES (plan D11). */
export const COMPOSER_MAX_CHARS = 1024;
const PAD_TO = 256;
/** The largest padded envelope a client seals. scripts/mls.test.cjs "chat T1.8" seals one this size
    against the server's frame cap. */
export const MAX_PLAINTEXT = 4608;

const encoder = new TextEncoder();
export const utf8Length = (s: string) => encoder.encode(s).length;

const BODY_BAD = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
const NAME_BAD = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200D\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export const neutraliseBody = (s: string) => s.replace(BODY_BAD, '\uFFFD');
export const neutraliseName = (s: string) => s.replace(NAME_BAD, '\uFFFD');

/** The longest prefix of a name, by whole code points, that fits MAX_NAME_BYTES. */
function fitName(name: string): string {
  let out = '';
  for (const ch of name) {
    if (utf8Length(out + ch) > MAX_NAME_BYTES) break;
    out += ch;
  }
  return out;
}

export type GroupEnvelope = { id: string; ts: number; body: string; name?: string };

/** Build and pad a group message; null when it can't go out at this size. Trailing spaces are JSON
    whitespace, so the padding needs no field (plan D8). */
export function buildGroupEnvelope(env: GroupEnvelope): Uint8Array | null {
  if (env.body.trim() === '' || utf8Length(env.body) > MAX_BODY_BYTES) return null;
  const name = env.name === undefined ? '' : fitName(env.name);
  const raw = encoder.encode(JSON.stringify({ v: 2, id: env.id, ts: env.ts, kind: 'msg', body: env.body, ...(name ? { name } : {}) }));
  const size = Math.ceil(raw.length / PAD_TO) * PAD_TO;
  return pad(raw);
}

/** Pad to a multiple of PAD_TO with JSON whitespace; null past MAX_PLAINTEXT. A short message, a
    hand and a reaction all seal to the same size, so the relay can't tell them apart. */
function pad(raw: Uint8Array): Uint8Array | null {
  const size = Math.ceil(raw.length / PAD_TO) * PAD_TO;
  if (size > MAX_PLAINTEXT) return null;
  const out = new Uint8Array(size).fill(0x20);
  out.set(raw);
  return out;
}

/** Slice 3: the only reactions a client sends or shows. Anything else is dropped. */
export const REACTIONS = ['👍', '👏', '❤️', '😂'] as const;
export type Reaction = (typeof REACTIONS)[number];

/** Slice 3: a raised or lowered hand, or one reaction. Same `v: 2` envelope, never shown in chat. */
export type SignalEnvelope = { kind: 'hand'; raised: boolean } | { kind: 'react'; emoji: Reaction };

export function buildSignalEnvelope(signal: SignalEnvelope): Uint8Array {
  const raw = encoder.encode(JSON.stringify({ v: 2, ...signal }));
  return pad(raw)!; // a signal is a few dozen bytes: it always fits
}

/** Accept only a hand with a boolean or a listed reaction; everything else is null and is dropped. */
export function parseSignalEnvelope(data: Uint8Array): SignalEnvelope | null {
  if (data.length > MAX_PLAINTEXT) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const e = value as Record<string, unknown>;
  if (e.v !== 2 || 'to' in e) return null;
  if (e.kind === 'hand' && typeof e.raised === 'boolean') return { kind: 'hand', raised: e.raised };
  if (e.kind === 'react' && (REACTIONS as readonly unknown[]).includes(e.emoji)) return { kind: 'react', emoji: e.emoji as Reaction };
  return null;
}

/** Accept only what slice 1 understands (plan D9); everything else is null and is dropped. */
export function parseGroupEnvelope(data: Uint8Array): GroupEnvelope | null {
  if (data.length > MAX_PLAINTEXT) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const e = value as Record<string, unknown>;
  if (e.v !== 2 || e.kind !== 'msg' || 'to' in e) return null;
  if (typeof e.id !== 'string' || e.id === '' || e.id.length > 64) return null;
  if (typeof e.body !== 'string' || e.body.trim() === '' || utf8Length(e.body) > MAX_BODY_BYTES) return null;
  if ('name' in e && (typeof e.name !== 'string' || utf8Length(e.name) > MAX_NAME_BYTES)) return null;
  return {
    id: e.id,
    ts: typeof e.ts === 'number' ? e.ts : Number.NaN,
    body: e.body,
    ...(typeof e.name === 'string' ? { name: e.name } : {}),
  };
}
