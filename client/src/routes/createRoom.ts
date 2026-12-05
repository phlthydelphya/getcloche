import { formatRoomSecret, generateRoomSecret } from '../admission/secret';
import { newRoomId } from './newRoomId';

export interface CreatedRoom {
  roomId: string;
  /** S in its grouped text form, for the invite fragment. Never persisted. */
  secretText: string;
}

let pendingCreator: { roomId: string; token: string } | null = null;

/**
 * Remembers the creator token in memory only. The creating tab presents it on
 * its first `/ws` and becomes host (3.1). It is never persisted or logged, and
 * reaches a URL only in the host link's #fragment, when the host asks to copy it.
 */
export function rememberCreatorToken(roomId: string, token: string): void {
  pendingCreator = { roomId, token };
}

/**
 * Takes the remembered creator token for this room, once. A reload, a second
 * tab, or a different room finds nothing, so no one can present a spent token.
 */
export function takeCreatorToken(roomId: string): string | null {
  if (pendingCreator === null || pendingCreator.roomId !== roomId) return null;
  const token = pendingCreator.token;
  pendingCreator = null;
  return token;
}

interface CreateResponse {
  roomId?: unknown;
  creatorToken?: unknown;
}

/**
 * The beta gate (deploy/beta-gate) refused the create: this browser holds no beta pass.
 * Only a gated deployment answers this way; it marks every refusal with Cloche-Beta-Gate.
 */
export class PassRequiredError extends Error {
  constructor() {
    super('a beta pass is needed to start a room');
  }
}

/**
 * Opens the gate's beta notice. A full page load, so the request reaches the gate, which
 * draws the notice (or sends a pass holder home); the service worker leaves /beta/ alone.
 */
export function openPassNotice(): void {
  window.location.assign('/beta/notice');
}

/**
 * Creates a room and its secret (2.1). Only the room id is posted; S is
 * generated on the device and the creator token is kept in memory only.
 */
export async function createRoom(
  fetchFn: typeof fetch = fetch,
  makeId: () => string = newRoomId,
  makeSecret: () => string = () => formatRoomSecret(generateRoomSecret()),
): Promise<CreatedRoom> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const roomId = makeId();
    const secretText = makeSecret();
    const res = await fetchFn('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId }),
      cache: 'no-store',
      // Same-origin so the beta gate cookie reaches Caddy's forward_auth (deploy/beta-gate);
      // the gated Caddyfile strips Cookie before meet-signal.
      credentials: 'same-origin',
    });
    if (res.status === 201) {
      const body = (await res.json()) as CreateResponse;
      if (typeof body.creatorToken !== 'string' || body.creatorToken.length === 0) {
        throw new Error('room create did not return a creator token');
      }
      rememberCreatorToken(roomId, body.creatorToken);
      return { roomId, secretText };
    }
    if (res.status === 403 && res.headers.get('Cloche-Beta-Gate') === 'pass-required') {
      throw new PassRequiredError();
    }
    if (res.status !== 409) throw new Error('room create failed');
  }
  throw new Error('room create failed');
}
