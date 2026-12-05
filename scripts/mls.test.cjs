const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LatchClient } = require('../client/pkg-node/latch_mls.js');
const bytes = s => new TextEncoder().encode(s);
const room = bytes('test-room');
const bytesEqual = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);

test('three members agree on exporter keys through joins and removal', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  try {
    alice.create_group(room);
    const first = alice.add_member(room, bob.key_package(), bytes('bob'));
    assert.deepEqual(bob.join_from_welcome(first.welcome), room);
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));
    const before = alice.export_media_key(room);
    const second = alice.add_member(room, carol.key_package(), bytes('carol'));
    assert.equal(bob.epoch(room), 1n);
    const joined = bob.process_message(room, second.commit);
    assert.equal(joined.kind, 'commit');
    assert.equal(joined.removed, false, 'an add commit removes nobody');
    assert.equal(bob.epoch(room), 1n, 'process_message stages a remote commit but does not merge it (5.7)');
    assert.equal(bob.accept_staged_commit(room), 2n, 'accept_staged_commit merges and returns the new epoch');
    carol.join_from_welcome(second.welcome);
    assert.equal(alice.epoch(room), 2n);
    assert.notDeepEqual(alice.export_media_key(room), before);
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));
    assert.deepEqual(alice.export_media_key(room), carol.export_media_key(room));
    const member = alice.members(room).find(m => new TextDecoder().decode(m.identity) === 'bob');
    assert.ok(member, 'member identities are exposed as raw bytes');
    const removal = alice.remove_member(room, member.index);
    assert.equal(bob.process_message(room, removal).self_removed, true);
    assert.equal(carol.process_message(room, removal).removed, true, 'removal commits are flagged for key wipe');
    bob.accept_staged_commit(room);
    carol.accept_staged_commit(room);
    assert.deepEqual(alice.export_media_key(room), carol.export_media_key(room));
    assert.throws(() => bob.export_media_key(room));
  } finally { alice.free(); bob.free(); carol.free(); }
});

// Visible encryption v1: the room's comparison code comes from the epoch authenticator.
// Members of one group agree on it; it is new at every epoch; a second group the server
// could stand up under the same room id (a split room) has a different one.
test('members agree on the epoch authenticator; it changes each epoch and differs in a split room', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  const mallory = new LatchClient(bytes('alice'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const first = alice.epoch_authenticator(room);
    assert.ok(first.length >= 20, `the code needs 20 bytes, got ${first.length}`);
    assert.deepEqual(bob.epoch_authenticator(room), first, 'two members of one group agree');
    const added = alice.add_member(room, carol.key_package(), bytes('carol'));
    bob.process_message(room, added.commit);
    assert.deepEqual(bob.epoch_authenticator(room), first, 'a staged commit does not change it before the merge');
    bob.accept_staged_commit(room);
    carol.join_from_welcome(added.welcome);
    const second = alice.epoch_authenticator(room);
    assert.ok(!bytesEqual(second, first), 'a new epoch has a new authenticator');
    assert.deepEqual(bob.epoch_authenticator(room), second);
    assert.deepEqual(carol.epoch_authenticator(room), second);
    // A split: a look-alike group under the same room id, at the same epoch, with Carol in it.
    const bob2 = new LatchClient(bytes('bob'));
    const carol2 = new LatchClient(bytes('carol'));
    try {
      mallory.create_group(room);
      mallory.add_member(room, bob2.key_package(), bytes('bob'));
      carol2.join_from_welcome(mallory.add_member(room, carol2.key_package(), bytes('carol')).welcome);
      assert.equal(carol2.epoch(room), alice.epoch(room), 'the split room is at the same epoch');
      assert.ok(!bytesEqual(carol2.epoch_authenticator(room), second), 'the split room shows a different code');
    } finally { bob2.free(); carol2.free(); }
    assert.throws(() => alice.epoch_authenticator(bytes('no-such-room')));
  } finally { alice.free(); bob.free(); carol.free(); mallory.free(); }
});

test('tampered MLS commits are rejected without advancing the epoch', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const { commit } = alice.add_member(room, carol.key_package(), bytes('carol'));
    commit[commit.length - 1] ^= 1;
    assert.throws(() => bob.process_message(room, commit));
    assert.equal(bob.epoch(room), 1n);
    // Private-message ratchets may consume a key even on authentication failure.
    // The browser ends the session on any MLS processing error, rather than retrying.
  } finally { alice.free(); bob.free(); carol.free(); }
});

test('a relayed proposal is discarded, never stored, and cannot be swept by a later commit (5.10, R7)', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  try {
    alice.create_group(room);
    const { welcome } = alice.add_member(room, bob.key_package(), bytes('bob'));
    bob.join_from_welcome(welcome);
    // Bob's own departure path (leave_group) emits a Remove proposal by
    // value — the same wire shape a malicious relay would use to smuggle a
    // proposal into Alice's queue. This exercises the exact ProposalMessage
    // arm 5.10 changed, using only production exports.
    const proposal = bob.leave_group(room);
    const seen = alice.process_message(room, proposal);
    assert.equal(seen.kind, 'proposal');
    assert.equal(seen.proposal_kind, 'remove');
    assert.equal(seen.sender.kind, 'member');
    // Alice now commits something unrelated to the relayed proposal. Before
    // 5.10, `commit_pending` would sweep the stored Remove and evict Bob as
    // a side effect of a commit that never named him. After 5.10 the store
    // was never populated, so this commit's contents are empty and Bob is
    // still a member.
    alice.commit_pending(room);
    const stillMember = alice.members(room).some(m => new TextDecoder().decode(m.identity) === 'bob');
    assert.ok(stillMember, 'a relayed proposal must never be swept into an unrelated commit');
  } finally { alice.free(); bob.free(); }
});

test('a rejected staged commit never merges and the epoch does not move (5.7, 3.6)', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const { commit, welcome } = alice.add_member(room, carol.key_package(), bytes('carol'));
    assert.equal(bob.epoch(room), 1n);
    const staged = bob.process_message(room, commit);
    assert.equal(staged.kind, 'commit');
    assert.equal(bob.epoch(room), 1n, 'staging never advances the epoch on its own');
    bob.reject_staged_commit(room);
    assert.equal(bob.epoch(room), 1n, 'a rejected commit leaves the epoch exactly where it was');
    assert.throws(() => bob.accept_staged_commit(room), 'a rejected staged commit cannot later be accepted');
    carol.join_from_welcome(welcome);
  } finally { alice.free(); bob.free(); carol.free(); }
});

// Spec 3.6 (R1), "Before implementation" item 3: the host-only Add rule must be proved
// against a real non-host Add, not only against a non-host Remove. This asserts the facts
// the client's `commitVerdict` decides on, and the spec's central claim about the outcome:
// honest refusers stay at the honest epoch, stay in sync with each other, and the room
// keeps working afterwards.
test('a non-host Add is refusable and refusing keeps honest members in sync (3.6, R1)', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  const dave = new LatchClient(bytes('dave'));
  const plant = new LatchClient(bytes('plant'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const second = alice.add_member(room, carol.key_package(), bytes('carol'));
    bob.process_message(room, second.commit);
    bob.accept_staged_commit(room);
    carol.join_from_welcome(second.welcome);
    const host = alice.group_extensions(room).latchHost.signatureKey;
    assert.deepEqual(bob.group_extensions(room).latchHost.signatureKey, host,
      'a joiner learns latch_host from the Welcome, not from the server');

    // Carol is a member but not the host. She crowns a plant.
    const rogue = carol.add_member(room, plant.key_package(), bytes('plant'));
    const epochBefore = alice.epoch(room);
    for (const receiver of [alice, bob]) {
      const staged = receiver.process_message(room, rogue.commit);
      assert.equal(staged.kind, 'commit');
      assert.equal(staged.proposals.add.length, 1, 'the commit carries an Add the rule must see');
      assert.equal(staged.sender.kind, 'member');
      assert.notDeepEqual(staged.sender.signatureKey, host,
        'the sender resolves to a leaf whose key is not latch_host — this is what the rule rejects on');
      assert.deepEqual(receiver.group_extensions(room).latchHost.signatureKey, host,
        'latch_host is read pre-merge, so a commit cannot authorize itself');
      receiver.reject_staged_commit(room);
      assert.equal(receiver.epoch(room), epochBefore, 'a refuser stays at the honest epoch');
    }
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room),
      'refusers stay in sync with each other, so refusing strands nobody');
    const plantIn = alice.members(room).some(m => new TextDecoder().decode(m.identity) === 'plant');
    assert.ok(!plantIn, 'the plant never becomes a member of the honest group');

    // The room still works: the host's own Add is accepted and everyone moves together.
    const legit = alice.add_member(room, dave.key_package(), bytes('dave'));
    const staged = bob.process_message(room, legit.commit);
    assert.deepEqual(staged.sender.signatureKey, host, 'the host signed this one');
    bob.accept_staged_commit(room);
    dave.join_from_welcome(legit.welcome);
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));
    assert.deepEqual(alice.export_media_key(room), dave.export_media_key(room));
  } finally { alice.free(); bob.free(); carol.free(); dave.free(); plant.free(); }
});

// Spec 3.6, removal authority and the frozen room, against real OpenMLS. This asserts the
// facts `commitVerdict` decides on — the resolved sender, the removed leaf indices, the
// GroupContextExtensions count, and whether the host's leaf is still in the pre-merge tree
// — and the outcome the spec claims: refusers stay in sync, and a room whose host has gone
// can still converge on removals instead of being stranded at the departed host's epoch.
test('removal authority survives the host leaving, and a frozen room still converges (3.6)', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  const dave = new LatchClient(bytes('dave'));
  const id = m => new TextDecoder().decode(m.identity);
  const leafOf = (client, name) => client.members(room).find(m => id(m) === name).index;
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    for (const [joiner, name, seated] of [[carol, 'carol', [bob]], [dave, 'dave', [bob, carol]]]) {
      const added = alice.add_member(room, joiner.key_package(), bytes(name));
      for (const receiver of seated) {
        receiver.process_message(room, added.commit);
        receiver.accept_staged_commit(room);
      }
      joiner.join_from_welcome(added.welcome);
    }
    const host = alice.group_extensions(room).latchHost.signatureKey;
    assert.equal(alice.epoch(room), 3n);

    // Carol is a member but not the host, and the host is present. Her removal of Dave is
    // the case the host-present rule refuses.
    const rogue = carol.remove_member(room, leafOf(carol, 'dave'));
    for (const receiver of [alice, bob, dave]) {
      const staged = receiver.process_message(room, rogue);
      assert.notDeepEqual(staged.sender.signatureKey, host, 'the committer is not the host');
      assert.equal(staged.proposals.remove.length, 1, 'the commit carries the Remove the rule sees');
      const hostLeaf = receiver.members(room).find(m => bytesEqual(m.signatureKey, host));
      assert.ok(hostLeaf, 'the host is still in the pre-merge tree, so host authority still applies');
      assert.ok(!staged.proposals.remove.includes(hostLeaf.index), 'and this commit is not evicting it');
      receiver.reject_staged_commit(room);
      assert.equal(receiver.epoch(room), 3n, 'a refuser stays at the honest epoch');
    }
    assert.deepEqual(alice.export_media_key(room), dave.export_media_key(room),
      'refusers stay in sync with each other');

    // The host departs. Bob evicts her leaf: the freeze transition. The host is still in
    // the pre-merge tree here — that is exactly why refusing would strand the room.
    const eviction = bob.remove_member(room, leafOf(bob, 'alice'));
    const staged = dave.process_message(room, eviction);
    const hostLeaf = dave.members(room).find(m => bytesEqual(m.signatureKey, host));
    assert.ok(staged.proposals.remove.includes(hostLeaf.index), 'this commit removes the host itself');
    assert.equal(staged.proposals.add.length, 0);
    assert.equal(staged.proposals.groupContextExtensionsCount, 0, 'removal-only');
    dave.accept_staged_commit(room);
    assert.deepEqual(bob.export_media_key(room), dave.export_media_key(room),
      'the room converged on the departed host being gone');
    assert.deepEqual(dave.group_extensions(room).latchHost.signatureKey, host,
      'latch_host still names the departed host');
    assert.ok(!dave.members(room).some(m => bytesEqual(m.signatureKey, host)),
      'and no member can ever match it again — the room is frozen');

    // Frozen room: a removal-only commit from any remaining member still converges.
    const frozenRemoval = bob.remove_member(room, leafOf(bob, 'carol'));
    const inFrozen = dave.process_message(room, frozenRemoval);
    assert.equal(inFrozen.proposals.remove.length, 1);
    assert.equal(inFrozen.proposals.add.length, 0);
    dave.accept_staged_commit(room);
    assert.deepEqual(bob.export_media_key(room), dave.export_media_key(room));

    // But authority over `latch_host` itself is never frozen open: a non-host
    // GroupContextExtensions commit is visible as a count, which is what the rule reads.
    const self = dave.members(room).find(m => m.index === dave.self_leaf_index(room));
    const takeover = dave.set_host(room, self.signatureKey, bytes('dave'));
    const seen = bob.process_message(room, takeover);
    assert.equal(seen.proposals.groupContextExtensionsCount, 1,
      'the commit is visible as a GroupContextExtensions change whatever it carries');
    assert.notDeepEqual(seen.sender.signatureKey, host);
    const epochBefore = bob.epoch(room);
    bob.reject_staged_commit(room);
    assert.equal(bob.epoch(room), epochBefore, 'refusing a takeover leaves group state untouched');
  } finally { alice.free(); bob.free(); carol.free(); dave.free(); }
});

// Spec 3.7, host handoff, against real OpenMLS. This asserts the facts `commitVerdict`
// decides on — the decoded proposed `latch_host`, its count, and the pre-merge sender —
// and the spec's central claim: after an accepted handoff the authority root has actually
// moved, so the new host's Adds and removals are acceptable, and a post-handoff Welcome
// names the new host.
test('a host handoff moves latch_host, and authority moves with it (3.7)', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  const dave = new LatchClient(bytes('dave'));
  const id = m => new TextDecoder().decode(m.identity);
  const leafOf = (client, name) => client.members(room).find(m => id(m) === name).index;
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const second = alice.add_member(room, carol.key_package(), bytes('carol'));
    bob.process_message(room, second.commit);
    bob.accept_staged_commit(room);
    carol.join_from_welcome(second.welcome);
    const host = alice.group_extensions(room).latchHost.signatureKey;
    const bobKey = bob.members(room).find(m => id(m) === 'bob').signatureKey;

    // The host hands the room to Bob: one GroupContextExtensions proposal whose
    // decoded value names a current member. This is also the proof that the receiver
    // can see the *proposed* host, not just the count (5.6).
    const handoff = alice.set_host(room, bobKey, bytes('bob'));
    for (const receiver of [bob, carol]) {
      const staged = receiver.process_message(room, handoff);
      assert.equal(staged.kind, 'commit');
      assert.deepEqual(staged.sender.signatureKey, host, 'the handoff is signed by the current host');
      assert.equal(staged.proposals.groupContextExtensionsCount, 1);
      assert.deepEqual(staged.proposals.groupContextExtensions.signatureKey, bobKey,
        'the receiver sees the proposed latch_host, decoded, before deciding');
      assert.deepEqual(receiver.group_extensions(room).latchHost.signatureKey, host,
        'latch_host is still the old host pre-merge, so a commit cannot authorize itself');
      receiver.accept_staged_commit(room);
      assert.deepEqual(receiver.group_extensions(room).latchHost.signatureKey, bobKey,
        'after the merge, latch_host names the new host');
    }
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));
    assert.deepEqual(bob.export_media_key(room), carol.export_media_key(room),
      'the room converges on the handoff epoch');

    // The new host's Add is acceptable: Bob adds Dave, and Dave learns the host from
    // the Welcome, never from the server.
    const added = bob.add_member(room, dave.key_package(), bytes('dave'));
    for (const receiver of [alice, carol]) {
      receiver.process_message(room, added.commit);
      receiver.accept_staged_commit(room);
    }
    dave.join_from_welcome(added.welcome);
    assert.deepEqual(dave.group_extensions(room).latchHost.signatureKey, bobKey,
      'a joiner after the handoff learns the new host from the Welcome');
    assert.deepEqual(bob.export_media_key(room), dave.export_media_key(room));

    // The new host's removal is acceptable too: Bob removes Carol and the room
    // converges without her.
    const removal = bob.remove_member(room, leafOf(bob, 'carol'));
    for (const receiver of [alice, carol, dave]) {
      const staged = receiver.process_message(room, removal);
      assert.deepEqual(staged.sender.signatureKey, bobKey, 'the removal is signed by the new host');
      receiver.accept_staged_commit(room);
    }
    assert.deepEqual(alice.export_media_key(room), dave.export_media_key(room));
    assert.throws(() => carol.export_media_key(room), 'the removed member is out');
  } finally { alice.free(); bob.free(); carol.free(); dave.free(); }
});

// Spec 3.7: after the handoff the former host is just a member, so its Add, its removal
// and its attempt to take the room back are all refusable non-host commits at the new
// epoch. Three rooms, because each hostile commit merges on its author's side: it forks
// that room's Alice, which the honest members simply refuse to follow.
test('a former host has no authority after the handoff (3.7)', () => {
  const id = m => new TextDecoder().decode(m.identity);
  // Builds a three-member room, hands it from Alice to Bob, and returns the parties
  // plus the facts the assertions below read. Alice is the former host throughout.
  const handover = roomId => {
    const alice = new LatchClient(bytes('alice'));
    const bob = new LatchClient(bytes('bob'));
    const carol = new LatchClient(bytes('carol'));
    alice.create_group(roomId);
    bob.join_from_welcome(alice.add_member(roomId, bob.key_package(), bytes('bob')).welcome);
    const second = alice.add_member(roomId, carol.key_package(), bytes('carol'));
    bob.process_message(roomId, second.commit);
    bob.accept_staged_commit(roomId);
    carol.join_from_welcome(second.welcome);
    const aliceKey = alice.group_extensions(roomId).latchHost.signatureKey;
    const bobKey = bob.members(roomId).find(m => id(m) === 'bob').signatureKey;
    const handoff = alice.set_host(roomId, bobKey, bytes('bob'));
    for (const receiver of [bob, carol]) {
      receiver.process_message(roomId, handoff);
      receiver.accept_staged_commit(roomId);
    }
    return { alice, bob, carol, aliceKey, bobKey };
  };
  const leafOf = (client, roomId, name) => client.members(roomId).find(m => id(m) === name).index;

  // A former host's Add is refused.
  {
    const { alice, bob, carol, bobKey } = handover(bytes('room-37-add'));
    const plant = new LatchClient(bytes('plant'));
    const roomA = bytes('room-37-add');
    try {
      const rogue = alice.add_member(roomA, plant.key_package(), bytes('plant'));
      const epochBefore = bob.epoch(roomA);
      for (const receiver of [bob, carol]) {
        const staged = receiver.process_message(roomA, rogue.commit);
        assert.equal(staged.proposals.add.length, 1, 'the commit carries the Add the rule must see');
        assert.notDeepEqual(staged.sender.signatureKey, bobKey,
          'the former host no longer matches latch_host, which is what the rule rejects on');
        receiver.reject_staged_commit(roomA);
        assert.equal(receiver.epoch(roomA), epochBefore, 'a refuser stays at the honest epoch');
      }
      assert.deepEqual(bob.export_media_key(roomA), carol.export_media_key(roomA),
        'refusers stay in sync, so refusing the former host strands nobody');
      assert.ok(!bob.members(roomA).some(m => id(m) === 'plant'),
        'the plant never becomes a member of the honest group');
    } finally { alice.free(); bob.free(); carol.free(); plant.free(); }
  }

  // A former host's removal is refused.
  {
    const { alice, bob, carol, bobKey } = handover(bytes('room-37-remove'));
    const roomB = bytes('room-37-remove');
    try {
      const rogue = alice.remove_member(roomB, leafOf(alice, roomB, 'carol'));
      const epochBefore = bob.epoch(roomB);
      for (const receiver of [bob, carol]) {
        const staged = receiver.process_message(roomB, rogue);
        assert.ok(staged.proposals.remove.includes(leafOf(bob, roomB, 'carol')),
          'the commit carries the Remove the rule must see');
        const hostLeaf = receiver.members(roomB).find(m => bytesEqual(m.signatureKey, bobKey));
        assert.ok(hostLeaf && !staged.proposals.remove.includes(hostLeaf.index),
          'the host is still present and not the target, so host authority still applies');
        receiver.reject_staged_commit(roomB);
        assert.equal(receiver.epoch(roomB), epochBefore);
      }
      assert.deepEqual(bob.export_media_key(roomB), carol.export_media_key(roomB));
    } finally { alice.free(); bob.free(); carol.free(); }
  }

  // A former host's attempt to take the room back is refused.
  {
    const { alice, bob, carol, aliceKey, bobKey } = handover(bytes('room-37-gce'));
    const roomC = bytes('room-37-gce');
    try {
      const stale = alice.set_host(roomC, aliceKey, bytes('alice'));
      const epochBefore = bob.epoch(roomC);
      for (const receiver of [bob, carol]) {
        const staged = receiver.process_message(roomC, stale);
        assert.equal(staged.proposals.groupContextExtensionsCount, 1,
          'a stale handoff is still visible as a GroupContextExtensions change');
        assert.notDeepEqual(staged.sender.signatureKey, bobKey,
          'the sender no longer matches latch_host, which is what the rule rejects on');
        receiver.reject_staged_commit(roomC);
        assert.equal(receiver.epoch(roomC), epochBefore,
          'refusing a stale handoff leaves the room on the new host');
      }
      assert.deepEqual(bob.export_media_key(roomC), carol.export_media_key(roomC));
    } finally { alice.free(); bob.free(); carol.free(); }
  }
});

// The link between the WASM's serialised result and the counts `commitVerdict`
// (client/app.js) reads. The policy refuses an outsider's external commit only on
// `proposals.other > 0`, and a PSK riding on a non-host removal only on `proposals.psk > 0`.
// A key missing from the result reads as `undefined`, `undefined > 0` is false, and such a
// commit would be accepted. A native test counts `other` (1 for an outsider's external commit)
// in `resolve_proposals` but never serialises; no test, native or JS, builds a commit carrying
// a PSK, so `psk` is checked at 0 only. The policy tests in client/app.test.cjs hand-write the
// result, so only a real `process_message` result shows the keys reach JS. An honest commit
// carries no PSK and nothing counted in `other`, so both must be present and 0; a real external
// commit, below, must carry `other` at 1 and `psk` at 0.
const POLICY_KEYS = ['add', 'update', 'remove', 'selfRemove', 'groupContextExtensions',
  'groupContextExtensionsCount', 'psk', 'other'];
function assertPolicyCounts(staged, expected) {
  assert.equal(staged.kind, 'commit');
  const p = staged.proposals;
  assert.ok(p !== null && typeof p === 'object', 'a staged commit carries a proposals object');
  assert.deepEqual(POLICY_KEYS.filter(k => !Object.hasOwn(p, k)), [],
    'every key commitVerdict reads is present in the real result');
  assert.deepEqual(['add', 'update', 'remove', 'selfRemove'].filter(k => !Array.isArray(p[k])), [],
    'the proposal lists are arrays');
  assert.deepEqual({
    add: p.add.length, update: p.update.length, remove: p.remove.length,
    selfRemove: p.selfRemove.length, groupContextExtensionsCount: p.groupContextExtensionsCount,
    psk: p.psk, other: p.other,
  }, expected, 'the counts an honest commit carries, other and psk at 0');
  assert.equal(p.groupContextExtensions ?? null, null, 'an honest commit decodes no handoff');
}

test('an honest Add commit reports every count commitVerdict reads, other and psk at 0', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const { commit } = alice.add_member(room, carol.key_package(), bytes('carol'));
    assertPolicyCounts(bob.process_message(room, commit), {
      add: 1, update: 0, remove: 0, selfRemove: 0, groupContextExtensionsCount: 0, psk: 0, other: 0,
    });
    bob.reject_staged_commit(room);
  } finally { alice.free(); bob.free(); carol.free(); }
});

// The removal path is where `commitVerdict` reads `psk` (only once removals > 0).
test('an honest removal-only commit reports every count commitVerdict reads, other and psk at 0', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const second = alice.add_member(room, carol.key_package(), bytes('carol'));
    bob.process_message(room, second.commit);
    bob.accept_staged_commit(room);
    carol.join_from_welcome(second.welcome);
    const carolLeaf = alice.members(room).find(m => new TextDecoder().decode(m.identity) === 'carol').index;
    assertPolicyCounts(bob.process_message(room, alice.remove_member(room, carolLeaf)), {
      add: 0, update: 0, remove: 1, selfRemove: 0, groupContextExtensionsCount: 0, psk: 0, other: 0,
    });
    bob.reject_staged_commit(room);
  } finally { alice.free(); bob.free(); carol.free(); }
});

// An outsider holding a member's GroupInfo joins by external commit. Its ExternalInit is the
// only thing `commitVerdict` can refuse it on, and only through `proposals.other`: this is the
// real OpenMLS commit, through the real `process_message`, so a serialisation change that drops,
// renames, zeroes or swaps `other` with `psk` fails here on the counts.
test('an outsider\'s real external commit stages with other at 1 and psk at 0', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const eve = new LatchClient(bytes('eve'));
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const commit = eve.external_commit_for_test(bob.export_group_info_for_test(room));
    const staged = alice.process_message(room, commit);
    assert.equal(staged.kind, 'commit');
    assert.equal(staged.sender.kind, 'newMemberCommit', 'the outsider has no leaf in the pre-merge tree');
    const p = staged.proposals;
    assert.ok(p !== null && typeof p === 'object', 'a staged commit carries a proposals object');
    assert.deepEqual(POLICY_KEYS.filter(k => !Object.hasOwn(p, k)), [],
      'every key commitVerdict reads is present in the real result');
    assert.equal(p.other, 1, 'the ExternalInit is counted in other');
    assert.equal(p.psk, 0, 'and nothing is counted as a PSK');
    assert.deepEqual({
      add: p.add.length, update: p.update.length, remove: p.remove.length,
      selfRemove: p.selfRemove.length, groupContextExtensionsCount: p.groupContextExtensionsCount,
    }, { add: 0, update: 0, remove: 0, selfRemove: 0, groupContextExtensionsCount: 0 },
    'the outsider is not an Add, so only other can see it');
    assert.equal(alice.epoch(room), 1n, 'staged, not merged');
    alice.reject_staged_commit(room);
    assert.deepEqual(alice.members(room).map(m => new TextDecoder().decode(m.identity)), ['alice', 'bob'],
      'refused, the outsider never joins the roster');
  } finally { alice.free(); bob.free(); eve.free(); }
});

test('malformed Welcome and unknown groups are rejected', () => {
  const client = new LatchClient(bytes('test'));
  try {
    assert.throws(() => client.join_from_welcome(new Uint8Array([0, 1, 2])));
    assert.throws(() => client.export_media_key(room));
  } finally { client.free(); }
});

// Fork tolerance, the MLS-layer facts the client's sender-scoped tolerance relies on.
// Once honest members refuse a commit, its author has self-merged onto an epoch nobody
// else holds. Everything the fork sends afterwards throws inside process_message:
// WrongEpoch while the epoch numbers differ, an AEAD failure once they coincide
// (commits are PrivateMessages encrypted under the epoch's secrets, and the fork's
// secrets diverged). Neither failure touches group state, and the honest group keeps
// converging — so the client can drop that traffic without tearing the session down.
test('traffic from a forked member fails harmlessly and the honest room keeps working', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  const dave = new LatchClient(bytes('dave'));
  const erin = new LatchClient(bytes('erin'));
  const plant = new LatchClient(bytes('plant'));
  const plant2 = new LatchClient(bytes('plant2'));
  const id = m => new TextDecoder().decode(m.identity);
  const leafOf = (client, name) => client.members(room).find(m => id(m) === name).index;
  try {
    alice.create_group(room);
    bob.join_from_welcome(alice.add_member(room, bob.key_package(), bytes('bob')).welcome);
    const second = alice.add_member(room, carol.key_package(), bytes('carol'));
    bob.process_message(room, second.commit);
    bob.accept_staged_commit(room);
    carol.join_from_welcome(second.welcome);

    // Carol forks: her rogue commit merges on her side, honest members refuse it.
    const rogue1 = carol.add_member(room, plant.key_package(), bytes('plant'));
    bob.process_message(room, rogue1.commit);
    bob.reject_staged_commit(room);
    assert.equal(bob.epoch(room), 2n);
    assert.equal(carol.epoch(room), 3n, 'the refusal forks the author onto an epoch nobody else holds');

    // While the epoch numbers differ, the fork's traffic fails the epoch check.
    const rogue2 = carol.remove_member(room, leafOf(carol, 'bob'));
    assert.throws(() => bob.process_message(room, rogue2), /epoch differs/);
    assert.equal(bob.epoch(room), 2n, 'a failed message never touches group state');
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));

    // The honest group advances to the same epoch NUMBER the fork is on — the
    // fork's traffic now fails decryption, because its secrets diverged.
    const legit1 = alice.add_member(room, dave.key_package(), bytes('dave'));
    bob.process_message(room, legit1.commit);
    bob.accept_staged_commit(room);
    dave.join_from_welcome(legit1.welcome);
    const legit2 = alice.add_member(room, erin.key_package(), bytes('erin'));
    for (const receiver of [bob, dave]) {
      receiver.process_message(room, legit2.commit);
      receiver.accept_staged_commit(room);
    }
    erin.join_from_welcome(legit2.welcome);
    assert.equal(bob.epoch(room), 4n);
    assert.equal(carol.epoch(room), 4n, 'same epoch number, different secrets');
    const rogue3 = carol.add_member(room, plant2.key_package(), bytes('plant2'));
    assert.throws(() => bob.process_message(room, rogue3.commit), /AEAD/);
    assert.equal(bob.epoch(room), 4n, 'a failed decrypt never touches group state either');
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room),
      'the failed message did not consume honest ratchet state');

    // And the honest room keeps converging: the next honest commit lands cleanly,
    // and the fork is blind to it just as the honest room is blind to the fork.
    const eviction = alice.remove_member(room, leafOf(alice, 'erin'));
    for (const receiver of [bob, dave]) {
      receiver.process_message(room, eviction);
      receiver.accept_staged_commit(room);
    }
    assert.deepEqual(alice.export_media_key(room), bob.export_media_key(room));
    assert.deepEqual(bob.export_media_key(room), dave.export_media_key(room));
    assert.throws(() => carol.process_message(room, eviction), /epoch differs/,
      'the fork cannot read honest traffic either — the blindness is symmetric');
  } finally {
    alice.free(); bob.free(); carol.free(); dave.free(); erin.free();
    plant.free(); plant2.free();
  }
});

// Slice D, spec 1.7 check 3 (the S1a check, surfaced as a read-only preflight):
// a KeyPackage must name exactly the member the host means to add. This export
// builds nothing — no commit, no Welcome — so the host can run it before
// `add_member` and keep the uniform failure path. A malformed or unverifiable
// package is `false`, not a throw, so the host's checks can't be distinguished.
test('verify_key_package_identity names the member and refuses a substitute', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const mallory = new LatchClient(bytes('mallory'));
  try {
    assert.equal(alice.verify_key_package_identity(bob.key_package(), bytes('bob')), true);
    assert.equal(alice.verify_key_package_identity(mallory.key_package(), bytes('bob')), false,
      'a package naming someone else is not the member being added');
    assert.equal(alice.verify_key_package_identity(bob.key_package(), bytes('mallory')), false);
    assert.equal(alice.verify_key_package_identity(bytes('not a key package'), bytes('bob')), false,
      'a malformed package is a falsey check, never a throw');
  } finally { alice.free(); bob.free(); mallory.free(); }
});

// S1a: the admin must add the participant it means to add. A KeyPackage whose
// credential names someone else (a substituted or server-minted package) is
// refused before any commit or Welcome exists, and the epoch does not move.
test('add_member refuses a KeyPackage whose identity is not the intended member', () => {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const mallory = new LatchClient(bytes('mallory'));
  try {
    alice.create_group(room);
    assert.throws(() => alice.add_member(room, mallory.key_package(), bytes('bob')), /identity/);
    assert.equal(alice.epoch(room), 0n);
    const { welcome } = alice.add_member(room, bob.key_package(), bytes('bob'));
    assert.deepEqual(bob.join_from_welcome(welcome), room);
  } finally {
    alice.free(); bob.free(); mallory.free();
  }
});

// UX-04 slice 1 (plan 2026-10-03-ux04-chat-wiring.md, Task 1).
const utf8 = s => new TextEncoder().encode(s);
const text = b => new TextDecoder().decode(b);
function chatRoom() {
  const alice = new LatchClient(bytes('alice'));
  const bob = new LatchClient(bytes('bob'));
  const carol = new LatchClient(bytes('carol'));
  alice.create_group(room);
  const toBob = alice.add_member(room, bob.key_package(), bytes('bob'));
  bob.join_from_welcome(toBob.welcome);
  const toCarol = alice.add_member(room, carol.key_package(), bytes('carol'));
  bob.process_message(room, toCarol.commit);
  bob.accept_staged_commit(room);
  carol.join_from_welcome(toCarol.welcome);
  return { alice, bob, carol, free() { alice.free(); bob.free(); carol.free(); } };
}

test('chat T1.1: a sealed message opens for another member with its MLS sender, and carries no plaintext', () => {
  const r = chatRoom();
  try {
    const sealed = r.bob.create_app_message(room, utf8('canary-words'));
    assert.ok(!Buffer.from(sealed).includes(Buffer.from('canary')), 'sealed bytes carry no plaintext');
    const opened = r.carol.open_app_message(room, sealed);
    assert.equal(text(opened.data), 'canary-words');
    assert.equal(opened.sender.kind, 'member');
    assert.equal(text(opened.sender.identity), 'bob');
    const bobLeaf = r.carol.members(room).find(m => text(m.identity) === 'bob');
    assert.ok(bytesEqual(opened.sender.signatureKey, bobLeaf.signatureKey));
  } finally { r.free(); }
});

test('chat T1.2: a commit passed to open_app_message is refused before processing, and the real commit path still works', () => {
  const r = chatRoom();
  const dave = new LatchClient(bytes('dave'));
  try {
    const add = r.alice.add_member(room, dave.key_package(), bytes('dave'));
    const before = r.bob.epoch(room);
    assert.throws(() => r.bob.open_app_message(room, add.commit), /not an application message/);
    assert.equal(r.bob.epoch(room), before, 'epoch unmoved');
    assert.throws(() => r.bob.accept_staged_commit(room), 'nothing was staged');
    assert.equal(r.bob.process_message(room, add.commit).kind, 'commit', 'the chat path consumed nothing');
    assert.equal(r.bob.accept_staged_commit(room), before + 1n);
  } finally { r.free(); dave.free(); }
});

test('chat T1.3: a removed member cannot read later messages, and receivers refuse its old-epoch messages', () => {
  const r = chatRoom();
  try {
    const bobLeaf = r.alice.members(room).find(m => text(m.identity) === 'bob');
    const removal = r.alice.remove_member(room, bobLeaf.index);
    assert.equal(r.carol.process_message(room, removal).removed, true);
    r.carol.accept_staged_commit(room);
    assert.equal(r.bob.process_message(room, removal).self_removed, true);
    r.bob.reject_staged_commit(room); // what app.js does before tearing down (app.js:313-317)
    const later = r.alice.create_app_message(room, utf8('after bob left'));
    assert.throws(() => r.bob.open_app_message(room, later));
    const fromBob = r.bob.create_app_message(room, utf8('still here'));
    assert.throws(() => r.carol.open_app_message(room, fromBob), /another epoch/);
    assert.throws(() => r.alice.open_app_message(room, fromBob), /another epoch/);
  } finally { r.free(); }
});

test('chat T1.4: a late joiner cannot read a message sealed before it joined', () => {
  const r = chatRoom();
  const dave = new LatchClient(bytes('dave'));
  try {
    const earlier = r.bob.create_app_message(room, utf8('before dave'));
    const add = r.alice.add_member(room, dave.key_package(), bytes('dave'));
    dave.join_from_welcome(add.welcome);
    assert.throws(() => dave.open_app_message(room, earlier));
  } finally { r.free(); dave.free(); }
});

test('chat T1.5: a message sealed before a commit opens for no one after it, the committer included (D4)', () => {
  const r = chatRoom();
  const dave = new LatchClient(bytes('dave'));
  try {
    const sealed = r.bob.create_app_message(room, utf8('crossing'));
    const add = r.alice.add_member(room, dave.key_package(), bytes('dave')); // alice self-merges (E9)
    r.carol.process_message(room, add.commit);
    r.carol.accept_staged_commit(room);
    assert.throws(() => r.carol.open_app_message(room, sealed), /another epoch/);
    assert.throws(() => r.alice.open_app_message(room, sealed), /another epoch/, 'D4(b): the committer misses it');
  } finally { r.free(); dave.free(); }
});

test('chat T1.6: a replayed message is refused the second time', () => {
  const r = chatRoom();
  try {
    const sealed = r.bob.create_app_message(room, utf8('once'));
    assert.equal(text(r.carol.open_app_message(room, sealed).data), 'once');
    assert.throws(() => r.carol.open_app_message(room, sealed));
  } finally { r.free(); }
});

test('chat T1.7: opening our own message throws and moves nothing', () => {
  const r = chatRoom();
  try {
    const sealed = r.bob.create_app_message(room, utf8('mine'));
    const before = r.bob.epoch(room);
    assert.throws(() => r.bob.open_app_message(room, sealed));
    assert.equal(r.bob.epoch(room), before);
    assert.equal(text(r.carol.open_app_message(room, sealed).data), 'mine', 'others still read it');
  } finally { r.free(); }
});

test('chat T1.8: the largest plaintext an honest client seals fits the server frame cap (D11, U-2)', () => {
  const r = chatRoom();
  try {
    const sealed = r.bob.create_app_message(room, new Uint8Array(4608).fill(0x20));
    const length = Buffer.from(sealed).toString('base64').length;
    console.log(`largest chat frame: ${length} base64 characters`);
    assert.ok(length <= 8192, `${length} > maxChatData 8192 (meet-signal/internal/signal/chat.go)`);
  } finally { r.free(); }
});

// Direct chats (owner ruling 2026-11-23): one two-person MLS group per pair. The
// peer's package and the Welcome travel through the server, so each side binds
// the other to the signature key it holds in the room group.
const pairId = bytes('pair-0001');
function openPair(r, creator, peer, peerName, creatorName, gid = pairId) {
  creator.create_group(gid);
  const welcome = creator.add_pair_member(gid, peer.key_package(), room, bytes(peerName));
  assert.deepEqual(peer.join_pair_from_welcome(welcome, room, bytes(creatorName)), gid);
  return welcome;
}

test('direct T1: a pair group carries messages both ways, and the third member cannot open them', () => {
  const r = chatRoom();
  try {
    openPair(r, r.alice, r.bob, 'bob', 'alice');
    const toBob = r.alice.create_app_message(pairId, utf8('just-for-bob'));
    assert.ok(!Buffer.from(toBob).includes(Buffer.from('just-for')), 'sealed bytes carry no plaintext');
    const opened = r.bob.open_app_message(pairId, toBob);
    assert.equal(text(opened.data), 'just-for-bob');
    assert.equal(text(opened.sender.identity), 'alice');
    assert.equal(text(r.alice.open_app_message(pairId, r.bob.create_app_message(pairId, utf8('back'))).data), 'back');
    assert.equal(r.carol.has_group(pairId), false);
    assert.throws(() => r.carol.open_app_message(room, toBob), 'the room group cannot open a pair message');
    assert.equal(r.alice.epoch(room), r.carol.epoch(room), 'the room group did not move');
  } finally { r.free(); }
});

test('direct T2: a package under the peer\'s name with another signature key is refused before any Welcome', () => {
  const r = chatRoom();
  const fakeBob = new LatchClient(bytes('bob'));
  try {
    r.alice.create_group(pairId);
    assert.throws(() => r.alice.add_pair_member(pairId, fakeBob.key_package(), room, bytes('bob')), /room key/);
    assert.equal(r.alice.members(pairId).length, 1, 'nothing was added');
    assert.throws(() => r.alice.add_pair_member(pairId, r.bob.key_package(), room, bytes('dave')), /not a member/);
    assert.throws(() => r.alice.add_pair_member(pairId, r.alice.key_package(), room, bytes('alice')), /another member/);
    r.alice.add_pair_member(pairId, r.bob.key_package(), room, bytes('bob'));
    assert.throws(() => r.alice.add_pair_member(pairId, r.carol.key_package(), room, bytes('carol')), /once/);
    assert.throws(() => r.alice.add_pair_member(room, r.carol.key_package(), room, bytes('carol')), /not a pair group/);
  } finally { fakeBob.free(); r.free(); }
});

test('direct T3: a Welcome is refused unless it holds exactly this client and the room\'s copy of the peer', () => {
  const r = chatRoom();
  const fakeAlice = new LatchClient(bytes('alice'));
  try {
    // Someone else under alice's name: right identity, wrong key.
    fakeAlice.create_group(pairId);
    const { welcome: forged } = fakeAlice.add_member(pairId, r.bob.key_package(), bytes('bob'));
    assert.throws(() => r.bob.join_pair_from_welcome(forged, room, bytes('alice')), /exactly/);
    assert.equal(r.bob.has_group(pairId), false, 'nothing was kept');
    // A group of three is not a pair.
    const three = bytes('pair-three');
    r.alice.create_group(three);
    r.alice.add_member(three, r.bob.key_package(), bytes('bob'));
    const { welcome: toCarol } = r.alice.add_member(three, r.carol.key_package(), bytes('carol'));
    assert.throws(() => r.carol.join_pair_from_welcome(toCarol, room, bytes('alice')), /exactly/);
    // A Welcome naming a group the client already holds, the room's included, never replaces it.
    const roomEpoch = r.bob.epoch(room);
    const shadow = new LatchClient(bytes('alice'));
    shadow.create_group(room);
    const { welcome: overRoom } = shadow.add_member(room, r.bob.key_package(), bytes('bob'));
    assert.throws(() => r.bob.join_pair_from_welcome(overRoom, room, bytes('alice')), /new group|already exists/);
    assert.equal(r.bob.epoch(room), roomEpoch);
    shadow.free();
    const real = openPair(r, r.alice, r.bob, 'bob', 'alice', bytes('pair-real'));
    assert.throws(() => r.bob.join_pair_from_welcome(real, room, bytes('alice')), /new group|already exists|no matching/i);
    assert.throws(() => r.bob.join_pair_from_welcome(bytes('junk'), room, bytes('alice')));
  } finally { fakeAlice.free(); r.free(); }
});

test('direct T4: a pair keeps working while the room group changes around it', () => {
  const r = chatRoom();
  const dave = new LatchClient(bytes('dave'));
  try {
    openPair(r, r.alice, r.bob, 'bob', 'alice');
    const toDave = r.alice.add_member(room, dave.key_package(), bytes('dave'));
    r.bob.process_message(room, toDave.commit);
    r.bob.accept_staged_commit(room);
    const sealed = r.bob.create_app_message(pairId, utf8('after-the-room-moved'));
    assert.equal(text(r.alice.open_app_message(pairId, sealed).data), 'after-the-room-moved');
    r.bob.delete_group(pairId);
    assert.equal(r.bob.has_group(pairId), false);
    assert.equal(r.bob.has_group(room), true, 'dropping a pair leaves the room group alone');
  } finally { dave.free(); r.free(); }
});

test('direct T5: pair setup frames fit the server\'s direct frame cap', () => {
  const r = chatRoom();
  try {
    const kp = Buffer.from(r.bob.key_package()).toString('base64').length;
    const welcome = Buffer.from(openPair(r, r.alice, r.bob, 'bob', 'alice')).toString('base64').length;
    const msg = Buffer.from(r.alice.create_app_message(pairId, new Uint8Array(4608).fill(0x20))).toString('base64').length;
    console.log(`direct frames: key package ${kp}, Welcome ${welcome}, largest message ${msg} base64 characters`);
    for (const [name, length] of [['key package', kp], ['Welcome', welcome], ['message', msg]]) {
      assert.ok(length <= 12288, `${name} ${length} > maxDirectData 12288 (meet-signal/internal/signal/direct.go)`);
    }
  } finally { r.free(); }
});
