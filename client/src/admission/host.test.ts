import { describe, expect, it, vi } from 'vitest';
import { constantTimeEqual, utf8 } from './encoding';
import type { Bytes } from './encoding';
import { deriveAdmissionKeys } from './keys';
import { encryptDisplayName } from './name';
import { admitAuth, knockProof, newKnockId, sha256, verifyAdmitAuth } from './proof';
import { decisionTag, verifyDecisionTag } from './decision';
import { generateRoomSecret } from './secret';
import { GuestKeyPackageError, KeyPackageFetchError, PLACEHOLDER_NAME, createHostAdmission } from './host';
import type { HostAdmissionDeps, HostKnock } from './host';

const ROOM = 'room-host';
const GUEST = 'guest1';
const NAME = 'Ada Lovelace';

function fieldsOf(knock: HostKnock) {
  return { roomId: ROOM, clientId: knock.clientId, kpHash: knock.kpHash, knockId: knock.knockId };
}

async function fixture() {
  const keys = await deriveAdmissionKeys(generateRoomSecret(), ROOM);
  const keyPackage = utf8('guest key package');
  const kpHash = await sha256(keyPackage);
  const knockId = newKnockId();
  const proof = await knockProof(keys, { roomId: ROOM, clientId: GUEST, kpHash, knockId });
  const nameCt = await encryptDisplayName(keys, { roomId: ROOM, clientId: GUEST }, NAME);
  const knock: HostKnock = { clientId: GUEST, knockId, kpHash, proof, nameCt };
  const welcome = utf8('welcome-bytes');
  return { keys, keyPackage, knock, welcome };
}

interface Calls {
  fetched: string[];
  removed: string[];
  added: Array<[string, Bytes]>;
  welcomes: Array<{ clientId: string; welcome: Bytes; admit: { knockId: Bytes; admitAuth: Bytes } }>;
  decisions: Array<{ clientId: string; knockId: Bytes; decision: string; tag: Bytes }>;
  records: string[];
}

async function setup(overrides: Partial<HostAdmissionDeps> = {}) {
  const { keys, keyPackage, knock, welcome } = await fixture();
  const calls: Calls = { fetched: [], removed: [], added: [], welcomes: [], decisions: [], records: [] };
  const deps: HostAdmissionDeps = {
    keys,
    roomId: ROOM,
    fetchKeyPackage: async (id: string) => { calls.fetched.push(id); return keyPackage; },
    verifyKeyPackageIdentity: () => true,
    groupClientIds: () => [],
    groupEpoch: () => 0n,
    serverReportsDeparted: () => false,
    removeMember: async (id: string) => { calls.removed.push(id); },
    addMember: async (id: string, kp: Bytes) => { calls.added.push([id, kp]); return welcome; },
    sendWelcome: (clientId, welcomeBytes, admit) => { calls.welcomes.push({ clientId, welcome: welcomeBytes, admit }); },
    sendDecision: (clientId, knockId, decision, tag) => { calls.decisions.push({ clientId, knockId, decision, tag }); },
    record: (event: string) => { calls.records.push(event); },
    ...overrides,
  };
  return { keys, keyPackage, knock, welcome, calls, admission: createHostAdmission(deps) };
}

it('present: decrypts the name, and an undecryptable one is a placeholder rather than a dropped knock', async () => {
  const { admission, knock } = await setup();
  const view = await admission.present(knock);
  expect(view?.name).toBe(NAME);
  expect(view?.clientId).toBe(GUEST);

  const bad = { ...knock, nameCt: utf8('not-a-sealed-name') };
  const fallback = await admission.present(bad);
  expect(fallback?.name).toBe(PLACEHOLDER_NAME);
  expect(fallback?.clientId).toBe(GUEST);
  expect(fallback?.knockId).toEqual(knock.knockId);
});

it('let in: the five checks pass, the member is added, and the Welcome carries a verifiable admit pair', async () => {
  const { keys, admission, knock, keyPackage, welcome, calls } = await setup();
  expect(await admission.letIn(knock)).toBe('admitted');
  expect(calls.added).toEqual([[GUEST, keyPackage]]);
  expect(calls.fetched).toEqual([GUEST]);
  expect(calls.welcomes).toHaveLength(1);

  const sent = calls.welcomes[0];
  expect(sent.clientId).toBe(GUEST);
  expect(sent.welcome).toEqual(welcome);
  expect(sent.admit.knockId).toEqual(knock.knockId);
  const welcomeHash = await sha256(sent.welcome);
  expect(await verifyAdmitAuth(keys, { ...fieldsOf(knock), welcomeHash }, sent.admit.admitAuth)).toBe(true);

  // The authenticator is over the Welcome bytes actually sent (1.6): another
  // Welcome's hash does not verify against it.
  const otherHash = await sha256(utf8('a different welcome'));
  const other = await admitAuth(keys, { ...fieldsOf(knock), welcomeHash: otherHash });
  expect(constantTimeEqual(other, sent.admit.admitAuth)).toBe(false);
  expect(admission.seen(knock.knockId)).toBe(true);
});

it('let in: each failed 1.7 check sends the identical password decision and adds nobody', async () => {
  const failing: Array<[string, Partial<HostAdmissionDeps>, string]> = [
    ['proof', {}, 'wrong proof'],
    ['kpHash', { fetchKeyPackage: async () => utf8('a different key package') }, 'hash mismatch'],
    ['identity', { verifyKeyPackageIdentity: () => false }, 'identity mismatch'],
    ['member', { groupClientIds: () => [GUEST] }, 'already a member'],
  ];
  const outcomes: string[] = [];
  for (const [label, overrides, why] of failing) {
    const { keys, admission, knock, calls } = await setup(overrides);
    const bad = label === 'proof' ? { ...knock, proof: new Uint8Array(32).fill(9) } : knock;
    expect(await admission.letIn(bad), `${label} (${why}) must be refused`).toBe('rejected');
    expect(calls.added, `${label} must not add`).toHaveLength(0);
    expect(calls.welcomes, `${label} must not welcome`).toHaveLength(0);
    expect(calls.decisions, `${label} must answer once`).toHaveLength(1);
    expect(calls.decisions[0].decision, label).toBe('password');
    expect(calls.decisions[0].clientId).toBe(GUEST);
    expect(await verifyDecisionTag(keys, fieldsOf(bad), 'password', calls.decisions[0].tag), label).toBe(true);
    expect(admission.seen(bad.knockId), label).toBe(true);
    outcomes.push(calls.decisions[0].decision);
  }
  expect(new Set(outcomes).size).toBe(1);
});

it('let in: check 3 runs the mls-wasm identity preflight on the fetched package', async () => {
  const verify = vi.fn((_kp: Bytes, _id: string) => true);
  const { admission, knock, keyPackage } = await setup({ verifyKeyPackageIdentity: verify });
  expect(await admission.letIn(knock)).toBe('admitted');
  expect(verify).toHaveBeenCalledTimes(1);
  expect(verify.mock.calls[0][0]).toEqual(keyPackage);
  expect(verify.mock.calls[0][1]).toBe(GUEST);
});

it('let in: a guest KeyPackage rejected by add_member is contained and a later valid knock joins', async () => {
  let attempts = 0;
  let tree = ['host', 'existing'];
  const { keys, admission, knock, welcome, calls } = await setup({
    addMember: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new GuestKeyPackageError();
      }
      tree.push(GUEST);
      return welcome;
    },
  });

  expect(await admission.letIn(knock)).toBe('rejected');
  expect(tree).toEqual(['host', 'existing']);
  expect(calls.welcomes).toHaveLength(0);
  expect(calls.decisions).toHaveLength(1);
  expect(calls.decisions[0].decision).toBe('incompatible-client');

  const knockId = newKnockId();
  const retry = {
    ...knock,
    knockId,
    proof: await knockProof(keys, { roomId: ROOM, clientId: GUEST, kpHash: knock.kpHash, knockId }),
  };
  expect(await admission.letIn(retry)).toBe('admitted');
  expect(calls.welcomes).toHaveLength(1);
  expect(tree).toEqual(['host', 'existing', GUEST]);
});

// R2-M2: every fetch failure the app wiring classifies (a non-OK status, a
// network rejection, a malformed body, an abort) reaches letIn as one type.
const FETCH_FAILURES = ['status 401', 'status 403', 'status 500', 'network', 'malformed body', 'abort'];

function mlsUntouched(overrides: Partial<HostAdmissionDeps> = {}) {
  const touched: string[] = [];
  const deps: Partial<HostAdmissionDeps> = {
    verifyKeyPackageIdentity: () => { touched.push('verify'); return true; },
    groupClientIds: () => { touched.push('members'); return []; },
    groupEpoch: () => { touched.push('epoch'); return 0n; },
    serverReportsDeparted: () => { touched.push('departed'); return false; },
    ...overrides,
  };
  return { touched, deps };
}

it('let in: a failed key-package fetch is per-guest — retry, not final, no decision and no key operation (R2-M2)', async () => {
  for (const reason of FETCH_FAILURES) {
    const { touched, deps } = mlsUntouched({
      fetchKeyPackage: async () => { throw new KeyPackageFetchError(reason); },
    });
    const { admission, knock, calls } = await setup(deps);
    expect(await admission.letIn(knock), reason).toBe('retry');
    expect(admission.seen(knock.knockId), `${reason}: the knock must stay out of final`).toBe(false);
    expect(calls.decisions, `${reason}: no decision, not even incompatible-client`).toHaveLength(0);
    expect(calls.added, `${reason}: no add`).toHaveLength(0);
    expect(calls.removed, `${reason}: no removal`).toHaveLength(0);
    expect(calls.welcomes, `${reason}: no Welcome`).toHaveLength(0);
    expect(touched, `${reason}: no MLS dependency`).toEqual([]);
    expect(calls.records).toContain('check-package-fetch-failed');
    expect(await admission.present(knock), `${reason}: the knock can still be prompted`).not.toBeNull();
  }
});

it('let in: after a failed fetch, a second Let in on the same knock admits once the fetch works (R2-M2 invariant 7)', async () => {
  let failing = true;
  const ctx = await setup({
    fetchKeyPackage: async () => {
      if (failing) { failing = false; throw new KeyPackageFetchError('status 403'); }
      return ctx.keyPackage;
    },
  });
  const { admission, knock, calls } = ctx;
  expect(await admission.letIn(knock)).toBe('retry');
  expect(await admission.letIn(knock)).toBe('admitted');
  expect(calls.added).toHaveLength(1);
  expect(calls.welcomes).toHaveLength(1);
  expect(calls.decisions).toHaveLength(0);
  expect(admission.seen(knock.knockId)).toBe(true);
});

it('let in: one guest\'s failed fetch leaves another pending knock admissible (R2-M2 invariant 6)', async () => {
  const { keys, knock, welcome } = await fixture();
  const otherKp = utf8('other key package');
  const otherKpHash = await sha256(otherKp);
  const otherKnockId = newKnockId();
  const other: HostKnock = {
    clientId: 'guest2', knockId: otherKnockId, kpHash: otherKpHash,
    proof: await knockProof(keys, { roomId: ROOM, clientId: 'guest2', kpHash: otherKpHash, knockId: otherKnockId }),
    nameCt: await encryptDisplayName(keys, { roomId: ROOM, clientId: 'guest2' }, NAME),
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const added: string[] = [];
  const admission = createHostAdmission({
    keys, roomId: ROOM,
    fetchKeyPackage: async id => {
      if (id === GUEST) { await gate; throw new KeyPackageFetchError('status 500'); }
      return otherKp;
    },
    verifyKeyPackageIdentity: () => true,
    groupClientIds: () => [], groupEpoch: () => 0n, serverReportsDeparted: () => false,
    removeMember: async () => {},
    addMember: async id => { added.push(id); return welcome; },
    sendWelcome: () => {},
    sendDecision: () => { throw new Error('no decision in this test'); },
  });

  const failing = admission.letIn(knock);
  expect(await admission.letIn(other)).toBe('admitted');
  release();
  expect(await failing).toBe('retry');
  expect(added).toEqual(['guest2']);
  expect(admission.seen(other.knockId)).toBe(true);
  expect(admission.seen(knock.knockId)).toBe(false);
});

it('let in: an unclassified fetch fault remains fatal', async () => {
  const fatal = new Error('session ended');
  const { admission, knock, calls } = await setup({ fetchKeyPackage: async () => { throw fatal; } });
  await expect(admission.letIn(knock)).rejects.toBe(fatal);
  expect(calls.decisions).toHaveLength(0);
  expect(calls.added).toHaveLength(0);
});

it('let in: an uncoded add_member fault remains fatal', async () => {
  const fatal = new Error('host MLS state is corrupt');
  const { admission, knock, calls } = await setup({ addMember: async () => { throw fatal; } });
  await expect(admission.letIn(knock)).rejects.toBe(fatal);
  expect(calls.decisions).toHaveLength(0);
});

it('let in: a coded rejection that changed the MLS tree is an integrity failure', async () => {
  let epoch = 0n;
  let members = ['host'];
  const { admission, knock, calls } = await setup({
    groupEpoch: () => epoch,
    groupClientIds: () => members,
    addMember: async () => {
      epoch = 1n;
      members = ['host', GUEST];
      throw new GuestKeyPackageError();
    },
  });
  await expect(admission.letIn(knock)).rejects.toThrow('rejected Add changed MLS state');
  expect(calls.decisions).toHaveLength(0);
});

it('let in: a current member is refused, but a departed-but-unremoved member is removed first (check 5)', async () => {
  const present = await setup({ groupClientIds: () => [GUEST] });
  expect(await present.admission.letIn(present.knock)).toBe('rejected');
  expect(present.calls.removed).toEqual([]);
  expect(present.calls.added).toEqual([]);

  let ids = [GUEST];
  const removed: string[] = [];
  const gone = await setup({
    groupClientIds: () => ids,
    serverReportsDeparted: () => true,
    removeMember: async (id: string) => { removed.push(id); ids = []; },
  });
  expect(await gone.admission.letIn(gone.knock)).toBe('admitted');
  expect(removed).toEqual([GUEST]);
  expect(gone.calls.added).toHaveLength(1);
});

it('let in: a knock that already had a final outcome is dropped, never re-added (check 4)', async () => {
  const { admission, knock, calls } = await setup();
  expect(await admission.letIn(knock)).toBe('admitted');
  expect(await admission.letIn(knock)).toBe('ignored');
  expect(calls.added).toHaveLength(1);
  expect(calls.welcomes).toHaveLength(1);
  expect(calls.decisions).toHaveLength(0);
});

it('room-full: replay of the consumed knock is check-seen, never password', async () => {
  let packageConsumed = false;
  const ctx = await setup({ fetchKeyPackage: async () => {
    if (packageConsumed) return null;
    packageConsumed = true;
    return ctx.keyPackage;
  } });
  const { admission, knock, calls } = ctx;
  expect(await admission.letIn(knock)).toBe('admitted');
  expect(admission.seen(knock.knockId)).toBe(true);
  expect(await admission.present(knock)).toBeNull();
  expect(await admission.letIn(knock)).toBe('ignored');
  expect(calls.records).toContain('check-seen');
  expect(calls.decisions).toHaveLength(0);
  expect(calls.records).not.toContain('check-package-missing');
});

it('let in: a duplicate delivered while the checks are running joins once (claim before await)', async () => {
  const { keys, keyPackage, knock, welcome } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: Calls = { fetched: [], removed: [], added: [], welcomes: [], decisions: [], records: [] };
  const admission = createHostAdmission({
    keys, roomId: ROOM,
    fetchKeyPackage: async () => { await gate; return keyPackage; },
    verifyKeyPackageIdentity: () => true,
    groupClientIds: () => [], groupEpoch: () => 0n, serverReportsDeparted: () => false,
    removeMember: async () => {},
    addMember: async (id, kp) => { calls.added.push([id, kp]); return welcome; },
    sendWelcome: (clientId, w, admit) => { calls.welcomes.push({ clientId, welcome: w, admit }); },
    sendDecision: () => {},
  });

  const first = admission.letIn(knock);
  const second = await admission.letIn(knock);
  expect(second).toBe('ignored');
  release();
  expect(await first).toBe('admitted');
  expect(calls.added).toHaveLength(1);
});

it('present: a knock whose knockId, kpHash or proof is not its wire width is dropped, never prompted', async () => {
  const { admission, knock } = await setup();
  const malformed: HostKnock[] = [
    { ...knock, knockId: knock.knockId.slice(1) },
    { ...knock, knockId: new Uint8Array(0) },
    { ...knock, kpHash: knock.kpHash.slice(1) },
    { ...knock, kpHash: new Uint8Array(0) },
    { ...knock, proof: knock.proof.slice(1) },
    { ...knock, proof: new Uint8Array(0) },
  ];
  for (const bad of malformed) expect(await admission.present(bad)).toBeNull();
  expect((await admission.present(knock))?.name).toBe(NAME);
});

it('not now: tagged, and never final — the knock can still be presented and admitted (owner ruling i)', async () => {
  const { keys, admission, knock, calls } = await setup();
  await admission.notNow(knock);
  expect(calls.decisions).toHaveLength(1);
  expect(calls.decisions[0].decision).toBe('not-now');
  expect(await verifyDecisionTag(keys, fieldsOf(knock), 'not-now', calls.decisions[0].tag)).toBe(true);
  expect(admission.seen(knock.knockId)).toBe(false);

  expect((await admission.present(knock))?.name).toBe(NAME);
  expect(await admission.letIn(knock)).toBe('admitted');
});

it('deny: tagged and final — later copies are neither shown nor answered', async () => {
  const { keys, admission, knock, calls } = await setup();
  await admission.deny(knock);
  expect(calls.decisions[0].decision).toBe('denied');
  expect(await verifyDecisionTag(keys, fieldsOf(knock), 'denied', calls.decisions[0].tag)).toBe(true);
  expect(admission.seen(knock.knockId)).toBe(true);
  expect(await admission.present(knock)).toBeNull();
  expect(await admission.letIn(knock)).toBe('ignored');
  expect(calls.added).toHaveLength(0);
});

describe('INV-01 Host Admission Synchronization & Rule A / Rule B Hold (Spec §4 RR3)', () => {
  it('Rule A: Rotate called while in commit-to-Welcome window is queued, not sent; dispatches once Welcome is sent', async () => {
    let releaseAdd!: () => void;
    const addEntered = new Promise<void>(res => { releaseAdd = res; });
    let continueAdd!: () => void;
    const addBlocked = new Promise<void>(res => { continueAdd = res; });

    const dispatched: string[] = [];
    const { admission, knock, calls } = await setup({
      addMember: async (id, kp) => {
        releaseAdd();
        await addBlocked;
        calls.added.push([id, kp]);
        return utf8('welcome-bytes');
      },
      dispatchInviteOp: (type) => {
        dispatched.push(type);
      },
    });

    // Start letIn, which enters the window
    const letInPromise = admission.letIn(knock);
    await addEntered;

    expect(admission.inWindow).toBe(1);
    expect(admission.op).toBe('idle');

    // Trigger Rotate while inside window (Rule A)
    let rotateDispatched = false;
    admission.requestRotate(() => {
      rotateDispatched = true;
    });

    // Operation must be queued locally, NOT sent yet
    expect(admission.op).toBe('queued');
    expect(dispatched).toHaveLength(0);
    expect(rotateDispatched).toBe(false);

    // Let admission complete
    continueAdd();
    const result = await letInPromise;
    expect(result).toBe('admitted');

    // Once window returns to 0, queued operation is dispatched (op -> 'sent')
    expect(admission.inWindow).toBe(0);
    expect(admission.op).toBe('sent');
    expect(rotateDispatched).toBe(true);
    expect(dispatched).toEqual(['rotate']);

    // Acknowledgment returns op to idle
    admission.ackOp();
    expect(admission.op).toBe('idle');
  });

  it('Rule A: Revoke All called while in window is queued until Welcome is sent', async () => {
    let releaseAdd!: () => void;
    const addEntered = new Promise<void>(res => { releaseAdd = res; });
    let continueAdd!: () => void;
    const addBlocked = new Promise<void>(res => { continueAdd = res; });

    let revokeDispatched = false;
    const { admission, knock } = await setup({
      addMember: async () => {
        releaseAdd();
        await addBlocked;
        return utf8('welcome-bytes');
      },
    });

    const letInPromise = admission.letIn(knock);
    await addEntered;

    expect(admission.inWindow).toBe(1);
    admission.requestRevokeAll(() => {
      revokeDispatched = true;
    });

    expect(admission.op).toBe('queued');
    expect(revokeDispatched).toBe(false);

    continueAdd();
    await letInPromise;

    expect(admission.inWindow).toBe(0);
    expect(admission.op).toBe('sent');
    expect(revokeDispatched).toBe(true);

    admission.ackOp();
    expect(admission.op).toBe('idle');
  });

  it('Rule B: Let In clicked while op is sent pauses before addMember until ack', async () => {
    const { admission, knock, calls } = await setup();

    // Host sends an invite operation (e.g. Rotate or Revoke All) while inWindow === 0
    let opSent = false;
    admission.requestRotate(() => { opSent = true; });
    expect(opSent).toBe(true);
    expect(admission.op).toBe('sent');
    expect(admission.inWindow).toBe(0);

    // Let In is clicked while op is sent (Rule B gate)
    let letInSettled = false;
    const letInPromise = admission.letIn(knock).then(res => {
      letInSettled = true;
      return res;
    });

    // Give time for microtasks: letIn must pause before addMember
    await new Promise(r => setTimeout(r, 20));
    expect(calls.added).toHaveLength(0);
    expect(letInSettled).toBe(false);
    expect(admission.inWindow).toBe(0);

    // Server acknowledges the op
    admission.ackOp();
    expect(admission.op).toBe('idle');

    // letIn resumes, enters window, and admits
    const result = await letInPromise;
    expect(result).toBe('admitted');
    expect(calls.added).toHaveLength(1);
    expect(admission.inWindow).toBe(0);
  });

  it('Rule B: Knock withdrawn during revocation exits cleanly with no Add, commit or decision', async () => {
    const { admission, knock, calls } = await setup();

    // Start with prompt present
    await admission.present(knock);
    expect(admission.isListed(knock.knockId)).toBe(true);

    // Host revokes
    admission.requestRevokeAll();
    expect(admission.op).toBe('sent');

    // Let In clicked while op is sent
    const letInPromise = admission.letIn(knock);

    // Invariant 8: Server withdraws the knock before sending the revoke ack
    admission.withdraw(knock.knockId);
    expect(admission.isListed(knock.knockId)).toBe(false);

    // Server acks the revoke
    admission.ackOp();

    // letIn resumes, detects knock was withdrawn, and exits cleanly with 'ignored'
    const result = await letInPromise;
    expect(result).toBe('ignored');
    expect(calls.added).toHaveLength(0);
    expect(calls.welcomes).toHaveLength(0);
    expect(calls.decisions).toHaveLength(0);
    expect(admission.inWindow).toBe(0);
  });

  it('Early exit: throw during addMember decrements inWindow and flushes queued op', async () => {
    let releaseAdd!: () => void;
    const addEntered = new Promise<void>(res => { releaseAdd = res; });
    let continueAdd!: (err: Error) => void;
    const addBlocked = new Promise<never>((_, rej) => { continueAdd = rej; });

    let rotateRan = false;
    const { admission, knock } = await setup({
      addMember: async () => {
        releaseAdd();
        return await addBlocked;
      },
    });

    const letInPromise = admission.letIn(knock);
    await addEntered;

    expect(admission.inWindow).toBe(1);
    admission.requestRotate(() => { rotateRan = true; });
    expect(admission.op).toBe('queued');
    expect(rotateRan).toBe(false);

    // Cause addMember to throw
    continueAdd(new GuestKeyPackageError());
    await letInPromise;

    // Window must be decremented and queued op dispatched
    expect(admission.inWindow).toBe(0);
    expect(admission.op).toBe('sent');
    expect(rotateRan).toBe(true);

    admission.ackOp();
    expect(admission.op).toBe('idle');
  });

  it('Unheld fetch: a slow or stalled fetchKeyPackage does not hold Rotate', async () => {
    let rotateRan = false;
    const { admission, knock } = await setup({
      fetchKeyPackage: async () => {
        // Slow fetch that takes time
        await new Promise(r => setTimeout(r, 50));
        return utf8('package');
      },
    });

    // Start letIn (fetchKeyPackage runs outside window)
    const letInPromise = admission.letIn(knock);

    // inWindow is 0 while fetch is ongoing
    expect(admission.inWindow).toBe(0);

    // Request Rotate: must dispatch immediately because inWindow === 0
    admission.requestRotate(() => { rotateRan = true; });
    expect(admission.op).toBe('sent');
    expect(rotateRan).toBe(true);

    // Ack rotate so letIn can eventually finish
    admission.ackOp();
    await letInPromise;
  });

  it('Socket loss transitions op sent to unknown and keeps queued ops', () => {
    let ran1 = false;
    let ran2 = false;
    const admission = createHostAdmission({
      keys: {} as any,
      roomId: 'room',
      fetchKeyPackage: async () => null,
      verifyKeyPackageIdentity: () => true,
      groupClientIds: () => [],
      groupEpoch: () => 0n,
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async () => utf8(''),
      sendWelcome: () => {},
      sendDecision: () => {},
    });

    // Op 1 sent
    admission.requestOp('op1', () => { ran1 = true; });
    expect(admission.op).toBe('sent');
    expect(ran1).toBe(true);

    // Op 2 queued
    admission.requestOp('op2', () => { ran2 = true; });
    expect(ran2).toBe(false);

    // Socket dropped
    admission.onSocketLoss();
    expect(admission.op).toBe('unknown');

    // After reconnect, Rotate executes
    admission.requestRotate();
    expect(admission.op).toBe('sent');

    // Ack rotate
    admission.ackOp();
    // Op 2 was kept in queue and is dispatched!
    expect(ran2).toBe(true);
    expect(admission.op).toBe('sent');

    admission.ackOp();
    expect(admission.op).toBe('idle');
  });

  it('State Machine Fuzzer (RR3): random interleavings maintain inWindow and op invariant', async () => {
    const { admission, knock } = await setup({
      addMember: async () => {
        await new Promise(r => setTimeout(r, Math.floor(Math.random() * 5)));
        return utf8('welcome');
      },
    });

    const opsDispatched: string[] = [];

    // Run 30 randomized actions
    for (let i = 0; i < 30; i++) {
      const choice = Math.floor(Math.random() * 4);
      if (choice === 0) {
        // Let In
        admission.letIn({ ...knock, knockId: new Uint8Array([i & 0xff]) }).catch(() => {});
      } else if (choice === 1) {
        // Rotate
        admission.requestRotate(() => { opsDispatched.push(`rotate-${i}`); });
      } else if (choice === 2) {
        // Revoke All
        admission.requestRevokeAll(() => { opsDispatched.push(`revokeAll-${i}`); });
      } else {
        // Server ack
        if (admission.op === 'sent') {
          admission.ackOp();
        }
      }

      // Assert invariant after every action
      if (admission.op === 'sent') {
        expect(admission.inWindow).toBe(0);
      }
      if (admission.inWindow > 0) {
        expect(admission.op).not.toBe('sent');
      }
    }

    // Drain remaining acks
    while (admission.op === 'sent') {
      admission.ackOp();
      if (admission.op === 'sent') {
        expect(admission.inWindow).toBe(0);
      }
    }
  });
});
