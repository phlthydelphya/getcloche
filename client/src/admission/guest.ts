/**
 * The guest side of admission (spec 1.6, 2.3-2.5, 3.3-3.5, 3.9).
 *
 * Everything here is a decision, not an effect: who may knock, when a welcome
 * counts, what a decision tag proves, when the guest may knock again. The
 * effects — sockets, MLS state, media keys, the DOM — are injected by the
 * caller so both the React gate and the legacy client can share this module
 * and the rules stay testable without either.
 *
 * The receive path is the security core. A welcome is believed only inside
 * the pair `{welcome, admitAuth}`, and the `knockId` state is claimed
 * synchronously, before the first `await`, because an async check-then-act
 * lets two copies both pass the check before either acts (1.6, R6).
 */

import { constantTimeEqual, utf8 } from './encoding';
import type { Bytes } from './encoding';
import type { AdmissionKeys } from './keys';
import type { KnockFields } from './proof';
import { knockProof, newKnockId, sha256, verifyAdmitAuth } from './proof';
import { encryptDisplayName } from './name';
import { SecretFormatError, decodeRoomSecret } from './secret';
import type { SecretFormatReason } from './secret';
import { InviteFormatError, parseInviteFragment } from './invite';
import { verifyDecisionTag } from './decision';
import type { Decision } from './decision';

/* ------------------------------------------------------------------ gate */

export const GATE_PROMPT = 'This room has a password. Paste it or type it in.';
export const GATE_RETRY = "That password doesn't look right. Check it and try again.";

export type GateResult =
  | { type: 'gate'; message: typeof GATE_PROMPT }
  | { type: 'error'; message: typeof GATE_RETRY; reason: SecretFormatReason }
  | { type: 'proceed'; secret: Bytes; invite?: { inviteId: string; inviteSecret: string } };

/**
 * Decides what the gate shows for a fragment or a typed password. Every
 * rejection is local: nothing here reaches the network, so a bad password is
 * answered on the device and never becomes a knock (2.3).
 */
export function validatePasswordGate(raw: string | null): GateResult {
  if (raw === null || raw.length === 0) return { type: 'gate', message: GATE_PROMPT };
  try {
    if (raw.startsWith('v1.') || raw.startsWith('#v1.') || raw.includes('.')) {
      const parsed = parseInviteFragment(raw);
      return {
        type: 'proceed',
        secret: parsed.secret,
        invite: { inviteId: parsed.inviteId, inviteSecret: parsed.inviteSecret },
      };
    }
    return { type: 'proceed', secret: decodeRoomSecret(raw) };
  } catch (error) {
    if (error instanceof SecretFormatError) {
      return { type: 'error', message: GATE_RETRY, reason: error.reason };
    }
    if (error instanceof InviteFormatError) {
      return { type: 'error', message: GATE_RETRY, reason: 'symbol' };
    }
    throw error;
  }
}

/* ----------------------------------------------------------------- knock */

export interface GuestKnock {
  knockId: Bytes;
  kpHash: Bytes;
  proof: Bytes;
  nameCt: Bytes;
}

/**
 * Builds one knock (1.5, 2.5). The KeyPackage is hashed, never sent; the
 * display name leaves the device only as `nameCt` under `K_name`; the proof
 * binds room, client, package and knock.
 */
export async function createKnock(
  keys: AdmissionKeys,
  roomId: string,
  clientId: string,
  keyPackage: Bytes,
  name: string,
): Promise<GuestKnock> {
  const kpHash = await sha256(keyPackage);
  const knockId = newKnockId();
  const fields: KnockFields = { roomId, clientId, kpHash, knockId };
  const proof = await knockProof(keys, fields);
  const nameCt = await encryptDisplayName(keys, { roomId, clientId }, name);
  return { knockId, kpHash, proof, nameCt };
}

/* --------------------------------------------------------------- waiting */

export const WAITING_EARLY = "You've knocked. Someone inside will let you in.";
export const WAITING_LATE = 'Still waiting — the host may be away.';
export const WAITING_LATE_AFTER_MS = 120_000;
/** Send to waiting room (plan 2026-11-25): a moderator moved this guest here, and the chat from before is gone. */
export const RETURNED_TEXT = "The host moved you to the waiting room. Chat from before you stepped out isn't kept.";

/** The 2.5 waiting text for how long the knock has been out. */
export function waitingText(elapsedMs: number): string {
  return elapsedMs >= WAITING_LATE_AFTER_MS ? WAITING_LATE : WAITING_EARLY;
}

/* --------------------------------------------------------------- receive */

export type GuestReceiveStatus = 'open' | 'in-flight' | 'consumed';
export type ReceiveOutcome = 'dropped' | 'waiting' | 'no-host' | 'admitted';
export type PostJoinCheck = 'group-id' | 'latch-host';

export interface WelcomeAdmit {
  knockId: Bytes;
  admitAuth: Bytes;
}

export interface WelcomeMessage {
  /** The Welcome bytes exactly as relayed (1.6). */
  data: Bytes;
  admit?: WelcomeAdmit | null;
  seq?: number;
}

export interface GuestJoin {
  groupId: Bytes;
  latchHost: Bytes;
  memberSignatureKeys: readonly Bytes[];
}

export interface GuestReceiveDeps {
  keys: AdmissionKeys;
  roomId: string;
  clientId: string;
  kpHash: Bytes;
  knockId: Bytes;
  /** Joins the MLS group and reads back what the two post-join checks need. */
  joinFromWelcome: (welcome: Bytes) => GuestJoin;
  /** Discards the group, wipes the media key, closes the connection, back to the gate (1.6, Q4). */
  discardAndReturnToGate: (check: PostJoinCheck) => void;
  /** Starts the call view. Called only after every check has passed. */
  onAdmitted: (seq: number) => void;
  record?: (event: string) => void;
}

export interface GuestReceive {
  readonly status: GuestReceiveStatus;
  receive(msg: WelcomeMessage): Promise<ReceiveOutcome>;
}

export function createGuestReceive(deps: GuestReceiveDeps): GuestReceive {
  let status: GuestReceiveStatus = 'open';
  const record = (event: string) => deps.record?.(event);

  async function joinAndCheck(msg: WelcomeMessage): Promise<ReceiveOutcome> {
    const welcome = msg.data;
    let joined: GuestJoin;
    try {
      joined = deps.joinFromWelcome(welcome);
    } catch {
      // A pair only verifies under our own K_admit, so a join that throws is a
      // damaged honest Welcome, not an attack: keep waiting rather than end
      // the session.
      status = 'open';
      record('join-failed');
      return 'waiting';
    }
    // Both post-join checks mean the same thing to the guest (1.6, Q4); the
    // record keeps which one failed for support and tests.
    if (!constantTimeEqual(joined.groupId, utf8(deps.roomId))) {
      deps.discardAndReturnToGate('group-id');
      record('no-host-group-id');
      return 'no-host';
    }
    const hasHost = joined.memberSignatureKeys.some(key => constantTimeEqual(key, joined.latchHost));
    if (!hasHost) {
      deps.discardAndReturnToGate('latch-host');
      record('no-host-latch-host');
      return 'no-host';
    }
    // Consumed last, after both checks: the call view starts only here.
    status = 'consumed';
    deps.onAdmitted(msg.seq as number);
    record('admitted');
    return 'admitted';
  }

  async function verifyAndJoin(msg: WelcomeMessage, admit: WelcomeAdmit): Promise<ReceiveOutcome> {
    const welcomeHash = await sha256(msg.data);
    const fields = {
      roomId: deps.roomId,
      clientId: deps.clientId,
      kpHash: deps.kpHash,
      knockId: deps.knockId,
      welcomeHash,
    };
    const valid = await verifyAdmitAuth(deps.keys, fields, admit.admitAuth);
    if (!valid) {
      // An honest host's later Welcome is still accepted (1.6).
      status = 'open';
      record('admit-mismatch');
      return 'waiting';
    }
    return joinAndCheck(msg);
  }

  return {
    get status() {
      return status;
    },
    receive(msg: WelcomeMessage): Promise<ReceiveOutcome> {
      const admit = msg.admit ?? null;
      if (admit === null) {
        record('admit-missing');
        return Promise.resolve('waiting');
      }
      // Synchronous and before any await (1.6, 3.9).
      if (!constantTimeEqual(admit.knockId, deps.knockId)) return Promise.resolve('dropped');
      if (status !== 'open') {
        record('duplicate-welcome');
        return Promise.resolve('dropped');
      }
      status = 'in-flight';
      return verifyAndJoin(msg, admit);
    },
  };
}

/* -------------------------------------------------------------- outcomes */

export type OutcomeReason = 'not-now' | 'password' | 'denied' | 'incompatible-client' | 'expired' | 'no-host' | 'full' | 'invite-invalid' | 'locked';
export type OutcomeEffect = 'stay' | 'gate' | 'refused';
export type TagStatus = 'possessed-s' | 'server-said';

export const OUTCOME_STRINGS: Record<OutcomeReason, string> = {
  'not-now': "You're still waiting to be let in.",
  password: "That password didn't match",
  'incompatible-client': "This browser couldn't come in. Reloading the page usually sorts it out.",
  denied: "You weren't let in this time.",
  expired: "No one's come to the door yet. Knock again whenever you like.",
  'no-host': "There's no one here to let you in.",
  full: 'This room is full right now',
  'invite-invalid': 'This invite link is no longer valid',
  locked: 'This room is locked right now',
};

/**
 * On-screen tag status. A valid tag only ever proves prior possession of S
 * (R5), so it must never say "the host" or "the room" decided.
 */
export const TAG_LABELS: Record<TagStatus, string> = {
  'possessed-s': 'From someone with the password',
  'server-said': 'Server said',
};

const OUTCOME_EFFECTS: Record<OutcomeReason, OutcomeEffect> = {
  'not-now': 'stay',
  password: 'gate',
  denied: 'gate',
  'incompatible-client': 'gate',
  expired: 'gate',
  'no-host': 'gate',
  full: 'refused',
  'invite-invalid': 'gate',
  locked: 'gate',
};

export interface OutcomeMessage {
  knockId: Bytes;
  decision: string;
  tag?: Bytes | null;
}

export interface OutcomeDecision {
  reason: OutcomeReason;
  message: string;
  tagStatus: TagStatus;
  label: string;
  effect: OutcomeEffect;
}

export interface OutcomeGate {
  accept(msg: OutcomeMessage): Promise<OutcomeDecision | null>;
}

function isHostDecision(reason: OutcomeReason): reason is Decision {
  return reason === 'not-now' || reason === 'denied' || reason === 'password' || reason === 'incompatible-client';
}

/**
 * Decides what one relayed outcome means (3.4, 3.9, owner ruling i).
 *
 * A host decision (`not-now`, `denied`, `password`, `incompatible-client`) is believed only once its
 * tag verifies: an untagged or forged one is shown as server said and does not
 * lock the knock, so an honest decision can still land afterwards. The claim
 * that blocks a concurrent second copy is taken synchronously, before the
 * verification await; the settlement is written in the same continuation that
 * learns the tag verified.
 *
 * Only a verified `denied`, `password` or `incompatible-client` is final and
 * locks the knock. A `not-now` is a delay, not an outcome (owner ruling i):
 * verified or not, it updates the waiting message and leaves a later Let in,
 * `denied`, `password`, `incompatible-client` or `expired` free to apply.
 *
 * `expired`, `no-host` and `full` are server-said facts about the room: they
 * always apply while the guest is waiting, even after a `not-now`.
 */
export function createOutcomeGate(deps: {
  keys: AdmissionKeys;
  roomId: string;
  clientId: string;
  kpHash: Bytes;
  knockId: Bytes;
}): OutcomeGate {
  const fields: KnockFields = {
    roomId: deps.roomId,
    clientId: deps.clientId,
    kpHash: deps.kpHash,
    knockId: deps.knockId,
  };
  let hostSettled = false;
  let hostPending = false;

  function decide(reason: OutcomeReason, tagStatus: TagStatus): OutcomeDecision {
    return {
      reason,
      message: OUTCOME_STRINGS[reason],
      tagStatus,
      label: TAG_LABELS[tagStatus],
      effect: OUTCOME_EFFECTS[reason],
    };
  }

  async function accept(msg: OutcomeMessage): Promise<OutcomeDecision | null> {
    if (!constantTimeEqual(msg.knockId, deps.knockId)) return null;
    const reason = msg.decision as OutcomeReason;
    if (!Object.hasOwn(OUTCOME_STRINGS, reason)) return null;
    if (isHostDecision(reason)) {
      if (hostSettled || hostPending) return null;
      hostPending = true;
      let tagStatus: TagStatus = 'server-said';
      if (msg.tag) {
        const valid = await verifyDecisionTag(deps.keys, fields, reason, msg.tag);
        if (valid) {
          tagStatus = 'possessed-s';
          // Ruling i: Not now is a delay, not a final outcome, so only the three
          // final host decisions (denied, password, incompatible-client)
          // settle the knock.
          if (reason !== 'not-now') hostSettled = true;
        }
      }
      hostPending = false;
      return decide(reason, tagStatus);
    }
    return decide(reason, 'server-said');
  }

  return { accept };
}

/* ------------------------------------------------------------- reconnect */

/** One automatic re-knock for a waiting guest, then back to the gate (3.5). */
export const MAX_AUTOMATIC_REKNOCKS = 1;

export function mayReknock(automaticReknocks: number): boolean {
  return automaticReknocks < MAX_AUTOMATIC_REKNOCKS;
}
