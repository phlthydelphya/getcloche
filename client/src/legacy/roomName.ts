/**
 * The room's name (room redesign R2). The host types it on Getting ready and it travels only in
 * the invite link's #fragment, after the password part, as `&name=<percent-encoded>`. A fragment
 * never leaves the browser, the call strips it from the address bar on arrival, and nothing here
 * hands the name to the call, the server or storage: it is shown on this device and nowhere else.
 *
 * `&` is in neither the room secret's alphabet nor base64url, and encodeURIComponent always
 * escapes it, so the first `&` always marks where the password part ends.
 */

export const ROOM_NAME_MAX = 60;
const NAME_KEY = 'name=';

/** One line of plain text, trimmed and at most ROOM_NAME_MAX characters. */
export function cleanRoomName(raw: string): string {
  return Array.from(raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, ROOM_NAME_MAX)
    .join('')
    .trim();
}

/** Splits a fragment into its password part (unchanged, for the gate) and the room's name ('' if
    none). A name that fails to decode is dropped, never the password part. */
export function splitRoomName(raw: string | null): { gate: string | null; name: string } {
  const { gate, name } = splitFragment(raw);
  return { gate, name };
}

const HOST_KEY = 'host=';
/** The host pass is the server's 128-bit creator token in base64url. */
const HOST_PASS = /^[A-Za-z0-9_-]{16,128}$/;

/** Splits a fragment into its password part, the room's name ('' if none) and the host pass
    (null if none). After the first `&` come `key=value` parts in any order; an unknown, malformed
    or undecodable part is dropped, never the password part. */
export function splitFragment(raw: string | null): { gate: string | null; name: string; host: string | null } {
  if (raw === null) return { gate: null, name: '', host: null };
  const at = raw.indexOf('&');
  if (at < 0) return { gate: raw, name: '', host: null };
  const gate = raw.slice(0, at) || null;
  let name = '';
  let host: string | null = null;
  for (const part of raw.slice(at + 1).split('&')) {
    if (part.startsWith(NAME_KEY)) {
      try {
        name = cleanRoomName(decodeURIComponent(part.slice(NAME_KEY.length)));
      } catch {
        name = '';
      }
    } else if (part.startsWith(HOST_KEY) && HOST_PASS.test(part.slice(HOST_KEY.length))) {
      host = part.slice(HOST_KEY.length);
    }
  }
  return { gate, name, host };
}

/** Host reclaim: the host's own link. The room's password, the host pass and the name ride in the
    #fragment, which never leaves the browser. It is copied to the clipboard only when the host asks,
    is never stored, and is never the invite: anyone holding it is the host. */
export function hostLinkFor(origin: string, roomId: string, secretText: string, hostPass: string, name = ''): string {
  return withRoomName(`${new URL('/' + roomId, origin).href}#${secretText}&${HOST_KEY}${hostPass}`, name);
}

/** Adds the name to a link that already has its #fragment. No name, no change. */
export function withRoomName(url: string, name: string): string {
  const clean = cleanRoomName(name);
  if (!clean || !url.includes('#')) return url;
  return `${url}&${NAME_KEY}${encodeURIComponent(clean)}`;
}
