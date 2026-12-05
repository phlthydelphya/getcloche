/**
 * The host side of admission (spec 1.4, 1.7, 1.8, 2.6, 3.3, 3.4, 3.9, owner ruling i).
 *
 * Like `guest.ts`, everything here is a decision, not an effect: the host's
 * five 1.7 checks, the knockId seen-set, and the decision tags. The effects —
 * KeyPackage fetches, MLS calls, socket sends, the DOM — are injected by the
 * caller (the legacy call client, through `adapter.ts`), so the rules stay
 * testable without them.
 *
 * Check 3 (KeyPackage identity equals `clientId`) runs through the injected
 * `verifyKeyPackageIdentity`, which is the read-only mls-wasm preflight
 * (Slice D write-back, not in spec section 5). It is called with the fetched
 * package and the knocking `clientId` before `addMember` is ever reached.
 */

import { constantTimeEqual } from './encoding';
import type { Bytes } from './encoding';
import type { AdmissionKeys } from './keys';
import type { WelcomeAdmit } from './guest';
import { KNOCK_ID_BYTES, KP_HASH_BYTES, PROOF_BYTES, admitAuth, sha256, verifyKnockProof } from './proof';
import type { KnockFields } from './proof';
import { decisionTag } from './decision';
import type { Decision } from './decision';
import { decryptDisplayName } from './name';

/** Shown when a relayed name does not decrypt. The knock still stands (1.4). */
export const PLACEHOLDER_NAME = 'Someone';

export interface HostKnock {
  clientId: string;
  knockId: Bytes;
  kpHash: Bytes;
  proof: Bytes;
  nameCt: Bytes;
}

export interface HostKnockView {
  clientId: string;
  knockId: Bytes;
  name: string;
}

export type LetInResult = 'admitted' | 'rejected' | 'ignored' | 'retry';

/** The prompt line after a failed KeyPackage fetch; Let in is enabled again. */
export const LET_IN_RETRY = 'Couldn’t reach the server. Try Let in again.';

const GUEST_KEY_PACKAGE_REJECTION_PREFIX = 'guest key package rejected:';

/** A package-controlled MLS Add rejection that is safe to contain to one knock. */
export class GuestKeyPackageError extends Error {
  constructor() {
    super('guest KeyPackage rejected');
    this.name = 'GuestKeyPackageError';
  }
}

/** Converts only the stable mls-wasm guest-rejection code; every other fault stays fatal. */
export function classifyGuestKeyPackageError(error: unknown): GuestKeyPackageError | null {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String((error as { message: unknown }).message)
    : String(error);
  return message.startsWith(GUEST_KEY_PACKAGE_REJECTION_PREFIX) ? new GuestKeyPackageError() : null;
}

/**
 * The server's copy of a guest's KeyPackage could not be fetched (a non-OK,
 * non-404 status, a network rejection, a malformed body or an abort). It is
 * one guest's problem: that knock stays retryable and the session survives.
 */
export class KeyPackageFetchError extends Error {
  constructor(reason: string) {
    super(`key package fetch failed: ${reason}`);
    this.name = 'KeyPackageFetchError';
  }
}

export type InviteOpState = 'idle' | 'queued' | 'sent' | 'unknown';

export interface HostAdmissionDeps {
  keys: AdmissionKeys;
  roomId: string;
  /** Checks 2/3 input: the server's stored KeyPackage for this client, or null. */
  fetchKeyPackage(clientId: string): Promise<Bytes | null>;
  /** Check 3: the read-only identity preflight; never builds a commit. */
  verifyKeyPackageIdentity(keyPackage: Bytes, clientId: string): boolean;
  /** Check 5: the `clientId`s currently in the live MLS tree. */
  groupClientIds(): readonly string[];
  /** Current MLS epoch, paired with the roster to prove a rejected Add changed nothing. */
  groupEpoch(): bigint;
  /** 1.7 sub-rule: the server has reported this tree member as departed. */
  serverReportsDeparted(clientId: string): boolean;
  /** Commit the pending removal for a departed member, then re-run the checks. */
  removeMember(clientId: string): Promise<void>;
  /** Effect: add the member, returning the Welcome bytes. */
  addMember(clientId: string, keyPackage: Bytes): Promise<Bytes>;
  /** Effects: relay the Welcome pair, and a tagged decision. */
  sendWelcome(clientId: string, welcome: Bytes, admit: WelcomeAdmit): void;
  sendDecision(clientId: string, knockId: Bytes, decision: Decision, tag: Bytes): void;
  record?(event: string): void;
  /** Rule B: Re-verify whether the knock is still listed in waiting prompts. */
  isKnockListed?(knockId: Bytes): boolean;
  /** Rule A: Callback when an invite operation is dispatched. */
  dispatchInviteOp?(type: string, action?: () => Promise<void> | void): Promise<void> | void;
}

export interface HostAdmission {
  /** Has this host instance given a final outcome for this knock (1.8)? */
  seen(knockId: Bytes): boolean;
  /** The knock as a prompt, or null when it is already answered. */
  present(knock: HostKnock): Promise<HostKnockView | null>;
  /** Let in: the five 1.7 checks, then `add_member` and the Welcome pair. */
  letIn(knock: HostKnock): Promise<LetInResult>;
  /** Serialize host MLS changes, including the complete Add-to-Welcome window. */
  runMlsOperation<T>(work: () => Promise<T>): Promise<T>;
  /** Not now: tagged; a delay, never a final outcome (owner ruling i). */
  notNow(knock: HostKnock): Promise<void>;
  /** Deny: tagged and final; the knock enters the seen-set. */
  deny(knock: HostKnock): Promise<void>;
  /** Removes a knock from active prompts (e.g. on knock-withdrawn). */
  withdraw(knockId: Bytes): void;
  /** Checks if a knock is currently listed in active prompts. */
  isListed(knockId: Bytes): boolean;
  /** Number of admissions currently inside commit-to-Welcome window. */
  readonly inWindow: number;
  /** State of current invite management operation. */
  readonly op: InviteOpState;
  /** Rule A: Request an invite op (queued if inWindow > 0, dispatched if inWindow === 0). */
  requestOp(type: string, action?: () => Promise<void> | void): void;
  /** Convenience: request Rotate op. */
  requestRotate(action?: () => Promise<void> | void): void;
  /** Convenience: request Revoke All op. */
  requestRevokeAll(action?: () => Promise<void> | void): void;
  /** Acknowledge completion of sent invite op from server. */
  ackOp(): void;
  /** Record socket disconnection (sent -> unknown). */
  onSocketLoss(): void;
}

function keyOf(knockId: Bytes): string {
  return Array.from(knockId, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createHostAdmission(deps: HostAdmissionDeps): HostAdmission {
  const final = new Set<string>();
  const pending = new Set<string>();
  const activeKnocks = new Set<string>();
  const withdrawnKnocks = new Set<string>();
  const record = (event: string) => deps.record?.(event);

  // A fatal operation poisons this queue: continuing on an uncertain epoch
  // would fork the room. Guest-scoped refusals are handled inside the work.
  let mlsOperations: Promise<unknown> = Promise.resolve();
  function runMlsOperation<T>(work: () => Promise<T>): Promise<T> {
    const next = mlsOperations.then(work);
    mlsOperations = next;
    return next;
  }

  let inWindow = 0;
  let op: InviteOpState = 'idle';
  const opQueue: Array<{ type: string; action?: () => Promise<void> | void }> = [];
  let gateResolvers: Array<() => void> = [];

  function assertInvariant() {
    if (op === 'sent' && inWindow > 0) {
      throw new Error('Invariant violation: op === sent while inWindow > 0');
    }
  }

  function isListed(knockId: Bytes): boolean {
    if (deps.isKnockListed) return deps.isKnockListed(knockId);
    return !withdrawnKnocks.has(keyOf(knockId));
  }

  function withdraw(knockId: Bytes): void {
    withdrawnKnocks.add(keyOf(knockId));
    activeKnocks.delete(keyOf(knockId));
    record('knock-withdrawn:' + keyOf(knockId));
  }

  function dispatchOp(entry: { type: string; action?: () => Promise<void> | void }) {
    if (inWindow > 0) {
      throw new Error('Invariant violation: cannot dispatch op while inWindow > 0');
    }
    op = 'sent';
    assertInvariant();
    record('op-sent:' + entry.type);
    try {
      if (entry.action) {
        const p = entry.action();
        if (p && typeof (p as Promise<void>).catch === 'function') {
          (p as Promise<void>).catch(err => {
            record('op-error:' + (err?.message || String(err)));
          });
        }
      }
      if (deps.dispatchInviteOp) {
        const p = deps.dispatchInviteOp(entry.type, entry.action);
        if (p && typeof (p as Promise<void>).catch === 'function') {
          (p as Promise<void>).catch(err => {
            record('op-dispatch-error:' + (err?.message || String(err)));
          });
        }
      }
    } catch (err: any) {
      record('op-throw:' + (err?.message || String(err)));
    }
  }

  function checkFlushOp() {
    assertInvariant();
    if (inWindow === 0 && (op === 'queued' || op === 'idle') && opQueue.length > 0) {
      const next = opQueue.shift()!;
      dispatchOp(next);
    }
  }

  function requestOp(type: string, action?: () => Promise<void> | void) {
    assertInvariant();
    if (inWindow > 0) {
      opQueue.push({ type, action });
      op = 'queued';
      assertInvariant();
      record('op-queued:' + type);
    } else if (op === 'queued' || op === 'sent') {
      opQueue.push({ type, action });
      record('op-queued:' + type);
    } else {
      dispatchOp({ type, action });
    }
  }

  function requestRotate(action?: () => Promise<void> | void) {
    requestOp('rotate', action);
  }

  function requestRevokeAll(action?: () => Promise<void> | void) {
    requestOp('revokeAll', action);
  }

  function ackOp() {
    assertInvariant();
    record('op-acked');
    if (opQueue.length > 0) {
      if (inWindow === 0) {
        const next = opQueue.shift()!;
        dispatchOp(next);
      } else {
        op = 'queued';
      }
    } else {
      op = 'idle';
      const resolvers = gateResolvers;
      gateResolvers = [];
      for (const r of resolvers) r();
    }
    assertInvariant();
  }

  function onSocketLoss() {
    if (op === 'sent') {
      op = 'unknown';
      record('op-unknown-socket-loss');
    }
  }

  function fieldsOf(knock: HostKnock): KnockFields {
    return { roomId: deps.roomId, clientId: knock.clientId, kpHash: knock.kpHash, knockId: knock.knockId };
  }

  function seen(knockId: Bytes): boolean {
    return final.has(keyOf(knockId));
  }

  async function present(knock: HostKnock): Promise<HostKnockView | null> {
    // The server relays knock fields it does not interpret; a wrong-width field
    // would make letIn/notNow/deny throw, so it never becomes a prompt.
    if (
      knock.knockId.byteLength !== KNOCK_ID_BYTES ||
      knock.kpHash.byteLength !== KP_HASH_BYTES ||
      knock.proof.byteLength !== PROOF_BYTES
    ) {
      record('present-malformed');
      return null;
    }
    const key = keyOf(knock.knockId);
    if (pending.has(key) || final.has(key)) return null;
    const name = await decryptDisplayName(deps.keys, { roomId: deps.roomId, clientId: knock.clientId }, knock.nameCt);
    activeKnocks.add(key);
    return { clientId: knock.clientId, knockId: knock.knockId, name: name ?? PLACEHOLDER_NAME };
  }

  async function runChecks(knock: HostKnock): Promise<Bytes | 'drop' | 'retry' | null> {
    if (!(await verifyKnockProof(deps.keys, fieldsOf(knock), knock.proof))) {
      record('check-proof');
      return null;
    }
    let fetched: Bytes | null;
    try {
      fetched = await deps.fetchKeyPackage(knock.clientId);
    } catch (error) {
      if (!(error instanceof KeyPackageFetchError)) throw error;
      record('check-package-fetch-failed');
      return 'retry';
    }
    if (fetched === null) {
      record('check-package-missing');
      return null;
    }
    if (!constantTimeEqual(await sha256(fetched), knock.kpHash)) {
      record('check-kp-hash');
      return null;
    }
    if (!deps.verifyKeyPackageIdentity(fetched, knock.clientId)) {
      record('check-identity');
      return null;
    }
    if (final.has(keyOf(knock.knockId))) {
      // A replayed knock that already has a final outcome is dropped: no
      // second prompt and no second decision (3.9).
      record('check-seen');
      return 'drop';
    }
    if (deps.groupClientIds().includes(knock.clientId)) {
      // A knock naming a `clientId` already in the tree is the F6 re-admit
      // case — unless the server already reported that member departed, in
      // which case the host commits the removal first and re-runs the checks.
      if (!deps.serverReportsDeparted(knock.clientId)) {
        record('check-member');
        return null;
      }
      await deps.removeMember(knock.clientId);
      if (deps.groupClientIds().includes(knock.clientId)) {
        record('check-member-after-removal');
        return null;
      }
    }
    return fetched;
  }

  async function letIn(knock: HostKnock): Promise<LetInResult> {
    const key = keyOf(knock.knockId);
    // A final knock may have consumed its KeyPackage. Drop a replay before
    // fetching it, so a missing package cannot become a password decision.
    if (final.has(key)) {
      record('check-seen');
      return 'ignored';
    }
    // Claim before the first await (3.9): a duplicate delivered while the
    // checks run must not open a second add.
    if (pending.has(key)) {
      record('let-in-ignored');
      return 'ignored';
    }
    pending.add(key);
    try {
      const result = await runChecks(knock);
      if (result === 'drop') {
        record('let-in-drop');
        return 'ignored';
      }
      if (result === 'retry') {
        // Not final and no decision (R2-M2, D2): the guest keeps waiting and
        // the host can press Let in again once the fetch works.
        return 'retry';
      }
      if (result === null) {
        // Check 4 is the idempotency guard answered above; every other failed
        // check answers identically, so the guest cannot tell which one fired.
        const tag = await decisionTag(deps.keys, fieldsOf(knock), 'password');
        final.add(key);
        activeKnocks.delete(key);
        deps.sendDecision(knock.clientId, knock.knockId, 'password', tag);
        record('let-in-password');
        return 'rejected';
      }

      // Rule B: Gate before entering the window
      while (op === 'queued' || op === 'sent') {
        record('rule-b-wait');
        await new Promise<void>(resolve => {
          gateResolvers.push(resolve);
        });
      }

      // Re-check knock is still listed (e.g. not withdrawn by Invariant 8)
      if (!isListed(knock.knockId)) {
        record('let-in-withdrawn');
        return 'ignored';
      }

      // Count queued admissions too, so an invite operation cannot be sent
      // while they wait for the current MLS operation to finish. The invite
      // acknowledgement gate above must stay outside the MLS queue: a serial
      // socket handler may itself be waiting for a queued departure removal.
      inWindow++;
      assertInvariant();
      record('window-enter:' + inWindow);

      let exitedWindow = false;
      const exitWindow = () => {
        if (exitedWindow) return;
        exitedWindow = true;
        inWindow--;
        record('window-exit:' + inWindow);
        checkFlushOp();
      };

      try {
        return await runMlsOperation<LetInResult>(async () => {
          // A queued knock can have been withdrawn before its turn starts.
          if (!isListed(knock.knockId)) {
            record('let-in-withdrawn');
            return 'ignored';
          }
          const beforeAdd = {
            epoch: deps.groupEpoch(),
            members: [...deps.groupClientIds()].sort().join('\0'),
          };
          let welcome: Bytes;
          try {
            welcome = await deps.addMember(knock.clientId, result);
          } catch (error) {
            exitWindow();
            if (!(error instanceof GuestKeyPackageError)) throw error;
            if (
              deps.groupEpoch() !== beforeAdd.epoch ||
              [...deps.groupClientIds()].sort().join('\0') !== beforeAdd.members
            ) {
              throw new Error('rejected Add changed MLS state');
            }
            const tag = await decisionTag(deps.keys, fieldsOf(knock), 'incompatible-client');
            final.add(key);
            activeKnocks.delete(key);
            deps.sendDecision(knock.clientId, knock.knockId, 'incompatible-client', tag);
            record('let-in-package-rejected');
            return 'rejected';
          }

          const welcomeHash = await sha256(welcome);
          const admit: WelcomeAdmit = {
            knockId: knock.knockId,
            admitAuth: await admitAuth(deps.keys, { ...fieldsOf(knock), welcomeHash }),
          };
          final.add(key);
          activeKnocks.delete(key);
          deps.sendWelcome(knock.clientId, welcome, admit);
          record('let-in-admitted');
          return 'admitted';
        });
      } finally {
        exitWindow();
      }
    } finally {
      pending.delete(key);
    }
  }

  async function notNow(knock: HostKnock): Promise<void> {
    const key = keyOf(knock.knockId);
    activeKnocks.delete(key);
    if (pending.has(key) || final.has(key)) return;
    const tag = await decisionTag(deps.keys, fieldsOf(knock), 'not-now');
    deps.sendDecision(knock.clientId, knock.knockId, 'not-now', tag);
    record('not-now');
  }

  async function deny(knock: HostKnock): Promise<void> {
    const key = keyOf(knock.knockId);
    activeKnocks.delete(key);
    if (pending.has(key) || final.has(key)) return;
    final.add(key);
    const tag = await decisionTag(deps.keys, fieldsOf(knock), 'denied');
    deps.sendDecision(knock.clientId, knock.knockId, 'denied', tag);
    record('denied');
  }

  return {
    seen,
    present,
    letIn,
    runMlsOperation,
    notNow,
    deny,
    withdraw,
    isListed,
    get inWindow() { return inWindow; },
    get op() { return op; },
    requestOp,
    requestRotate,
    requestRevokeAll,
    ackOp,
    onSocketLoss,
  };
}
