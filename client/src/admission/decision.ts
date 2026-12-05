/**
 * Decision tags (spec 1.2, 3.3).
 *
 * A host answers a knock with `not-now`, `denied`, `password` or
 * `incompatible-client` and tags the
 * decision under `K_admit`. A waiting guest recomputes the tag from its own
 * `roomId`, `clientId`, `kpHash` and `knockId` — never from anything the
 * message echoes back — and compares in constant time. A valid tag shows the
 * decision as having come from someone who possessed S; a missing or invalid
 * one is only "server said" and is never shown as a host decision.
 *
 * S never rotates (1.11), so a valid tag means "someone who possessed S", not
 * "a current member": this module proves possession, and nothing more.
 */

import { concatBytes, constantTimeEqual, lp, utf8 } from './encoding';
import type { Bytes } from './encoding';
import type { AdmissionKeys } from './keys';
import type { KnockFields } from './proof';

const KP_HASH_BYTES = 32;
const KNOCK_ID_BYTES = 16;
const DECISION_WIDTH = 1;

const DECISION_LABEL = 'latch/decision/v1';

/** Host-tagged decisions (3.3). `expired`, `no-host` and `full` are server-said. */
export type Decision = 'not-now' | 'denied' | 'password' | 'incompatible-client';

/** `decision` is one raw byte, not its name (1.2). */
export const DECISION_BYTES: Record<Decision, number> = {
  'not-now': 0x01,
  denied: 0x02,
  password: 0x03,
  'incompatible-client': 0x04,
};

function fixed(name: string, value: Bytes, width: number): Bytes {
  if (value.byteLength !== width) throw new RangeError(`${name} is ${width} bytes`);
  return value;
}

function decisionInput(fields: KnockFields, decision: Decision): Bytes {
  return concatBytes(
    lp(utf8(DECISION_LABEL)),
    lp(utf8(fields.roomId)),
    lp(utf8(fields.clientId)),
    fixed('kpHash', fields.kpHash, KP_HASH_BYTES),
    fixed('knockId', fields.knockId, KNOCK_ID_BYTES),
    fixed('decision', new Uint8Array([DECISION_BYTES[decision]]), DECISION_WIDTH),
  );
}

/** `tag = HMAC(K_admit, LP("latch/decision/v1") || LP(roomId) || LP(clientId) || kpHash || knockId || decision)`. */
export async function decisionTag(
  keys: AdmissionKeys,
  fields: KnockFields,
  decision: Decision,
): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', keys.admit, decisionInput(fields, decision)));
}

/** The guest's check, compared in constant time (I3). */
export async function verifyDecisionTag(
  keys: AdmissionKeys,
  fields: KnockFields,
  decision: Decision,
  tag: Bytes,
): Promise<boolean> {
  return constantTimeEqual(await decisionTag(keys, fields, decision), tag);
}
