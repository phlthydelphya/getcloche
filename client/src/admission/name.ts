/**
 * Encrypted display names (spec 1.4).
 *
 * A knocking guest's name travels sealed under `K_name`, so the server relays it
 * without ever seeing it. The name is decoration and the proof is the security
 * check (1.5), which is why nothing here rejects by throwing: a host that let a
 * corrupted name raise would be denying a knock the server had merely damaged, and
 * the different outcome would leak whether the knocker held `K_name`. Every failure
 * — short value, tag mismatch, AAD mismatch, or a plaintext that is not valid UTF-8
 * — comes back as no name, and the caller shows a placeholder and processes the
 * knock normally.
 */

import { concatBytes, lp, utf8 } from './encoding';
import type { Bytes } from './encoding';
import type { AdmissionKeys } from './keys';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const AAD_LABEL = 'latch/name-aad/v1';

/** Who the name belongs to, as the receiving host knows them. */
export interface NameContext {
  roomId: string;
  clientId: string;
}

/**
 * The AAD is built from the host's own `roomId` and the knocking `clientId` — never
 * from any identifier carried inside `nameCt` — so a name lifted from one knock
 * cannot be replayed onto another.
 */
function aad(who: NameContext): Bytes {
  return concatBytes(lp(utf8(AAD_LABEL)), lp(utf8(who.roomId)), lp(utf8(who.clientId)));
}

/**
 * Seals a display name as `nonce || ciphertext || tag`.
 *
 * The nonce is 96 fresh random bits on every call — every knock, every re-knock,
 * every re-send of the same name. It is never a counter and never derived from the
 * `clientId` or the `knockId`, because a repeat under one GCM key loses both
 * plaintexts. It travels in the clear, as GCM intends.
 */
export async function encryptDisplayName(
  keys: AdmissionKeys,
  who: NameContext,
  name: string,
): Promise<Bytes> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const body = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad(who) },
    keys.name,
    utf8(name),
  );
  return concatBytes(nonce, new Uint8Array(body));
}

/**
 * Opens a relayed name, or returns `null` if it is not one.
 *
 * The split is at fixed offsets: the first 12 bytes are the nonce and the rest is
 * the ciphertext with its trailing tag. There is no length field to parse, so
 * nothing attacker-controlled steers the split.
 */
export async function decryptDisplayName(
  keys: AdmissionKeys,
  who: NameContext,
  nameCt: Bytes,
): Promise<string | null> {
  if (nameCt.byteLength < NONCE_BYTES + TAG_BYTES) return null;

  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: nameCt.subarray(0, NONCE_BYTES),
        additionalData: aad(who),
      },
      keys.name,
      nameCt.subarray(NONCE_BYTES),
    );
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    return null;
  }
}
