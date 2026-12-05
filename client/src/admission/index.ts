/**
 * S1b admission primitives (spec 1.1 to 1.6).
 *
 * Pure functions over the room secret S: its text form, the two keys derived from
 * it, the knock proof, the admission authenticator and the encrypted display name.
 * Nothing here talks to the server, to MLS or to the DOM — the flows that do are
 * spec 2, and they reach these functions either by importing this module (the React
 * gate) or through `src/legacy/adapter.ts`, which is how the legacy call client is
 * handed anything from the typed shell.
 */

export { concatBytes, constantTimeEqual, lp, utf8 } from './encoding';
export type { Bytes } from './encoding';
export {
  SecretFormatError,
  decodeRoomSecret,
  encodeRoomSecret,
  formatRoomSecret,
  generateRoomSecret,
  normalizeRoomSecret,
} from './secret';
export type { SecretFormatReason } from './secret';
export { deriveAdmissionKeys } from './keys';
export type { AdmissionKeys } from './keys';
export { admitAuth, knockProof, newKnockId, sha256, verifyAdmitAuth, verifyKnockProof } from './proof';
export type { AdmitFields, KnockFields } from './proof';
export { DECISION_BYTES, decisionTag, verifyDecisionTag } from './decision';
export type { Decision } from './decision';
export {
  GATE_PROMPT,
  GATE_RETRY,
  MAX_AUTOMATIC_REKNOCKS,
  OUTCOME_STRINGS,
  RETURNED_TEXT,
  TAG_LABELS,
  WAITING_EARLY,
  WAITING_LATE,
  WAITING_LATE_AFTER_MS,
  createGuestReceive,
  createKnock,
  createOutcomeGate,
  mayReknock,
  validatePasswordGate,
  waitingText,
} from './guest';
export type {
  GateResult,
  GuestJoin,
  GuestKnock,
  GuestReceive,
  GuestReceiveStatus,
  OutcomeDecision,
  OutcomeEffect,
  OutcomeGate,
  OutcomeMessage,
  OutcomeReason,
  PostJoinCheck,
  ReceiveOutcome,
  TagStatus,
  WelcomeMessage,
} from './guest';
export { decryptDisplayName, encryptDisplayName } from './name';
export type { NameContext } from './name';
export {
  GuestKeyPackageError,
  KeyPackageFetchError,
  LET_IN_RETRY,
  PLACEHOLDER_NAME,
  classifyGuestKeyPackageError,
  createHostAdmission,
} from './host';
export type { HostAdmission, HostAdmissionDeps, HostKnock, HostKnockView, LetInResult } from './host';
