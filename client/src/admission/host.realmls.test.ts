// @vitest-environment node
/**
 * The host flow against real OpenMLS (`client/pkg-node`), spec 1.6-1.8.
 *
 * The unit tests pin the rules against stubs; these pin the enforcement
 * against the real group: the host creates the group with `latch_host` set to
 * its own key, admits a guest through all five checks, the guest verifies the
 * Welcome pair and passes its post-join checks, and a substituted identity or
 * a mismatched `kpHash` is refused before `add_member` ever runs.
 */
import { expect, it, vi } from 'vitest';
import { LatchClient } from '../../pkg-node/latch_mls.js';
import type { Bytes } from './encoding';
import { deriveAdmissionKeys, encryptDisplayName, knockProof, newKnockId, sha256, verifyDecisionTag } from './index';
import { createGuestReceive } from './guest';
import { KeyPackageFetchError, classifyGuestKeyPackageError, createHostAdmission } from './host';
import type { HostKnock } from './host';
import { generateRoomSecret } from './secret';

const bytes = (text: string): Bytes => new TextEncoder().encode(text);
const copy = (value: Uint8Array): Bytes => new Uint8Array(value);
const decoded = (value: Uint8Array): string => new TextDecoder().decode(value);

const ROOM_ID = 'room-host-real';
const HOST_ID = 'host';
const GUEST_ID = 'guest1';
const NAME = 'Ada Lovelace';

async function knockFixture(room: string, clientId: string, guestKeys: Awaited<ReturnType<typeof deriveAdmissionKeys>>, kpBytes: Bytes) {
  const kpHash = await sha256(kpBytes);
  const knockId = newKnockId();
  const proof = await knockProof(guestKeys, { roomId: room, clientId, kpHash, knockId });
  const nameCt = await encryptDisplayName(guestKeys, { roomId: room, clientId }, NAME);
  const knock: HostKnock = { clientId, knockId, kpHash, proof, nameCt };
  return { kpHash, knockId, knock };
}

it('real MLS: the host admits a guest through the five checks and the guest joins', async () => {
  const room = bytes(ROOM_ID);
  const host = new LatchClient(bytes(HOST_ID));
  const guest = new LatchClient(bytes(GUEST_ID));
  try {
    host.create_group(room);
    // `latch_host` is the creator's own leaf signature key (1.10, 5.2).
    const extensions = host.group_extensions(room);
    const own = host.members(room).find((m: { identity: Uint8Array }) => decoded(copy(m.identity)) === HOST_ID);
    expect(copy(extensions.latchHost.signatureKey)).toEqual(copy(own.signatureKey));
    expect(decoded(copy(extensions.latchHost.clientId))).toBe(HOST_ID);

    const secret = generateRoomSecret();
    const [hostKeys, guestKeys] = await Promise.all([deriveAdmissionKeys(secret, ROOM_ID), deriveAdmissionKeys(secret, ROOM_ID)]);
    const kpBytes = copy(guest.key_package());
    const { knock } = await knockFixture(ROOM_ID, GUEST_ID, guestKeys, kpBytes);

    const welcomes: Array<{ clientId: string; welcome: Bytes; admit: { knockId: Bytes; admitAuth: Bytes } }> = [];
    const decisions: Array<{ tag: Bytes }> = [];
    const admission = createHostAdmission({
      keys: hostKeys,
      roomId: ROOM_ID,
      fetchKeyPackage: async () => copy(kpBytes),
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => { throw new Error('no departed member to remove'); },
      addMember: async (id, kp) => copy(host.add_member(room, kp, bytes(id)).welcome),
      sendWelcome: (clientId, welcome, admit) => { welcomes.push({ clientId, welcome, admit }); },
      sendDecision: (_clientId, _knockId, _decision, tag) => { decisions.push({ tag }); },
    });

    expect(await admission.letIn(knock)).toBe('admitted');
    expect(welcomes).toHaveLength(1);
    expect(decisions).toHaveLength(0);
    expect(admission.seen(knock.knockId)).toBe(true);

    const receive = createGuestReceive({
      keys: guestKeys, roomId: ROOM_ID, clientId: GUEST_ID,
      kpHash: knock.kpHash, knockId: knock.knockId,
      joinFromWelcome: (welcome: Bytes) => {
        const groupId = copy(guest.join_from_welcome(welcome));
        const found = guest.group_extensions(groupId);
        return {
          groupId,
          latchHost: copy(found.latchHost.signatureKey),
          memberSignatureKeys: guest.members(groupId).map((m: { signatureKey: Uint8Array }) => copy(m.signatureKey)),
        };
      },
      discardAndReturnToGate: vi.fn(),
      onAdmitted: vi.fn(),
    });
    expect(await receive.receive({ data: welcomes[0].welcome, admit: welcomes[0].admit })).toBe('admitted');
    expect(host.export_media_key(room)).toEqual(guest.export_media_key(room));
  } finally {
    host.free(); guest.free();
  }
});

it('real MLS: a KeyPackage naming another member is refused before add_member (1.7 check 3)', async () => {
  const room = bytes(ROOM_ID);
  const host = new LatchClient(bytes(HOST_ID));
  const guest = new LatchClient(bytes(GUEST_ID));
  const plant = new LatchClient(bytes('plant'));
  try {
    host.create_group(room);
    const secret = generateRoomSecret();
    const [hostKeys, guestKeys] = await Promise.all([deriveAdmissionKeys(secret, ROOM_ID), deriveAdmissionKeys(secret, ROOM_ID)]);
    // The knock binds the plant's package under the guest's clientId.
    const kpBytes = copy(plant.key_package());
    const { knock } = await knockFixture(ROOM_ID, GUEST_ID, guestKeys, kpBytes);

    const decisions: Array<{ clientId: string; decision: string; tag: Bytes }> = [];
    let added = 0;
    const admission = createHostAdmission({
      keys: hostKeys,
      roomId: ROOM_ID,
      fetchKeyPackage: async () => copy(kpBytes),
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (_id, _kp) => { added += 1; throw new Error('add_member must not run'); },
      sendWelcome: () => { throw new Error('no Welcome on a refused knock'); },
      sendDecision: (clientId, _knockId, decision, tag) => { decisions.push({ clientId, decision, tag }); },
    });

    expect(await admission.letIn(knock)).toBe('rejected');
    expect(added).toBe(0);
    expect(host.epoch(room)).toBe(0n);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].decision).toBe('password');
    expect(
      await verifyDecisionTag(hostKeys, { roomId: ROOM_ID, clientId: GUEST_ID, kpHash: knock.kpHash, knockId: knock.knockId }, 'password', decisions[0].tag),
    ).toBe(true);
  } finally {
    host.free(); guest.free(); plant.free();
  }
});

it('real MLS: a fetched package that does not hash to kpHash is refused before add_member (1.7 check 2)', async () => {
  const room = bytes(ROOM_ID);
  const host = new LatchClient(bytes(HOST_ID));
  const guest = new LatchClient(bytes(GUEST_ID));
  try {
    host.create_group(room);
    const secret = generateRoomSecret();
    const [hostKeys, guestKeys] = await Promise.all([deriveAdmissionKeys(secret, ROOM_ID), deriveAdmissionKeys(secret, ROOM_ID)]);
    const kpBytes = copy(guest.key_package());
    const { knock } = await knockFixture(ROOM_ID, GUEST_ID, guestKeys, kpBytes);

    let added = 0;
    let welcomes = 0;
    const admission = createHostAdmission({
      keys: hostKeys,
      roomId: ROOM_ID,
      fetchKeyPackage: async () => copy(guest.key_package()),
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => [],
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async () => { added += 1; throw new Error('add_member must not run'); },
      sendWelcome: () => { welcomes += 1; },
      sendDecision: () => {},
    });

    expect(await admission.letIn(knock)).toBe('rejected');
    expect(added).toBe(0);
    expect(welcomes).toBe(0);
    expect(host.epoch(room)).toBe(0n);
  } finally {
    host.free(); guest.free();
  }
});

it('real MLS: a rejected guest add leaves the tree connected and the next valid guest joins', async () => {
  const room = bytes('room-host-recoverable-add');
  const host = new LatchClient(bytes(HOST_ID));
  const member = new LatchClient(bytes('member'));
  const rejected = new LatchClient(bytes('rejected'));
  const next = new LatchClient(bytes('next'));
  try {
    host.create_group(room);
    member.join_from_welcome(host.add_member(room, member.key_package(), bytes('member')).welcome);
    const secret = generateRoomSecret();
    const keys = await deriveAdmissionKeys(secret, 'room-host-recoverable-add');
    const rejectedKp = copy(rejected.incompatible_key_package_for_test());
    const first = await knockFixture('room-host-recoverable-add', 'rejected', keys, rejectedKp);
    const nextKp = copy(next.key_package());
    const second = await knockFixture('room-host-recoverable-add', 'next', keys, nextKp);
    let nextWelcome: Bytes | null = null;
    const beforeEpoch = host.epoch(room);
    const beforeMembers = host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)));
    const decisions: string[] = [];
    const admission = createHostAdmission({
      keys,
      roomId: 'room-host-recoverable-add',
      fetchKeyPackage: async id => id === 'rejected' ? rejectedKp : nextKp,
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (id, kp) => {
        try {
          const added = host.add_member(room, kp, bytes(id));
          member.process_message(room, added.commit);
          member.accept_staged_commit(room);
          nextWelcome = copy(added.welcome);
          return nextWelcome;
        } catch (error) {
          throw classifyGuestKeyPackageError(error) ?? error;
        }
      },
      sendWelcome: () => {},
      sendDecision: (_clientId, _knockId, decision) => {
        decisions.push(decision);
      },
    });

    // The identity preflight accepts this package. RequiredCapabilities rejects it
    // inside real add_member, without changing the tree or consuming a retry.
    expect(await admission.letIn(first.knock)).toBe('rejected');
    expect(decisions).toEqual(['incompatible-client']);
    expect(host.epoch(room)).toBe(beforeEpoch);
    expect(host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)))).toEqual(beforeMembers);
    expect(await admission.letIn(second.knock)).toBe('admitted');
    expect(decisions).toEqual(['incompatible-client']);
    next.join_from_welcome(nextWelcome!);
    expect(host.export_media_key(room)).toEqual(member.export_media_key(room));
    expect(host.export_media_key(room)).toEqual(next.export_media_key(room));
  } finally {
    host.free(); member.free(); rejected.free(); next.free();
  }
});

it('real MLS: a 403 key-package fetch leaves the epoch and members unchanged, and the next valid guest joins (R2-M2)', async () => {
  const roomId = 'room-host-r2-m2-fetch';
  const room = bytes(roomId);
  const host = new LatchClient(bytes(HOST_ID));
  const member = new LatchClient(bytes('member'));
  const blocked = new LatchClient(bytes('blocked'));
  const next = new LatchClient(bytes('next'));
  try {
    host.create_group(room);
    member.join_from_welcome(host.add_member(room, member.key_package(), bytes('member')).welcome);
    const keys = await deriveAdmissionKeys(generateRoomSecret(), roomId);
    const blockedKp = copy(blocked.key_package());
    const nextKp = copy(next.key_package());
    const first = await knockFixture(roomId, 'blocked', keys, blockedKp);
    const second = await knockFixture(roomId, 'next', keys, nextKp);
    const memberIds = () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)));
    let forbidden = true;
    const welcomes: Bytes[] = [];
    const decisions: string[] = [];
    const admission = createHostAdmission({
      keys,
      roomId,
      fetchKeyPackage: async id => {
        if (id === 'blocked' && forbidden) throw new KeyPackageFetchError('status 403');
        return id === 'blocked' ? blockedKp : nextKp;
      },
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: memberIds,
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (id, kp) => {
        const added = host.add_member(room, kp, bytes(id));
        member.process_message(room, added.commit);
        member.accept_staged_commit(room);
        return copy(added.welcome);
      },
      sendWelcome: (_clientId, welcome) => { welcomes.push(welcome); },
      sendDecision: (_clientId, _knockId, decision) => { decisions.push(decision); },
    });

    const beforeEpoch = host.epoch(room);
    const beforeMembers = memberIds();
    expect(await admission.letIn(first.knock)).toBe('retry');
    expect(host.epoch(room)).toBe(beforeEpoch);
    expect(memberIds()).toEqual(beforeMembers);
    expect(decisions).toEqual([]);
    expect(welcomes).toHaveLength(0);

    expect(await admission.letIn(second.knock)).toBe('admitted');
    expect(host.epoch(room)).toBe(beforeEpoch + 1n);
    expect(memberIds()).toHaveLength(beforeMembers.length + 1);
    next.join_from_welcome(welcomes[0]);
    expect(host.export_media_key(room)).toEqual(next.export_media_key(room));
    expect(host.export_media_key(room)).toEqual(member.export_media_key(room));

    // The failed knock was never final: once the fetch works, it is let in.
    forbidden = false;
    expect(await admission.letIn(first.knock)).toBe('admitted');
    expect(host.epoch(room)).toBe(beforeEpoch + 2n);
    expect(decisions).toEqual([]);
  } finally {
    host.free(); member.free(); blocked.free(); next.free();
  }
});

it('real MLS: a zero init key package is refused as incompatible-client and the room survives (R3-H1 a)', async () => {
  const roomId = 'room-host-r3-h1-init-key';
  const room = bytes(roomId);
  const host = new LatchClient(bytes(HOST_ID));
  const member = new LatchClient(bytes('member'));
  const attacker = new LatchClient(bytes('attacker'));
  const next = new LatchClient(bytes('next'));
  try {
    host.create_group(room);
    member.join_from_welcome(host.add_member(room, member.key_package(), bytes('member')).welcome);
    const secret = generateRoomSecret();
    const keys = await deriveAdmissionKeys(secret, roomId);
    const poisonedKp = copy(attacker.zero_init_key_package_for_test());
    const first = await knockFixture(roomId, 'attacker', keys, poisonedKp);
    const nextKp = copy(next.key_package());
    const second = await knockFixture(roomId, 'next', keys, nextKp);
    let nextWelcome: Bytes | null = null;
    const beforeEpoch = host.epoch(room);
    const beforeMembers = host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)));
    const decisions: string[] = [];
    const admission = createHostAdmission({
      keys,
      roomId,
      fetchKeyPackage: async id => id === 'attacker' ? poisonedKp : nextKp,
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (id, kp) => {
        try {
          const added = host.add_member(room, kp, bytes(id));
          member.process_message(room, added.commit);
          member.accept_staged_commit(room);
          nextWelcome = copy(added.welcome);
          return nextWelcome;
        } catch (error) {
          throw classifyGuestKeyPackageError(error) ?? error;
        }
      },
      sendWelcome: () => {},
      sendDecision: (_clientId, _knockId, decision) => {
        decisions.push(decision);
      },
    });

    // The package passes the identity preflight; only the real add_member can
    // discover that its init key cannot carry an HPKE encryption. That must
    // be the contained refusal, not a thrown fault that ends the host session.
    expect(await admission.letIn(first.knock)).toBe('rejected');
    expect(decisions).toEqual(['incompatible-client']);
    expect(host.epoch(room)).toBe(beforeEpoch);
    expect(host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)))).toEqual(beforeMembers);
    expect(await admission.letIn(second.knock)).toBe('admitted');
    expect(decisions).toEqual(['incompatible-client']);
    next.join_from_welcome(nextWelcome!);
    expect(host.export_media_key(room)).toEqual(member.export_media_key(room));
    expect(host.export_media_key(room)).toEqual(next.export_media_key(room));
  } finally {
    host.free(); member.free(); attacker.free(); next.free();
  }
});

it('real MLS: a stale tab\'s classical-suite package is refused as incompatible-client and the room survives (PQ-01 test 3)', async () => {
  const roomId = 'room-host-pq-01-classical';
  const room = bytes(roomId);
  const host = new LatchClient(bytes(HOST_ID));
  const member = new LatchClient(bytes('member'));
  const attacker = new LatchClient(bytes('attacker'));
  const next = new LatchClient(bytes('next'));
  try {
    host.create_group(room);
    member.join_from_welcome(host.add_member(room, member.key_package(), bytes('member')).welcome);
    const secret = generateRoomSecret();
    const keys = await deriveAdmissionKeys(secret, roomId);
    const staleKp = copy(attacker.classical_key_package_for_test());
    const first = await knockFixture(roomId, 'attacker', keys, staleKp);
    const nextKp = copy(next.key_package());
    const second = await knockFixture(roomId, 'next', keys, nextKp);
    let nextWelcome: Bytes | null = null;
    const beforeEpoch = host.epoch(room);
    const beforeMembers = host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)));
    const decisions: string[] = [];
    const admission = createHostAdmission({
      keys,
      roomId,
      fetchKeyPackage: async id => id === 'attacker' ? staleKp : nextKp,
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (id, kp) => {
        try {
          const added = host.add_member(room, kp, bytes(id));
          member.process_message(room, added.commit);
          member.accept_staged_commit(room);
          nextWelcome = copy(added.welcome);
          return nextWelcome;
        } catch (error) {
          throw classifyGuestKeyPackageError(error) ?? error;
        }
      },
      sendWelcome: () => {},
      sendDecision: (_clientId, _knockId, decision) => {
        decisions.push(decision);
      },
    });

    // A tab still running the pre-PQ-01 WASM publishes a valid package on the
    // classical suite. It passes the identity preflight; the hybrid group must
    // refuse it as the guest's, not as a fault that ends the host session.
    expect(await admission.letIn(first.knock)).toBe('rejected');
    expect(decisions).toEqual(['incompatible-client']);
    expect(host.epoch(room)).toBe(beforeEpoch);
    expect(host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)))).toEqual(beforeMembers);
    expect(await admission.letIn(second.knock)).toBe('admitted');
    expect(decisions).toEqual(['incompatible-client']);
    next.join_from_welcome(nextWelcome!);
    expect(host.export_media_key(room)).toEqual(member.export_media_key(room));
    expect(host.export_media_key(room)).toEqual(next.export_media_key(room));
  } finally {
    host.free(); member.free(); attacker.free(); next.free();
  }
});

it('real MLS: a zero leaf encryption key package is refused as incompatible-client and the room survives (R3-H1 b)', async () => {
  const roomId = 'room-host-r3-h1-leaf-key';
  const room = bytes(roomId);
  const host = new LatchClient(bytes(HOST_ID));
  const member = new LatchClient(bytes('member'));
  const attacker = new LatchClient(bytes('attacker'));
  const next = new LatchClient(bytes('next'));
  try {
    host.create_group(room);
    member.join_from_welcome(host.add_member(room, member.key_package(), bytes('member')).welcome);
    const secret = generateRoomSecret();
    const keys = await deriveAdmissionKeys(secret, roomId);
    const poisonedKp = copy(attacker.zero_leaf_encryption_key_package_for_test());
    const first = await knockFixture(roomId, 'attacker', keys, poisonedKp);
    const nextKp = copy(next.key_package());
    const second = await knockFixture(roomId, 'next', keys, nextKp);
    let nextWelcome: Bytes | null = null;
    const beforeEpoch = host.epoch(room);
    const beforeMembers = host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)));
    const decisions: string[] = [];
    const admission = createHostAdmission({
      keys,
      roomId,
      fetchKeyPackage: async id => id === 'attacker' ? poisonedKp : nextKp,
      verifyKeyPackageIdentity: (kp, id) => host.verify_key_package_identity(kp, bytes(id)),
      groupClientIds: () => host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity))),
      groupEpoch: () => host.epoch(room),
      serverReportsDeparted: () => false,
      removeMember: async () => {},
      addMember: async (id, kp) => {
        try {
          const added = host.add_member(room, kp, bytes(id));
          member.process_message(room, added.commit);
          member.accept_staged_commit(room);
          nextWelcome = copy(added.welcome);
          return nextWelcome;
        } catch (error) {
          throw classifyGuestKeyPackageError(error) ?? error;
        }
      },
      sendWelcome: () => {},
      sendDecision: (_clientId, _knockId, decision) => {
        decisions.push(decision);
      },
    });

    // The adding commit never encrypts to the new member's leaf key, so
    // without the R3-H1 refusal this Add succeeds and the poisoned leaf only
    // kills the host's *next* commit. The refusal must come first.
    expect(await admission.letIn(first.knock)).toBe('rejected');
    expect(decisions).toEqual(['incompatible-client']);
    expect(host.epoch(room)).toBe(beforeEpoch);
    expect(host.members(room).map((m: { identity: Uint8Array }) => decoded(copy(m.identity)))).toEqual(beforeMembers);
    expect(await admission.letIn(second.knock)).toBe('admitted');
    expect(decisions).toEqual(['incompatible-client']);
    next.join_from_welcome(nextWelcome!);
    expect(host.export_media_key(room)).toEqual(member.export_media_key(room));
    expect(host.export_media_key(room)).toEqual(next.export_media_key(room));
  } finally {
    host.free(); member.free(); attacker.free(); next.free();
  }
});
