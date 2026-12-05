const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
function app(extra = {}) {
  const elements = new Map();
  const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, {
    textContent: '', disabled: false, addEventListener() {}, replaceChildren() {},
  }); return elements.get(id); }, querySelectorAll: () => [] };
  const ctx = vm.createContext({ document, TextEncoder, TextDecoder, Uint8Array, setTimeout, clearTimeout,
    WebSocket: { OPEN: 1 },
    b64decode: s => new Uint8Array(Buffer.from(s, 'base64')), b64encode: b => Buffer.from(b).toString('base64'), ...extra });
  const source = readFileSync(__dirname + '/app.js', 'utf8').replace(/^import .*\r?\n/, '');
  vm.runInContext(source, ctx);
  return { ctx, run: code => vm.runInContext(code, ctx) };
}
// P-0a M4: stand-ins for the page's media stack. A worker's page-side port records everything the
// page posts to it (`sent`, and the operation names in `ops`). With `ack` it answers each install
// with the keyReady a real worker would send: same requestId, generation and epoch.
function mediaStack({ ack = true } = {}) {
  const workers = []; const ports = []; const ops = []; const retired = []; const allocated = [];
  let nextSerial = 0;
  class FakeWorker {
    constructor(url) { this.url = url; this.posted = []; this.terminated = false; workers.push(this); }
    postMessage(m) { this.posted.push(m); }
    terminate() { this.terminated = true; }
  }
  class FakeMessageChannel {
    constructor() {
      const page = {
        sent: [], onmessage: null,
        postMessage(m) {
          page.sent.push(m); ops.push(m.operation);
          if (ack && m.operation === 'install') {
            Promise.resolve().then(() => page.onmessage?.({ data: { operation: 'keyReady', requestId: m.requestId,
              generation: m.generation, epoch: m.descriptor.epoch } }));
          }
        },
      };
      this.port1 = page; this.port2 = { side: 'worker' }; ports.push(page);
    }
  }
  const mlsMethods = (epochOf = () => 3n) => ({
    allocate_sender_key: () => { const serial = nextSerial++; allocated.push(serial); return { serial, key: new Uint8Array(16) }; },
    sender_key: () => new Uint8Array(16),
    retire_sender_serial: (_groupId, serial) => { retired.push(serial); },
    media_epoch_descriptor: () => ({ epoch: epochOf(), contextHash: new Uint8Array(32), selfLeaf: 0, roster: [0], roots: [] }),
    epoch_authenticator: () => new Uint8Array(32).fill(Number(epochOf()) & 0xff),
  });
  return { Worker: FakeWorker, MessageChannel: FakeMessageChannel, workers, ports, ops, retired, allocated, mlsMethods };
}
// The page's real authority over a stub MLS client, installed the way guestKnock and joinAsHost do.
function useAuthority(a, media) {
  a.ctx.ops = media.ops; a.ctx.Worker = media.Worker; a.ctx.MessageChannel = media.MessageChannel;
  a.run(`state.authority = createMediaAuthority({ mls: state.mls, groupId: () => state.groupId, onFatal: error => failSession(error) });`);
  return a;
}
function answerInstall(media, port = media.ports.at(-1)) {
  const install = port.sent.findLast(m => m.operation === 'install');
  assert.ok(install, 'an install was sent to the worker');
  port.onmessage({ data: { operation: 'keyReady', requestId: install.requestId, generation: install.generation, epoch: install.descriptor.epoch } });
}

// A removal pauses sending first and resumes only after the worker acknowledges the new epoch.
const REMOVAL_OPS = ['setEnabled', 'install', 'setEnabled'];
test('leave terminates crypto, clears session state and stops capture', () => {
  const a=app();
  a.run(`globalThis.stopped=0; globalThis.terminated=0;
    state.authority={close:()=>terminated++};
    state.localStream={getTracks:()=>[{stop:()=>stopped++}]};
    state.inGroup=true; state.pending.set(2,{}); state.preGroup=[{}];`);
  a.ctx.leave();
  assert.equal(a.run('terminated'),1); assert.equal(a.run('stopped'),1);
  assert.equal(a.run('state.inGroup'),false); assert.equal(a.run('state.pending.size'),0);
  assert.equal(a.run('state.preGroup.length'),0);
});

test('leave is safe when the call markup is gone and when it is called twice', () => {
  const a = app();
  a.run(`globalThis.stopped=0;
    state.authority={close:()=>{}};
    state.localStream={getTracks:()=>[{stop:()=>{}}]};
    state.mls={free(){}}; state.ws={close(){}}; state.inGroup=true;`);
  a.ctx.leave();
  assert.equal(a.run('state.mls'), null);
  // The React shell removes the call container before the effect cleanup runs
  // leave() a second time, so every element it touched is gone.
  a.run('document.getElementById = () => null');
  assert.doesNotThrow(() => a.ctx.leave());
  assert.equal(a.run('state.mls'), null);
  assert.equal(a.run('state.ws'), null);
  assert.equal(a.run('state.authority'), null);
});

test('leave says goodbye on the wire before it closes the socket', () => {
  const a = app();
  a.run(`globalThis.WebSocket = { OPEN: 1 };
    globalThis.goodbye = null;
    globalThis.ws = { readyState: 1, send(m) { goodbye = JSON.parse(m); }, close() {} };
    state.ws = ws;
    state.mls = { free() {} }; state.authority = { close() {} };`);
  a.ctx.leave();
  assert.equal(a.run('goodbye.type'), 'leave', 'leave() sends a goodbye before closing');
  assert.equal(a.run('state.ws'), null);
});

function keyedApp(processResult) {
  const media = mediaStack();
  const a = app({ Worker: media.Worker, MessageChannel: media.MessageChannel });
  a.media = media;
  a.run(`globalThis.WebSocket = { OPEN: 1 };
    state.groupId = new Uint8Array([1]); state.clientId = 'alice'; state.inGroup = true;
    state.ws = { readyState: 1, send() {}, close() {} };
    state.mls = {
      epoch: () => 3n,
      process_message: () => (${JSON.stringify(processResult ?? { kind: 'commit' })}),
      members: () => [{ index: 1, identity: new TextEncoder().encode('bob') }],
      remove_member: () => new Uint8Array([9]),
      group_extensions: () => ({ latchHost: { signatureKey: new Uint8Array([1, 2, 3]) } }),
      accept_staged_commit: () => 4n,
      reject_staged_commit: () => {},
    };`);
  Object.assign(a.run('state.mls'), media.mlsMethods(() => 3n));
  return useAuthority(a, media);
}
test('refreshMediaKey without wipe never sends wipeKeys (join keeps old keys)', async () => {
  const a = keyedApp();
  await a.ctx.refreshMediaKey();
  assert.deepEqual([...a.run('ops')], ['install']);
});
// The authority already runs a worker when a removal arrives; the first install is a join.
async function primed(a) { await a.ctx.refreshMediaKey(); a.run('ops.length = 0'); return a; }
test('refreshMediaKey({wipe:true}) pauses sending, installs as a removal, then resumes', async () => {
  const a = await primed(keyedApp());
  await a.ctx.refreshMediaKey({ wipe: true });
  assert.deepEqual([...a.run('ops')], REMOVAL_OPS);
  assert.equal(a.media.ports[0].sent.findLast(m => m.operation === 'install').removal, true, 'the worker wipes every retained key');
});
test('a received commit that removes a member wipes; one that does not, keeps keys', async () => {
  const removal = await primed(keyedApp({ kind: 'commit', removed: true }));
  await removal.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...removal.run('ops')], REMOVAL_OPS);
  const join = keyedApp({ kind: 'commit', removed: false });
  await join.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...join.run('ops')], ['install']);
});
test('removeMember wipes; leave wipes instead of merely pausing', async () => {
  const a = await primed(keyedApp());
  await a.ctx.removeMember('bob');
  assert.deepEqual([...a.run('ops')], REMOVAL_OPS);
  a.run('ops.length = 0'); a.ctx.leave();
  assert.deepEqual([...a.run('ops')], ['wipeKeys']);
});

// Spec 3.6 (R1): a client accepts a commit containing any Add only when the commit's
// sender leaf signature key equals the `latch_host` recorded in the pre-merge group
// context. `mlsCalls` records the accept/reject decision; `ops` records key handling.
const HOST_KEY = 'new Uint8Array([1, 2, 3])';
const NON_HOST = 'new Uint8Array([9, 9, 9])';
const BOB_KEY = 'new Uint8Array([4, 5, 6])';
// The host holds leaf 0; bob and carol are ordinary members. `FROZEN` is the same room
// after the host's leaf is gone — `latch_host` still names it, no member can match it.
const ROSTER = `[
  { index: 0, identity: new TextEncoder().encode('alice'), signatureKey: ${HOST_KEY} },
  { index: 1, identity: new TextEncoder().encode('bob'), signatureKey: new Uint8Array([4, 5, 6]) },
  { index: 2, identity: new TextEncoder().encode('carol'), signatureKey: ${NON_HOST} },
]`;
const FROZEN = `[
  { index: 1, identity: new TextEncoder().encode('bob'), signatureKey: new Uint8Array([4, 5, 6]) },
  { index: 2, identity: new TextEncoder().encode('carol'), signatureKey: ${NON_HOST} },
]`;
function policyApp(resultSrc, hostKeySrc = HOST_KEY, rosterSrc = ROSTER) {
  const media = mediaStack();
  const a = app({ Worker: media.Worker, MessageChannel: media.MessageChannel });
  a.media = media;
  // `stubEpoch` only moves when a commit is actually merged, mirroring 5.7: staging and
  // rejecting leave group state untouched. That makes "the epoch did not advance" an
  // assertion about consequences rather than about which function got called.
  a.run(`globalThis.mlsCalls = []; globalThis.stubEpoch = 3n;
    globalThis.WebSocket = { OPEN: 1 };
    state.groupId = new Uint8Array([1]); state.clientId = 'alice'; state.inGroup = true;
    state.ws = { readyState: 1, send() {}, close() {} };
    state.mls = {
      epoch: () => stubEpoch,
      process_message: () => (${resultSrc}),
      group_extensions: () => ({ latchHost: { signatureKey: ${hostKeySrc} } }),
      members: () => (${rosterSrc}),
      accept_staged_commit: () => { mlsCalls.push('accept'); stubEpoch = 4n; return stubEpoch; },
      reject_staged_commit: () => { mlsCalls.push('reject'); },
      commit_pending: () => { mlsCalls.push('commit_pending'); return { commit: new Uint8Array([9]) }; },
    };`);
  Object.assign(a.run('state.mls'), media.mlsMethods(() => a.run('stubEpoch')));
  return useAuthority(a, media);
}
const addBy = key => `{ kind: 'commit', removed: false, self_removed: false,
  sender: { kind: 'member', leafIndex: 2, signatureKey: ${key} },
  proposals: { add: [{ identity: new TextEncoder().encode('dave'), signatureKey: new Uint8Array([7]) }],
    update: [], remove: [], selfRemove: [], psk: 0, other: 0 } }`;

test('an Add commit signed by the host is accepted and the epoch key refreshed', async () => {
  const a = policyApp(addBy(HOST_KEY));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.equal(a.run('stubEpoch'), 4n, 'accepting is what moves the epoch');
  assert.deepEqual([...a.run('ops')], ['install']);
  assert.equal(a.run('state.unverified'), false);
});

test('an Add commit signed by a non-host member is rejected, not merged', async () => {
  const a = policyApp(addBy('new Uint8Array([9, 9, 9])'));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.deepEqual([...a.run('ops')], []);
  assert.equal(a.run('state.unverified'), true);
});

test('leaving clears the unverified flag so a rejoin does not inherit it', async () => {
  const a = policyApp(addBy('new Uint8Array([9, 9, 9])'));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.equal(a.run('state.unverified'), true);
  a.ctx.leave();
  assert.equal(a.run('state.unverified'), false);
});

test('an Add from a sender with no resolvable leaf is rejected', async () => {
  const a = policyApp(`{ kind: 'commit', removed: false, self_removed: false,
    sender: { kind: 'newMemberCommit', leafIndex: null, signatureKey: null },
    proposals: { add: [{ identity: new TextEncoder().encode('dave') }],
      update: [], remove: [], selfRemove: [], psk: 0, other: 0 } }`);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('state.unverified'), true);
});

// The epoch assertion is the enforcement claim: the rogue commit was refused, so group
// state never moved. lastSeq advancing is the availability claim that rides along —
// a refusal must not look like a sequence gap, which would tear the session down.
test('a refused commit leaves the epoch where it was and does not strand the session', async () => {
  const a = policyApp(addBy('new Uint8Array([9, 9, 9])'));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('mlsCalls')], ['reject'], 'refused, never merged');
  assert.equal(a.run('state.lastSeq'), 1, 'and the session survives to see the next commit');
});

// Spec 3.6, removal authority. `by` is the committing leaf's signature key; the named
// proposal fields are the resolved breakdown the WASM reports for the staged commit.
function commit({ by, remove = '[]', selfRemove = '[]', add = '[]', update = '[]',
  gce = 0, gceValue = 'null', psk = 0, other = 0, selfRemoved = false }) {
  return `{ kind: 'commit', removed: ${remove !== '[]'}, self_removed: ${selfRemoved},
    sender: { kind: 'member', leafIndex: 2, signatureKey: ${by} },
    proposals: { add: ${add}, update: ${update}, remove: ${remove}, selfRemove: ${selfRemove},
      groupContextExtensions: ${gceValue}, groupContextExtensionsCount: ${gce},
      psk: ${psk}, other: ${other} } }`;
}
const ADD = `[{ identity: new TextEncoder().encode('dave'), signatureKey: new Uint8Array([7]) }]`;

test('the host removing a member is accepted and rotates the media key', async () => {
  const a = await primed(policyApp(commit({ by: HOST_KEY, remove: '[1]' })));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.deepEqual([...a.run('ops')], REMOVAL_OPS);
});

// The enforcement claim is the pair: the epoch did not move, and no key was wiped or
// installed. A rule that refused only after wiping would pass the first and fail this.
test('a non-host removal while the host is still present is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[1]' }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('ops')], [], 'an unauthorized eviction must not cost us our keys');
  assert.equal(a.run('state.unverified'), true);
});

// The freeze transition: the host is still in the pre-merge tree precisely because this
// is the commit that evicts it. Refusing here would strand the room at the departed
// host's epoch forever, since no one left can ever match `latch_host` again.
test('a non-host commit that evicts the departed host is accepted', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[0]' }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.equal(a.run('stubEpoch'), 4n);
});

test('in a frozen room a removal-only commit is accepted from any member', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[1]' }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
});

// "The Add rule applies here too and is strictly stronger: in a frozen room there is no
// `latch_host` to match, so no Add is ever acceptable."
test('a frozen room accepts no Add, even bundled with a removal', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[1]', add: ADD }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.deepEqual([...a.run('ops')], []);
});

// Removal-only means removal-only: a non-host may not smuggle another proposal type
// through alongside a legitimate-looking eviction.
test('a non-host removal carrying an Update is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[0]',
    update: `[{ sender: { kind: 'member', leafIndex: 2 }, signatureKey: ${NON_HOST} }]` }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
});

// The same removal-only rule for a PSK: the eviction of the departing host is accepted
// from a non-host only when nothing rides along with it.
test('a non-host removal of the departing host carrying a PSK is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[0]', psk: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject'], 'refused, never merged');
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('ops')], [], 'an unauthorized eviction must not cost us our keys');
  assert.match(a.run("document.getElementById('log').textContent"),
    /someone tried to change the room while removing a member/);
});

// An outsider's external commit, in the shape the native test
// `an_external_commit_stages_with_its_external_init_counted_in_other` asserts for
// `resolve_proposals`: no leaf, no Add, Update, Remove, GroupContextExtensions or PSK; its
// ExternalInit is counted only in `other`. The result below is hand-written, not produced by
// the WASM, so this test proves the policy's rule only, not the path from the WASM to it. The
// path is covered by real external commits built through `test-utils` exports: the counts in
// scripts/mls.test.cjs, and this policy on the real result in the M4 (real WASM) section below. `other > 0`
// is the only rule that refuses it: accepted, the outsider would join without the host and
// hold the next epoch's media keys.
test('an external commit, its ExternalInit counted only in other, is refused', async () => {
  const a = policyApp(`{ kind: 'commit', removed: false, self_removed: false,
    sender: { kind: 'newMemberCommit', leafIndex: null, signatureKey: null },
    proposals: { add: [], update: [], remove: [], selfRemove: [],
      groupContextExtensions: null, groupContextExtensionsCount: 0, psk: 0, other: 1 } }`);
  await a.ctx.applyCommit({ seq: 1, from: 'eve', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject'], 'refused, never merged');
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('ops')], [], 'no key is installed for the outsider\'s epoch');
  assert.equal(a.run('state.unverified'), true);
  assert.match(a.run("document.getElementById('log').textContent"), /someone tried to restructure the room/);
});

// Without this, the closed Add rule is bypassable in two commits: crown yourself host,
// then add your plant and the Add check passes because `latch_host` is now you.
test('a non-host commit changing the group context extensions is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, gce: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n);
  assert.equal(a.run('state.unverified'), true);
});

// The count, not the decoded value, is what the rule reads: a GCE that *strips*
// `latch_host` decodes to nothing and would otherwise be invisible.
test('a non-host GCE that carries no latch_host value is still refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, gce: 1, remove: '[0]' }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
});

// Spec 3.7, host handoff. A handoff is a host-signed commit carrying exactly one
// GroupContextExtensions proposal whose decoded `latch_host` names a different,
// currently-present member who survives the commit. `gceValue` is the decoded
// proposed value the WASM surfaces alongside the count.
const handoffTo = key => `{ signatureKey: ${key}, clientId: new TextEncoder().encode('x') }`;

test('a host handoff naming a current member is accepted', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(BOB_KEY) }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.equal(a.run('stubEpoch'), 4n);
});

// The pre-3.7 blanket host authority would have waved this through; the handoff gate
// runs before it, for the host and non-host alike.
test('a handoff bundled with a removal of a third party is still the host\'s call', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(BOB_KEY), remove: '[2]' }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
});

// A GroupContextExtensions commit that strips `latch_host` decodes to nothing. From a
// non-host the count rule refuses it; from the host it is refused here, so accepting
// can never leave the room hostless. Refusing only forks the host.
test('a host commit that strips latch_host is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n);
});

test('a handoff naming the current host is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(HOST_KEY) }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
});

// Membership is checked against the pre-merge tree, so crowning someone this same
// commit adds is refused too: join first, hand off in a later epoch.
test('a handoff naming a non-member is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo('new Uint8Array([7, 7, 7])') }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
});

// Otherwise the merged room would have `latch_host` naming a leaf that no longer
// exists: a room born frozen.
test('a handoff naming a member this commit removes is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(BOB_KEY), remove: '[1]' }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.deepEqual([...a.run('ops')], []);
});

// In a frozen room no live member can match `latch_host`, so no handoff can ever
// validate, even one naming a live member. The room stays removal-only (3.6).
test('a frozen room accepts no handoff, even one naming a live member', async () => {
  const a = policyApp(commit({ by: NON_HOST, gce: 1, gceValue: handoffTo(BOB_KEY) }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('state.unverified'), true);
});

// Spec 1.10. `mls-wasm` exposes no self-update API, so Latch has no legitimate Update
// at all, and an Update on the host's own leaf can carry a new `credential_with_key` —
// rotating the very signature key `latch_host` pins and desyncing it. Rather than teach
// the receiver to introspect a leaf it cannot see, the rule is blanket: any commit
// carrying an Update is refused, whoever sent it and whatever leaf it targets. Host
// authority is not an exception, because the host's own leaf is the one at risk.
const UPDATE = `[{ sender: { kind: 'member', leafIndex: 0 }, signatureKey: ${HOST_KEY} }]`;

// The epoch and the key ops are the enforcement claim: the pin could only desync if the
// commit merged, so a rule that refused after merging would leave both moved.
test('a commit from the host carrying an Update is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, update: UPDATE }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('ops')], [], 'nothing was rekeyed off a refused commit');
  assert.equal(a.run('state.unverified'), true);
});

test('a commit from a non-host carrying nothing but an Update is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, update: UPDATE }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n);
});

// Bundling is the interesting case: each of these commits is otherwise something the
// host is entitled to make, so only a rule that inspects Updates first catches them.
test('an Update bundled with an Add the host could otherwise make is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, add: ADD, update: UPDATE }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.deepEqual([...a.run('ops')], []);
});

test('an Update bundled with a removal the host could otherwise make is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, remove: '[1]', update: UPDATE }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.deepEqual([...a.run('ops')], [], 'a refused commit must not cost us our keys');
});

// The handoff arm of 3.7 accepts before the general proposal checks run, so it needs the
// Update rule ahead of it: a handoff is exactly when a departing host might try to
// rotate on its way out, and the new pin would be read from a tree the Update moved.
test('a handoff commit carrying an Update is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(BOB_KEY), update: UPDATE }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('stubEpoch'), 3n, 'the host role did not move on a refused commit');
});

// PSK-HOST-RESUMPTION-FIX-1. Latch has no legitimate PreSharedKey proposal either: `mls-wasm`
// exposes no PSK API and none of its commit builders proposes one. At OpenMLS 0.9.0 the
// group's creator keeps resumption PSKs and a member who joined through a Welcome keeps
// none, so a commit carrying only a resumption PSK stages at the host and is refused by
// everyone else (PSK-UPGRADE-GUARD-1 second pass, probe H1). The rule is blanket, like the
// Update rule: any commit carrying a PSK is refused, whoever sent it, ahead of the handoff
// arm and the host-authority return. The enforcement claim is the set of consequences: the
// staged commit is rejected, the epoch does not move and no key is installed.
function assertPskRefused(a) {
  assert.deepEqual([...a.run('mlsCalls')], ['reject'], 'refused, never merged');
  assert.equal(a.run('stubEpoch'), 3n, 'the refusal is why the epoch did not advance');
  assert.deepEqual([...a.run('ops')], [], 'no key is installed for a refused commit');
  assert.equal(a.run('state.unverified'), true);
  assert.match(a.run("document.getElementById('log').textContent"), /someone tried to restructure the room/);
}

test('a PSK-only commit from the host is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, psk: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assertPskRefused(a);
});

// The case probe H1 reached: this client is the host, which holds the resumption PSK, and
// an admitted member commits nothing but a PSK. With no removal in it, the non-host arms
// used to wave it through.
test('a PSK-only commit from a non-host while the host is present is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, psk: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assertPskRefused(a);
});

test('a PSK-only commit from a non-host in a frozen room is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, psk: 1 }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assertPskRefused(a);
});

// The host is still in the tree but signaling has reported it gone: the verdict reads MLS
// facts only, so the departure opens no PSK path either.
test('a PSK-only commit from a non-host while the host is leaving is refused', async () => {
  const a = policyApp(commit({ by: NON_HOST, psk: 1 }));
  a.run('state.hostDeparted = true');
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assertPskRefused(a);
});

// The handoff arm accepts before the host-authority return, so the PSK rule has to run
// ahead of it, as the Update rule does.
test('a host handoff naming a current member that also carries a PSK is refused', async () => {
  const a = policyApp(commit({ by: HOST_KEY, gce: 1, gceValue: handoffTo(BOB_KEY), psk: 1 }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assertPskRefused(a);
});

// The other side of the blanket rule: honest commits carry no PSK and still land.
test('an honest host commit with no PSK is still accepted', async () => {
  const a = policyApp(commit({ by: HOST_KEY, add: ADD, psk: 0 }));
  await a.ctx.applyCommit({ seq: 1, from: 'bob', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.equal(a.run('stubEpoch'), 4n, 'accepting is what moves the epoch');
  assert.equal(a.run('state.unverified'), false);
});

test('an honest frozen-room removal with no PSK is still accepted', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[1]', psk: 0 }), HOST_KEY, FROZEN);
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['accept']);
  assert.equal(a.run('stubEpoch'), 4n, 'accepting is what moves the epoch');
  assert.equal(a.run('state.unverified'), false);
});

// The verdict runs before the self-removal branch, so a rogue cannot evict us by
// forging a commit we would otherwise obey by tearing our own session down.
test('an unauthorized commit that removes this client is refused, not obeyed', async () => {
  const a = policyApp(commit({ by: NON_HOST, remove: '[1]', selfRemoved: true }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run('state.inGroup'), true, 'the session survives an unauthorized eviction');
  assert.deepEqual([...a.run('ops')], []);
});

test('a commit that removes this client is dropped rather than merged', async () => {
  const a = policyApp(`{ kind: 'commit', removed: true, self_removed: true,
    sender: { kind: 'member', leafIndex: 0, signatureKey: ${HOST_KEY} },
    proposals: { add: [], update: [], remove: [1], selfRemove: [], psk: 0, other: 0 } }`);
  await assert.rejects(
    a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' }),
    /removed from MLS group/,
  );
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
});

// Spec 5.10 / 1.12 (R7): a relayed proposal is never stored, so there is nothing to
// commit. It is surfaced as a room event and dropped.
test('a relayed proposal is surfaced and discarded without committing', async () => {
  const a = policyApp(`{ kind: 'proposal', removed: false, self_removed: false,
    proposal_kind: 'add', sender: { kind: 'member', leafIndex: 2, signatureKey: new Uint8Array([9]) } }`);
  a.run("state.admin = 'alice'");
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], []);
  assert.deepEqual([...a.run('ops')], []);
  assert.match(a.run("document.getElementById('log').textContent"), /proposal/);
});

// Fork tolerance (sender-scoped, owner ruling). A refused commit merged on its
// author's side, so the author now lives on an epoch nobody else holds. Everything
// it sends afterwards throws inside process_message — WrongEpoch while the epoch
// numbers differ, an AEAD failure once they coincide — and OpenMLS leaves group
// state untouched either way. The author is remembered at refusal time, so that
// noise is dropped and the sequence advances; an MLS error from anyone else still
// ends the session. Attribution reads the signaling envelope's `from`, because a
// failed message has no resolvable MLS sender [honest-server].
function forkApp() {
  const media = mediaStack();
  const a = app({ Worker: media.Worker, MessageChannel: media.MessageChannel });
  a.media = media;
  a.run(`globalThis.mlsCalls = []; globalThis.behavior = 'rogue';
    globalThis.WebSocket = { OPEN: 1 };
    state.groupId = new Uint8Array([1]); state.clientId = 'alice'; state.inGroup = true;
    state.ws = { readyState: 1, send() {}, close() {} };
    state.mls = {
      epoch: () => 3n,
      process_message: () => {
        if (behavior === 'throw') throw new Error("Message epoch differs from the group's epoch.");
        const honest = behavior === 'honest';
        return { kind: 'commit', removed: false, self_removed: false,
          sender: { kind: 'member', leafIndex: honest ? 0 : 2,
            signatureKey: honest ? new Uint8Array([1, 2, 3]) : new Uint8Array([9, 9, 9]) },
          proposals: { add: [{ identity: new TextEncoder().encode('dave'), signatureKey: new Uint8Array([7]) }],
            update: [], remove: [], selfRemove: [], psk: 0, other: 0 } };
      },
      group_extensions: () => ({ latchHost: { signatureKey: new Uint8Array([1, 2, 3]) } }),
      members: () => (${ROSTER}),
      accept_staged_commit: () => { mlsCalls.push('accept'); return 4n; },
      reject_staged_commit: () => { mlsCalls.push('reject'); },
    };`);
  Object.assign(a.run('state.mls'), media.mlsMethods(() => 3n));
  return useAuthority(a, media);
}

test('a refused commit marks its author as forked', async () => {
  const a = forkApp();
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject']);
  assert.equal(a.run(`state.forkedSenders.has('carol')`), true);
  assert.equal(a.run(`state.forkedSenders.has('bob')`), false);
});

// The availability claim of the whole slice: the forked member's next message would
// have torn this session down. Instead it is dropped, the sequence advances past it,
// and the following honest commit still lands.
test('MLS errors from a forked member are dropped and the room keeps working', async () => {
  const a = forkApp();
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  a.run(`behavior = 'throw'`);
  await a.ctx.applyCommit({ seq: 2, from: 'carol', data: 'Yg==' });
  assert.equal(a.run('state.lastSeq'), 2, 'a dropped message must not look like a sequence gap');
  assert.deepEqual([...a.run('mlsCalls')], ['reject'], 'nothing was accepted or rejected for it');
  assert.equal(a.run('state.inGroup'), true);
  a.run(`behavior = 'honest'`);
  await a.ctx.applyCommit({ seq: 3, from: 'bob', data: 'Yw==' });
  assert.deepEqual([...a.run('mlsCalls')], ['reject', 'accept'], 'the honest group keeps converging');
});

test('an MLS error from a member who never forked still ends the session', async () => {
  const a = forkApp();
  a.run(`behavior = 'throw'`);
  await assert.rejects(
    a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' }),
    /epoch differs/,
  );
  assert.equal(a.run('state.lastSeq'), 0, 'the sequence does not advance past a fatal error');
  assert.equal(a.run('state.forkedSenders.size'), 0, 'and nobody was marked forked by it');
});

test('leaving forgets forked members so a rejoin starts clean', async () => {
  const a = forkApp();
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.equal(a.run('state.forkedSenders.size'), 1);
  a.ctx.leave();
  assert.equal(a.run('state.forkedSenders.size'), 0);
});

// --- Slice C guest flow wiring (spec 1.6, 2.3-2.5, 3.4, 3.5) ---------------
// The admission module arrives from the React adapter; these tests inject a
// stub so they assert what app.js does with it: preflight, knock, the receive
// path, outcomes, the one re-knock and the return to the gate.
function guestApp(options = {}) {
  const elements = new Map();
  const created = [];
  const node = () => ({
    textContent: '', value: '', disabled: false, className: '', type: '', placeholder: '',
    srcObject: null, autoplay: false, muted: false, playsInline: false, handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    remove() { this.removed = true; },
    append(...kids) { this.kids = (this.kids || []).concat(kids); },
    appendChild(child) { this.kids = (this.kids || []).concat(child); },
    setAttribute() {}, replaceChildren() {},
  });
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); },
    querySelectorAll: () => [],
    createElement() { const el = node(); created.push(el); return el; },
  };
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
    open() { if (this.onopen) this.onopen({ type: 'open' }); }
  }
  const media = mediaStack({ ack: false });
  const workers = media.workers;
  let uuid = 0;
  let kpCount = 0;
  const calls = { knock: [], receive: [], outcome: [], onState: [], deleteGroup: [], groupReads: [] };
  const admission = {
    WAITING_EARLY: 'waiting-early',
    WAITING_LATE_AFTER_MS: 120000,
    waitingText: ms => (ms >= 120000 ? 'waiting-late' : 'waiting-early'),
    mayReknock: n => n < 1,
    OUTCOME_STRINGS: { 'no-host': 'The host has left', expired: 'No one let you in yet', full: 'This room is full right now', 'not-now': 'The host will let you in soon' },
    TAG_LABELS: { 'possessed-s': 'From someone with the password', 'server-said': 'Server said' },
    deriveAdmissionKeys: async () => ({ admit: 'key' }),
    createKnock: async (...args) => {
      calls.knock.push(args);
      const kp = args[3];
      return { knockId: new Uint8Array([1]), kpHash: createHash('sha256').update(kp).digest(), proof: new Uint8Array([3]), nameCt: new Uint8Array([4]) };
    },
    createGuestReceive: deps => {
      calls.receive.push(deps);
      return { receive: async msg => { calls.welcome = msg; return 'waiting'; } };
    },
    createOutcomeGate: deps => {
      calls.outcomeDeps = deps;
      return { accept: async msg => {
        calls.outcome.push(msg);
        if (typeof options.outcomeResult === 'function') return options.outcomeResult(msg);
        return options.outcomeResult ?? null;
      } };
    },
  };
  const ctx = vm.createContext({
    document, TextEncoder, TextDecoder, Uint8Array,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout, console,
    b64decode: s => new Uint8Array(Buffer.from(s, 'base64')), b64encode: b => Buffer.from(b).toString('base64'),
    WebSocket: FakeWebSocket, Worker: media.Worker, MessageChannel: media.MessageChannel,
    fetch: async (url, opts) => {
      calls.fetch = calls.fetch || [];
      calls.fetch.push({ url, opts });
      return { ok: true, status: 204, json: async () => ({}) };
    },
    crypto: { randomUUID: () => `guest${++uuid}`, getRandomValues: a => { a.fill(9); return a; } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    window: { isSecureContext: true, RTCRtpScriptTransform: function () {} },
    location: { protocol: 'http:', host: 'latch.test' },
    createMlsClient: async () => ({
      key_package: () => new Uint8Array([5, kpCount++]),
      delete_group: id => { calls.deleteGroup.push(id); },
      free() {},
      join_from_welcome: () => new Uint8Array([1]),
      group_extensions: id => { calls.groupReads.push([...id]); return { latchHost: { signatureKey: new Uint8Array([6]) } }; },
      members: () => [{ signatureKey: new Uint8Array([6]) }],
      epoch: () => 3n,
      ...media.mlsMethods(() => 3n),
    }),
  });
  const source = readFileSync(__dirname + '/app.js', 'utf8').replace(/^import .*\r?\n/, '');
  vm.runInContext(source, ctx);
  return { ctx, run: code => vm.runInContext(code, ctx), created, sockets, workers, media, calls, admission, document };
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
// The call view app.js publishes to the React room (CALL-01 Part W).
const snap = v => JSON.parse(JSON.stringify(v));
function watch(a) {
  const views = [];
  a.ctx.attachView(view => views.push(snap(view)));
  return { views, last: () => views[views.length - 1] };
}
const notAllowed = "Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })";

async function startedGuest(options = {}) {
  const a = guestApp(options);
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: update => a.calls.onState.push(update), ...(options.attachGuest || {}) });
  // The pre-join hands over its stream and the name before the call binds (C1).
  a.ctx.attachMedia({ stream: { getTracks: () => [{ stop() {} }] }, name: 'Ada' });
  a.ctx.bindControls();
  await flush();
  await flush();
  return a;
}

test('guest: preflight opens the camera, then the knock carries the four bound fields', async () => {
  const a = await startedGuest();
  assert.equal(a.sockets.length, 1);
  assert.doesNotMatch(a.sockets[0].url, /\?/, 'the socket URL carries no query');
  a.sockets[0].open();
  assert.deepEqual(a.sockets[0].sent[0], { type: 'auth', room: 'demo', clientId: 'guest1' });
  assert.equal(a.calls.knock.length, 1);
  assert.equal(a.calls.knock[0][4], 'Ada', 'the display name reaches createKnock');
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  const knock = a.sockets[0].sent.find(m => m.type === 'knock');
  assert.equal(knock.knock.knockId, 'AQ==');
  assert.equal(knock.knock.kpHash, Buffer.from(createHash('sha256').update(new Uint8Array([5, 0])).digest()).toString('base64'));
  assert.equal(knock.knock.proof, 'Aw==');
  assert.equal(knock.knock.nameCt, 'BA==');
  assert.equal(a.document.getElementById('status').textContent, 'waiting-early');
});

test('guest: a join handed the pre-join media never asks for the camera, builds no preflight and knocks with its name (C1)', async () => {
  const a = guestApp();
  let asked = 0;
  a.ctx.navigator.mediaDevices.getUserMedia = async () => { asked++; return { getTracks: () => [] }; };
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: () => {} });
  const stream = { getTracks: () => [{ stop() {} }] };
  a.ctx.attachMedia({ stream, name: 'Ada' });
  a.ctx.bindControls();
  await flush();
  await flush();
  assert.equal(asked, 0, 'the pre-join already asked');
  assert.equal(a.created.some(el => el.className === 'guest-preflight'), false);
  assert.equal(a.calls.knock.length, 1);
  assert.equal(a.calls.knock[0][4], 'Ada');
  assert.equal(a.run('state.localStream') === stream, true, 'the call uses the handed stream');
});

test('the raw log goes to #log and never into the guest status', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run("log('peer connection: connected')");
  assert.equal(a.document.getElementById('status').textContent, 'waiting-early');
  assert.match(a.document.getElementById('log').textContent, /peer connection: connected/);
});

test('guest: a welcome is routed to the 1.6 receive path, never joined directly', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', seq: 1, data: 'CQk=', admit: { knockId: 'AQ==', admitAuth: 'Bw==' } });
  assert.deepEqual([...a.calls.welcome.data], [9, 9]);
  assert.deepEqual([...a.calls.welcome.admit.knockId], [1]);
  assert.deepEqual([...a.calls.welcome.admit.admitAuth], [7]);
  assert.equal(a.calls.welcome.seq, 1);
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', seq: 2, data: 'CQk=' });
  assert.equal(a.calls.welcome.admit, null, 'a welcome without a pair is still the receive path decision');
});

test('guest: an mls-welcome with a bad seq never reaches the receive path', async () => {
  const a = await startedGuest();
  delete a.calls.welcome;
  for (const seq of [undefined, 0, -1, 1.5, '1']) {
    await a.ctx.handleGuestMessage({ type: 'mls-welcome', seq, data: 'CQk=', admit: { knockId: 'AQ==', admitAuth: 'Bw==' } });
    assert.equal(a.calls.welcome, undefined, `seq ${String(seq)} must be refused`);
  }
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', seq: 1, data: 'CQk=', admit: { knockId: 'AQ==', admitAuth: 'Bw==' } });
  assert.ok(a.calls.welcome, 'a valid seq still reaches the receive path');
});

test('guest: a gate outcome closes the connection and returns to the React gate', async () => {
  const a = await startedGuest({ outcomeResult: { reason: 'no-host', message: 'The host has left', label: 'Server said', effect: 'gate' } });
  await a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'no-host' } });
  assert.deepEqual([...a.calls.outcome[0].knockId], [1]);
  assert.equal(a.sockets[0].readyState, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(a.calls.onState[0])), { phase: 'gate', reason: 'no-host', message: 'The host has left', label: 'Server said' });
});

test('guest: a stay outcome leaves the connection open and the waiting text in place', async () => {
  const a = await startedGuest({ outcomeResult: { reason: 'not-now', message: 'The host will let you in soon', label: 'Server said', effect: 'stay' } });
  await a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'not-now' } });
  assert.equal(a.sockets[0].readyState, 1);
  assert.equal(a.calls.onState.length, 0);
  assert.match(a.document.getElementById('status').textContent, /The host will let you in soon/);
});

test('guest: no-host discards the group, wipes the media key, closes and returns to the gate', async () => {
  const a = await startedGuest();
  assert.equal(a.workers.length, 0, 'the authority makes its worker at the first install, once the group exists');
  a.run('state.inGroup = true; state.groupId = new Uint8Array([1]);');
  const installed = a.ctx.refreshMediaKey();
  await flush();
  answerInstall(a.media);
  await installed;
  a.calls.receive[0].discardAndReturnToGate('group-id');
  assert.equal(a.calls.deleteGroup.length, 1, 'the joined group is discarded');
  assert.ok(a.media.ports[0].sent.some(m => m.operation === 'wipeKeys'), 'the worker is told to wipe');
  assert.equal(a.workers[0].terminated, true);
  assert.deepEqual([...a.media.retired], [0], 'its serial is retired');
  assert.equal(a.sockets[0].readyState, 3);
  assert.equal(a.calls.onState[0].phase, 'gate');
  assert.equal(a.calls.onState[0].reason, 'no-host');
});

test('guest: admitted installs the media key and starts the call view only then', async () => {
  const a = await startedGuest();
  a.run('globalThis.ops = []; refreshMediaKey = async () => { ops.push("key"); }; startMedia = async () => { ops.push("media"); };');
  a.calls.receive[0].onAdmitted();
  await flush();
  assert.deepEqual([...a.run('ops')], ['key', 'media']);
});

test('guest: the post-join reads use the joined group id, not roomId', async () => {
  const a = await startedGuest();
  a.calls.receive[0].joinFromWelcome(new Uint8Array([9, 9]));
  assert.deepEqual(JSON.parse(JSON.stringify(a.calls.groupReads)), [[1]], 'extensions are read from the group that was joined');
});

test('guest: a terminal outcome is never mistaken for a drop, so it does not re-knock', async () => {
  const stay = { reason: 'not-now', message: 'The host will let you in soon', label: 'Server said', effect: 'stay' };
  const expired = { reason: 'expired', message: 'No one let you in yet', label: 'Server said', effect: 'gate' };
  const a = await startedGuest({ outcomeResult: msg => (msg.decision === 'not-now' ? stay : expired) });
  await a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'not-now' } });
  assert.equal(a.sockets[0].readyState, 1, 'a not-now keeps waiting');

  const handling = a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'expired' } });
  a.ctx.guestDropped(); // the server closes the connection as the decision lands
  await handling;
  assert.equal(a.sockets.length, 1, 'a terminal outcome never re-knocks');
  assert.equal(a.calls.onState[0].reason, 'expired');
  assert.match(a.document.getElementById('status').textContent, /No one let you in yet/);
});

// CALL-01 owner ruling: full is a RecoveryCard ending, not a gate outcome.
test('guest: server-said full ends on the full card without spending a re-knock', async () => {
  const full = { reason: 'full', message: 'This room is full right now', label: 'Server said', effect: 'gate' };
  const a = await startedGuest({ outcomeResult: full });
  const v = watch(a);
  const handling = a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'full' } });
  a.ctx.guestDropped();
  await handling;
  assert.equal(a.sockets.length, 1);
  assert.equal(a.calls.outcome[0].decision, 'full');
  assert.equal(a.calls.onState.length, 0);
  assert.equal(v.last().ended, 'full');
  assert.match(a.document.getElementById('status').textContent, /This room is full right now/);
});

test('guest: a dropped connection re-knocks once with a fresh identity, then ends on the lost line', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.guestDropped();
  await flush();
  assert.equal(a.sockets.length, 2, 'exactly one automatic re-knock');
  assert.doesNotMatch(a.sockets[1].url, /\?/, 'the re-knock URL carries no query');
  a.sockets[0].open();
  a.sockets[1].open();
  assert.deepEqual(a.sockets[1].sent[0], { type: 'auth', room: 'demo', clientId: 'guest2' });
  assert.notEqual(a.sockets[1].sent[0].clientId, a.sockets[0].sent.find(m => m.type === 'auth').clientId, 'the re-knock presents a fresh clientId');
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't2', members: [], seq: 0 });
  assert.equal(a.sockets[1].sent.filter(m => m.type === 'knock').length, 1);
  a.ctx.guestDropped();
  assert.equal(a.sockets.length, 2, 'no second automatic re-knock');
  assert.equal(a.calls.onState.length, 0);
  assert.equal(v.last().ended, 'lostLine');
});

// The server expired the old media endpoint with the dropped socket, so the
// old peer connection and its tiles go before the re-admission starts media
// afresh, as restartMedia does for the host.
test('guest: a re-knock after admission closes the old peer connection and clears the tiles', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  const grid = a.document.getElementById('grid');
  grid.replaceChildren = () => { grid.cleared = true; };
  a.run(`globalThis.pcClosed = 0; globalThis.tileRemoved = false; state.inGroup = true;
    state.pc = { close() { pcClosed += 1; } };
    state.remoteTiles.set('old', { remove() { tileRemoved = true; } });`);
  a.ctx.guestDropped();
  await flush();
  assert.equal(a.sockets.length, 2, 'the one automatic re-knock still happens');
  assert.equal(a.run('pcClosed'), 1);
  assert.equal(a.run('state.pc'), null);
  assert.equal(a.run('tileRemoved'), true);
  assert.equal(a.run('state.remoteTiles.size'), 0);
  assert.equal(grid.cleared, true);
});

// A host who goes Back and then Forward to their own room comes in again as a
// guest on the same page, because the creator token is spent. The earlier
// attachment must not start a second flow and a second socket.
test('guest: a guest attached after a host on the same page runs only the guest flow', async () => {
  const a = guestApp();
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachHost({ secret: new Uint8Array(16).fill(1), admission: a.admission, creatorToken: 'creator-tok' });
  a.ctx.leave();
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: update => a.calls.onState.push(update) });
  assert.equal(a.run('state.host'), null);
  a.ctx.attachMedia({ stream: { getTracks: () => [{ stop() {} }] }, name: 'Ada' });
  a.ctx.bindControls();
  await flush();
  await flush();
  assert.equal(a.sockets.length, 1);
  assert.doesNotMatch(a.sockets[0].url, /\?/, 'the socket URL carries no query');
  a.sockets[0].open();
  assert.equal(a.sockets[0].sent[0].type, 'auth');
  assert.ok(!('creatorToken' in a.sockets[0].sent[0]) && !('sessionToken' in a.sockets[0].sent[0]), 'the guest flow presents no token');
});

test('host: a host attached after a guest on the same page drops the guest attachment', () => {
  const a = guestApp();
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: () => {} });
  a.ctx.attachHost({ secret: new Uint8Array(16).fill(1), admission: a.admission, creatorToken: 'creator-tok' });
  assert.equal(a.run('state.guest'), null);
});

// Defect 10: in a frozen room the server refuses a new guest socket at
// registration with close 1008 "no-host" (spec 3.6, 3.4 table). That is a
// server-said no-host, not a drop: no re-knock, and the gate says why.
test('guest: a no-host refusal on close returns to the gate with the host has left, without a re-knock', async () => {
  const a = await startedGuest();
  a.sockets[0].readyState = 3;
  a.sockets[0].onclose({ code: 1008, reason: 'no-host' });
  await flush();
  assert.equal(a.sockets.length, 1, 'a no-host refusal never re-knocks');
  assert.deepEqual(JSON.parse(JSON.stringify(a.calls.onState)), [
    { phase: 'gate', reason: 'no-host', message: 'The host has left', label: 'Server said' },
  ]);
});

test('guest: any other close is still a drop and re-knocks once', async () => {
  const a = await startedGuest();
  a.sockets[0].readyState = 3;
  a.sockets[0].onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(a.sockets.length, 2, 'exactly one automatic re-knock');
  assert.equal(a.calls.onState.length, 0);
});

// Defect 11: a failed connection fires error and then close in the same task.
// Both used to call guestDropped, so the second call spent the re-knock budget
// and sent the guest to the gate, aborting the re-knock the first had started.
test('guest: a failed connection (error then close 1006) re-knocks once', async () => {
  const a = await startedGuest();
  a.sockets[0].readyState = 3;
  a.sockets[0].onerror({});
  a.sockets[0].onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(a.sockets.length, 2, 'exactly one automatic re-knock');
  assert.equal(a.calls.onState.length, 0);
});

test('guest: a drop that lands during a pending stay decision re-knocks once it resolves', async () => {
  const stay = { reason: 'not-now', message: 'The host will let you in soon', label: 'Server said', effect: 'stay' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const a = await startedGuest({ outcomeResult: async () => { await gate; return stay; } });
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  const handling = a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'not-now' } });
  await flush();
  a.ctx.guestDropped();
  assert.equal(a.sockets.length, 1, 'the drop is recorded, not acted on, while the decision verifies');
  release();
  await handling;
  await flush();
  assert.equal(a.sockets.length, 2, 'the recorded drop re-knocks after the stay resolves');
  assert.doesNotMatch(a.sockets[1].url, /\?/, 'the re-knock URL carries no query');
  a.sockets[0].open();
  a.sockets[1].open();
  assert.deepEqual(a.sockets[1].sent[0], { type: 'auth', room: 'demo', clientId: 'guest2' });
  assert.notEqual(a.sockets[1].sent[0].clientId, a.sockets[0].sent.find(m => m.type === 'auth').clientId, 'the re-knock presents a fresh clientId');
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't2', members: [], seq: 0 });
  assert.equal(a.document.getElementById('status').textContent, 'waiting-early');
});

test('guest: admission readies into the seat the Welcome holds (B2)', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('globalThis.ops = []; refreshMediaKey = async () => { ops.push("key"); }; startMedia = async () => { ops.push("media"); };');
  a.calls.receive[0].onAdmitted();
  await flush();
  assert.ok(a.sockets[0].sent.some(m => m.type === 'ready'), 'the welcomed guest announces ready into its seat');
  assert.deepEqual([...a.run('ops')], ['key', 'media']);
});

// --- Slice D host flow wiring (spec 1.7, 2.1, 2.6, 3.5) --------------------
// The creator token arrives from the React shell; these tests inject a stub
// admission module so they assert what app.js does with it: the token on the
// first /ws only, knocks through the admission module, the session-token
// reconnect, and the knock prompts.
// The production decoder (client/mls.js): atob throws on invalid base64.
const strictB64decode = str => {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

function hostApp(options = {}) {
  const elements = new Map();
  const created = [];
  const node = () => ({
    textContent: '', value: '', disabled: false, className: '', type: '', placeholder: '',
    srcObject: null, autoplay: false, muted: false, playsInline: false, handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    remove() { this.removed = true; },
    append(...kids) { this.kids = (this.kids || []).concat(kids); },
    appendChild(child) { this.kids = (this.kids || []).concat(child); },
    setAttribute() {}, replaceChildren() {},
  });
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); },
    querySelectorAll: () => [],
    createElement() { const el = node(); created.push(el); return el; },
  };
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
    open() { if (this.onopen) this.onopen({ type: 'open' }); }
  }
  const media = mediaStack({ ack: false });
  let uuid = 0;
  const calls = { createHost: 0, present: [], letIn: [], notNow: [], deny: [] };
  class GuestKeyPackageError extends Error { constructor() { super('guest KeyPackage rejected'); this.name = 'GuestKeyPackageError'; } }
  class KeyPackageFetchError extends Error { constructor(reason) { super(`key package fetch failed: ${reason}`); this.name = 'KeyPackageFetchError'; } }
  const admission = {
    GuestKeyPackageError,
    KeyPackageFetchError,
    LET_IN_RETRY: 'Try Let in again.',
    classifyGuestKeyPackageError: error => String(error && error.message || error).startsWith('guest key package rejected:')
      ? new GuestKeyPackageError() : null,
    deriveAdmissionKeys: async () => ({ admit: 'key', name: 'key' }),
    createHostAdmission: deps => {
      calls.createHost += 1;
      calls.hostDeps = deps;
      return options.hostAdmission ?? {
        present: async k => { calls.present.push(k); return options.presentResult ?? { clientId: k.clientId, knockId: k.knockId, name: 'HostName' }; },
        letIn: async k => { calls.letIn.push(k); return 'admitted'; },
        runMlsOperation: work => work(),
        notNow: async k => { calls.notNow.push(k); },
        deny: async k => { calls.deny.push(k); },
        seen: () => false,
        requestOp: (type, action) => action && action(),
        requestRotate: action => action && action(),
        requestRevokeAll: action => action && action(),
        ackOp: () => {},
        onSocketLoss: () => {},
        inWindow: 0,
        op: 'idle',
        isListed: () => true,
        withdraw: () => {},
      };
    },
  };
  const mlsCalls = { createGroup: [], verifyIdentity: [], add: [], remove: [] };
  const ctx = vm.createContext({
    document, TextEncoder, TextDecoder, Uint8Array, URLSearchParams,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout, console,
    b64decode: options.strictBase64 ? strictB64decode : s => new Uint8Array(Buffer.from(s, 'base64')),
    b64encode: b => Buffer.from(b).toString('base64'),
    WebSocket: FakeWebSocket, Worker: media.Worker, MessageChannel: media.MessageChannel,
    fetch: async () => ({ ok: true, status: 204, json: async () => ({}) }),
    crypto: { randomUUID: () => `host${++uuid}`, getRandomValues: a => { a.fill(9); return a; } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    window: { isSecureContext: true, RTCRtpScriptTransform: function () {} },
    location: { protocol: 'http:', host: 'latch.test' },
    createMlsClient: async () => ({
      key_package: () => new Uint8Array([5]),
      create_group: id => { mlsCalls.createGroup.push([...id]); },
      delete_group: () => {},
      free() {},
      members: () => options.members ?? [],
      remove_member: (_groupId, index) => { mlsCalls.remove.push(index); return new Uint8Array([9]); },
      add_member: (...args) => { mlsCalls.add.push(args); if (options.addMemberError) throw options.addMemberError;
        return { commit: new Uint8Array([9]), welcome: new Uint8Array([10]) }; },
      verify_key_package_identity: (kp, id) => { mlsCalls.verifyIdentity.push([[...kp], [...id]]); return Buffer.from(kp).equals(Buffer.from(id)); },
      epoch: () => 3n,
      ...media.mlsMethods(() => 3n),
    }),
  });
  const source = readFileSync(__dirname + '/app.js', 'utf8').replace(/^import .*\r?\n/, '');
  vm.runInContext(source, ctx);
  return { ctx, run: code => vm.runInContext(code, ctx), created, sockets, media, calls, mlsCalls, admission, document };
}

async function startedHost(options = {}) {
  const a = hostApp(options);
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachHost({ secret: new Uint8Array(16).fill(1), admission: a.admission, creatorToken: 'creator-tok' });
  a.ctx.bindControls();
  await flush();
  a.run('globalThis.mediaCalls = []; refreshMediaKey = async () => { mediaCalls.push("key"); }; startMedia = async () => { mediaCalls.push("media"); };');
  return a;
}

async function joinedHost(a, overrides = {}) {
  const id = a.run('state.clientId');
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok', members: [id], seq: 0, ...overrides });
  return id;
}

test('host: the creator token rides on the first /ws only, the group is created, and the host readies', async () => {
  const a = await startedHost();
  assert.equal(a.calls.createHost, 1);
  assert.doesNotMatch(a.sockets[0].url, /\?/, 'the socket URL carries no query');
  a.sockets[0].open();
  assert.deepEqual(a.sockets[0].sent[0], { type: 'auth', room: 'demo', clientId: 'host1', creatorToken: 'creator-tok' });
  const id = await joinedHost(a);
  assert.deepEqual(a.mlsCalls.createGroup, [[...new TextEncoder().encode('demo')]]);
  assert.ok(a.sockets[0].sent.some(m => m.type === 'ready'), 'the creator announces ready as host');
  assert.deepEqual([...a.run('mediaCalls')], ['key', 'media']);
  assert.equal(a.run('state.host.sessionToken'), 'sess-tok', 'the joined session token is kept for a reconnect');
  assert.equal(a.run('state.host.creatorToken'), '', 'the spent creator token is never presented again');
  assert.equal(a.run('state.clientId'), id);
});

test('host: a knock opens a prompt answered through the admission module', async () => {
  const a = await startedHost();
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  assert.equal(a.calls.present.length, 1);
  assert.ok(a.created.some(el => el.textContent === 'HostName is waiting'), 'the prompt names the knocker');
  for (const text of ['Let in', 'Not now', 'Not today']) assert.ok(a.created.some(el => el.textContent === text), text);
  const button = a.created.find(el => el.textContent === 'Let in');
  button.handlers.click();
  await flush();
  assert.equal(a.calls.letIn.length, 1);
  assert.equal(a.calls.letIn[0].clientId, 'guest9');
  assert.deepEqual([...a.calls.letIn[0].knockId], [1]);
  const root = a.created.find(el => el.className === 'host-knock');
  assert.ok(root.removed, 'answering removes the prompt');
});

test('host: a knock with undecodable fields is dropped and the host session survives', async () => {
  const a = await startedHost({ strictBase64: true });
  await joinedHost(a);
  const socket = a.sockets[0];
  socket.onmessage({ data: JSON.stringify({ type: 'knock', clientId: 'guest9',
    knock: { knockId: '$$$', kpHash: '', proof: '!', nameCt: 'AAAA' } }) });
  await flush();
  assert.equal(a.run('state.inGroup'), true, 'a malformed knock must not tear the host session down');
  assert.ok(!socket.sent.some(m => m.type === 'leave'), 'the host must not send leave');
  assert.equal(a.calls.present.length, 0, 'a malformed knock is never presented');
  assert.equal(a.created.filter(el => el.className === 'host-knock').length, 0, 'no prompt for a malformed knock');
});

for (const code of ['room-full', 'welcome-target-gone']) {
  test(`host: a ${code} Welcome refusal is survivable and removes the phantom leaf`, async () => {
    const a = await startedHost({ members: [{ identity: new TextEncoder().encode('guest9'), index: 1 }] });
    await joinedHost(a);
    const socket = a.sockets[0];
    a.run('state.host.admitting.add("guest9")');
    socket.onmessage({ data: JSON.stringify({ type: 'error', error: 'refused', code, clientId: 'guest9' }) });
    await flush();
    assert.equal(a.run('state.inGroup'), true, 'an operational refusal must not tear the host session down');
    assert.ok(!socket.sent.some(m => m.type === 'leave'), 'the host must not send leave');
    assert.equal(socket.sent.filter(m => m.type === 'mls-commit').length, 1, 'the Add that never got a Welcome is removed');
    assert.equal(a.run('state.host.admitting.has("guest9")'), false, 'the admission claim is cleared');
  });
}

test('host: a refusal naming a guest that is not in the tree changes nothing', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const socket = a.sockets[0];
  socket.onmessage({ data: JSON.stringify({ type: 'error', error: 'refused', code: 'room-full', clientId: 'guest9' }) });
  await flush();
  assert.equal(a.run('state.inGroup'), true);
  assert.ok(!socket.sent.some(m => m.type === 'leave' || m.type === 'mls-commit'));
});

test('host: an uncoded server error is still fatal', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const socket = a.sockets[0];
  socket.onmessage({ data: JSON.stringify({ type: 'error', error: 'only the ready host may send MLS commits' }) });
  await flush();
  assert.equal(a.run('state.inGroup'), false, 'an integrity or authority error ends the session');
  assert.ok(socket.sent.some(m => m.type === 'leave'));
});

test('host: a withdrawn knock removes its prompt without answering', async () => {
  const a = await startedHost();
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  const root = a.created.find(el => el.className === 'host-knock');
  assert.equal(root.removed, undefined);
  await a.ctx.handleHostMessage({ type: 'knock-withdrawn', clientId: 'guest9', knock: { knockId: 'AQ==' } });
  assert.ok(root.removed);
  assert.equal(a.calls.letIn.length, 0);
  assert.equal(a.calls.notNow.length, 0);
  assert.equal(a.calls.deny.length, 0);
});

// S1a on the host path: the preflight already checked this package, and the
// commit builder checks it again against the member being let in.
test('host: add_member is told which member it is adding (S1a)', async () => {
  const a = await startedHost();
  await joinedHost(a);
  await a.calls.hostDeps.addMember('guest9', new Uint8Array([7]));
  const [[, kp, expected]] = a.mlsCalls.add;
  assert.deepEqual([...kp], [7]);
  assert.equal(new TextDecoder().decode(expected), 'guest9');
});

test('host: a coded guest KeyPackage rejection is classified without tearing down the room', async () => {
  const a = await startedHost({ addMemberError: new Error('guest key package rejected: insufficient capabilities') });
  await joinedHost(a);
  await assert.rejects(a.calls.hostDeps.addMember('guest9', new Uint8Array([7])), { name: 'GuestKeyPackageError' });
  assert.equal(a.run('state.inGroup'), true);
  assert.ok(!a.sockets[0].sent.some(m => m.type === 'leave'));
});

test('host: a rejected admission removes its prompt and leaves the room usable', async () => {
  const letIn = [];
  const a = await startedHost({ hostAdmission: {
    present: async k => ({ clientId: k.clientId, knockId: k.knockId, name: 'Guest' }),
    letIn: async k => { letIn.push(k.clientId); return 'rejected'; },
    notNow: async () => {}, deny: async () => {}, seen: () => false,
  } });
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'bad', knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.created.find(el => el.textContent === 'Let in').handlers.click();
  await flush();
  assert.deepEqual(letIn, ['bad']);
  assert.equal(a.run('state.inGroup'), true);
  assert.ok(!a.sockets[0].sent.some(m => m.type === 'leave'));
  assert.ok(a.created.find(el => el.className === 'host-knock').removed);
});

// R2-M2 (D1 = a): every fetch failure is one guest's, so each reaches the
// admission module as KeyPackageFetchError; 404 keeps its package-missing path.
test('host: every key-package fetch failure is classified per-guest, and 404 is still missing', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const cases = {
    'status 401': 'async () => ({ ok: false, status: 401, json: async () => ({}) })',
    'status 403': 'async () => ({ ok: false, status: 403, json: async () => ({ error: "host required" }) })',
    'status 500': 'async () => ({ ok: false, status: 500, json: async () => ({}) })',
    'status 502': 'async () => ({ ok: false, status: 502, json: async () => ({}) })',
    network: 'async () => { throw new TypeError("Failed to fetch"); }',
    abort: 'async () => { const e = new Error("The operation was aborted."); e.name = "AbortError"; throw e; }',
    'malformed json': 'async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } })',
    'missing keyPackage': 'async () => ({ ok: true, status: 200, json: async () => ({}) })',
    'undecodable keyPackage': 'async () => ({ ok: true, status: 200, json: async () => ({ keyPackage: 42 }) })',
  };
  for (const [label, fake] of Object.entries(cases)) {
    a.run(`fetch = ${fake};`);
    await assert.rejects(a.calls.hostDeps.fetchKeyPackage('guest9'), { name: 'KeyPackageFetchError' }, label);
  }
  a.run('fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });');
  assert.equal(await a.calls.hostDeps.fetchKeyPackage('guest9'), null);
  assert.equal(a.run('state.inGroup'), true);
  assert.ok(!a.sockets[0].sent.some(m => m.type === 'leave'));
});

test('host: a fetch that settles after the session ended is not mistaken for a guest failure', async () => {
  const a = await startedHost();
  await joinedHost(a);
  a.run('fetch = async () => { state.generation += 1; throw new TypeError("Failed to fetch"); };');
  await assert.rejects(a.calls.hostDeps.fetchKeyPackage('guest9'), { message: 'session ended' });
});

test('host: a per-guest Let in failure keeps the prompt, shows the retry line and re-enables Let in', async () => {
  const results = ['retry', 'admitted'];
  const letIn = [];
  const a = await startedHost({ hostAdmission: {
    present: async k => ({ clientId: k.clientId, knockId: k.knockId, name: 'Guest' }),
    letIn: async k => { letIn.push(k.clientId); return results.shift(); },
    notNow: async () => {}, deny: async () => {}, seen: () => false,
  } });
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9', knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  const root = a.created.find(el => el.className === 'host-knock');
  const button = a.created.find(el => el.textContent === 'Let in');
  button.handlers.click();
  await flush();
  assert.equal(a.run('state.inGroup'), true, 'a per-guest failure must not end the host session');
  assert.ok(!a.sockets[0].sent.some(m => m.type === 'leave'), 'the host must not send leave');
  assert.equal(root.removed, undefined, 'the prompt stays for a retry');
  assert.ok(a.created.some(el => el.textContent === 'Try Let in again.'), 'the host sees the retry line');
  assert.equal(button.disabled, false, 'Let in is enabled again');
  for (const text of ['Not now', 'Not today']) assert.equal(a.created.find(el => el.textContent === text).disabled, false, text);

  button.handlers.click();
  await flush();
  assert.deepEqual(letIn, ['guest9', 'guest9']);
  assert.ok(root.removed, 'the prompt goes once the retry admits');
});

test('host: an unexpected Let in error still ends the session', async () => {
  const a = await startedHost({ hostAdmission: {
    present: async k => ({ clientId: k.clientId, knockId: k.knockId, name: 'Guest' }),
    letIn: async () => { throw new Error('host MLS state is corrupt'); },
    notNow: async () => {}, deny: async () => {}, seen: () => false,
  } });
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9', knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.created.find(el => el.textContent === 'Let in').handlers.click();
  await flush();
  assert.equal(a.run('state.inGroup'), false);
  assert.ok(a.sockets[0].sent.some(m => m.type === 'leave'));
});

test('host: the admission effects fetch, welcome and decide on the wire', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const deps = a.calls.hostDeps;
  a.run(`globalThis.fetched = [];
    fetch = async (url, init) => { fetched.push([url, (init && init.headers) || {}]);
      return { ok: true, status: 200, json: async () => ({ keyPackage: 'a3A=' }) }; };`);
  const kp = await deps.fetchKeyPackage('guest9');
  assert.deepEqual(Buffer.from(kp).toString('base64'), 'a3A=');
  const [url, headers] = a.run('fetched[0]');
  assert.match(url, /\/api\/rooms\/demo\/keypackages\/guest9$/);
  assert.equal(headers.Authorization, 'Bearer sess-tok');
  // F-RKP2-2: the fake preflight answers true only when the identity it is given is the key package's own.
  const guest9Kp = new TextEncoder().encode('guest9');
  assert.equal(deps.verifyKeyPackageIdentity(guest9Kp, 'guest9'), true);
  assert.equal(a.mlsCalls.verifyIdentity.length, 1);
  assert.equal(Buffer.from(a.mlsCalls.verifyIdentity[0][1]).toString(), 'guest9', 'the preflight gets the target identity, not the host');
  assert.equal(deps.verifyKeyPackageIdentity(guest9Kp, 'mallory'), false, 'a key package naming someone else fails check 3');
  assert.equal(a.mlsCalls.verifyIdentity.length, 2);
  assert.equal(Buffer.from(a.mlsCalls.verifyIdentity[1][1]).toString(), 'mallory');
  deps.sendWelcome('guest9', new Uint8Array([9]), { knockId: new Uint8Array([1]), admitAuth: new Uint8Array([7]) });
  const welcome = a.sockets[0].sent.find(m => m.type === 'mls-welcome');
  assert.equal(welcome.to, 'guest9');
  assert.equal(welcome.data, 'CQ==');
  assert.equal(welcome.admit.knockId, 'AQ==');
  assert.equal(welcome.admit.admitAuth, 'Bw==');
  deps.sendDecision('guest9', new Uint8Array([1]), 'password', new Uint8Array([8]));
  const outcome = a.sockets[0].sent.find(m => m.type === 'outcome');
  assert.equal(outcome.outcome.decision, 'password');
  assert.equal(outcome.outcome.knockId, 'AQ==');
  assert.equal(outcome.outcome.tag, 'CA==');
});

test('host: a drop with intact MLS state reconnects with the session token and keeps host', async () => {
  const a = await startedHost();
  const id = await joinedHost(a);
  a.sockets[0].close();
  await flush();
  assert.equal(a.sockets.length, 2, 'one reconnect inside the host grace');
  assert.doesNotMatch(a.sockets[1].url, /\?/, 'the reconnect URL carries no query');
  a.sockets[1].open();
  assert.deepEqual(a.sockets[1].sent[0], { type: 'auth', room: 'demo', clientId: id, sessionToken: 'sess-tok' }, 'the same clientId reclaims the seat with the session token and no creator token');
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], seq: 0 });
  assert.equal(a.calls.createHost, 1, 'the admission instance (and its seen-set) survives');
  assert.equal(a.run('state.inGroup'), true);
  assert.equal(a.run('state.host.sessionToken'), 'sess-tok2');
  assert.deepEqual([...a.run('mediaCalls')], ['key', 'media', 'key', 'media']);
});

test('host reclaim removes exactly one member who departed during grace and wipes the media key (F-4 M1/M4)', async () => {
  const members = [
    { identity: new TextEncoder().encode('host1'), index: 0 },
    { identity: new TextEncoder().encode('bob'), index: 1 },
  ];
  const a = await startedHost({ members });
  const id = await joinedHost(a, { members: ['host1', 'bob'] });
  a.sockets[0].close();
  await flush();
  a.run(`globalThis.rekeys = [];
    refreshMediaKey = async opts => { rekeys.push(opts?.wipe === true ? 'wipe' : 'plain'); };`);

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, [1], 'Bob is removed exactly once');
  assert.deepEqual([...a.run('rekeys')], ['plain', 'wipe'], 'the removal wipes before installing its key');
  const sent = a.sockets[1].sent.map(message => message.type);
  assert.ok(sent.indexOf('ready') < sent.indexOf('mls-commit'), 'the reclaim is ready before its removal commit');
});

test('host reclaim sends no removal when the roster matches the MLS tree (F-4)', async () => {
  const members = [
    { identity: new TextEncoder().encode('host1'), index: 0 },
    { identity: new TextEncoder().encode('bob'), index: 1 },
  ];
  const a = await startedHost({ members });
  const id = await joinedHost(a, { members: ['host1', 'bob'] });
  a.sockets[0].close();
  await flush();

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id, 'bob'], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, []);
  assert.equal(a.sockets[1].sent.filter(message => message.type === 'mls-commit').length, 0);
});

test('host reclaim keeps a server-signaled admission that is still unresolved (F-4 R1/M2)', async () => {
  const members = [
    { identity: new TextEncoder().encode('host1'), index: 0 },
    { identity: new TextEncoder().encode('carol'), index: 2 },
  ];
  const a = await startedHost({ members });
  const id = await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'carol',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.created.find(element => element.textContent === 'Let in').handlers.click();
  await flush();
  assert.equal(a.run("state.host.admitting.has('carol')"), true, 'the admission remains unresolved until a roster event');
  a.sockets[0].close();
  await flush();
  a.run('state.host.admitting.clear();');

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], admitting: ['carol'], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, [], 'the authoritative server signal preserves Carol while ready is unresolved');
});

test('host reclaim removes a locally admitted guest absent from the server signal (F-4 P1/N1)', async () => {
  const members = [
    { identity: new TextEncoder().encode('host1'), index: 0 },
    { identity: new TextEncoder().encode('carol'), index: 2 },
  ];
  const a = await startedHost({ members });
  const id = await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'carol',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.created.find(element => element.textContent === 'Let in').handlers.click();
  await flush();
  assert.equal(a.run("state.host.admitting.has('carol')"), true, 'the local admission remains when the host drops');
  a.sockets[0].close();
  await flush();

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], admitting: [], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, [2], 'the server signal, not the stale local set, decides which leaf remains');
});

test('host reclaim resolves an admitted roster member so a later departure is removed (F-4 P2/R2)', async () => {
  const members = [
    { identity: new TextEncoder().encode('host1'), index: 0 },
    { identity: new TextEncoder().encode('carol'), index: 2 },
  ];
  const a = await startedHost({ members });
  const id = await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'carol',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.created.find(element => element.textContent === 'Let in').handlers.click();
  await flush();
  assert.equal(a.run("state.host.admitting.has('carol')"), true);

  a.sockets[0].close();
  await flush();
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id, 'carol'], seq: 0 });
  assert.equal(a.run("state.host.admitting.has('carol')"), false, 'the reclaim roster resolves the missed member-joined event');

  a.sockets[1].close();
  await flush();
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok3', members: [id], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, [2], 'Carol is removed after departing during the later grace');
});

test('host reclaim never auto-adds a roster member with no MLS leaf (F-4 M3)', async () => {
  const members = [{ identity: new TextEncoder().encode('host1'), index: 0 }];
  const a = await startedHost({ members });
  const id = await joinedHost(a);
  a.run('globalThis.reclaimAdds = []; addMember = async targetId => { reclaimAdds.push(targetId); };');
  a.sockets[0].close();
  await flush();

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id, 'dave'], seq: 0 });

  assert.deepEqual([...a.run('reclaimAdds')], [], 'reclaim never calls the Add path');
  assert.deepEqual(a.mlsCalls.add, [], 'reclaim does not create an MLS Add');
  assert.equal(a.sockets[1].sent.filter(message => message.type === 'mls-welcome').length, 0, 'reclaim sends no Welcome');
});

test("host reclaim never removes the host's own leaf when the roster omits it (F-4)", async () => {
  const members = [{ identity: new TextEncoder().encode('host1'), index: 0 }];
  const a = await startedHost({ members });
  const id = await joinedHost(a);
  a.sockets[0].close();
  await flush();

  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [], seq: 0 });

  assert.deepEqual(a.mlsCalls.remove, []);
});

test('leave clears a reconnect join so a new host session can reconnect once (F-4 M5)', async () => {
  const a = await startedHost();
  await joinedHost(a);
  a.sockets[0].close();
  await flush();
  assert.equal(a.run('state.host.awaitingJoin'), true);

  a.ctx.leave();
  assert.equal(a.run('state.host.awaitingJoin'), false, 'leave clears the abandoned reconnect');
  await a.ctx.joinAsHost('demo2');
  const newId = a.run('state.clientId');
  await a.ctx.handleHostMessage({ type: 'joined', admin: newId, token: 'new-session', members: [newId], seq: 0 });
  const newSocket = a.sockets.at(-1);
  const beforeDrop = a.sockets.length;
  newSocket.close();
  await flush();

  assert.equal(a.sockets.length, beforeDrop + 1, 'the new session makes one reconnect attempt');
});

test('host: a refused reconnect ends the session instead of looping', async () => {
  const a = await startedHost();
  await joinedHost(a);
  spyFailSession(a);
  a.sockets[0].close();
  await flush();
  assert.equal(a.sockets.length, 2);
  a.sockets[1].close();
  await flush();
  assert.equal(a.sockets.length, 2, 'no further reconnect after a refused join');
  assert.deepEqual([...a.run('failures')], ['host reconnect refused']);
  assert.equal(a.run('state.inGroup'), false);
  assert.equal(a.document.getElementById('join').disabled, false);
});

// Task kit reason table: the host reads no close reason. The server's one
// string covers several situations, so a refused first socket is the lost
// line, and nothing reconnects without a session.
test('host: a first socket refused as duplicate clientId or room full ends on the lost line without a retry', async () => {
  const a = await startedHost();
  const v = watch(a);
  a.sockets[0].onclose({ code: 1008, reason: 'duplicate clientId or room full' });
  await flush();
  assert.equal(a.sockets.length, 1);
  assert.equal(v.last().ended, 'lostLine');
});

// Records every failSession reason while keeping its teardown.
function spyFailSession(a) {
  a.run('globalThis.failures = []; { const realFail = failSession; failSession = e => { failures.push(e.message); realFail(e); }; }');
}

// F-3: a failed connection fires error and then close for the same drop. Both
// used to call hostDropped, so the close landed while the reconnect was still
// joining and ended the session as a refused reconnect.
test('host: a failed connection (error then close 1006) reconnects once and keeps the session', async () => {
  const a = await startedHost();
  const id = await joinedHost(a);
  spyFailSession(a);
  a.sockets[0].readyState = 3;
  a.sockets[0].onerror({});
  a.sockets[0].onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(a.sockets.length, 2, 'exactly one reconnect');
  assert.doesNotMatch(a.sockets[1].url, /\?/, 'the reconnect URL carries no query');
  a.sockets[1].open();
  assert.equal(a.sockets[1].sent[0].type, 'auth');
  assert.equal(a.sockets[1].sent[0].sessionToken, 'sess-tok');
  assert.ok(!('creatorToken' in a.sockets[1].sent[0]), 'the reconnect presents no creator token');
  assert.deepEqual([...a.run('failures')], [], 'the drop is not mistaken for a refused reconnect');
  assert.equal(a.run('state.inGroup'), true);
  assert.equal(a.run('state.host.awaitingJoin'), true);
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], seq: 0 });
  assert.equal(a.run('state.host.awaitingJoin'), false);
  assert.equal(a.run('state.host.sessionToken'), 'sess-tok2');
});

test('host: events from a socket of an ended session change nothing', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const old = a.sockets[0];
  spyFailSession(a);
  a.ctx.leave();
  old.onerror({});
  old.onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(a.sockets.length, 1, 'no reconnect from a stale socket');
  assert.deepEqual([...a.run('failures')], [], 'a stale socket never fails the session');
});

test('direct join is disabled: join() throws and refuses direct connection', async () => {
  const a = hostApp();
  await assert.rejects(
    () => a.ctx.join('room-direct'),
    /direct join is disabled/
  );
  assert.equal(a.sockets.length, 0, 'no socket opened on direct join');
});
test('guest: uses the same key package for the knock hash and the upload, across re-knocks', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  
  const b64decode = s => new Uint8Array(Buffer.from(s, 'base64'));
  const b64encode = b => Buffer.from(b).toString('base64');
  
  const upload1 = JSON.parse(a.calls.fetch[0].opts.body).keyPackage;
  const knock1 = a.sockets[0].sent.find(m => m.type === 'knock');
  assert.equal(knock1.knock.kpHash, b64encode(createHash('sha256').update(b64decode(upload1)).digest()), 'first knock kpHash matches uploaded package');
  
  a.calls.fetch.length = 0;
  a.ctx.guestDropped();
  await flush();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't2', members: [], seq: 0 });
  
  const upload2 = JSON.parse(a.calls.fetch[0].opts.body).keyPackage;
  const knock2 = a.sockets[1].sent.find(m => m.type === 'knock');
  assert.equal(knock2.knock.kpHash, b64encode(createHash('sha256').update(b64decode(upload2)).digest()), 're-knock kpHash matches uploaded package');
});


test('guest: after admission, an offer reaches handleOffer and sends an answer', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  
  a.run(`
    state.pc = {
      iceGatheringState: 'complete',
      setRemoteDescription: async () => {},
      getTransceivers: () => [],
      getSenders: () => [],
      addTrack: () => ({}),
      createAnswer: async () => ({ type: 'answer', sdp: 'fake-answer' }),
      setLocalDescription: async (desc) => { state.pc.localDescription = desc; },
      addEventListener: () => {}
    };
    globalThis.attachTransform = () => {};
    state.localStream = { getTracks: () => [{}] };
  `);
  
  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'offer', sdp: 'fake-sdp' });
  const answer = a.sockets[0].sent.find(m => m.type === 'answer');
  assert.equal(answer?.sdp, 'fake-answer');
});

test('guest: admission from Welcome sets lastSeq; dropped Welcome leaves it unchanged', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(5);
  await flush();
  assert.equal(a.run('state.lastSeq'), 5);
  
  a.run('globalThis.processed = []; state.mls.process_message = (_, data) => { processed.push(data); return {kind:"commit"}; }; state.mls.epoch = () => 2n; state.mls.accept_staged_commit = () => 3n;');
  await a.ctx.handleGuestMessage({ type: 'mls-commit', seq: 6, from: 'bob', data: 'YQ==' });
  assert.equal(a.run('processed.length'), 1);
  assert.equal(a.run('state.lastSeq'), 6);
  
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', data: 'CQk=', seq: 10 });
  await flush();
  assert.equal(a.run('state.lastSeq'), 6);
});

test('guest admin: member-left of the host alone commits nothing (ruling k)', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  
  a.run(`
    state.admin = state.clientId;
    state.members = new Set([state.clientId, 'some-new-guy']); 
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = [];
  `);
  
  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'hostId' });
  await flush();
  
  const commits = a.sockets[0].sent.filter(m => m.type === 'mls-commit');
  assert.equal(commits.length, 0, 'member-left alone must not commit (ruling k)');
  assert.deepEqual([...a.run('removed')], []);
  assert.equal(a.sockets[0].sent.some(m => m.type === 'mls-welcome'), false);
});

test('guest admin: a departed removal never touches a leaf still in state.members', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  
  a.run(`
    state.admin = state.clientId;
    state.members = new Set([state.clientId, 'stay']);
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('stay'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 },
      { signatureKey: new Uint8Array([8]), identity: new TextEncoder().encode('gone'), index: 2 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6, 6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = [];
  `);
  
  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'gone' });
  await flush();
  
  assert.deepEqual([...a.run('removed')], [2], 'a leaf still in state.members is not removed');
});

test('guest admin: host-departed sends one commit removing the host leaf', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();

  a.run(`
    state.admin = state.clientId;
    state.members = new Set([state.clientId]);
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = null;
  `);

  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'host-departed', clientId: 'hostId' });
  await flush();

  const commits = a.sockets[0].sent.filter(m => m.type === 'mls-commit');
  assert.equal(commits.length, 1, 'host-departed must commit exactly once');
  assert.deepEqual([...a.run('removed')], [0], 'the commit removes the host\'s leaf index');
  assert.equal(a.run('state.hostDeparted'), true);
});

// The member list is room traffic, so "joined" no longer carries it to a
// guest the host has not admitted; the admitting Welcome does. Without that
// roster, a guest admin in a frozen room would remove every other leaf.
test('guest admin: the roster comes from the admitting Welcome, so a frozen room keeps present members', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't' });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  const self = a.run('state.clientId');
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', data: 'CQk=', seq: 3, members: [self, 'hostId', 'dave'] });
  a.calls.receive[0].onAdmitted(3); // this Welcome admitted the guest
  await flush();

  a.run(`
    state.admin = state.clientId;
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 },
      { signatureKey: new Uint8Array([8]), identity: new TextEncoder().encode('dave'), index: 2 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = null;
  `);
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'hostId' });
  await a.ctx.handleGuestMessage({ type: 'host-departed', clientId: 'hostId' });
  await flush();

  assert.deepEqual([...a.run('removed')], [0], 'only the departed host is removed; dave is still present');
});

test('guest non-admin: host-departed commits nothing', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();

  a.run(`
    state.admin = 'other';
    state.members = new Set([state.clientId]);
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = null;
  `);

  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'host-departed', clientId: 'hostId' });
  await flush();

  assert.equal(a.sockets[0].sent.filter(m => m.type === 'mls-commit').length, 0);
  assert.equal(a.run('removed'), null);
});

test('guest: after host-departed, becoming admin removes the host and the old admin in one commit', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  const self = a.run('state.clientId');

  a.run(`
    state.admin = 'old-admin';
    state.members = new Set([state.clientId, 'old-admin']);
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 },
      { signatureKey: new Uint8Array([8]), identity: new TextEncoder().encode('old-admin'), index: 2 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_members = (groupId, indices) => { globalThis.removed = [...indices]; return new Uint8Array([99]); };
    globalThis.removed = null;
  `);

  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'host-departed', clientId: 'hostId' });
  await flush();
  assert.equal(a.sockets[0].sent.filter(m => m.type === 'mls-commit').length, 0, 'a non-admin sends nothing on host-departed');

  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'old-admin', admin: self });
  await flush();

  const commits = a.sockets[0].sent.filter(m => m.type === 'mls-commit');
  assert.equal(commits.length, 1, 'the new admin commits exactly once');
  assert.deepEqual([...a.run('removed')], [0, 2], 'the commit removes the host leaf and the old admin leaf');
});

test('guest admin: member-left of non-host commits nothing if host is present', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  
  a.run(`
    state.admin = state.clientId;
    state.members = new Set([state.clientId, 'hostId']); 
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 },
      { signatureKey: new Uint8Array([8]), identity: new TextEncoder().encode('carol'), index: 2 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_member = (groupId, index) => new Uint8Array([99, index]);
  `);
  
  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'carol' });
  await flush();
  
  const commits = a.sockets[0].sent.filter(m => m.type === 'mls-commit');
  assert.equal(commits.length, 0);
});

test('guest non-admin: member-left of host commits nothing', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {}; state.mls.epoch = () => 1n;');
  a.calls.receive[0].onAdmitted(1);
  await flush();
  
  a.run(`
    state.admin = 'other';
    state.members = new Set([state.clientId, 'hostId']); 
    state.mls.members = () => [
      { signatureKey: new Uint8Array([6]), identity: new TextEncoder().encode('hostId'), index: 0 },
      { signatureKey: new Uint8Array([7]), identity: new TextEncoder().encode(state.clientId), index: 1 }
    ];
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: new Uint8Array([6]) } });
    state.mls.remove_member = (groupId, index) => new Uint8Array([99, index]);
  `);
  
  a.sockets[0].sent.length = 0;
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'hostId' });
  await flush();
  
  const commits = a.sockets[0].sent.filter(m => m.type === 'mls-commit');
  assert.equal(commits.length, 0);
});

test('guest: before admission, member messages are ignored', async () => {
  const a = await startedGuest();
  
  a.run('globalThis.sdpPassed = null; handleOffer = async sdp => { sdpPassed = sdp; };');
  await a.ctx.handleGuestMessage({ type: 'offer', sdp: 'fake-sdp' });
  assert.equal(a.run('sdpPassed'), null);
  
  a.run('globalThis.commitCalled = false; onMlsCommit = async () => { commitCalled = true; };');
  await a.ctx.handleGuestMessage({ type: 'mls-commit', seq: 2, from: 'bob', data: 'YQ==' });
  assert.equal(a.run('commitCalled'), false);
  
  await a.ctx.handleGuestMessage({ type: 'member-joined', clientId: 'dave' });
  assert.equal(a.run('state.members.has("dave")'), false);
  
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'carol' });
});

// F-RKP-2: the admission path is the only way an MLS Add is made. A second, unreachable Add path
// (the old top-level addMember) must not return: it skipped the admission checks.
test('add_member is reached only through the host deps addMember (F-RKP-2)', async () => {
  const { readdirSync, statSync } = require('node:fs');
  const source = readFileSync(__dirname + '/app.js', 'utf8');
  assert.doesNotMatch(source, /^\s*(async\s+)?function\s+addMember\b/m, 'no top-level function addMember');
  // Every spelling counts: a call, a bracket access, an alias, an optional call, a destructure.
  const refs = [...source.matchAll(/\badd_member\b/g)].map(m => m.index);
  assert.equal(refs.length, 1, 'exactly one add_member reference in app.js');
  assert.equal([...source.matchAll(/\.add_member\(/g)].length, 1, 'and it is a plain .add_member( call');
  const props = [...source.matchAll(/^\s*addMember:\s*async\b/gm)];
  assert.equal(props.length, 1, 'exactly one addMember: deps property');
  // Inside that property: the property body ends where its own braces balance (no indentation assumed).
  const open = source.indexOf('{', source.indexOf('=>', props[0].index));
  let depth = 0, end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) { end = i; break; }
  }
  assert.ok(open > 0 && end > open, 'found the addMember: property body');
  assert.ok(refs[0] > open && refs[0] < end, 'the add_member reference is inside the addMember: deps property body');
  // E6: the brace scan above can be stretched by brace strings, so also pin the live function itself.
  const liveHost = await startedHost();
  assert.match(liveHost.calls.hostDeps.addMember.toString(), /\.add_member\(/, 'the live deps addMember contains the add_member call');
  // No other non-test client source may reach add_member.
  // F-RKP2-4: every non-test, non-generated script under client/ (any of .js .mjs .cjs .ts .mts .cts .jsx .tsx).
  const SCRIPT = /\.[cm]?[jt]sx?$/;
  // F-RKP2-5: node_modules is skipped at any depth; build output (dist, pkg, pkg-node) only at the top of client/.
  const walk = (dir, top = true) => readdirSync(dir).flatMap(name => {
    const path = dir + '/' + name;
    if (statSync(path).isDirectory()) {
      if (name === 'node_modules' || (top && /^(dist|pkg|pkg-node)$/.test(name))) return [];
      return walk(path, false);
    }
    return SCRIPT.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
  const clientFiles = walk(__dirname);
  const rel = path => 'client/' + path.slice(__dirname.length + 1);
  const relFiles = clientFiles.map(rel);
  assert.ok(clientFiles.filter(path => rel(path).startsWith('client/src/')).length > 10, 'the client/src scan found the source files');
  assert.ok(clientFiles.length >= 80, `the client scan found the source files (found ${clientFiles.length})`);
  for (const must of ['client/app.js', 'client/mls.js', 'client/crypto-worker.js', 'client/src/admission/host.ts']) {
    assert.ok(relFiles.includes(must), `the client scan includes ${must}`);
  }
  // F-RKP2-3: no comment stripping (a '/*' or '//' inside a string or regex would hide real code). Instead the
  // known prose mentions are allowlisted by their exact line text; any other add_member line is a failure.
  const ALLOWED_COMMENT_LINES = {
    'client/src/admission/host.ts': ['/** Let in: the five 1.7 checks, then `add_member` and the Welcome pair. */'],
  };
  for (const path of clientFiles) {
    const name = rel(path);
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    const hits = lines.filter(line => /\badd_member\b/.test(line));
    if (name === 'client/app.js') {
      assert.equal(hits.length, 1, 'app.js has exactly one add_member line (the deps call)');
      continue;
    }
    const allowed = ALLOWED_COMMENT_LINES[name] ?? [];
    for (const line of hits) {
      assert.ok(allowed.includes(line.trim()), `${name} must not reference add_member; unlisted line: ${line.trim()}`);
    }
  }
  for (const [name, allowedLines] of Object.entries(ALLOWED_COMMENT_LINES)) {
    const lines = readFileSync(__dirname + '/' + name.slice('client/'.length), 'utf8').split(/\r?\n/).map(line => line.trim());
    for (const allowedLine of allowedLines) {
      assert.ok(lines.includes(allowedLine), `stale allowlist entry in ${name}: ${allowedLine}`);
    }
  }
});
// S2: `from` is written by the server, so it cannot decide whether a commit is
// skipped. A foreign commit relabelled as ours must still reach MLS, or the
// server could hide a removal from one survivor and keep it on the old key.
function inGroup(a) {
  a.run(`state.groupId = new Uint8Array([1]); state.clientId = 'bob'; state.inGroup = true; state.lastSeq = 0;
    globalThis.processed = []; refreshMediaKey = async () => {};
    state.mls = { process_message: (_, data) => { processed.push(data); return { kind: 'commit', removed: true }; },
      accept_staged_commit: () => {}, reject_staged_commit: () => {} };`);
}
test('a commit relabelled as our own is still processed (S2)', async () => {
  const a = app();
  inGroup(a);
  await a.ctx.onMlsCommit({ seq: 1, from: 'bob', data: 'Yg==' });
  assert.equal(a.run('processed.length'), 1);
});
test('the echo of a commit we sent is not processed again (S2)', async () => {
  const a = app();
  inGroup(a);
  a.run(`state.ws = { readyState: 1, send() {} }; globalThis.WebSocket = { OPEN: 1 };`);
  a.ctx.send({ type: 'mls-commit', data: 'Yw==' });
  await a.ctx.onMlsCommit({ seq: 1, from: 'bob', data: 'Yw==' });
  assert.equal(a.run('processed.length'), 0);
  assert.equal(a.run('state.lastSeq'), 1);
});

// Failing-first gate for threat T2 (framework §4): the S2 control must hold when
// three or more joins land together. S2 (79d1737) is on fix/rc1-s1-s2, not on this
// branch, so these are RED here; run with LATCH_FIFTYP=1 (the fiftyp tag for JS).
// Drop the gate once fix/rc1-s1-s2 merges (owner, 2026-09-22).
const fiftyp = { skip: process.env.LATCH_FIFTYP ? false : 'fiftyp gate: set LATCH_FIFTYP=1' };
function rotatingMember(a, clientId) {
  a.run(`globalThis.processed = []; globalThis.sent = []; globalThis.WebSocket = { OPEN: 1 };
    state.groupId = new Uint8Array([1]); state.clientId = '${clientId}'; state.admin = 'alice';
    state.inGroup = true; state.lastSeq = 0; state.roomId = 'demo'; state.token = 't';
    state.ws = { readyState: 1, send(s) { sent.push(JSON.parse(s)); }, close() {} };
    let epoch = 1n, adds = 0;
    state.mls = {
      epoch: () => epoch, members: () => [],
      add_member: () => { epoch++; return { commit: new TextEncoder().encode('add' + ++adds), welcome: new Uint8Array([1]) }; },
      process_message: (_, data) => { processed.push(b64encode(data)); epoch++; return { kind: 'commit', removed: false }; },
    };
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ keyPackage: 'a3A=' }) });
    Object.assign(state.mls, mediaMlsMethods(() => epoch));`);
  useAuthority(a, a.media);
}
test('three join commits all rotate a member\'s epoch even when one is relabelled as its own (T2)', fiftyp, async () => {
  const a = app();
  rotatingMember(a, 'bob');
  // alice adds carol, dave and erin at once; the server relabels the second commit.
  const commits = [{ seq: 1, from: 'alice', data: 'Y2Fyb2w=' }, { seq: 2, from: 'bob', data: 'ZGF2ZQ==' },
    { seq: 3, from: 'alice', data: 'ZXJpbg==' }];
  for (const c of commits) await a.ctx.handleMessage({ type: 'mls-commit', ...c });
  assert.deepEqual([...a.run('processed')], commits.map(c => c.data));
  assert.deepEqual([...a.run('ops')], ['install', 'install', 'install'], 'each commit installs a new epoch key');
  assert.equal(a.run('state.lastSeq'), 3);
});
test('among three concurrent join commits the admin skips only the echoes of its own (T2)', fiftyp, async () => {
  const a = app();
  rotatingMember(a, 'alice');
  for (const id of ['carol', 'dave', 'erin']) await a.ctx.handleMessage({ type: 'member-joined', clientId: id });
  const own = a.run('sent').filter(m => m.type === 'mls-commit').map(m => m.data);
  assert.equal(own.length, 3);
  // A commit alice never sent, labelled as hers, lands between her echoes.
  const forged = 'Zm9yZ2Vk';
  const delivery = [own[0], forged, own[1], own[2]];
  for (const [i, data] of delivery.entries()) {
    await a.ctx.handleMessage({ type: 'mls-commit', seq: i + 1, from: 'alice', data });
  }
  assert.deepEqual([...a.run('processed')], [forged]);
  assert.equal(a.run('state.lastSeq'), 4);
});

// --- CALL-01 Part W: the call view the React room renders -------------------
test('call view: the pill starts securing and is verified only once the media key is installed', async () => {
  const a = keyedApp();
  const v = watch(a);
  assert.equal(v.last().security, 'securing');
  assert.equal(v.last().epoch, null);
  await a.ctx.refreshMediaKey();
  assert.equal(v.last().security, 'verified');
  assert.equal(v.last().epoch, 3);
});

test('call view: a host whose socket is open and joined is still securing until the key lands', async () => {
  const a = await startedHost();
  const v = watch(a);
  assert.equal(v.last().security, 'securing');
  await joinedHost(a);
  assert.equal(v.last().security, 'securing');
  assert.equal(v.last().role, 'host');
});

// F-a (owner 21:39): only the host and members in the group may share the room.
test('call view: the host may invite', async () => {
  const a = await startedHost();
  const v = watch(a);
  await joinedHost(a);
  assert.equal(v.last().canInvite, true);
});

test('call view: a guest who has not been let in may not invite', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  assert.equal(v.last().role, 'guest');
  assert.equal(v.last().canInvite, false);
});

test('call view: an admitted guest may invite, and loses it on a drop', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  a.calls.receive[0].onAdmitted();
  await flush();
  a.run('publish()');
  assert.equal(v.last().canInvite, true, 'after guestAdmitted');
  a.ctx.guestDropped();
  assert.equal(v.last().canInvite, false, 'after the drop');
});

// The walkthrough run: a guest let in kept "You've knocked" over the room for the whole call.
test('guest: being let in clears the knock line from the status the room shows', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  assert.equal(a.document.getElementById('status').textContent, 'waiting-early');
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  a.calls.receive[0].onAdmitted();
  await flush();
  assert.equal(a.document.getElementById('status').textContent, '');
  assert.equal(v.last().knock, null);
});

// The worker answers an install with keyReady; only that answer may verify the pill.

test('call view: a guest socket opening leaves the pill securing until the worker reports keyReady (F1)', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.sockets[0].open();
  assert.equal(v.last().security, 'securing', 'an open socket is not a media key');
  a.run('state.inGroup = true; state.groupId = new Uint8Array([1]);');
  const installed = a.ctx.refreshMediaKey();
  await flush();
  assert.equal(v.last().security, 'securing', 'a key sent but not yet ready is not verified');
  answerInstall(a.media);
  await installed;
  assert.equal(v.last().security, 'verified');
  assert.equal(v.last().epoch, 3);
});

test('call view: a host socket opening leaves the pill securing until the worker reports keyReady (F1)', async () => {
  const a = hostApp();
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachHost({ secret: new Uint8Array(16).fill(1), admission: a.admission, creatorToken: 'creator-tok' });
  a.ctx.bindControls();
  await flush();
  a.run('startMedia = async () => {};');
  const v = watch(a);
  a.sockets[0].open();
  assert.equal(v.last().security, 'securing', 'an open socket is not a media key');
  const joined = joinedHost(a);
  await flush();
  assert.equal(v.last().security, 'securing', 'a key sent but not yet ready is not verified');
  answerInstall(a.media);
  await joined;
  assert.equal(v.last().security, 'verified');
  assert.equal(v.last().epoch, 3);
});

test('call view: leaving clears the verified state', async () => {
  const a = keyedApp();
  const v = watch(a);
  await a.ctx.refreshMediaKey();
  a.ctx.leave();
  assert.equal(v.last().security, 'securing');
  assert.equal(v.last().epoch, null);
});

test('call view: every failSession reason, known or not, fails the pill and ends on the lost line', async () => {
  const reasons = ['media connection failed', 'host reconnect refused', 'signaling connection closed',
    'signaling disconnected', 'media key installation timed out', 'session ended', 'key package upload: 500',
    'a reason nobody has seen before'];
  for (const reason of reasons) {
    const a = keyedApp();
    const v = watch(a);
    await a.ctx.refreshMediaKey();
    a.ctx.failSession(new Error(reason));
    assert.equal(v.last().security, 'failed', reason);
    assert.equal(v.last().ended, 'lostLine', reason);
    assert.ok(!JSON.stringify(v.views).includes(reason), `the view never carries "${reason}"`);
  }
});

test('call view: a camera or mic refusal ends on permission', () => {
  const a = keyedApp();
  const v = watch(a);
  a.ctx.failSession(a.run(notAllowed));
  assert.equal(v.last().ended, 'permission');
});

test('toggles: mic and camera flip track.enabled and keep the same senders and transforms', () => {
  const a = keyedApp();
  a.run(`globalThis.mediaOps = [];
    const track = kind => ({ kind, enabled: true, stop() { mediaOps.push('stop:' + kind); } });
    globalThis.audio = track('audio'); globalThis.video = track('video');
    state.localStream = { getTracks: () => [audio, video] };
    const sender = t => ({ track: t, transform: { kind: t.kind },
      replaceTrack() { mediaOps.push('replaceTrack'); return Promise.resolve(); } });
    globalThis.senders = [sender(audio), sender(video)];
    globalThis.before = senders.map(s => [s.track, s.transform]);
    state.pc = { getSenders: () => senders, removeTrack() { mediaOps.push('removeTrack'); }, close() {} };`);
  const v = watch(a);
  assert.equal(v.last().mic, true);
  assert.equal(v.last().camera, true);
  a.ctx.setMic(false);
  assert.equal(a.run('audio.enabled'), false);
  assert.equal(v.last().mic, false);
  a.ctx.setMic(true);
  a.ctx.setCamera(false);
  assert.equal(a.run('video.enabled'), false);
  assert.equal(v.last().camera, false);
  a.ctx.setCamera(true);
  a.ctx.setMic(false);
  assert.equal(v.last().mic, a.run('audio.enabled'));
  assert.equal(v.last().camera, a.run('video.enabled'));
  assert.deepEqual([...a.run('mediaOps')], [], 'no stop, removeTrack or replaceTrack');
  assert.equal(a.run('senders.length'), 2);
  assert.ok(a.run('senders.every((s, i) => s.track === before[i][0] && s.transform === before[i][1])'),
    'the same senders keep the same tracks and transforms');
});

// Slice 1 (AGENTS.md §3 A): a mid-call device switch.
function deviceSwap(a, { failReplace = false } = {}) {
  a.run(`globalThis.mediaOps = []; globalThis.wsSent = [];
    const track = (kind, id) => ({ kind, id, enabled: true, readyState: 'live',
      stop() { this.readyState = 'ended'; mediaOps.push('stop:' + id); } });
    globalThis.track = track;
    globalThis.mic1 = track('audio', 'mic-1'); globalThis.cam1 = track('video', 'cam-1');
    globalThis.local = { tracks: [mic1, cam1], getTracks() { return [...this.tracks]; },
      removeTrack(t) { mediaOps.push('remove:' + t.id); this.tracks = this.tracks.filter(x => x !== t); },
      addTrack(t) { mediaOps.push('add:' + t.id); this.tracks.push(t); } };
    state.localStream = local;
    const sender = t => ({ track: t, transform: { kind: t.kind },
      replaceTrack(next) {
        mediaOps.push('replaceTrack:' + next.id);
        if (${failReplace}) return Promise.reject(new Error('InvalidModificationError'));
        this.track = next; return Promise.resolve();
      } });
    globalThis.senders = [sender(mic1), sender(cam1)];
    globalThis.transforms = senders.map(s => s.transform);
    state.ws = { readyState: 1, send(m) { wsSent.push(m); }, close() {} };
    state.pc = { getSenders: () => senders, addTrack() { mediaOps.push('addTrack'); },
      createOffer() { mediaOps.push('createOffer'); }, removeTrack() { mediaOps.push('removeTrack'); }, close() {} };`);
}

test('device switch: replaceTrack on the same sender, old track stopped, no renegotiation', async () => {
  const a = keyedApp();
  deviceSwap(a);
  const v = watch(a);
  a.ctx.setCamera(false);
  a.run(`globalThis.cam2 = track('video', 'cam-2')`);
  assert.equal(await a.ctx.replaceLocalTrack('video', a.run('cam2')), true);
  assert.deepEqual([...a.run('mediaOps')], ['replaceTrack:cam-2', 'remove:cam-1', 'stop:cam-1', 'add:cam-2']);
  assert.ok(a.run('senders[1].track === cam2 && senders[0].track === mic1'), 'the video sender carries the new camera');
  assert.ok(a.run('senders.every((s, i) => s.transform === transforms[i])'), 'each sender keeps its encode transform');
  assert.ok(a.run('state.localStream === local && local.getTracks().includes(cam2)'), 'the same stream holds the new track');
  assert.equal(a.run('cam2.enabled'), false, 'a resting camera stays resting');
  assert.equal(v.last().camera, false);
  assert.deepEqual([...a.run('wsSent')], [], 'nothing is signaled: no offer, no answer');
});

test('device switch: a refused replaceTrack stops the new track and leaves the call as it was', async () => {
  const a = keyedApp();
  deviceSwap(a, { failReplace: true });
  a.run(`globalThis.mic2 = track('audio', 'mic-2')`);
  assert.equal(await a.ctx.replaceLocalTrack('audio', a.run('mic2')), false);
  assert.deepEqual([...a.run('mediaOps')], ['replaceTrack:mic-2', 'stop:mic-2']);
  assert.ok(a.run('senders[0].track === mic1 && local.getTracks().includes(mic1) && mic1.readyState === "live"'));
});

test('device switch: a call that ends mid-swap stops the new track', async () => {
  const a = keyedApp();
  deviceSwap(a);
  a.run(`globalThis.mic2 = track('audio', 'mic-2')`);
  const swap = a.ctx.replaceLocalTrack('audio', a.run('mic2'));
  a.run('state.generation++');
  assert.equal(await swap, false);
  assert.equal(a.run('mic2.readyState'), 'ended');
  assert.ok(a.run('local.getTracks().includes(mic1)'));
});

test('device switch: before the media join there is no sender, so only the stream changes', async () => {
  const a = keyedApp();
  deviceSwap(a);
  a.run(`state.pc = null; globalThis.cam2 = track('video', 'cam-2')`);
  assert.equal(await a.ctx.replaceLocalTrack('video', a.run('cam2')), true);
  assert.deepEqual([...a.run('mediaOps')], ['remove:cam-1', 'stop:cam-1', 'add:cam-2']);
});

test('device switch: with no call, or a track of the wrong kind, the track is stopped', async () => {
  const a = keyedApp();
  deviceSwap(a);
  a.run(`globalThis.odd = track('audio', 'odd')`);
  assert.equal(await a.ctx.replaceLocalTrack('video', a.run('odd')), false);
  a.run(`state.localStream = null; globalThis.cam2 = track('video', 'cam-2')`);
  assert.equal(await a.ctx.replaceLocalTrack('video', a.run('cam2')), false);
  assert.deepEqual([...a.run('mediaOps')], ['stop:odd', 'stop:cam-2']);
});

test('toggles: with no local stream yet, mic and camera are unavailable', () => {
  const a = keyedApp();
  const v = watch(a);
  assert.equal(v.last().mic, null);
  assert.equal(v.last().camera, null);
  assert.doesNotThrow(() => a.ctx.setMic(false));
});

test('endings: the host stepping out ends on left', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const v = watch(a);
  a.ctx.stepOut();
  assert.equal(v.last().ended, 'left');
  assert.equal(a.run('state.ws'), null);
});

test('endings: a guest stepping out ends on left, not the gate', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.ctx.stepOut();
  assert.equal(v.last().ended, 'left');
  assert.equal(a.calls.onState.length, 0);
});

test('endings: a room-full refusal on close ends on full without a re-knock', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.sockets[0].readyState = 3;
  a.sockets[0].onclose({ code: 1008, reason: 'duplicate clientId or room full' });
  await flush();
  assert.equal(a.sockets.length, 1, 'a full room is not re-knocked');
  assert.equal(v.last().ended, 'full');
  assert.equal(a.calls.onState.length, 0);
  assert.ok(!JSON.stringify(v.views).includes('duplicate clientId'), 'the close reason never reaches the view');
});

test('endings: a no-host refusal still goes back to the gate, with no card', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.sockets[0].readyState = 3;
  a.sockets[0].onclose({ code: 1008, reason: 'no-host' });
  await flush();
  assert.equal(v.last().ended, null);
  assert.equal(a.calls.onState[0].reason, 'no-host');
});

test('endings: a guest failSession ends on the lost line', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.ctx.failSession(new Error('worker exploded'));
  assert.equal(v.last().ended, 'lostLine');
  assert.equal(v.last().security, 'failed');
});

// The name and the camera come from the pre-join (C1); a guest mounted
// without them never asks for the camera, never knocks and ends on the lost line.
test('guest: no knock without the pre-join media and name', async () => {
  const a = guestApp();
  let asked = 0;
  a.ctx.navigator.mediaDevices.getUserMedia = async () => { asked++; return { getTracks: () => [] }; };
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: update => a.calls.onState.push(update) });
  const v = watch(a);
  a.ctx.bindControls();
  await flush();
  await flush();
  assert.equal(asked, 0);
  assert.equal(a.calls.knock.length, 0, 'no knock without a name');
  assert.equal(a.sockets.length, 0);
  assert.equal(a.calls.onState.length, 0);
  assert.equal(v.last().ended, 'lostLine');
});

test('guest: no knock when the pre-join hands over media with a blank name', async () => {
  const a = guestApp();
  a.document.getElementById('room').value = 'demo';
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: update => a.calls.onState.push(update) });
  a.ctx.attachMedia({ stream: { getTracks: () => [{ stop() {} }] }, name: '' });
  const v = watch(a);
  a.ctx.bindControls();
  await flush();
  await flush();
  assert.equal(a.calls.knock.length, 0, 'no knock without a name');
  assert.equal(a.sockets.length, 0);
  assert.equal(v.last().ended, 'lostLine');
});

test('people: the host is "Host" to itself and sees admitted guests by the name they knocked with', async () => {
  const a = await startedHost();
  const id = await joinedHost(a);
  const v = watch(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.ctx.answerKnock('01', 'letIn');
  await flush();
  await a.ctx.handleHostMessage({ type: 'member-joined', clientId: 'guest9' });
  await a.ctx.handleHostMessage({ type: 'member-joined', clientId: 'stranger' });
  assert.deepEqual(v.last().people, [
    { id, name: 'Host', isYou: true, role: 'host' },
    { id: 'guest9', name: 'HostName', isYou: false, role: 'guest' },
    { id: 'stranger', isYou: false, role: 'guest' },
  ]);
});

test('people: a guest sees itself by name and everyone else unnamed', async () => {
  const a = await startedGuest();
  a.run("state.inGroup = true; state.members = new Set(['guest1', 'hostA'])");
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'member-joined', clientId: 'guestB' });
  assert.deepEqual(v.last().people, [
    { id: 'guest1', name: 'Ada', isYou: true, role: 'guest' },
    { id: 'hostA', isYou: false, role: 'guest' },
    { id: 'guestB', isYou: false, role: 'guest' },
  ]);
  assert.equal(v.last().role, 'guest');
});

test('people: a guest still waiting to be let in sees only itself', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: ['hostA', 'guestB'], seq: 0 });
  const v = watch(a);
  assert.deepEqual(v.last().people, [{ id: 'guest1', name: 'Ada', isYou: true, role: 'guest' }]);
});

test('waiting room: the host sees each knock and answers it from the panel as from the prompt', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const v = watch(a);
  assert.deepEqual(v.last().waiting, []);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  assert.deepEqual(v.last().waiting, [{ key: '01', name: 'HostName', busy: false }]);
  a.ctx.answerKnock('01', 'deny');
  await flush();
  assert.equal(a.calls.deny.length, 1);
  assert.equal(a.calls.deny[0].clientId, 'guest9');
  assert.deepEqual(v.last().waiting, []);
  assert.ok(a.created.find(el => el.className === 'host-knock').removed, 'the prompt goes with it');
});

test('waiting room: a withdrawn knock leaves the list, and a guest never sees one', async () => {
  const h = await startedHost();
  await joinedHost(h);
  const v = watch(h);
  await h.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  h.ctx.hostWithdrawn({ knock: { knockId: 'AQ==' } });
  assert.deepEqual(v.last().waiting, []);
  const g = await startedGuest();
  assert.deepEqual(watch(g).last().waiting, []);
});

test('waiting room: a per-guest Let in failure keeps the row with the retry line', async () => {
  const a = await startedHost({ hostAdmission: {
    present: async k => ({ clientId: k.clientId, knockId: k.knockId, name: 'Retry Ann' }),
    letIn: async () => 'retry', notNow: async () => {}, deny: async () => {}, seen: () => false,
  } });
  await joinedHost(a);
  const v = watch(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  a.ctx.answerKnock('01', 'letIn');
  await flush();
  assert.deepEqual(v.last().waiting, [{ key: '01', name: 'Retry Ann', busy: false, retry: 'Try Let in again.' }]);
});

test('host: knock prompts go to the notices slot, not the stage', async () => {
  const a = await startedHost();
  await joinedHost(a);
  await a.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  const prompt = a.created.find(el => el.className === 'host-knock');
  assert.ok((a.document.getElementById('notices').kids || []).includes(prompt));
  assert.ok(!(a.document.getElementById('grid').kids || []).includes(prompt));
});

// P-S D1 items 6-7: a no-media-slot refusal (admitted without media) is not
// fatal. The client keeps its membership and retries media-join on each
// member-left until a slot frees.
test('guest: no-media-slot is not fatal and member-left retries media-join', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  a.calls.receive[0].onAdmitted();
  await flush();
  const socket = a.sockets[0];
  socket.sent.length = 0;
  await assert.doesNotReject(a.ctx.handleGuestMessage({ type: 'error', code: 'no-media-slot', error: 'no media slot free' }), 'no-media-slot must not throw');
  assert.equal(socket.readyState, 1, 'a no-media-slot refusal must not end the guest session');
  assert.equal(a.run('state.inGroup'), true, 'the guest keeps its membership and roster');
  assert.match(a.document.getElementById('status').textContent, /no media slot/i);
  await a.ctx.handleGuestMessage({ type: 'member-left', clientId: 'bob' });
  assert.ok(socket.sent.some(m => m.type === 'media-join'), 'member-left retries media-join');
});

// P-S D1 item 7 (G-D1-4): the host's no-media-slot gets its own branch — it is
// never a welcome refusal, removes nobody and rolls back nothing.
test('host: no-media-slot keeps the session, removes nobody, and retries on member-left', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const socket = a.sockets[0];
  socket.sent.length = 0;
  await assert.doesNotReject(a.ctx.handleHostMessage({ type: 'error', code: 'no-media-slot', error: 'no media slot free' }), 'no-media-slot must not throw');
  assert.equal(a.run('state.inGroup'), true, 'the host session survives');
  assert.ok(!socket.sent.some(m => m.type === 'mls-commit'), 'no removal commit went out');
  assert.equal(a.mlsCalls.remove.length, 0, 'remove_member was never called');
  await a.ctx.handleHostMessage({ type: 'member-left', clientId: 'bob' });
  assert.ok(socket.sent.some(m => m.type === 'media-join'), 'member-left retries media-join');
});

// --- INV-01 Milestone M2 Client Admission & Synchronization Tests -----------

test('guest: knock payload includes invite credentials when attached', async () => {
  const invite = { inviteId: 'inv-id-123456789012', inviteSecret: 'inv-sec-1234567890123456789012345678901' };
  const a = await startedGuest({ attachGuest: { invite } });
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  const knock = a.sockets[0].sent.find(m => m.type === 'knock');
  assert.ok(knock, 'guest sends knock message');
  assert.deepEqual(knock.knock.invite, invite, 'knock payload includes invite credentials');
});

test('guest: invite-invalid outcome transitions to gate without automatic re-knock', async () => {
  const invalid = { reason: 'invite-invalid', message: 'This invite link is no longer valid', label: 'Server said', effect: 'gate' };
  const a = await startedGuest({ outcomeResult: invalid });
  const handling = a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'invite-invalid' } });
  a.ctx.guestDropped(); // Server drops guest socket upon refusal
  await handling;
  await flush();
  assert.equal(a.sockets.length, 1, 'invite-invalid outcome suppresses re-knock');
  assert.equal(a.calls.onState.length, 1);
  assert.equal(a.calls.onState[0].phase, 'gate');
  assert.equal(a.calls.onState[0].reason, 'invite-invalid');
  assert.match(a.document.getElementById('status').textContent, /This invite link is no longer valid/);
});

test('host: sends invite-create on first join and stores invite on invite-created', async () => {
  const a = await startedHost();
  const socket = a.sockets[0];
  await joinedHost(a);
  const createMsg = socket.sent.find(m => m.type === 'invite-create');
  assert.ok(createMsg, 'host sends invite-create on first join');
  assert.equal(a.run('state.host.invite'), null);
  assert.equal(a.run('state.host.liveSecret'), false);

  await a.ctx.handleHostMessage({
    type: 'invite-created',
    invite: { inviteId: 'test-inv-id-1234567890', inviteSecret: 'test-inv-sec-1234567890123456789012345678901' },
  });
  assert.equal(a.run('state.host.invite.inviteId'), 'test-inv-id-1234567890');
  assert.equal(a.run('state.host.invite.inviteSecret'), 'test-inv-sec-1234567890123456789012345678901');
  assert.equal(a.run('state.host.liveSecret'), true);
});

test('host: rotateInvite sends invite-revoke with all:true then invite-create on ack', async () => {
  const a = await startedHost();
  const socket = a.sockets[0];
  await joinedHost(a);
  socket.sent.length = 0;

  a.run('globalThis.__latchLegacy.rotateInvite()');
  assert.equal(a.run('state.host.rotatePending'), true);
  const revokeMsg = socket.sent.find(m => m.type === 'invite-revoke');
  assert.ok(revokeMsg, 'rotate sends invite-revoke');
  assert.equal(revokeMsg.all, true);

  socket.sent.length = 0;
  await a.ctx.handleHostMessage({ type: 'invite-revoked', inviteId: '*' });
  const createMsg = socket.sent.find(m => m.type === 'invite-create');
  assert.ok(createMsg, 'receiving invite-revoked sends invite-create during rotate');

  await a.ctx.handleHostMessage({
    type: 'invite-created',
    invite: { inviteId: 'new-id-12345678901234', inviteSecret: 'new-sec-1234567890123456789012345678901' },
  });
  assert.equal(a.run('state.host.rotatePending'), false);
  assert.equal(a.run('state.host.liveSecret'), true);
  assert.equal(a.run('state.host.invite.inviteId'), 'new-id-12345678901234');
});

test('host: revokeAllInvites sends invite-revoke with all:true and clears active invite', async () => {
  const a = await startedHost();
  const socket = a.sockets[0];
  await joinedHost(a);
  await a.ctx.handleHostMessage({
    type: 'invite-created',
    invite: { inviteId: 'id1', inviteSecret: 'sec1' },
  });
  assert.ok(a.run('state.host.invite'));

  socket.sent.length = 0;
  a.run('globalThis.__latchLegacy.revokeAllInvites()');
  assert.equal(a.run('state.host.rotatePending'), false);
  const revokeMsg = socket.sent.find(m => m.type === 'invite-revoke');
  assert.ok(revokeMsg);
  assert.equal(revokeMsg.all, true);

  await a.ctx.handleHostMessage({ type: 'invite-revoked', inviteId: '*' });
  assert.equal(a.run('state.host.invite'), null);
  assert.equal(a.run('state.host.liveSecret'), false);
});

test('host: Invariant 8 FIFO delivery - knock-withdrawn removes prompt before invite-revoked', async () => {
  const a = await startedHost();
  await joinedHost(a);
  await a.ctx.handleHostMessage({
    type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' },
  });
  assert.equal(a.run('state.host.prompts.size'), 1);

  // Invariant 8: server delivers knock-withdrawn before invite-revoked
  await a.ctx.handleHostMessage({
    type: 'knock-withdrawn', clientId: 'guest9',
    knock: { knockId: 'AQ==' },
  });
  assert.equal(a.run('state.host.prompts.size'), 0, 'prompt was removed by knock-withdrawn');

  await a.ctx.handleHostMessage({ type: 'invite-revoked', inviteId: '*' });
  assert.equal(a.run('state.host.prompts.size'), 0);
});

test('host: RR4 reclaim without liveSecret triggers automatic Rotate', async () => {
  const a = await startedHost();
  const socket = a.sockets[0];
  const id = await joinedHost(a);
  // Simulate initial invite-created to set liveSecret = true
  await a.ctx.handleHostMessage({
    type: 'invite-created',
    invite: { inviteId: 'orig-id', inviteSecret: 'orig-sec' },
  });
  assert.equal(a.run('state.host.liveSecret'), true);

  // Simulate loss of liveSecret
  a.run('state.host.liveSecret = false;');
  socket.sent.length = 0;

  // Host reconnects and receives joined
  await a.ctx.handleHostMessage({
    type: 'joined', admin: id, token: 'sess-tok2', members: [id], seq: 0,
  });

  // Host must automatically invoke Rotate (invite-revoke with all:true)
  assert.equal(a.run('state.host.rotatePending'), true);
  const revokeMsg = socket.sent.find(m => m.type === 'invite-revoke');
  assert.ok(revokeMsg, 'reclaim without liveSecret triggers rotate invite-revoke');
  assert.equal(revokeMsg.all, true);
});

test('host: Invariant V10 - invite operations never emit mls-commit, never bump epoch, and never transmit S', async () => {
  const a = await startedHost();
  const socket = a.sockets[0];
  await joinedHost(a);
  socket.sent.length = 0;

  // Trigger rotate
  a.run('globalThis.__latchLegacy.rotateInvite()');
  await a.ctx.handleHostMessage({ type: 'invite-revoked', inviteId: '*' });
  await a.ctx.handleHostMessage({
    type: 'invite-created',
    invite: { inviteId: 'v10-id', inviteSecret: 'v10-sec' },
  });

  // Trigger revoke all
  a.run('globalThis.__latchLegacy.revokeAllInvites()');
  await a.ctx.handleHostMessage({ type: 'invite-revoked', inviteId: '*' });

  // Assert no mls-commit or mls-welcome messages were sent
  const commitMsgs = socket.sent.filter(m => m.type === 'mls-commit' || m.type === 'mls-welcome');
  assert.equal(commitMsgs.length, 0, 'invite operations must not send mls-commit or mls-welcome');
  assert.equal(a.mlsCalls.add.length, 0, 'invite operations must not add MLS members');
  assert.equal(a.mlsCalls.remove.length, 0, 'invite operations must not remove MLS members');

  // Assert room secret S is never included in any signaling message
  for (const msg of socket.sent) {
    const raw = JSON.stringify(msg);
    assert.ok(!Object.hasOwn(msg, 'secret'), 'room secret S must never be sent over signaling');
    assert.ok(!raw.includes('secretText'), 'secretText must not be leaked');
  }
});

// SCREEN-01 step 11 (design 2.2): the share senders get their encode transform
// from handleOffer, before any track, and startShare never sends without it.
function shareApp(mids, extra) {
  const a = app(extra);
  a.run(`globalThis.events = [];
    globalThis.RTCRtpScriptTransform = function (worker, options) { this.worker = worker; this.options = options; };
    state.authority = { worker: () => ({}) };
    state.localStream = { getTracks: () => [] };
    state.ws = { readyState: 1, send() {} };
    globalThis.txs = ${JSON.stringify(mids)}.map(mid => ({ mid, direction: 'recvonly', sender: {
      track: null, transform: null,
      replaceTrack(track) { events.push('replace:' + mid + ':' + (track ? track.id : null)); return Promise.resolve(); },
    } }));
    state.pc = {
      iceGatheringState: 'complete',
      setRemoteDescription: async () => { events.push('srd'); },
      getTransceivers: () => txs,
      getSenders: () => txs.map(t => t.sender),
      addTrack: () => ({}),
      createAnswer: async () => {
        events.push('answer:' + txs.filter(t => t.sender.transform).map(t => t.mid).join(','));
        return { type: 'answer', sdp: 'answer-sdp' };
      },
      setLocalDescription: async desc => { state.pc.localDescription = desc; },
      addEventListener() {},
    };
    globalThis.shareStream = (...kinds) => ({
      getAudioTracks: () => kinds.filter(k => k === 'audio').map(k => ({ id: 'share-' + k })),
      getVideoTracks: () => kinds.filter(k => k === 'video').map(k => ({ id: 'share-' + k })),
    });`);
  return a;
}
const SHARE_MIDS = ['audio', 'video', 'r0a', 'r0v', 'sa', 'sv', 's0a', 's0v', 'sva', 'sa1'];
const shareTx = (a, mid) => a.run(`txs.find(t => t.mid === ${JSON.stringify(mid)})`);

test('SCREEN-01: handleOffer attaches the encode transform to sa and sv only, before createAnswer', async () => {
  const a = shareApp(SHARE_MIDS);
  await a.ctx.handleOffer('offer-sdp');
  assert.deepEqual([...a.run('events')], ['srd', 'answer:sa,sv']);
  for (const mid of ['sa', 'sv']) {
    assert.equal(shareTx(a, mid).direction, 'sendonly', mid);
    assert.equal(shareTx(a, mid).sender.transform.options.operation, 'encode', mid);
  }
  for (const mid of ['audio', 'video', 'r0a', 'r0v', 's0a', 's0v', 'sva', 'sa1']) {
    assert.equal(shareTx(a, mid).direction, 'recvonly', `${mid}: exact mid match, never a prefix`);
    assert.equal(shareTx(a, mid).sender.transform, null, mid);
  }
});

test('SCREEN-01: a re-offer keeps the share transforms (attach is idempotent)', async () => {
  const a = shareApp(SHARE_MIDS);
  await a.ctx.handleOffer('offer-sdp');
  const first = shareTx(a, 'sv').sender.transform;
  assert.ok(first);
  await a.ctx.handleOffer('offer-sdp');
  assert.equal(shareTx(a, 'sv').sender.transform, first);
});

test('SCREEN-01: startShare puts the share tracks on sa and sv once both have a transform', async () => {
  const a = shareApp(SHARE_MIDS);
  await a.ctx.handleOffer('offer-sdp');
  a.run('events.length = 0');
  await a.ctx.startShare(a.run(`shareStream('audio', 'video')`));
  assert.deepEqual([...a.run('events')].sort(), ['replace:sa:share-audio', 'replace:sv:share-video']);
});

test('SCREEN-01: startShare with no audio track sends video on sv and nothing on sa', async () => {
  const a = shareApp(SHARE_MIDS);
  await a.ctx.handleOffer('offer-sdp');
  a.run('events.length = 0');
  await a.ctx.startShare(a.run(`shareStream('video')`));
  assert.deepEqual([...a.run('events')].sort(), ['replace:sa:null', 'replace:sv:share-video']);
});

for (const [name, setup] of [
  ['sa has no transform', a => { shareTx(a, 'sa').sender.transform = null; }],
  ['sv has no transform', a => { shareTx(a, 'sv').sender.transform = null; }],
  ['the offer has no share lines', a => { a.run(`txs = txs.filter(t => t.mid !== 'sa' && t.mid !== 'sv')`); }],
]) {
  test(`SCREEN-01: startShare refuses and calls no replaceTrack when ${name}`, async () => {
    const a = shareApp(SHARE_MIDS);
    await a.ctx.handleOffer('offer-sdp');
    setup(a);
    a.run('events.length = 0');
    await assert.rejects(a.ctx.startShare(a.run(`shareStream('audio', 'video')`)), /share encode transform missing/);
    assert.deepEqual([...a.run('events')], []);
  });
}

// SCREEN-01 step 12 (2.1 items 1-3, 2.7 notice state, kit A4 and K-3): capture.
// getDisplayMedia and the version read are stubs; a picked stream is its reported
// surface plus its tracks. The share view is what app.js publishes to the room.
const CHROME = { brand: 'Google Chrome', version: '131.0.6778.86' };
const DISPLAY_OPTIONS = {
  video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } },
  audio: { restrictOwnAudio: true }, selfBrowserSurface: 'exclude', systemAudio: 'exclude',
  windowAudio: 'window', displaySurface: 'browser', surfaceSwitching: 'exclude',
};
const SCREEN_NOTE = { id: 'share-note-screen', text: 'Whole screens are shared without sound.' };
const HINT_NOTE = { id: 'share-note-window', text: "Pick a different window, and switch on 'Also share app audio' for sound." };
const WITHOUT_SOUND = 'Sharing without sound';
const WINDOW_LINE = "This window's sound can't be shared on its own here.";
const TAB_LINE = `${WINDOW_LINE} You can share a browser tab instead to include its sound.`;
const SCREEN_NOTICE = "Sharing your whole screen shows your notifications, and its sound isn't shared. Share a tab or window instead?";

function picked(surface, audio, log = []) {
  const track = (kind, label, settings) => ({
    kind, id: `share-${kind}`, label, readyState: 'live',
    stop() { this.readyState = 'ended'; log.push(`stop:${kind}`); },
    getSettings: () => ({ ...settings }),
  });
  const all = [track('video', 'screen:0', surface ? { displaySurface: surface } : {})];
  if (audio) all.push(track('audio', audio.label, 'restrictOwnAudio' in audio ? { restrictOwnAudio: audio.restrictOwnAudio } : {}));
  let tracks = [...all];
  return {
    all,
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    removeTrack: t => { tracks = tracks.filter(x => x !== t); },
    addTrack: t => { tracks.push(t); },
  };
}

async function captureApp({ slots = 2, capture = true, read = 'resolved', browser = CHROME, listed = false } = {}) {
  const calls = [], picks = [], log = [];
  const mediaDevices = capture ? { getDisplayMedia(options) { calls.push(options); return picks.shift()(); } } : {};
  const versions = read === 'resolved' ? Promise.resolve({ fullVersionList: [{ brand: 'Chromium', version: browser.version }, browser] })
    : read === 'rejected' ? Promise.reject(new Error('unreadable')) : new Promise(() => {});
  versions.catch(() => {});
  const a = shareApp(SHARE_MIDS, { navigator: { mediaDevices, userAgentData: { getHighEntropyValues: () => versions } } });
  // A grid that records its media elements, for T-B3 and T-U2.
  a.run(`globalThis.MediaStream = function (tracks) { this.tracks = tracks; };
    globalThis.grid = $('grid'); grid.kids = [];
    grid.appendChild = el => { grid.kids.push(el); el.isConnected = true; };
    grid.replaceChildren = () => { for (const el of grid.kids) el.isConnected = false; grid.kids = []; };
    document.createElement = tag => ({ tag, hidden: false, isConnected: false, srcObject: null,
      remove() { this.isConnected = false; grid.kids = grid.kids.filter(k => k !== this); } });`);
  await a.ctx.handleOffer('offer-sdp');
  a.ctx.record = entry => log.push(entry);
  a.run(`state.clientId = 'alice'; state.ws.send = m => record(JSON.parse(m).type); events.length = 0;
    globalThis.views = []; state.view = v => views.push(v);
    globalThis.exits = []; globalThis.realLeave = leave; globalThis.realEnd = end; leave = () => exits.push('leave'); failSession = () => exits.push('failSession');
    end = kind => exits.push('end:' + kind);`);
  if (listed) a.run(`WINDOW_AUDIO_VERSIONS.add(${JSON.stringify(`${browser.brand} ${browser.version}`)})`);
  await flush();
  if (slots !== undefined) await a.ctx.handleHostMessage({ type: 'media-ready', ...(slots === null ? {} : { shareSlots: slots }) });
  return {
    a, calls, log,
    share: () => JSON.parse(a.run('JSON.stringify(views.at(-1)?.share ?? null)')),
    pick: stream => picks.push(() => Promise.resolve(stream)),
    fail: error => picks.push(() => Promise.reject(error)),
    hold: () => new Promise(ready => picks.push(() => new Promise(resolve => ready(resolve)))),
    starts: () => log.filter(e => e === 'share-start').length,
  };
}

for (const [name, opts] of [
  ['shareSlots is 0', { slots: 0 }],
  ['shareSlots is absent', { slots: null }],
  ['getDisplayMedia is absent (A4)', { capture: false }],
]) {
  test(`SCREEN-01 T-B2: no share button and no getDisplayMedia when ${name}`, async () => {
    const c = await captureApp(opts);
    assert.equal(c.share(), null, 'the room gets no share button');
    await assert.doesNotReject(c.a.ctx.shareScreen());
    assert.equal(c.calls.length, 0, 'getDisplayMedia is never reached');
    assert.equal(c.starts(), 0, 'no share-start');
  });
}

test('SCREEN-01 T-B2: media-ready on the guest path announces the share slots too', async () => {
  const c = await captureApp({ slots: undefined });
  c.a.run('state.inGroup = true');
  await c.a.ctx.handleGuestMessage({ type: 'media-ready', shareSlots: 1 });
  assert.notEqual(c.share(), null);
});

test('SCREEN-01 T-B2: the whole-screen line describes the share button before the picker opens', async () => {
  const c = await captureApp();
  assert.deepEqual(c.share().notes, [SCREEN_NOTE]);
  assert.equal(c.share().pending, false);
  assert.equal(c.calls.length, 0);
});

for (const [name, opts, notes] of [
  ['a listed Chrome version', { listed: true }, [SCREEN_NOTE, HINT_NOTE]],
  ['an unlisted version', { listed: false }, [SCREEN_NOTE]],
  ['another brand, even with its version string listed', { listed: true, browser: { brand: 'Brave', version: CHROME.version } }, [SCREEN_NOTE]],
  ['a version read still pending', { listed: true, read: 'pending' }, [SCREEN_NOTE]],
  ['a version read that rejected', { listed: true, read: 'rejected' }, [SCREEN_NOTE]],
]) {
  test(`SCREEN-01 T-B2 (K-3): the app-audio hint on ${name}`, async () => {
    const c = await captureApp(opts);
    assert.deepEqual(c.share().notes, notes);
  });
}

test('SCREEN-01 T-B2/T-B4: getDisplayMedia is called with exactly the 2.1 options', async () => {
  const c = await captureApp();
  c.pick(picked('browser'));
  await c.a.ctx.shareScreen();
  assert.equal(c.calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls[0])), DISPLAY_OPTIONS);
});

test('SCREEN-01: captured share video has the detail hint before attachment', async () => {
  const c = await captureApp();
  const stream = picked('browser');
  const video = stream.getVideoTracks()[0];
  const attached = [];
  shareTx(c.a, 'sv').sender.replaceTrack = track => {
    attached.push({ track, hint: track.contentHint });
    return Promise.resolve();
  };
  c.pick(stream);
  await c.a.ctx.shareScreen();
  assert.equal(attached.length, 1);
  assert.equal(attached[0].track, video);
  assert.equal(attached[0].hint, 'detail');
});

for (const name of ['NotAllowedError', 'InvalidStateError', 'AbortError']) {
  test(`SCREEN-01 T-B2: a picker that rejects with ${name} sends no share-start and the call goes on`, async () => {
    const c = await captureApp();
    c.fail(Object.assign(new Error('no capture'), { name }));
    await assert.doesNotReject(c.a.ctx.shareScreen());
    assert.equal(c.calls.length, 1);
    assert.equal(c.starts(), 0);
    assert.deepEqual([...c.a.run('exits')], [], 'never leave(), failSession() or end()');
    assert.notEqual(c.a.run('state.ws'), null);
    assert.equal(c.share().pending, false, 'the share UI resets');
  });
}

test('SCREEN-01 T-B2: a stream with no audio track goes ahead video only, "Sharing without sound"', async () => {
  const c = await captureApp();
  c.pick(picked('browser'));
  await assert.doesNotReject(c.a.ctx.shareScreen());
  assert.equal(c.starts(), 1);
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:null', 'replace:sv:share-video']);
  assert.equal(c.share().withoutSound, WITHOUT_SOUND);
  assert.equal(c.share().windowLine, null);
  assert.equal(c.share().pending, true, 'sharePending holds while the share runs');
});

test('SCREEN-01 T-B2 (D3): a double click calls getDisplayMedia once and sends one share-start', async () => {
  const c = await captureApp();
  const held = c.hold();
  const first = c.a.ctx.shareScreen();
  assert.equal(c.share().pending, true, 'the button is disabled while the picker is open');
  const second = c.a.ctx.shareScreen();
  (await held)(picked('browser'));
  await Promise.all([first, second]);
  assert.equal(c.calls.length, 1);
  assert.equal(c.starts(), 1);
});

for (const stop of ['browser', 'button']) {
  test(`SCREEN-01: share Stop race via ${stop} sends no stale share-start`, async () => {
    const c = await captureApp();
    const stream = picked('browser');
    const video = stream.getVideoTracks()[0];
    const sender = shareTx(c.a, 'sv').sender;
    let resolveAttach;
    const attached = new Promise(resolve => { resolveAttach = resolve; });
    sender.replaceTrack = track => {
      sender.track = track;
      return track === video ? attached : Promise.resolve();
    };
    c.pick(stream);
    const start = c.a.ctx.shareScreen();
    await flush();
    assert.equal(sender.track, video, 'the first attachment is waiting');
    if (stop === 'browser') {
      video.readyState = 'ended';
      video.onended();
    } else {
      c.a.ctx.stopSharing();
    }
    resolveAttach();
    await start;
    assert.deepEqual(c.log.filter(type => type.startsWith('share-')), ['share-stop']);
  });
}

test('SCREEN-01: share Stop race failure preserves a newer share', async () => {
  const c = await captureApp();
  const first = picked('browser');
  const second = picked('browser');
  const sender = shareTx(c.a, 'sv').sender;
  let rejectAttach;
  const attached = new Promise((resolve, reject) => { rejectAttach = reject; });
  sender.replaceTrack = track => {
    sender.track = track;
    return track === first.getVideoTracks()[0] ? attached : Promise.resolve();
  };
  c.pick(first);
  const start = c.a.ctx.shareScreen();
  await flush();
  assert.equal(sender.track, first.getVideoTracks()[0], 'the first attachment is waiting');
  c.a.ctx.stopSharing();
  c.pick(second);
  await c.a.ctx.shareScreen();
  rejectAttach(new Error('first attachment failed'));
  await start;
  assert.equal(c.a.run('state.share?.stream'), second);
  assert.equal(second.getVideoTracks()[0].readyState, 'live');
  assert.equal(sender.track, second.getVideoTracks()[0]);
  assert.deepEqual(c.log.filter(type => type.startsWith('share-')), ['share-stop', 'share-start']);
});

test('SCREEN-01 T-B2 (06:38): a monitor share has its audio stopped before share-start; the notice carries the sound clause', async () => {
  const c = await captureApp({ listed: true });
  c.pick(picked('monitor', { label: 'Application Audio', restrictOwnAudio: true }, c.log));
  await c.a.ctx.shareScreen();
  assert.deepEqual(c.log, ['stop:audio', 'share-start']);
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:null', 'replace:sv:share-video'], 'sa stays empty');
  assert.equal(c.share().notice, SCREEN_NOTICE);
  assert.equal(c.share().withoutSound, WITHOUT_SOUND);
});

for (const code of ['no-share-slot', 'share-rate', 'no-media-slot', 'guest-share-disabled']) {
  for (const path of ['host', 'guest']) {
    test(`SCREEN-01 T-B2: a ${code} refusal on the ${path} path stops every share track and is not fatal`, async () => {
      const c = await captureApp({ listed: true });
      const stream = picked('window', { label: 'Application Audio', restrictOwnAudio: true });
      c.pick(stream);
      await c.a.ctx.shareScreen();
      c.a.run('events.length = 0; state.inGroup = true');
      const handler = path === 'host' ? c.a.ctx.handleHostMessage : c.a.ctx.handleGuestMessage;
      await assert.doesNotReject(handler({ type: 'error', code, error: 'refused', clientId: 'alice' }));
      assert.deepEqual(stream.all.map(t => t.readyState), ['ended', 'ended']);
      assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:null', 'replace:sv:null']);
      assert.equal(c.share().pending, false);
      assert.equal(c.share().refused, code);
      assert.equal(c.share().withoutSound, null);
      assert.equal(c.a.run('state.noMediaSlot'), undefined, 'not the member media-slot branch');
      assert.deepEqual([...c.a.run('exits')], []);
    });
  }
}

// Step-12 ruling (no-share-slot and share-rate with no share in hand): a
// refusal that lands after the share has ended is logged and ignored, never fatal.
for (const code of ['no-share-slot', 'share-rate', 'guest-share-disabled']) {
  for (const path of ['host', 'guest']) {
    test(`SCREEN-01 T-B2: a stale ${code} refusal on the ${path} path, after the share has ended, never ends the session`, async () => {
      const s = await sharingApp();
      s.a.ctx.stopSharing();
      const handler = path === 'host' ? s.a.ctx.handleHostMessage : s.a.ctx.handleGuestMessage;
      await assert.doesNotReject(handler({ type: 'error', code, error: 'refused', clientId: 'alice' }));
      assert.deepEqual([...s.a.run('exits')], []);
      assert.equal(s.share().refused, null, 'nothing shown for a share already gone');
    });
  }
}

// T-B4: the window-audio check (2.1, rev 6 and 7.1; N5, N6) and the window line (2.7, n7).
test('SCREEN-01 T-B4: Application Audio on a window, restrictOwnAudio true, listed version: sent on sa', async () => {
  const c = await captureApp({ listed: true });
  const stream = picked('window', { label: 'Application Audio', restrictOwnAudio: true });
  c.pick(stream);
  await c.a.ctx.shareScreen();
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:share-audio', 'replace:sv:share-video']);
  assert.equal(stream.all[1].readyState, 'live');
  assert.equal(c.share().withoutSound, null);
  assert.equal(c.share().windowLine, null);
});

test('SCREEN-01 T-B4: a tab share keeps its audio on any version', async () => {
  const c = await captureApp({ listed: false });
  c.pick(picked('browser', { label: 'Tab audio' }));
  await c.a.ctx.shareScreen();
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:share-audio', 'replace:sv:share-video']);
  assert.equal(c.share().withoutSound, null);
});

const APP_AUDIO = { label: 'Application Audio', restrictOwnAudio: true };
for (const [name, surface, audio, opts, windowLine] of [
  ["'System Audio' (Chrome's fallback)", 'window', { ...APP_AUDIO, label: 'System Audio' }, { listed: true }, TAB_LINE],
  ['an empty label', 'window', { ...APP_AUDIO, label: '' }, { listed: true }, TAB_LINE],
  ['another label', 'window', { ...APP_AUDIO, label: 'Speakers' }, { listed: true }, TAB_LINE],
  ['a label that only contains it', 'window', { ...APP_AUDIO, label: 'Application Audio (1)' }, { listed: true }, TAB_LINE],
  ['the label in another case', 'window', { ...APP_AUDIO, label: 'application audio' }, { listed: true }, TAB_LINE],
  ['restrictOwnAudio false', 'window', { ...APP_AUDIO, restrictOwnAudio: false }, { listed: true }, TAB_LINE],
  ['restrictOwnAudio absent', 'window', { label: 'Application Audio' }, { listed: true }, TAB_LINE],
  ['a version not on the list', 'window', APP_AUDIO, { listed: false }, TAB_LINE],
  ['a version read still pending', 'window', APP_AUDIO, { listed: true, read: 'pending' }, WINDOW_LINE],
  ['a version read that rejected', 'window', APP_AUDIO, { listed: true, read: 'rejected' }, WINDOW_LINE],
  ['a surface that is not reported', undefined, APP_AUDIO, { listed: true }, null],
]) {
  test(`SCREEN-01 T-B4: audio stopped before share-start for ${name}`, async () => {
    const c = await captureApp(opts);
    c.pick(picked(surface, audio, c.log));
    await c.a.ctx.shareScreen();
    assert.deepEqual(c.log, ['stop:audio', 'share-start']);
    assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:null', 'replace:sv:share-video']);
    assert.equal(c.share().withoutSound, WITHOUT_SOUND);
    assert.equal(c.share().windowLine, windowLine);
  });
}

for (const [name, opts, windowLine] of [
  ['Google Chrome 107', { browser: { brand: 'Google Chrome', version: '107.0.5304.62' } }, TAB_LINE],
  ['Google Chrome 106', { browser: { brand: 'Google Chrome', version: '106.0.5249.119' } }, WINDOW_LINE],
  ['Microsoft Edge', { browser: { brand: 'Microsoft Edge', version: '131.0.2903.70' } }, WINDOW_LINE],
  ['another brand', { browser: { brand: 'Brave', version: '131.0.6778.86' } }, WINDOW_LINE],
  ['a pending read', { read: 'pending' }, WINDOW_LINE],
  ['a rejected read', { read: 'rejected' }, WINDOW_LINE],
]) {
  test(`SCREEN-01 T-B4 (n7): the window line on ${name}`, async () => {
    const c = await captureApp(opts);
    c.pick(picked('window', { ...APP_AUDIO, label: 'System Audio' }));
    await c.a.ctx.shareScreen();
    assert.equal(c.share().windowLine, windowLine);
  });
}

// Share sound from a picked input (an OBS output, say), in place of the capture's own sound.
// The fake input records how it was asked for; `hold` keeps the next open pending.
function soundInputs(c) {
  const asked = [], held = [];
  const input = (id, log) => ({
    kind: 'audio', id, label: id, readyState: 'live', onended: null,
    stop() { this.readyState = 'ended'; log.push(`stop:${id}`); },
  });
  c.a.ctx.navigator.mediaDevices.getUserMedia = constraints => {
    asked.push(JSON.parse(JSON.stringify(constraints))); // out of the app's realm, for deepEqual
    const id = constraints.audio.deviceId.exact;
    if (id === 'gone') return Promise.reject(Object.assign(new Error('gone'), { name: 'NotFoundError' }));
    const track = input(`${id}-audio`, c.log);
    const stream = { getAudioTracks: () => [track] };
    if (held.length) return new Promise(resolve => held.shift()(() => resolve(stream)));
    return Promise.resolve(stream);
  };
  return { asked, hold: () => new Promise(ready => held.push(ready)) };
}
const RAW_SOUND = id => ({ audio: { deviceId: { exact: id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });

test('share sound: a picked input replaces the tab\'s own sound, opened with no voice processing', async () => {
  const c = await captureApp();
  const inputs = soundInputs(c);
  await c.a.ctx.setShareSound('obs');
  assert.equal(c.share().soundId, 'obs', 'the choice is published before any share');
  assert.equal(inputs.asked.length, 0, 'no input opens until a share starts');
  c.pick(picked('browser', { label: 'Tab audio' }, c.log));
  await c.a.ctx.shareScreen();
  assert.deepEqual(inputs.asked, [RAW_SOUND('obs')]);
  assert.deepEqual(c.log, ['stop:audio', 'share-start'], "the tab's own sound stops before share-start");
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:obs-audio', 'replace:sv:share-video']);
  assert.equal(c.share().withoutSound, null);
});

test('share sound: a whole screen or a window carries a picked input, which no check drops', async () => {
  for (const surface of ['monitor', 'window']) {
    const c = await captureApp();
    soundInputs(c);
    await c.a.ctx.setShareSound('obs');
    c.pick(picked(surface, surface === 'window' ? { label: 'System Audio' } : null, c.log));
    await c.a.ctx.shareScreen();
    assert.ok([...c.a.run('events')].includes('replace:sa:obs-audio'), surface);
    assert.equal(c.share().withoutSound, null, surface);
    assert.equal(c.share().windowLine, null, `${surface}: no line about the window's own sound`);
  }
});

test('share sound: an input that will not open leaves the share going on without sound', async () => {
  const c = await captureApp();
  soundInputs(c);
  await c.a.ctx.setShareSound('gone');
  c.pick(picked('browser', { label: 'Tab audio' }, c.log));
  await c.a.ctx.shareScreen();
  assert.equal(c.starts(), 1);
  assert.deepEqual([...c.a.run('events')].sort(), ['replace:sa:null', 'replace:sv:share-video']);
  assert.equal(c.share().withoutSound, WITHOUT_SOUND);
});

test('share sound: a browser stop while the input opens starts no share and stops every track', async () => {
  const c = await captureApp();
  const inputs = soundInputs(c);
  await c.a.ctx.setShareSound('obs');
  const stream = picked('browser', null, c.log);
  c.pick(stream);
  const opening = inputs.hold();
  const sharing = c.a.ctx.shareScreen();
  const release = await opening;
  stream.all[0].readyState = 'ended';
  release();
  await sharing;
  assert.equal(c.starts(), 0, 'no share-start');
  assert.deepEqual(c.log.sort(), ['stop:obs-audio', 'stop:video']);
  assert.equal(c.share().pending, false);
  assert.equal(c.share().sharing, false);
});

test('share sound: picking an input mid-share takes over the sound at once; the tab\'s own choice takes it off', async () => {
  const s = await sharingApp();
  const inputs = soundInputs(s);
  await s.a.ctx.setShareSound('obs');
  assert.deepEqual(inputs.asked, [RAW_SOUND('obs')]);
  assert.deepEqual(s.events(), ['replace:sa:obs-audio']);
  assert.equal(s.sound.readyState, 'ended', "the tab's own sound stops once the input is on sa");
  assert.equal(s.share().soundId, 'obs');
  assert.equal(s.share().withoutSound, null);
  assert.equal(s.starts(), 1, 'no new share-start');
  await s.a.ctx.setShareSound('mixer');
  assert.deepEqual(s.events(), ['replace:sa:obs-audio', 'replace:sa:mixer-audio']);
  assert.ok(s.log.includes('stop:obs-audio'));
  await s.a.ctx.setShareSound('');
  assert.deepEqual(s.events().at(-1), 'replace:sa:null');
  assert.ok(s.log.includes('stop:mixer-audio'));
  assert.equal(s.share().withoutSound, WITHOUT_SOUND);
  assert.equal(s.share().sharing, true, 'the video share goes on');
});

test('share sound: the picked input ending alone (unplugged) leaves the video shared without sound', async () => {
  const c = await captureApp();
  soundInputs(c);
  await c.a.ctx.setShareSound('obs');
  const stream = picked('browser', null, c.log);
  c.pick(stream);
  await c.a.ctx.shareScreen();
  c.a.run('events.length = 0');
  const input = stream.getAudioTracks()[0];
  input.readyState = 'ended';
  input.onended();
  assert.deepEqual(JSON.parse(c.a.run('JSON.stringify(events)')), ['replace:sa:null']);
  assert.equal(c.share().sharing, true);
  assert.equal(c.share().withoutSound, WITHOUT_SOUND);
  assert.equal(c.share().soundId, 'obs', 'the choice stays for the next share');
});

test('share sound: the stop button stops a picked input with the rest of the share', async () => {
  const c = await captureApp();
  soundInputs(c);
  await c.a.ctx.setShareSound('obs');
  c.pick(picked('browser', null, c.log));
  await c.a.ctx.shareScreen();
  c.a.ctx.stopSharing();
  assert.ok(c.log.includes('stop:obs-audio'));
  assert.equal(c.share().sharing, false);
});

// SCREEN-01 step 13 (2.1 items 4-6): every stop source.
async function sharingApp() {
  const c = await captureApp();
  const stream = picked('browser', { label: 'Tab audio' }, c.log);
  c.pick(stream);
  await c.a.ctx.shareScreen();
  c.a.run('events.length = 0');
  const [video, sound] = stream.all;
  return {
    ...c, stream, video, sound,
    ended: () => stream.all.every(t => t.readyState === 'ended'),
    stops: () => c.log.filter(e => e === 'share-stop').length,
    events: () => JSON.parse(c.a.run('JSON.stringify(events)')),
    views: () => c.a.run('views.length'),
    withoutSoundSince: n => JSON.parse(c.a.run(`JSON.stringify(views.slice(${n}).map(v => v.share?.withoutSound ?? null))`)),
  };
}

function assertShareCleared(s) {
  const view = s.share();
  assert.equal(view.sharing, false, 'the share UI is cleared');
  assert.equal(view.pending, false);
  assert.equal(view.withoutSound, null);
  assert.equal(view.notice, null);
}

test('SCREEN-01 T-B2: the stop button ends every share track, sends one share-stop and clears the share UI', async () => {
  const s = await sharingApp();
  assert.equal(s.share().sharing, true);
  s.a.ctx.stopSharing();
  assert.ok(s.ended(), 'every share track reads ended');
  assert.equal(s.stops(), 1, 'exactly one share-stop');
  assert.deepEqual(s.events(), ['replace:sa:null', 'replace:sv:null']);
  assertShareCleared(s);
  s.a.ctx.stopSharing();
  assert.equal(s.stops(), 1, 'a second click sends nothing more');
});

for (const order of [['sound', 'video'], ['video', 'sound']]) {
  test(`SCREEN-01 T-B2: a joint browser stop (${order[0]} handler first) sends exactly one share-stop and never "sharing without sound"`, async () => {
    const s = await sharingApp();
    const before = s.views();
    s.video.readyState = s.sound.readyState = 'ended';
    for (const which of order) s[which].onended();
    assert.equal(s.stops(), 1);
    assert.ok(s.ended());
    assert.deepEqual(s.withoutSoundSince(before).filter(Boolean), []);
    assertShareCleared(s);
  });
}

test('SCREEN-01 T-B2: the share audio ending alone leaves sa with no track and the video shared, "sharing without sound" shown', async () => {
  const s = await sharingApp();
  s.sound.readyState = 'ended';
  s.sound.onended();
  assert.deepEqual(s.events(), ['replace:sa:null']);
  assert.equal(s.video.readyState, 'live', 'the video share goes on');
  assert.equal(s.stops(), 0);
  assert.equal(s.share().sharing, true);
  assert.equal(s.share().withoutSound, WITHOUT_SOUND);
});

for (const path of ['host', 'guest']) {
  test(`SCREEN-01 T-B2: an unasked share-state {own id, sharing: false} on the ${path} path stops every share track`, async () => {
    const s = await sharingApp();
    const msg = { type: 'share-state', clientId: 'alice', sharing: false };
    if (path === 'guest') {
      s.a.run('state.inGroup = true');
      await s.a.ctx.handleGuestMessage(msg);
    } else {
      await s.a.ctx.handleHostMessage(msg);
    }
    assert.ok(s.ended());
    assert.equal(s.stops(), 0, 'the server already freed the slot');
    assertShareCleared(s);
  });
}

test('SCREEN-01 T-B2: share-state for another member, or our own grant, leaves our share running', async () => {
  const s = await sharingApp();
  await s.a.ctx.handleHostMessage({ type: 'share-state', clientId: 'bob', sharing: false });
  await s.a.ctx.handleHostMessage({ type: 'share-state', clientId: 'alice', sharing: true });
  assert.equal(s.video.readyState, 'live');
  assert.equal(s.share().sharing, true);
});

test('SCREEN-01 T-B2: restartMedia() while sharing ends every share track, sends one share-stop and clears the share UI', async () => {
  const s = await sharingApp();
  s.a.run('state.pc.close = () => {}; startMedia = async () => {};');
  await s.a.ctx.restartMedia();
  assert.ok(s.ended(), 'a share does not survive a reconnect');
  assert.equal(s.stops(), 1);
  assertShareCleared(s);
});

test('SCREEN-01 T-B2: leave() while sharing ends every share track, share-stop before leave', async () => {
  const s = await sharingApp();
  s.a.run('state.authority = null; state.pc.close = () => {}; state.ws.close = () => {}; realLeave();');
  assert.ok(s.ended(), 'leave() stops the share tracks, not only state.localStream');
  assert.deepEqual(s.log.filter(e => e === 'share-stop' || e === 'leave'), ['share-stop', 'leave']);
  assert.equal(s.share(), null, 'no share button once the session is over');
});

test('SCREEN-01 T-B2: a guest re-knock while sharing ends every share track with no socket, and the re-knock goes on', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.shareStream = picked('browser', { label: 'Tab audio' });
  a.run("state.share = { stream: shareStream, surface: 'browser', hasSound: true, windowLine: null }; state.sharePending = true;");
  assert.doesNotThrow(() => a.ctx.guestDropped());
  await flush();
  assert.ok(a.ctx.shareStream.all.every(t => t.readyState === 'ended'), 'every share track reads ended');
  assert.equal(a.run('state.share === null && state.sharePending === false'), true, 'the share UI is cleared');
  assert.equal(a.sockets[0].sent.filter(m => m.type === 'share-stop').length, 0);
  assert.equal(a.sockets.length, 2, 'the re-knock goes on');
  assert.doesNotMatch(a.sockets[1].url, /\?/, 'the re-knock URL carries no query');
  a.sockets[0].open();
  a.sockets[1].open();
  assert.deepEqual(a.sockets[1].sent[0], { type: 'auth', room: 'demo', clientId: 'guest2' });
  assert.notEqual(a.sockets[1].sent[0].clientId, a.sockets[0].sent.find(m => m.type === 'auth').clientId, 'the re-knock presents a fresh clientId');
});

// SCREEN-01 step 14 (2.4, rev 7.7 G3): media-failed ends on its own card. The
// third rejection (share.go:155) and the bridge fail-closed path
// (bridge.go:180) both send this one frame through failClosedLocked.
const MEDIA_FAILED = { type: 'error', code: 'media-failed', error: 'media setup failed', clientId: 'alice' };

async function failingApp(path) {
  const s = await sharingApp();
  s.a.run('state.authority = null; state.pc.close = () => {}; state.ws.close = () => {}; leave = realLeave; end = realEnd;');
  if (path === 'guest') s.a.run('state.inGroup = true');
  return {
    ...s,
    handle: msg => (path === 'guest' ? s.a.ctx.handleGuestMessage(msg) : s.a.ctx.handleHostMessage(msg)),
    view: () => JSON.parse(s.a.run('JSON.stringify(views.at(-1))')),
    exits: () => JSON.parse(s.a.run('JSON.stringify(exits)')),
  };
}

for (const path of ['host', 'guest']) {
  test(`SCREEN-01 T-B6: media-failed on the ${path} path ends on its own card, every share track ended, security failed`, async () => {
    const f = await failingApp(path);
    await assert.doesNotReject(f.handle(MEDIA_FAILED));
    assert.ok(f.ended(), 'every share track reads ended');
    assert.equal(f.view().ended, 'mediaFailed', 'its own ending kind, not lostLine');
    assert.equal(f.view().security, 'failed');
    assert.deepEqual(f.exits(), [], 'failSession is not called');
  });

  test(`SCREEN-01 T-B5: the ${path} sits through two rejected answers, then media-failed ends the session`, async () => {
    const f = await failingApp(path);
    const answers = () => f.log.filter(e => e === 'answer').length;
    for (const n of [1, 2]) {
      await f.handle({ type: 'offer', sdp: `re-offer-${n}` });
      assert.equal(answers(), n, `re-offer ${n} is answered`);
    }
    assert.equal(f.view().ended, null, 'no error frame, so the call stays up');
    assert.deepEqual(f.exits(), []);
    await f.handle(MEDIA_FAILED);
    assert.equal(f.view().ended, 'mediaFailed');
  });

  test(`SCREEN-01 T-B5: negative control: a coded error frame after rejection 1 ends the ${path} session there`, async () => {
    const f = await failingApp(path);
    await f.handle({ type: 'offer', sdp: 're-offer-1' });
    await assert.rejects(f.handle({ type: 'error', code: 'answer-rejected', error: 'answer rejected' }), /answer rejected/,
      'the throw the message chain turns into failSession');
  });
}

// SCREEN-01 step 15 (2.7): the receiver audio guard. Share receive pairs carry
// the msid stream `<member>.share` (focus/participants.go:64); an empty slot
// carries none.
async function receiverApp() {
  const c = await captureApp();
  const arrive = (mid, streamId, track) =>
    c.a.ctx.addRemoteTile({ track, streams: streamId ? [{ id: streamId }] : [], transceiver: { mid } });
  return {
    ...c, arrive,
    track: (id, kind = 'audio') => ({ id, kind, muted: false, readyState: 'live' }),
    shareState: (clientId, sharing) => c.a.ctx.handleHostMessage({ type: 'share-state', clientId, sharing }),
    holders: track => c.a.ctx.grid.kids.filter(el => el.tag === 'audio' && el.srcObject?.tracks.includes(track)),
  };
}

test('SCREEN-01 T-B3: a member\'s s<i>a audio reaches an audio element only while their share-state is true, and is detached at once on false', async () => {
  const r = await receiverApp();
  const audio = r.track('bob-share-audio');
  await r.shareState('bob', true);
  r.arrive('s0a', 'bob.share', audio);
  const [el] = r.holders(audio);
  assert.equal(r.holders(audio).length, 1, 'plays while sharing');
  await r.shareState('bob', false);
  assert.equal(r.holders(audio).length, 0, 'detached at once');
  assert.equal(el.srcObject, null, 'the element no longer holds the track');
});

test('SCREEN-01 T-B3: audio arriving on s<i>a while share-state is false reaches no audio element until it turns true', async () => {
  const r = await receiverApp();
  const audio = r.track('bob-share-audio');
  r.arrive('s0a', 'bob.share', audio);
  assert.equal(r.holders(audio).length, 0, 'no share-state yet');
  await r.shareState('bob', false);
  assert.equal(r.holders(audio).length, 0, 'share-state false');
  await r.shareState('carol', true);
  assert.equal(r.holders(audio).length, 0, "another member's share-state does not unlock it");
  await r.shareState('bob', true);
  assert.equal(r.holders(audio).length, 1);
});

test('SCREEN-01 T-B3: an s<i>a slot with no msid reaches no audio element', async () => {
  const r = await receiverApp();
  const audio = r.track('empty-slot');
  await r.shareState('bob', true);
  r.arrive('s1a', null, audio);
  assert.equal(r.holders(audio).length, 0);
});

test('SCREEN-01 T-B3: a reused s<i>a slot leaves its old member and follows the new one\'s share-state', async () => {
  const r = await receiverApp();
  const audio = r.track('slot-0-audio');
  await r.shareState('alice2', true);
  r.arrive('s0a', 'alice2.share', audio);
  assert.equal(r.holders(audio).length, 1);
  r.arrive('s0a', 'bob.share', audio);
  assert.equal(r.holders(audio).length, 0, 'bob is not sharing');
  await r.shareState('bob', true);
  assert.equal(r.holders(audio).length, 1, 'exactly one element, for bob');
});

test('SCREEN-01 T-B3: camera audio on r<i>a is not held by the guard', async () => {
  const r = await receiverApp();
  const audio = r.track('bob-mic');
  r.arrive('r0a', 'bob', audio);
  assert.equal(r.holders(audio).length, 1);
});

test('SCREEN-01 T-B3: dropMedia() lets go of held share audio, so a later share-state true brings back no old track', async () => {
  const r = await receiverApp();
  const audio = r.track('bob-share-audio');
  await r.shareState('bob', true);
  r.arrive('s0a', 'bob.share', audio);
  r.a.run('state.pc.close = () => {}; startMedia = async () => {};');
  await r.a.ctx.restartMedia();
  await r.shareState('bob', false);
  await r.shareState('bob', true);
  assert.equal(r.holders(audio).length, 0);
});

// 19a fix (latch pm T1, 2026-10-02): a receiver's share tile follows the server's
// share-state and member-left, not the track. Chrome 154 fires neither mute nor
// ended on a stopped share's s<i>v track (19a diag3-run-cdefdfd, browser-smoke-diag3.log:37-40).
async function shareTileApp(path) {
  const r = await receiverApp();
  r.a.run(path === 'guest' ? "state.inGroup = true; state.admin = 'hostId';" : 'attachHost({}); state.inGroup = false;');
  const handle = msg => (path === 'guest' ? r.a.ctx.handleGuestMessage(msg) : r.a.ctx.handleHostMessage(msg));
  const tracks = {
    bobCam: r.track('bob-cam', 'video'), bobShare: r.track('bob-share', 'video'),
    carolCam: r.track('carol-cam', 'video'), carolShare: r.track('carol-share', 'video'),
  };
  for (const id of ['bob', 'carol']) await handle({ type: 'share-state', clientId: id, sharing: true });
  r.arrive('r0v', 'bob', tracks.bobCam);
  r.arrive('s0v', 'bob.share', tracks.bobShare);
  r.arrive('r1v', 'carol', tracks.carolCam);
  r.arrive('s1v', 'carol.share', tracks.carolShare);
  return {
    handle, tracks, r,
    // UX-03: remote video is what app.js last published (React renders each
    // published stream once), not what sits in #grid.
    videos: () => Array.from(r.a.ctx.views.at(-1)?.tiles ?? [], tile => tile.stream),
    shown: () => Object.keys(tracks).filter(k => (r.a.ctx.views.at(-1)?.tiles ?? []).some(tile => tile.stream?.tracks.includes(tracks[k]))),
    keys: () => JSON.parse(r.a.run('JSON.stringify([...state.remoteTiles.keys()])')),
  };
}

for (const path of ['host', 'guest']) {
  test(`SCREEN-01 19a: on the ${path} path, share-state false removes that member's share tile and leaves their camera and other sharers' tiles`, async () => {
    const t = await shareTileApp(path);
    assert.deepEqual(t.shown(), ['bobCam', 'bobShare', 'carolCam', 'carolShare']);
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: false });
    assert.deepEqual(t.shown(), ['bobCam', 'carolCam', 'carolShare']);
    assert.deepEqual(t.keys(), ['bob/video', 'carol/video', 'carol.share/video']);
  });

  test(`SCREEN-01 19a: on the ${path} path, member-left mid-share removes the share tile with no share-state false first`, async () => {
    const t = await shareTileApp(path);
    await t.handle({ type: 'member-left', clientId: 'bob' });
    assert.deepEqual(t.shown(), ['carolCam', 'carolShare']);
    assert.deepEqual(t.keys(), ['carol/video', 'carol.share/video']);
  });

  // F-SCR-1 (latch-1e, latch pm T1 2026-10-02): a dropped tile's track can still
  // unmute; the tile must not come back as an orphan outside state.remoteTiles.
  test(`SCREEN-01 F-SCR-1: on the ${path} path, a share tile dropped by share-state false stays gone after its track mutes and unmutes, and after member-left`, async () => {
    const t = await shareTileApp(path);
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: false });
    t.tracks.bobShare.onmute(); t.tracks.bobShare.onunmute();
    assert.deepEqual(t.shown(), ['bobCam', 'carolCam', 'carolShare']);
    await t.handle({ type: 'member-left', clientId: 'bob' });
    assert.deepEqual(t.shown(), ['carolCam', 'carolShare']);
    assert.deepEqual(t.keys(), ['carol/video', 'carol.share/video']);
  });

  test(`SCREEN-01 F-SCR-1: on the ${path} path, a camera tile dropped by member-left stays gone after its track mutes and unmutes`, async () => {
    const t = await shareTileApp(path);
    await t.handle({ type: 'member-left', clientId: 'bob' });
    t.tracks.bobCam.onmute(); t.tracks.bobCam.onunmute();
    assert.deepEqual(t.shown(), ['carolCam', 'carolShare']);
    assert.deepEqual(t.keys(), ['carol/video', 'carol.share/video']);
  });

  test(`SCREEN-01 N-SCR-2: on the ${path} path, share-state true with the share tile already present keeps it shown`, async () => {
    const t = await shareTileApp(path);
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: true });
    assert.deepEqual(t.shown(), ['bobCam', 'bobShare', 'carolCam', 'carolShare']);
    assert.deepEqual(t.keys(), ['bob/video', 'bob.share/video', 'carol/video', 'carol.share/video']);
  });

  // N-SCR-3 (latch pm, 2026-10-02): a re-share can land in another slot, so a new
  // track arrives under the same key while the old track's onunmute still holds
  // the old element. Only the element the key maps to now may be shown.
  test(`SCREEN-01 N-SCR-3: on the ${path} path, after a re-share brings a new track under the same key, the old track's unmute does not bring its tile back`, async () => {
    const t = await shareTileApp(path);
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: false });
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: true });
    t.tracks.bobShare2 = t.r.track('bob-share-2', 'video');
    t.r.arrive('s0v', 'bob.share', t.tracks.bobShare2);
    t.tracks.bobShare.onunmute();
    assert.deepEqual(t.shown(), ['bobCam', 'carolCam', 'carolShare', 'bobShare2']);
    assert.equal(t.videos().length, 4);
    assert.deepEqual(t.keys(), ['bob/video', 'carol/video', 'carol.share/video', 'bob.share/video']);
  });

  // FU-SCR-E5 (latch-1e F-SCR-1 re-check, artifacts/2026-10-02-fscr1-recheck-6604dd4.log):
  // with no drop first, removing the old tile in addRemoteTile is the only thing
  // that takes it off the grid (E5), and the old track's onended must only delete
  // the key while it still maps to its own element (E4).
  test(`SCREEN-01 FU-SCR-E5 PROBE-E5: on the ${path} path, a second track under a shown key, with no drop first, replaces the old tile`, async () => {
    const t = await shareTileApp(path);
    t.tracks.bobShare2 = t.r.track('bob-share-2', 'video');
    t.r.arrive('s2v', 'bob.share', t.tracks.bobShare2);
    assert.deepEqual(t.shown(), ['bobCam', 'carolCam', 'carolShare', 'bobShare2']);
    assert.equal(t.videos().length, 4);
  });

  test(`SCREEN-01 FU-SCR-E5 PROBE-E4: on the ${path} path, the old track ending after a replacement leaves the new tile droppable`, async () => {
    const t = await shareTileApp(path);
    t.tracks.bobShare2 = t.r.track('bob-share-2', 'video');
    t.r.arrive('s2v', 'bob.share', t.tracks.bobShare2);
    t.tracks.bobShare.onended();
    await t.handle({ type: 'share-state', clientId: 'bob', sharing: false });
    assert.deepEqual(t.shown(), ['bobCam', 'carolCam', 'carolShare']);
    assert.equal(t.videos().length, 3);
  });

  // M5: show() must not re-append a tile that is already on the grid. In a real
  // DOM appendChild would move it to the end; the fake grid appends a duplicate.
  test(`SCREEN-01 FU-SCR-E5 M5: on the ${path} path, onunmute on a tile already shown leaves the grid count and order unchanged`, async () => {
    const t = await shareTileApp(path);
    // Array.from: kids is an array from the app's vm context, so deepEqual would
    // see a different Array prototype.
    const order = () => t.videos()
      .map(stream => Object.keys(t.tracks).find(k => stream?.tracks.includes(t.tracks[k])));
    assert.deepEqual(order(), ['bobCam', 'bobShare', 'carolCam', 'carolShare']);
    t.tracks.bobCam.onunmute();
    t.tracks.bobShare.onunmute();
    assert.deepEqual(order(), ['bobCam', 'bobShare', 'carolCam', 'carolShare']);
  });
}

// T-U2's preview case (2.1 item 7, rev 7.5 F3), engine side. Until the UX lane
// merges, the sharer's own preview is a tile in the legacy grid.
const heldTracks = el => el.srcObject?.tracks ?? el.srcObject?.getTracks?.() ?? [];

async function previewApp() {
  const r = await receiverApp();
  const stream = picked('browser', { label: 'Tab audio' }, r.log);
  r.pick(stream);
  await r.a.ctx.shareScreen();
  const [video, sound] = stream.all;
  const holding = track => r.a.ctx.grid.kids.filter(el => heldTracks(el).includes(track));
  return { ...r, stream, video, sound, holding, previews: () => holding(video) };
}

test('SCREEN-01 T-U2 (2.1 item 7): the sharer\'s own preview is one muted video element with the share video and no audio track', async () => {
  const p = await previewApp();
  const previews = p.previews();
  assert.equal(previews.length, 1, 'one preview tile');
  const [el] = previews;
  assert.equal(el.tag, 'video');
  assert.deepEqual(heldTracks(el).map(t => t.kind), ['video'], 'its srcObject is video only');
  assert.equal(el.muted, true, 'the preview element is muted');
  assert.equal(el.autoplay, true, 'the preview plays without a click');
  assert.equal(p.holding(p.sound).length, 0, 'own share audio reaches no element');
});

for (const [name, stop] of [
  ['the stop button', p => p.a.ctx.stopSharing()],
  ["the browser's own stop", p => { p.video.readyState = p.sound.readyState = 'ended'; p.video.onended(); }],
  ['a no-share-slot refusal', p => {
    p.a.run('state.inGroup = true');
    return p.a.ctx.handleHostMessage({ type: 'error', code: 'no-share-slot', error: 'refused', clientId: 'alice' });
  }],
  ["the server's own share-state false", p => p.shareState('alice', false)],
  ['restartMedia()', p => {
    p.a.run('state.pc.close = () => {}; startMedia = async () => {};');
    return p.a.ctx.restartMedia();
  }],
]) {
  test(`SCREEN-01 T-U2 (2.1 item 7): ${name} takes the own-share preview out of the grid`, async () => {
    const p = await previewApp();
    const [el] = p.previews();
    assert.ok(el, 'a preview while sharing');
    await stop(p);
    assert.equal(p.previews().length, 0, 'no preview tile left');
    assert.equal(el.srcObject, null, 'the element lets go of the share video');
  });
}

test('SCREEN-01 T-U2 (2.1 item 7): sharing again after a stop shows one preview, of the new share only', async () => {
  const p = await previewApp();
  p.a.ctx.stopSharing();
  const next = picked('browser', { label: 'Tab audio' }, p.log);
  p.pick(next);
  await p.a.ctx.shareScreen();
  const videos = p.a.ctx.grid.kids.filter(el => el.tag === 'video');
  assert.equal(videos.length, 1, 'one preview tile');
  assert.equal(heldTracks(videos[0]).length, 1);
  assert.equal(heldTracks(videos[0])[0], next.all[0], 'the new share video');
});

test('__latchLegacy exports every entry point the shell and the browser smoke call', () => {
  const a = app();
  const api = a.run('globalThis.__latchLegacy');
  assert.deepEqual(Object.keys(api).sort(), ['admitAll', 'answerKnock', 'askVerify', 'attachChat', 'attachGuest', 'attachHost', 'attachMedia', 'attachView',
    'bindControls', 'clearSpotlight', 'endMeeting', 'grantMultiPin', 'join', 'leave', 'lockRoom', 'muteAll', 'muteParticipant',
    'removeParticipant', 'replaceLocalTrack', 'revokeAllInvites', 'rotateInvite',
    'sendChat', 'sendDirect', 'sendToWaiting', 'setCamera', 'setCohost', 'setGuestChatDisabled', 'setGuestShareDisabled', 'setMic', 'setMultiPinAll', 'setShareSound', 'setVisibleTiles', 'shareScreen', 'spotlight', 'stepOut', 'stopSharing']);
  for (const name of ['attachMedia', 'replaceLocalTrack', 'shareScreen', 'stopSharing']) assert.equal(api[name], a.ctx[name], name);
});

// UX-03 Lane A: app.js publishes the video it shows; React renders exactly that.
// An empty receive slot carries a muted track and must never become a tile.
test('UX-03 A: a muted video track (an empty slot) is not published; unmute publishes it, mute takes it back out', async () => {
  const t = await shareTileApp('host');
  const has = track => t.videos().some(stream => stream?.tracks.includes(track));
  const slot = t.r.track('slot-7', 'video');
  slot.muted = true;
  t.r.arrive('r7v', 'dave', slot);
  t.r.a.run('publish()');
  assert.equal(has(slot), false, 'an empty slot is not a tile');
  slot.muted = false;
  slot.onunmute();
  assert.equal(has(slot), true, 'media in the slot shows');
  slot.muted = true;
  slot.onmute();
  assert.equal(has(slot), false, 'a muted slot leaves the layout');
  assert.equal(t.videos().length, 4, 'the other four tiles stay');
});

test('UX-03 A / F-SCR-1: a member\'s audio dropped by member-left stays out of #grid after its track mutes and unmutes', async () => {
  const t = await shareTileApp('host');
  const mic = t.r.track('bob-mic', 'audio');
  t.r.arrive('r0a', 'bob', mic);
  assert.equal(t.r.holders(mic).length, 1, 'plays while bob is here');
  await t.handle({ type: 'member-left', clientId: 'bob' });
  assert.equal(t.r.holders(mic).length, 0, 'member-left drops it');
  mic.onmute();
  mic.onunmute();
  assert.equal(t.r.holders(mic).length, 0, 'a stale unmute does not bring it back');
});

// UX-03 Lane A, latch pm review of 66865a3: each publish path is tested (MV1-MV5).
test('UX-03 A (MV5): published video is keyed by clientId, and a share by <clientId>.share', async () => {
  const t = await shareTileApp('host');
  assert.deepEqual(Array.from(t.r.a.ctx.views.at(-1).tiles, tile => tile.id), ['bob', 'bob.share', 'carol', 'carol.share']);
});

test('UX-03 A (MV4): a track that ends is unpublished at once', async () => {
  const t = await shareTileApp('host');
  t.tracks.bobCam.onended();
  assert.deepEqual(t.shown(), ['bobShare', 'carolCam', 'carolShare']);
});

test('UX-03 A (MV3): a shown tile replaced by a track that arrives muted is unpublished', async () => {
  const t = await shareTileApp('host');
  const next = t.r.track('bob-cam-2', 'video');
  next.muted = true;
  t.r.arrive('r0v', 'bob', next);
  assert.deepEqual(t.shown(), ['bobShare', 'carolCam', 'carolShare']);
  assert.equal(t.videos().some(stream => stream?.tracks.includes(next)), false, 'the muted replacement is not shown either');
});

test('UX-03 A (MV1): dropping media unpublishes every video', async () => {
  const t = await shareTileApp('host');
  assert.equal(t.videos().length, 4);
  t.r.a.run('state.pc = null; dropMedia()');
  assert.equal(t.videos().length, 0);
});

test('UX-03 A (MV2): publish carries the local stream for the self view', async () => {
  const t = await shareTileApp('host');
  t.r.a.run("state.localStream = { id: 'self-stream', getTracks: () => [] }; publish();");
  assert.equal(t.r.a.ctx.views.at(-1).localStream?.id, 'self-stream');
});

// ---- P-0a M4: the page's MediaAuthority and the media v2 install path ----
// The page speaks v2 only: one bootstrap (port + serial, no key), then `install` with a BigInt
// generation and a `kind` on every transform. The serial comes from WASM's allocator alone.
function fakeTimers() {
  const list = [];
  return { list, globals: {
    setTimeout: (fn, ms) => { list.push({ fn, ms, cleared: false }); return list.length - 1; },
    clearTimeout: id => { if (list[id]) list[id].cleared = true; },
  } };
}
function authorityApp({ ack = true, timers } = {}) {
  const media = mediaStack({ ack });
  const a = app({ Worker: media.Worker, MessageChannel: media.MessageChannel, ...(timers ? timers.globals : {}) });
  a.media = media;
  let epoch = 3n;
  a.setEpoch = value => { epoch = value; };
  a.run(`globalThis.WebSocket = { OPEN: 1 };
    globalThis.RTCRtpScriptTransform = function (worker, options) { this.worker = worker; this.options = options; };
    state.groupId = new Uint8Array([1]); state.clientId = 'alice'; state.inGroup = true;
    state.ws = { readyState: 1, send() {}, close() {} };
    state.mls = { free() {} };`);
  Object.assign(a.run('state.mls'), { epoch: () => epoch, ...media.mlsMethods(() => epoch) });
  a.ctx.ops = media.ops; a.ctx.fatals = [];
  a.run(`state.authority = createMediaAuthority({ mls: state.mls, groupId: () => state.groupId, reattach: reattachTransforms,
    onFatal: error => { fatals.push(error.message); failSession(error); } });`);
  return a;
}
const installsOf = a => a.media.ports.flatMap(p => p.sent).filter(m => m.operation === 'install');

test('M4: the first install makes one worker, bootstraps it once with a port and an allocator serial, and no key', async () => {
  const a = authorityApp();
  assert.equal(a.media.workers.length, 0, 'no worker before the group exists');
  await a.ctx.refreshMediaKey();
  await a.ctx.refreshMediaKey();
  assert.equal(a.media.workers.length, 1, 'later epochs reuse the worker');
  const posted = a.media.workers[0].posted;
  assert.equal(posted.length, 1, 'the Worker itself is only ever sent the bootstrap');
  assert.deepEqual(Object.keys(posted[0]).sort(), ['operation', 'port', 'serial']);
  assert.equal(posted[0].operation, 'bootstrap');
  assert.equal(posted[0].port.side, 'worker', 'the bootstrap carries the transferred port');
  assert.deepEqual([...a.media.allocated], [0]);
  assert.equal(posted[0].serial, a.media.allocated[0], 'the serial is the one WASM issued');
  assert.ok(!a.run('ops').includes('setKey'), 'no v1 setKey is ever sent');
  assert.ok(!JSON.stringify([...a.run('ops')]).includes('keyIndex'));
});

test('M4: every install carries a BigInt generation that only moves forward, the bootstrap serial and a 16-byte key', async () => {
  const a = authorityApp();
  for (let i = 0; i < 3; i++) await a.ctx.refreshMediaKey();
  const installs = installsOf(a);
  assert.deepEqual(installs.map(m => m.generation), [0n, 1n, 2n]);
  for (const install of installs) {
    assert.equal(typeof install.generation, 'bigint');
    assert.equal(install.serial, a.media.workers[0].posted[0].serial);
    assert.equal(install.sendKey.length, 16);
    assert.equal(install.descriptor.epoch, 3n);
    assert.equal(install.removal, false);
  }
});

test('M4 (N-M3-4): a removal pauses sending first and resumes only after keyReady for its generation and epoch', async () => {
  const a = authorityApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.run('ops.length = 0'); a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true });
  await flush(); await flush();
  assert.deepEqual([...a.run('ops')], ['setEnabled', 'install'], 'paused at once; no resume before the acknowledgement');
  assert.equal(a.media.ports[0].sent.at(-2).enabled, false);
  assert.equal(a.media.ports[0].sent.at(-1).removal, true);
  answerInstall(a.media);
  await removal;
  assert.deepEqual([...a.run('ops')], REMOVAL_OPS);
  assert.equal(a.media.ports[0].sent.at(-1).enabled, true, 'resume is the last thing posted');
});

test('M4 (N-M3-4): a keyReady with a stale generation, a Number generation or a stale epoch is a failed transition, never a resume', async () => {
  const forged = [
    ['a stale generation', install => ({ generation: install.generation - 1n, epoch: install.descriptor.epoch })],
    ['a Number generation with the same value (loose comparison)', install => ({ generation: Number(install.generation), epoch: install.descriptor.epoch })],
    ['a stale epoch', install => ({ generation: install.generation, epoch: install.descriptor.epoch - 1n })],
  ];
  for (const [name, answer] of forged) {
    const a = authorityApp({ ack: false });
    const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
    a.run('ops.length = 0'); a.setEpoch(4n);
    const removal = a.ctx.refreshMediaKey({ wipe: true });
    const rejected = assert.rejects(removal, /stale media key acknowledgement/);
    await flush();
    const install = a.media.ports[0].sent.findLast(m => m.operation === 'install');
    a.media.ports[0].onmessage({ data: { operation: 'keyReady', requestId: install.requestId, ...answer(install) } });
    await rejected;
    assert.deepEqual([...a.run('ops')], ['setEnabled', 'install'], `${name}: sending stays paused`);
  }
});

test('M4 (N-M3-4): an acknowledgement for a request nobody awaits is ignored and resolves nothing', async () => {
  const a = authorityApp({ ack: false });
  const installing = a.ctx.refreshMediaKey(); await flush();
  const install = a.media.ports[0].sent.at(-1);
  a.media.ports[0].onmessage({ data: { operation: 'keyReady', requestId: install.requestId + 100, generation: install.generation, epoch: install.descriptor.epoch } });
  let settled = false; installing.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  assert.equal(settled, false, 'a foreign requestId does not verify the pill');
  answerInstall(a.media); await installing;
});

test('M4 (N-M3-4): a keyReady that never comes ends the transition at the 10 s limit and the worker is never resumed', async () => {
  const timers = fakeTimers();
  const a = authorityApp({ ack: false, timers });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.run('ops.length = 0'); a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true });
  const rejected = assert.rejects(removal, /media key installation timed out/);
  await flush();
  const timer = timers.list.filter(t => !t.cleared).at(-1);
  assert.equal(timer.ms, 10000, 'the install limit is not loosened');
  timer.fn();
  await rejected;
  assert.deepEqual([...a.run('ops')], ['setEnabled', 'install'], 'a timed-out keyReady ends in recovery, not in sending');
});

test('M4: a failed removal install ends the session on the lost line through the caller, wiping the worker', async () => {
  const timers = fakeTimers();
  const a = authorityApp({ ack: false, timers });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  const v = watch(a);
  a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true }).catch(error => a.ctx.failSession(error));
  await flush();
  timers.list.filter(t => !t.cleared).at(-1).fn();
  await removal;
  assert.equal(v.last().security, 'failed');
  assert.equal(v.last().ended, 'lostLine');
  assert.ok(a.media.ports[0].sent.some(m => m.operation === 'wipeKeys'));
  assert.equal(a.media.workers[0].terminated, true);
  assert.deepEqual([...a.media.retired], [0]);
});

test('M4: a received removal commit goes through the authority: pause, install as a removal, resume', async () => {
  const a = await primed(keyedApp({ kind: 'commit', removed: true }));
  await a.ctx.applyCommit({ seq: 1, from: 'carol', data: 'YQ==' });
  assert.deepEqual([...a.run('ops')], REMOVAL_OPS);
});

test('M4: handleOffer gives the share transforms a kind (sa audio, sv video)', async () => {
  const a = shareApp(SHARE_MIDS);
  a.run('state.authority = { worker: () => ({ id: "w" }) };');
  await a.ctx.handleOffer('offer-sdp');
  assert.deepEqual(JSON.parse(JSON.stringify(shareTx(a, 'sa').sender.transform.options)), { operation: 'encode', kind: 'audio' });
  assert.deepEqual(JSON.parse(JSON.stringify(shareTx(a, 'sv').sender.transform.options)), { operation: 'encode', kind: 'video' });
  assert.equal(shareTx(a, 'sv').sender.transform.worker.id, 'w');
});

test('M4: handleOffer attaches the encode transform with the local track kind', async () => {
  const a = shareApp(['audio', 'video']);
  a.run(`state.localStream = { getTracks: () => [{ kind: 'audio', id: 'mic' }, { kind: 'video', id: 'cam' }] };
    globalThis.added = [];
    state.pc.addTrack = track => { const sender = { track, transform: null }; added.push(sender); return sender; };
    state.pc.getSenders = () => added;
    state.authority = { worker: () => ({}) };`);
  await a.ctx.handleOffer('offer-sdp');
  assert.deepEqual([...a.run('added')].map(s => [s.track.kind, s.transform.options.operation, s.transform.options.kind]),
    [['audio', 'encode', 'audio'], ['video', 'encode', 'video']]);
});

test('M4: a transform without a kind, or with no live worker, is refused and the endpoint stays untransformed', () => {
  const a = app();
  a.run(`globalThis.RTCRtpScriptTransform = function (worker, options) { this.options = options; };
    state.authority = { worker: () => ({}) }; globalThis.endpoint = { transform: null };`);
  assert.throws(() => a.ctx.attachTransform(a.run('endpoint'), 'decode', undefined), /without a kind/);
  assert.throws(() => a.ctx.attachTransform(a.run('endpoint'), 'decode', 'screen'), /without a kind/);
  assert.equal(a.run('endpoint.transform'), null);
  a.run(`state.authority = { worker: () => { throw new Error('media worker unavailable'); } }`);
  assert.throws(() => a.ctx.attachTransform(a.run('endpoint'), 'decode', 'video'), /media worker unavailable/);
  assert.equal(a.run('endpoint.transform'), null, 'no worker, no transform, no untransformed fallback');
});

test('M4: before the first install worker() refuses; after leave() it refuses again', async () => {
  const a = authorityApp();
  assert.throws(() => a.run('state.authority.worker()'), /media worker unavailable/);
  await a.ctx.refreshMediaKey();
  assert.equal(a.run('state.authority.worker()'), a.media.workers[0]);
  const authority = a.run('state.authority');
  a.ctx.leave();
  assert.throws(() => authority.worker(), /media worker unavailable/);
});

test('M4: a PeerConnection rebuilt with the same authority keeps the same worker and serial', async () => {
  const a = authorityApp();
  await a.ctx.refreshMediaKey();
  a.run('state.pc = { close() {}, getTransceivers: () => [] }');
  a.ctx.dropMedia();
  await a.ctx.refreshMediaKey();
  assert.equal(a.media.workers.length, 1);
  assert.deepEqual([...a.media.allocated], [0]);
  assert.deepEqual([...a.media.retired], []);
});

function recoveryApp(options) {
  const a = authorityApp(options);
  a.run(`globalThis.tcs = [
    { mid: '0', sender: { track: { kind: 'audio' }, transform: { old: true } }, receiver: { track: { kind: 'audio' }, transform: { old: true } } },
    { mid: '1', sender: { track: { kind: 'video' }, transform: { old: true } }, receiver: { track: { kind: 'video' }, transform: null } },
    { mid: 'sa', sender: { track: null, transform: { old: true } }, receiver: { track: { kind: 'audio' }, transform: null } },
  ];
    state.pc = { close() {}, getTransceivers: () => tcs };
    RTCRtpScriptTransform = function (worker, options) { this.worker = worker; this.options = options; ops.push('attach:' + options.operation + ':' + options.kind); };`);
  return a;
}

test('M4 (package test 7, page side): a dying worker is terminated and retired; the replacement has a different serial, its own port and every transform', async () => {
  const a = recoveryApp();
  await a.ctx.refreshMediaKey();
  a.run('ops.length = 0');
  a.media.workers[0].onerror({ message: 'worker script error' });
  await a.run('state.authority').idle();
  assert.equal(a.media.workers.length, 2);
  assert.equal(a.media.workers[0].terminated, true, 'the old worker is terminated');
  assert.deepEqual([...a.media.retired], [0], 'its serial is retired');
  assert.deepEqual([...a.media.allocated], [0, 1], 'the replacement serial comes from the factory and differs');
  assert.equal(a.media.workers[1].posted[0].serial, 1);
  assert.notEqual(a.media.ports[1], a.media.ports[0], 'a fresh port: the old one is never rebound');
  assert.deepEqual([...a.run('ops')],
    ['setEnabled', 'install', 'attach:encode:audio', 'attach:decode:audio', 'attach:encode:video', 'attach:encode:audio', 'setEnabled'],
    'paused, installed, every existing transform re-attached, and only then resumed');
  const sent = a.media.ports[1].sent;
  assert.equal(sent[0].enabled, false); assert.equal(sent.at(-1).enabled, true);
  assert.equal(a.run('tcs[0].sender.transform.worker'), a.media.workers[1]);
  assert.equal(a.run('fatals.length'), 0);
});

test('M4: a replacement that cannot be installed ends the session; it is never resumed and nothing is re-attached', async () => {
  const timers = fakeTimers();
  const a = recoveryApp({ ack: false, timers });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  const v = watch(a);
  a.run('ops.length = 0');
  a.media.workers[0].onerror({ message: 'worker script error' });
  await flush();
  assert.equal(a.media.workers.length, 2, 'the replacement exists and its install is out');
  timers.list.filter(t => !t.cleared).at(-1).fn(); // its keyReady never comes
  await flush(); await flush();
  assert.ok(!a.media.ports[1].sent.some(m => m.operation === 'setEnabled' && m.enabled === true), 'never resumed');
  assert.ok(![...a.run('ops')].some(op => String(op).startsWith('attach:')), 'no transform before the acknowledgement');
  assert.equal(v.last().security, 'failed');
  assert.equal(v.last().ended, 'lostLine');
});

test('M4: a worker that dies while an install is in flight ends the session (its outcome is unknown)', async () => {
  const a = authorityApp({ ack: false });
  const installing = a.ctx.refreshMediaKey().catch(error => error);
  await flush();
  a.media.workers[0].onerror({ message: 'worker script error' });
  const error = await installing;
  assert.match(error.message, /worker script error/);
  assert.equal(a.media.workers.length, 1, 'no replacement is spawned behind an unknown install');
  assert.equal(a.run('fatals.length'), 1);
});

test('M4: the MLS client alive but the authority gone ends the session, visibly', async () => {
  const a = authorityApp();
  a.run('state.authority = null');
  const v = watch(a);
  await assert.rejects(a.ctx.refreshMediaKey(), /media authority missing/);
  a.ctx.failSession(new Error('media authority missing'));
  assert.equal(v.last().security, 'failed');
  assert.equal(v.last().ended, 'lostLine');
  assert.equal(a.run('state.mls'), null, 'MLS is freed');
});

test('M4: the usage-limit error from the worker ends the session with the keyLimit card; nothing resets or replaces the worker', async () => {
  const a = authorityApp();
  await a.ctx.refreshMediaKey();
  const v = watch(a);
  a.media.ports[0].onmessage({ data: { operation: 'error', error: 'media key usage limit reached; rejoin required' } });
  assert.equal(v.last().security, 'failed');
  assert.equal(v.last().ended, 'keyLimit');
  assert.equal(a.media.workers.length, 1, 'no replacement worker, no new prefix');
  assert.equal(installsOf(a).length, 1, 'no reinstall, no refresh of the exhausted key');
  assert.ok(!JSON.stringify(v.views).includes('usage limit'), 'the view carries the kind, never the reason text');
});

test('M4: serial exhaustion in the allocator ends on the same keyLimit card', async () => {
  const a = authorityApp();
  a.run('state.mls.allocate_sender_key = () => { throw new Error("media sender serials exhausted: rejoin required"); }');
  const v = watch(a);
  const error = await a.ctx.refreshMediaKey().catch(e => e);
  a.ctx.failSession(error);
  assert.equal(v.last().ended, 'keyLimit');
  assert.equal(a.media.workers.length, 0, 'no worker was made');
});

test('M4: a worker creation that throws still burns the serial and retires it', async () => {
  const a = authorityApp();
  a.ctx.Worker = function () { throw new Error('worker blocked'); };
  await assert.rejects(a.ctx.refreshMediaKey(), /worker blocked/);
  assert.deepEqual([...a.media.allocated], [0], 'the serial was consumed');
  assert.deepEqual([...a.media.retired], [0], 'and is dead');
});

test('M4: classifyMediaFailure names exactly the usage limit, serial exhaustion and the media v2 profile refusals', () => {
  const a = app();
  const kind = message => a.ctx.classifyMediaFailure(new Error(message));
  assert.equal(kind('media key usage limit reached; rejoin required'), 'keyLimit');
  assert.equal(kind('media sender serials exhausted: rejoin required'), 'keyLimit');
  assert.equal(kind('group has no latch_media_profile (0xFF02): media v2 is not enabled'), 'incompatible');
  assert.equal(kind('refusing commit on a group without media v2 (never upgraded in place): x'), 'incompatible');
  assert.equal(kind('media key installation timed out'), null);
  assert.equal(kind('a reason nobody has seen before'), null);
});

test('M4 mixed builds: a v2 guest handed a Welcome from a host without media v2 ends visibly on the incompatible card', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.run(`state.mls.join_from_welcome = () => { throw new Error('group has no latch_media_profile (0xFF02): media v2 is not enabled'); }`);
  assert.throws(() => a.calls.receive[0].joinFromWelcome(new Uint8Array([1])), /media v2 is not enabled/);
  assert.equal(v.last().security, 'failed');
  assert.equal(v.last().ended, 'incompatible');
  assert.equal(a.sockets[0].readyState, 3, 'the connection is closed');
  assert.equal(a.media.workers.length, 0, 'no media was ever set up');
});

test('M4 mixed builds: a damaged Welcome that is not a profile refusal still just keeps waiting', async () => {
  const a = await startedGuest();
  const v = watch(a);
  a.run(`state.mls.join_from_welcome = () => { throw new Error('tls: truncated'); }`);
  assert.throws(() => a.calls.receive[0].joinFromWelcome(new Uint8Array([1])), /truncated/);
  assert.equal(v.last().ended, null);
  assert.equal(a.sockets[0].readyState, 1);
});

test('M4 mixed builds: a host refusing a guest build without media v2 says so in its record and keeps the room', async () => {
  const a = await startedHost({ addMemberError: new Error('guest key package rejected: key package does not advertise latch_media_profile (0xFF02) support') });
  await joinedHost(a);
  await assert.rejects(a.calls.hostDeps.addMember('guest9', new Uint8Array([7])), { name: 'GuestKeyPackageError' });
  assert.match(a.document.getElementById('log').textContent, /does not support media v2/);
  assert.equal(a.run('state.inGroup'), true);
  assert.ok(!a.sockets[0].sent.some(m => m.type === 'leave'));
});

test('M4 mixed builds: another guest key package refusal does not claim a media v2 reason', async () => {
  const a = await startedHost({ addMemberError: new Error('guest key package rejected: insufficient capabilities') });
  await joinedHost(a);
  await assert.rejects(a.calls.hostDeps.addMember('guest9', new Uint8Array([7])), { name: 'GuestKeyPackageError' });
  assert.doesNotMatch(a.document.getElementById('log').textContent, /media v2/);
});

test('M4: the stats probe reads the live worker through its port and resolves null once the authority is closed', async () => {
  const a = authorityApp();
  await a.ctx.refreshMediaKey();
  const authority = a.run('state.authority');
  const reading = authority.stats();
  const request = a.media.ports[0].sent.findLast(m => m.operation === 'stats');
  a.media.ports[0].onmessage({ data: { operation: 'stats', requestId: request.requestId, stats: { decoded: 4 } } });
  assert.deepEqual({ ...(await reading) }, { decoded: 4 });
  a.ctx.leave();
  assert.equal(await authority.stats(), null);
});

// ---- P-0a M4: the page's authority against the real WASM client and the real worker ----
// A real LatchClient (pkg-node), the real crypto-worker.js in a vm context, a real MessageChannel:
// the descriptor, the key from sender_key and the install handshake are the production ones.
// Package tests 7 and 8 of the F2 allocator amendment (section 5) run here.
const { webcrypto } = require('node:crypto');
const WORKER_SOURCE = readFileSync(__dirname + '/crypto-worker.js', 'utf8');
function realMedia({ subtle = webcrypto.subtle } = {}) {
  const workers = []; const channels = [];
  class RealWorker {
    constructor(url) {
      this.url = url; this.terminated = false; this.onmessage = null; this.onerror = null;
      this.ctx = vm.createContext({ crypto: { subtle, getRandomValues: bytes => bytes.fill(23) },
        Uint8Array, ArrayBuffer, DataView, TransformStream, WritableStream,
        postMessage: m => { setImmediate(() => this.onmessage?.({ data: m })); } });
      vm.runInContext(WORKER_SOURCE, this.ctx);
      workers.push(this);
    }
    postMessage(m) { this.ctx.onmessage({ data: m }); }
    terminate() { this.terminated = true; }
  }
  class RealChannel {
    constructor() { const channel = new MessageChannel(); channels.push(channel); this.port1 = channel.port1; this.port2 = channel.port2; }
  }
  return { Worker: RealWorker, MessageChannel: RealChannel, workers,
    close() { for (const channel of channels) { try { channel.port1.close(); } catch { /* closed */ } } } };
}
const peek = (worker, code) => vm.runInContext(code, worker.ctx);
const tick = () => new Promise(resolve => setImmediate(resolve));
const enc8 = text => new TextEncoder().encode(text);
// One member's page: its own app.js context, its own authority over its own real LatchClient.
function realMember(media, identity, group) {
  const a = app({ Worker: media.Worker, MessageChannel: media.MessageChannel });
  const { LatchClient } = require('./pkg-node/latch_mls.js');
  const mls = new LatchClient(enc8(identity));
  const fatals = [];
  const authority = a.ctx.createMediaAuthority({ mls, groupId: () => group, onFatal: error => fatals.push(error.message) });
  return { a, mls, authority, fatals };
}
const realFrame = (type, seed) => ({
  data: Uint8Array.from({ length: 32 }, (_, j) => (j * 7 + seed) & 0xff).buffer, type, timestamp: 1,
  getMetadata: () => ({ synchronizationSource: 5 }) });
async function encodeOn(worker, frame, kind = 'video') {
  const out = []; await worker.ctx.encodeFunction(frame, { enqueue: f => out.push(f) }, kind); return out;
}
async function decodeOn(worker, frame, kind = 'video') {
  const out = []; await worker.ctx.decodeFunction(frame, { enqueue: f => out.push(f) }, kind); return out;
}
const bytesOf = frame => Buffer.from(frame.data);
const noncesOf = frames => frames.map(f => bytesOf(f).subarray(-18, -6).toString('hex'));
const room8 = enc8('m4-room');

test('M4 (real WASM + worker): two pages install through their authorities and each decodes the other', async () => {
  const media = realMedia();
  const alice = realMember(media, 'alice', room8);
  const bob = realMember(media, 'bob', room8);
  try {
    alice.mls.create_group(room8);
    const added = alice.mls.add_member(room8, bob.mls.key_package(), enc8('bob'));
    bob.mls.join_from_welcome(added.welcome);
    assert.equal(await alice.authority.install(), 1n);
    assert.equal(await bob.authority.install(), 1n);
    const [aw, bw] = media.workers;
    assert.equal(peek(aw, 'workerSerial'), 0); assert.equal(peek(bw, 'workerSerial'), 0, 'each page has its own allocator');
    const sent = await encodeOn(aw, realFrame('key', 1));
    assert.equal(sent.length, 1);
    const clear = Buffer.from(realFrame('key', 1).data);
    const heard = await decodeOn(bw, { ...sent[0], data: sent[0].data.slice(0) });
    assert.equal(heard.length, 1, 'bob decodes alice');
    assert.deepEqual(Buffer.from(heard[0].data), clear, 'the plaintext survives the round trip');
    const back = await encodeOn(bw, realFrame('delta', 2));
    assert.equal((await decodeOn(aw, { ...back[0], data: back[0].data.slice(0) })).length, 1, 'alice decodes bob');
    assert.deepEqual(alice.fatals, []); assert.deepEqual(bob.fatals, []);
  } finally { alice.mls.free(); bob.mls.free(); media.close(); }
});

test('key-install race: a removal overtaking a real worker import keeps the session alive and paused until its key', async () => {
  let block = false; let reached; let release;
  const importing = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const media = realMedia({ subtle: {
    importKey: async (...args) => {
      if (block) { block = false; reached(); await gate; }
      return webcrypto.subtle.importKey(...args);
    },
    encrypt: (...args) => webcrypto.subtle.encrypt(...args),
    decrypt: (...args) => webcrypto.subtle.decrypt(...args),
    deriveKey: (...args) => webcrypto.subtle.deriveKey(...args),
  } });
  const alice = realMember(media, 'alice', room8);
  const bob = realMember(media, 'bob', room8);
  try {
    alice.mls.create_group(room8); await alice.authority.install();
    alice.mls.add_member(room8, bob.mls.key_package(), enc8('bob'));
    block = true;
    const join = alice.authority.install();
    await importing;
    const member = alice.mls.members(room8).find(m => new TextDecoder().decode(m.identity) === 'bob');
    alice.mls.remove_member(room8, member.index);
    const removal = alice.authority.install({ removal: true });
    await alice.authority.stats(); // the preceding pause has reached the real worker
    assert.equal((await encodeOn(media.workers[0], realFrame('key', 1))).length, 0, 'no old-key frame during the removal');
    release();
    const results = await Promise.allSettled([join, removal]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled'], 'pause must not turn the earlier install into a session-ending timeout');
    assert.deepEqual(results.map(r => r.value), [1n, 2n]);
    await alice.authority.stats();
    const sent = await encodeOn(media.workers[0], realFrame('key', 2));
    assert.equal(sent.length, 1, 'the surviving session resumes');
    assert.equal(bytesOf(sent[0]).subarray(-26, -18).readBigUInt64BE(), 2n);
    assert.deepEqual(alice.fatals, []);
  } finally {
    release(); alice.authority.close(); bob.authority.close();
    alice.mls.free(); bob.mls.free(); media.close();
  }
});

test('key-install race: queued Add and Remove capture their own epochs and keys with real WASM and worker', async () => {
  const expectedKeys = []; const matchingImports = [];
  let checkImports = false;
  const media = realMedia({ subtle: {
    importKey: (...args) => {
      if (checkImports && args[2] === 'AES-GCM') matchingImports.push(Buffer.from(args[1]).equals(Buffer.from(expectedKeys.shift())));
      return webcrypto.subtle.importKey(...args);
    },
    encrypt: (...args) => webcrypto.subtle.encrypt(...args),
    decrypt: (...args) => webcrypto.subtle.decrypt(...args),
    deriveKey: (...args) => webcrypto.subtle.deriveKey(...args),
  } });
  const alice = realMember(media, 'alice', room8);
  const bob = realMember(media, 'bob', room8);
  try {
    alice.mls.create_group(room8);
    await alice.authority.install();
    const added = alice.mls.add_member(room8, bob.mls.key_package(), enc8('bob'));
    bob.mls.join_from_welcome(added.welcome);
    expectedKeys.push(alice.mls.sender_key(room8, 0)); checkImports = true;
    const join = alice.authority.install(); // still queued when the removal merges
    const member = alice.mls.members(room8).find(m => new TextDecoder().decode(m.identity) === 'bob');
    alice.mls.remove_member(room8, member.index);
    expectedKeys.push(alice.mls.sender_key(room8, 0));
    const removal = alice.authority.install({ removal: true });
    const results = await Promise.allSettled([join, removal]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled'], 'both transitions finish without ending the session');
    assert.deepEqual(results.map(r => r.value), [1n, 2n], 'each acknowledgement belongs to its queued epoch');
    assert.deepEqual(matchingImports, [true, true], 'each epoch imports its own sender key');
    assert.deepEqual(alice.fatals, []);
    await alice.authority.stats(); // FIFO port barrier after the removal resume
    const worker = media.workers[0];
    assert.equal(peek(worker, 'descriptors.size'), 1, 'no pre-removal descriptor survives');
    const sent = await encodeOn(worker, realFrame('key', 7));
    assert.equal(sent.length, 1, 'the surviving session sends again');
    assert.equal(bytesOf(sent[0]).subarray(-26, -18).readBigUInt64BE(), 2n);
  } finally {
    alice.authority.close(); bob.authority.close();
    alice.mls.free(); bob.mls.free(); media.close();
  }
});

test('M4 (package test 7): terminating the worker retires its serial in WASM; sender_key for it fails and the replacement serial differs', async () => {
  const media = realMedia();
  const alice = realMember(media, 'alice', room8);
  try {
    alice.mls.create_group(room8);
    await alice.authority.install();
    assert.equal(alice.mls.sender_key(room8, 0).length, 16, 'live before the worker dies');
    media.workers[0].onerror({ message: 'worker script error' });
    await alice.authority.idle();
    assert.throws(() => alice.mls.sender_key(room8, 0), /not a live serial/, 'the dead serial gives out no key');
    assert.equal(media.workers.length, 2);
    assert.equal(media.workers[0].terminated, true);
    assert.equal(peek(media.workers[1], 'workerSerial'), 1, 'the replacement serial differs');
    assert.equal(alice.mls.sender_key(room8, 1).length, 16);
    assert.deepEqual(alice.fatals, []);
    await tick(); await tick(); // the resume travels over the port
    const old = await encodeOn(media.workers[1], realFrame('key', 3));
    assert.equal(old.length, 1, 'the replacement sends once it is installed and resumed');
  } finally { alice.mls.free(); media.close(); }
});

test('M4 (package test 8): the collision reproducer stays green under the real install path', async () => {
  const media = realMedia();
  const alice = realMember(media, 'alice', room8);
  try {
    alice.mls.create_group(room8);
    await alice.authority.install();
    media.workers[0].onerror({ message: 'worker script error' });
    await alice.authority.idle();
    const [first, second] = media.workers;
    const frames = Array.from({ length: 90 }, (_, i) => realFrame(i % 2 ? 'delta' : 'key', i));
    const outputs = [];
    for (const worker of [first, second]) {
      const fresh = frames.map(f => ({ ...f, data: f.data.slice(0) }));
      const sent = (await Promise.all(fresh.map(f => encodeOn(worker, f)))).flat();
      assert.equal(sent.length, 90, 'every frame is actually encrypted');
      for (const f of sent) assert.equal(f.data.byteLength, 78);
      outputs.push(noncesOf(sent));
    }
    for (const nonces of outputs) assert.equal(new Set(nonces).size, 90, 'distinct within a worker');
    assert.equal(new Set(outputs.flat()).size, 180, 'two workers of one leaf never share a nonce, even with identical randomness');
  } finally { alice.mls.free(); media.close(); }
});

test('M4 (N-M3-4, real worker): no frame leaves between a removal and its keyReady, and sending resumes only after it', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  let slow = false;
  const subtle = {
    importKey: async (...args) => { if (slow) { slow = false; await gate; } return webcrypto.subtle.importKey(...args); },
    encrypt: (...args) => webcrypto.subtle.encrypt(...args),
    decrypt: (...args) => webcrypto.subtle.decrypt(...args),
    deriveKey: (...args) => webcrypto.subtle.deriveKey(...args),
  };
  const media = realMedia({ subtle });
  const alice = realMember(media, 'alice', room8);
  const bob = enc8('bob');
  const other = new (require('./pkg-node/latch_mls.js').LatchClient)(bob);
  try {
    alice.mls.create_group(room8);
    alice.mls.add_member(room8, other.key_package(), bob);
    await alice.authority.install();
    const worker = media.workers[0];
    assert.equal((await encodeOn(worker, realFrame('key', 1))).length, 1, 'sending before the removal');
    const member = alice.mls.members(room8).find(m => new TextDecoder().decode(m.identity) === 'bob');
    alice.mls.remove_member(room8, member.index);
    slow = true;
    const removal = alice.authority.install({ removal: true });
    await tick(); await tick();
    assert.equal((await encodeOn(worker, realFrame('key', 2))).length, 0, 'paused: nothing leaves while the new key is not acknowledged');
    release();
    assert.equal(await removal, 2n);
    await tick(); await tick(); // the resume travels over the port
    const after = await encodeOn(worker, realFrame('key', 3));
    assert.equal(after.length, 1, 'sending resumes after keyReady');
    assert.equal(Buffer.from(after[0].data).subarray(-26, -18).readBigUInt64BE(0), 2n, 'under the new epoch');
    assert.deepEqual(alice.fatals, []);
  } finally { alice.mls.free(); other.free(); media.close(); }
});

test('M4 (real WASM): the preflight refusal of a guest without media v2 is a coded guest refusal the page classifies', () => {
  const { LatchClient } = require('./pkg-node/latch_mls.js');
  const alice = new LatchClient(enc8('alice'));
  const old = new LatchClient(enc8('incompatible'));
  const a = app();
  try {
    alice.create_group(room8);
    let refusal;
    try { alice.add_member(room8, old.incompatible_key_package_for_test(), enc8('incompatible')); } catch (error) { refusal = error; }
    assert.ok(refusal, 'the incompatible package is refused before any commit exists');
    assert.match(String(refusal.message), /^guest key package rejected:/);
    assert.equal(a.ctx.classifyMediaFailure(refusal), 'incompatible', 'and the page knows it is the media v2 profile');
    assert.equal(alice.epoch(room8), 0n, 'the refusal changed nothing');
  } finally { alice.free(); old.free(); }
});

// The hand-written external commit of the policy tests, made real: eve, an outsider holding
// bob's GroupInfo, builds an external commit with OpenMLS; alice's real `process_message`
// result goes to the real `commitVerdict`, then the same bytes go through the page's real
// `applyCommit`. Accepted, eve would join without the host and hold the next epoch's keys.
test('M4 (real WASM): an outsider\'s real external commit is refused by commitVerdict and never joins', async () => {
  const media = realMedia();
  const alice = realMember(media, 'alice', room8);
  const { LatchClient } = require('./pkg-node/latch_mls.js');
  const bob = new LatchClient(enc8('bob'));
  const eve = new LatchClient(enc8('eve'));
  try {
    alice.mls.create_group(room8);
    bob.join_from_welcome(alice.mls.add_member(room8, bob.key_package(), enc8('bob')).welcome);
    const commit = eve.external_commit_for_test(bob.export_group_info_for_test(room8));
    const state = alice.a.run('state');
    state.mls = alice.mls; state.groupId = room8; state.inGroup = true; state.authority = alice.authority;
    const verdict = alice.a.ctx.commitVerdict(alice.mls.process_message(room8, commit));
    assert.equal(verdict.ok, false, 'the policy refuses the real result');
    assert.equal(verdict.reason, 'someone tried to restructure the room');
    alice.mls.reject_staged_commit(room8);
    await alice.a.ctx.applyCommit({ seq: 1, from: 'eve', data: Buffer.from(commit).toString('base64') });
    assert.equal(alice.mls.epoch(room8), 1n, 'the page refused it: the epoch did not move');
    assert.deepEqual(alice.mls.members(room8).map(m => new TextDecoder().decode(m.identity)), ['alice', 'bob'],
      'the outsider never joins the roster');
    assert.throws(() => alice.mls.accept_staged_commit(room8), /no staged commit/, 'nothing is left staged to merge');
    assert.equal(alice.a.run('state.unverified'), true);
    assert.match(alice.a.run("document.getElementById('log').textContent"), /someone tried to restructure the room/);
    assert.deepEqual(alice.fatals, []);
  } finally { alice.mls.free(); bob.free(); eve.free(); media.close(); }
});

// ---- P-0a M4 fix round (F-M4-1, SR-P1, SR-P13) ----
test('F-M4-1: a removal arriving during worker-death recovery is never undercut by the recovery resume', async () => {
  const a = recoveryApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.media.workers[0].onerror({ message: 'worker script error' });
  await flush();
  const recoveryInstall = a.media.ports[1].sent.findLast(m => m.operation === 'install');
  a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true });
  await flush();
  answerInstall(a.media, a.media.ports[1]); // the recovery keyReady, processed after the removal pause
  assert.equal(recoveryInstall.removal, false);
  await flush(); await flush();
  const sent = a.media.ports[1].sent;
  const removalInstallAt = sent.findIndex(m => m.operation === 'install' && m.removal);
  assert.ok(removalInstallAt >= 0, 'the removal install was posted');
  assert.ok(!sent.slice(0, removalInstallAt).some((m, i) => i > 1 && m.operation === 'setEnabled' && m.enabled === true),
    'no resume before the removal install is posted');
  assert.ok(!sent.some(m => m.operation === 'setEnabled' && m.enabled === true), 'and none before its keyReady');
  answerInstall(a.media, a.media.ports[1]);
  await removal;
  assert.equal(sent.filter(m => m.operation === 'setEnabled' && m.enabled === true).length, 1, 'exactly one resume');
  assert.equal(sent.at(-1).enabled, true, 'it is the last message, after the removal keyReady');
  assert.equal(a.run('fatals.length'), 0);
});

test('SR-P1: a worker rejected reply is a failed transition, never a success', async () => {
  const a = authorityApp({ ack: false });
  const installing = a.ctx.refreshMediaKey();
  const rejected = assert.rejects(installing, /media key install rejected: stale generation/);
  await flush();
  const install = a.media.ports[0].sent.at(-1);
  a.media.ports[0].onmessage({ data: { operation: 'rejected', requestId: install.requestId, reason: 'stale generation' } });
  await rejected;
  assert.notEqual(a.run('state.security'), 'verified', 'the pill is not verified by a rejection');
  assert.equal(a.run('state.epoch'), null);
});

test('SR-P13: transitions are serialized: the second install is not posted before the first is acknowledged', async () => {
  const a = authorityApp({ ack: false });
  const one = a.ctx.refreshMediaKey();
  a.setEpoch(4n);
  const two = a.ctx.refreshMediaKey();
  await flush(); await flush();
  assert.equal(installsOf(a).length, 1, 'only the first install is out');
  answerInstall(a.media);
  await one; await flush(); await flush();
  assert.equal(installsOf(a).length, 2, 'the second follows its acknowledgement');
  assert.deepEqual(installsOf(a).map(m => m.generation), [0n, 1n]);
  answerInstall(a.media); await two;
});

// ---- P-0a M4 fix round 2 (F-M4-4, F-M4-6) ----
const resumesOf = port => port.sent.filter(m => m.operation === 'setEnabled' && m.enabled === true);
const lastInstallBefore = (port, index) => port.sent.slice(0, index).findLast(m => m.operation === 'install');

test('F-M4-4 (probe a4): a second removal paused while the first removal acknowledges: the first never resumes sending', async () => {
  const a = authorityApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  const port = a.media.ports[0];
  a.setEpoch(4n);
  const r1 = a.ctx.refreshMediaKey({ wipe: true }); await flush(); // removal 1: pause, install(epoch 4) out
  a.setEpoch(5n);
  const r2 = a.ctx.refreshMediaKey({ wipe: true }); // removal 2: its pause is posted at once
  const pause2At = port.sent.length - 1;
  assert.deepEqual([port.sent[pause2At].operation, port.sent[pause2At].enabled], ['setEnabled', false]);
  answerInstall(a.media); // removal 1 keyReady arrives after the second pause
  await r1; await flush(); await flush();
  assert.equal(resumesOf(port).length, 0, 'no resume between the second removal pause and its keyReady');
  const install2 = port.sent.findLast(m => m.operation === 'install');
  assert.equal(install2.descriptor.epoch, 5n, 'the second removal install follows');
  answerInstall(a.media); await r2;
  assert.equal(resumesOf(port).length, 1, 'sending resumes once');
  assert.equal(port.sent.at(-1).enabled, true, 'after the second keyReady');
  assert.equal(lastInstallBefore(port, port.sent.length).descriptor.epoch, 5n, 'under the epoch-5 key');
  assert.equal(a.run('fatals.length'), 0);
});

test('F-M4-4 (probe a5): a second removal during a first removal during a recovery resumes once, after the second keyReady', async () => {
  const a = recoveryApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.media.workers[0].onerror({ message: 'worker script error' }); await flush();
  const port = a.media.ports[1];
  a.setEpoch(4n);
  const r1 = a.ctx.refreshMediaKey({ wipe: true }); await flush();
  answerInstall(a.media, port); // the recovery keyReady: its resume is skipped
  await flush(); await flush();
  a.setEpoch(5n);
  const r2 = a.ctx.refreshMediaKey({ wipe: true }); await flush();
  answerInstall(a.media, port); // removal 1 keyReady, after the second pause
  await r1; await flush(); await flush();
  assert.equal(resumesOf(port).length, 0, 'no resume before the second removal keyReady');
  answerInstall(a.media, port); await r2;
  assert.equal(resumesOf(port).length, 1, 'exactly one resume');
  assert.equal(port.sent.at(-1).enabled, true);
  assert.equal(lastInstallBefore(port, port.sent.length).descriptor.epoch, 5n);
  assert.equal(a.run('fatals.length'), 0);
});

test('F-M4-4: removals queued behind a running transition: only the last one to pause resumes sending', async () => {
  const a = authorityApp({ ack: false });
  const busy = a.ctx.refreshMediaKey(); await flush(); // a join install is out, unacknowledged
  const port = a.media.ports[0];
  a.setEpoch(4n);
  const r1 = a.ctx.refreshMediaKey({ wipe: true });
  a.setEpoch(5n);
  const r2 = a.ctx.refreshMediaKey({ wipe: true }); // both pauses are posted before either transition starts
  answerInstall(a.media); await busy; await flush(); await flush();
  answerInstall(a.media); await r1; await flush(); await flush(); // removal 1 keyReady
  assert.equal(resumesOf(port).length, 0, 'removal 1 does not resume while removal 2 is pending');
  answerInstall(a.media); await r2;
  assert.equal(resumesOf(port).length, 1);
  assert.equal(port.sent.at(-1).enabled, true);
});

test('F-M4-6: one removal alone resumes once, after its own keyReady, under its epoch', async () => {
  const a = authorityApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  const port = a.media.ports[0];
  a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true }); await flush();
  assert.equal(resumesOf(port).length, 0, 'paused until the keyReady');
  answerInstall(a.media); await removal;
  assert.equal(resumesOf(port).length, 1);
  assert.equal(port.sent.at(-1).enabled, true);
  assert.equal(lastInstallBefore(port, port.sent.length).descriptor.epoch, 4n);
});

test('F-M4-6 (probe d): a recovery after an earlier removal still resumes once, under the current epoch', async () => {
  const a = recoveryApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.setEpoch(4n);
  const removal = a.ctx.refreshMediaKey({ wipe: true }); await flush(); answerInstall(a.media); await removal;
  a.media.workers[0].onerror({ message: 'worker script error' }); await flush();
  const port = a.media.ports[1];
  assert.equal(resumesOf(port).length, 0);
  answerInstall(a.media, port); await a.run('state.authority').idle();
  assert.equal(resumesOf(port).length, 1, 'exactly one resume');
  assert.equal(port.sent.at(-1).enabled, true);
  assert.equal(lastInstallBefore(port, port.sent.length).descriptor.epoch, 4n);
  assert.equal(a.run('fatals.length'), 0);
});

test('F-M4-6 (probe c3): a join merged during a recovery does not cancel the recovery resume', async () => {
  const a = recoveryApp({ ack: false });
  const first = a.ctx.refreshMediaKey(); await flush(); answerInstall(a.media); await first;
  a.media.workers[0].onerror({ message: 'worker script error' }); await flush();
  const port = a.media.ports[1];
  a.setEpoch(4n);
  const join = a.ctx.refreshMediaKey(); await flush();
  answerInstall(a.media, port); await flush(); await flush(); // recovery keyReady
  answerInstall(a.media, port); await join;
  assert.equal(resumesOf(port).length, 1, 'exactly one resume');
  const resumeAt = port.sent.findIndex(m => m.operation === 'setEnabled' && m.enabled === true);
  assert.equal(lastInstallBefore(port, resumeAt).descriptor.epoch, 3n, 'it follows the acknowledged recovery install');
  assert.equal(port.sent.findLast(m => m.operation === 'install').descriptor.epoch, 4n, 'the join then installs epoch 4');
  assert.equal(a.run('fatals.length'), 0);
});

// UX-03 G1: audioTiles publishes occupied members' audio, read only, for the speaker feed.
test('UX-03 G1: audioTiles lists a member\'s unmuted audio keyed by clientId, never an empty slot or share audio', async () => {
  const t = await shareTileApp('host');
  const audioIds = () => Array.from(t.r.a.ctx.views.at(-1).audioTiles, tile => tile.id);
  const mic = t.r.track('bob-mic', 'audio');
  t.r.arrive('r0a', 'bob', mic);
  assert.deepEqual(audioIds(), ['bob'], 'bob\'s mic is published');
  assert.equal(t.r.a.ctx.views.at(-1).audioTiles[0].stream.tracks.includes(mic), true);
  for (const tile of t.r.a.ctx.views.at(-1).audioTiles) assert.deepEqual(Object.keys(tile).sort(), ['id', 'stream'], 'F-G1-2: exactly {id, stream}, never the element');
  const slot = t.r.track('slot-7a', 'audio');
  slot.muted = true;
  t.r.arrive('r7a', 'dave', slot);
  t.r.a.run('publish()');
  assert.deepEqual(audioIds(), ['bob'], 'an unoccupied slot is not published');
  slot.muted = false;
  slot.onunmute();
  assert.deepEqual(audioIds().sort(), ['bob', 'dave'], 'media in the slot publishes it');
  await t.r.shareState('bob', true);
  t.r.arrive('s0a', 'bob.share', t.r.track('bob-share-audio'));
  t.r.a.run('publish()'); // F-G1-1: share audio arrival publishes nothing, so read a fresh view
  assert.deepEqual(audioIds().sort(), ['bob', 'dave'], 'share audio is not published');
  await t.handle({ type: 'member-left', clientId: 'bob' });
  assert.deepEqual(audioIds(), ['dave'], 'a member who left is unpublished');
});

test('UX-03 G1: a connected video element in remoteTiles is never published as audio', async () => {
  const t = await shareTileApp('host');
  t.r.arrive('r0a', 'bob', t.r.track('bob-mic', 'audio'));
  t.r.a.run("for (const [k, el] of state.remoteTiles) if (k.endsWith('/video') && !el.isConnected) $('grid').appendChild(el); publish()");
  const ids = Array.from(t.r.a.ctx.views.at(-1).audioTiles, tile => tile.id);
  assert.deepEqual(ids, ['bob'], 'only the audio key is published, once');
});

// UX-01 C2: host-held spotlight and multi-pin (spec §2-§3; kit M4; F9).
function directiveApp() {
  const a = app();
  a.run('state.directives = freshDirectives();');
  return a;
}
const spotMsg = (from, ids, seq) => ({ type: 'host-directive', from, directive: { action: 'spotlight', spotlight: ids, seq } });

test('C2 CT1 (kit M4): a directive from anyone but the named host is ignored', () => {
  const a = directiveApp();
  const v = watch(a);
  a.ctx.applyDirectiveState({ host: 'alice', seq: 0, multiPinAll: true, multiPin: false });
  a.ctx.onHostDirective(spotMsg('mallory', ['mallory'], 1));
  assert.deepEqual(v.last().spotlight, { ids: [], seq: 0 });
  a.ctx.onHostDirective(spotMsg('alice', ['bob'], 1));
  assert.deepEqual(v.last().spotlight, { ids: ['bob'], seq: 1 });
});

test('C2 CT2: an older or repeated seq never replaces a newer set', () => {
  const a = directiveApp();
  const v = watch(a);
  a.ctx.applyDirectiveState({ host: 'alice', seq: 0, multiPinAll: true, multiPin: false });
  a.ctx.onHostDirective(spotMsg('alice', ['bob'], 2));
  a.ctx.onHostDirective(spotMsg('alice', ['carol'], 1));
  a.ctx.onHostDirective(spotMsg('alice', ['carol'], 2));
  assert.deepEqual(v.last().spotlight, { ids: ['bob'], seq: 2 });
  a.ctx.applyDirectiveState({ host: 'alice', spotlight: ['carol'], seq: 1, multiPinAll: true, multiPin: false });
  assert.deepEqual(v.last().spotlight, { ids: ['bob'], seq: 2 }, 'an older snapshot (a late Welcome) rolls nothing back');
});

test('C2 CT3: nothing is published until the server has said; then the snapshot is the state', () => {
  const a = directiveApp();
  const v = watch(a);
  assert.equal(v.last().spotlight, null);
  assert.equal(v.last().multiPin, null, 'the toggle comes from the server, never from a default of our own');
  a.ctx.applyDirectiveState({ host: 'alice', spotlight: ['bob'], seq: 3, multiPinAll: false, multiPin: true });
  assert.deepEqual(v.last().spotlight, { ids: ['bob'], seq: 3 });
  assert.deepEqual(v.last().multiPin, { all: false, granted: true });
});

test('C2 CT4: the toggle and our own grant apply; someone else\'s grant does not', () => {
  const a = directiveApp();
  const v = watch(a);
  a.run("state.clientId = 'bob';");
  a.ctx.applyDirectiveState({ host: 'alice', seq: 0, multiPinAll: true, multiPin: false });
  const pin = (target, enabled, seq) => ({ type: 'host-directive', from: 'alice', directive: { action: 'multipin', target, enabled, seq } });
  a.ctx.onHostDirective(pin('carol', true, 1));
  assert.deepEqual(v.last().multiPin, { all: true, granted: false });
  a.ctx.onHostDirective(pin('bob', true, 2));
  a.ctx.onHostDirective(pin(undefined, false, 3));
  assert.deepEqual(v.last().multiPin, { all: false, granted: true });
});

test('C2 CT5: before admission a guest ignores directives; host-departed ends the host\'s say', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.applyDirectiveState({ host: 'alice', seq: 0, multiPinAll: true, multiPin: false });
  await a.ctx.handleGuestMessage(spotMsg('alice', ['alice'], 1));
  assert.deepEqual(v.last().spotlight, { ids: [], seq: 0 }, 'not in the group yet');
  a.run('state.inGroup = true;');
  await a.ctx.handleGuestMessage(spotMsg('alice', ['alice'], 1));
  assert.deepEqual(v.last().spotlight, { ids: ['alice'], seq: 1 });
  await a.ctx.handleGuestMessage({ type: 'host-departed', clientId: 'alice' });
  await a.ctx.handleGuestMessage(spotMsg('alice', ['bob'], 2));
  assert.deepEqual(v.last().spotlight.ids, ['alice'], 'a host whose seat ended directs nothing');
});

test('C2 CT6: the Welcome\'s room state applies only once the Welcome admits', async () => {
  const a = await startedGuest();
  const v = watch(a);
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  await a.ctx.handleGuestMessage({ type: 'mls-welcome', seq: 1, data: 'AA==', members: ['alice', 'guest1'],
    directives: { host: 'alice', spotlight: ['alice'], seq: 4, multiPinAll: false, multiPin: false } });
  assert.equal(v.last().spotlight, null, 'nothing applies before the Welcome admits');
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  a.calls.receive[0].onAdmitted();
  await flush();
  assert.deepEqual(v.last().spotlight, { ids: ['alice'], seq: 4 });
  assert.deepEqual(v.last().multiPin, { all: false, granted: false });
});

test('C2 CT7 (F9): a tile adds or removes exactly its own person; only Clear clears', async () => {
  const a = await startedHost();
  await joinedHost(a);
  const sent = () => a.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  a.ctx.spotlight('A', true);
  a.ctx.spotlight('A', false);
  assert.deepEqual(sent(), [{ action: 'spotlight', op: 'add', target: 'A' }, { action: 'spotlight', op: 'remove', target: 'A' }]);
  assert.ok(sent().every(d => d.op !== 'clear' && !('spotlight' in d)), 'no clear and no replace-all from a tile');
  a.ctx.clearSpotlight();
  a.ctx.setMultiPinAll(false);
  assert.deepEqual(sent().slice(2), [{ action: 'spotlight', op: 'clear' }, { action: 'multipin', enabled: false }]);
});

test('C2 CT7b: a guest sends no directive', async () => {
  const a = await startedGuest();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.spotlight('A', true);
  a.ctx.clearSpotlight();
  a.ctx.setMultiPinAll(true);
  assert.equal(a.sockets[0].sent.filter(m => m.type === 'host-directive').length, 0);
  // Admitted and ready (MF3): only the host check stands between a guest and a directive.
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  a.calls.receive[0].onAdmitted();
  await flush();
  assert.equal(a.run('state.readySent'), true, 'the admitted guest has sent ready');
  a.ctx.spotlight('A', true);
  a.ctx.clearSpotlight();
  a.ctx.setMultiPinAll(true);
  a.ctx.grantMultiPin('A', true);
  assert.equal(a.sockets[0].sent.filter(m => m.type === 'host-directive').length, 0);
});

test('C2 CT8: the host survives its own coded refusals; an uncoded error still ends the session', async () => {
  const a = await startedHost();
  await joinedHost(a);
  for (const code of ['spotlight-full', 'directive-target']) {
    await a.ctx.handleHostMessage({ type: 'error', code, error: code, clientId: 'A' });
  }
  await assert.rejects(a.ctx.handleHostMessage({ type: 'error', error: 'only the ready host may send host directives' }));
});

test('C2 CT10: a new session starts from nothing, so the next room\'s seq 0 applies', async () => {
  const a = await startedHost();
  const v = watch(a);
  await joinedHost(a, { directives: { host: 'host1', spotlight: ['bob'], seq: 9, multiPinAll: false, multiPin: false, grants: ['bob'] } });
  assert.equal(a.run('state.readySent'), true, 'joined made this host ready (CT11)');
  a.ctx.leave();
  assert.equal(a.run('state.readySent'), false, 'leave() drops the ready flag with the session (GF1)');
  assert.equal(v.last().grants, null, 'a host publishes no grant list until a snapshot names a host (GF3)');
  // Review F3 / builder F1: state.mls is null after leave(). A new session starts in joinAsHost, as in the
  // F-4 M5 template (app.test.cjs:1383-1387), and that is where the C2 reset now lives (rev 2 F1).
  await a.ctx.joinAsHost('demo2');
  a.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  await joinedHost(a, { directives: { host: 'host1', seq: 0, multiPinAll: true, multiPin: false } });
  assert.deepEqual(v.last().spotlight, { ids: [], seq: 0 });
  assert.deepEqual(v.last().multiPin, { all: true, granted: false });
  assert.deepEqual(v.last().grants, [], 'the last room\'s grant list resets with the rest (6b)');
});

test('C2 CT13 (6b): the host keeps the grant list; a grantee who leaves drops off; only a host publishes it', async () => {
  const a = await startedHost();
  const v = watch(a);
  const id = a.run('state.clientId');
  await joinedHost(a, { members: [id, 'bob', 'carol'], directives: { host: id, seq: 2, multiPinAll: false, multiPin: false, grants: ['carol'] } });
  assert.deepEqual(v.last().grants, ['carol'], 'the host\'s own snapshot is the list (G-1)');
  const grant = (target, enabled, seq) => ({ type: 'host-directive', from: id, directive: { action: 'multipin', target, enabled, seq } });
  await a.ctx.handleHostMessage(grant('bob', true, 3));
  await a.ctx.handleHostMessage(grant('carol', false, 4));
  await a.ctx.handleHostMessage(grant('carol', true, 4)); // a repeated seq changes nothing
  assert.deepEqual(v.last().grants, ['bob']);
  assert.deepEqual(v.last().multiPin, { all: false, granted: false }, 'someone else\'s grant is not the host\'s own');
  await a.ctx.handleHostMessage({ type: 'member-left', clientId: 'bob' });
  assert.deepEqual(v.last().grants, [], 'a grantee who leaves drops off, as the server drops the grant (S14b)');
  a.ctx.grantMultiPin('carol', true);
  assert.deepEqual(a.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive),
    [{ action: 'multipin', target: 'carol', enabled: true }]);

  const g = directiveApp();
  const gv = watch(g);
  g.run("state.clientId = 'bob';");
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: false, multiPin: false, grants: ['carol'] });
  assert.equal(gv.last().grants, null, 'only a host publishes a grant list');
});

test('C2 CT11 (review F2): no directive leaves before this socket has sent ready', async () => {
  const a = await startedHost();
  const directives = () => a.sockets.flatMap(s => s.sent).filter(m => m.type === 'host-directive');
  a.ctx.spotlight('A', true); // the socket is open, but joined isn't handled yet, so no ready has gone out
  a.ctx.clearSpotlight();
  assert.equal(directives().length, 0, 'a pre-ready click sends nothing, so the server never answers not-ready');
  await joinedHost(a);
  a.ctx.spotlight('A', true);
  assert.equal(directives().length, 1);
});

test('C2 CT9: a host directive reaches the host handler, and the snapshot rides on joined', async () => {
  const a = await startedHost();
  const v = watch(a);
  const id = await joinedHost(a, { directives: { host: 'host1', spotlight: ['bob'], seq: 5, multiPinAll: true, multiPin: false } });
  assert.deepEqual(v.last().spotlight, { ids: ['bob'], seq: 5 });
  await a.ctx.handleHostMessage(spotMsg(id, [], 6));
  assert.deepEqual(v.last().spotlight, { ids: [], seq: 6 });
});

// SEC-TOK-1 (kit revision 3, 4.2). No room ID, client ID or token travels in a
// socket URL; each socket's first message is the auth message with at most
// one token, sent on the socket whose open fired, under the generation guard.

const AUTH_ID = /^[A-Za-z0-9_-]{1,64}$/;

function assertAuthFirst(socket, label) {
  assert.doesNotMatch(socket.url, /\?/, `${label}: the URL has no query`);
  assert.doesNotMatch(socket.url, /creatorToken|sessionToken|room=|clientId=/, `${label}: no credential in the URL`);
  assert.equal(socket.url, 'ws://latch.test/ws', `${label}: the URL is the bare /ws`);
  const first = socket.sent[0];
  assert.equal(first?.type, 'auth', `${label}: the first message is the auth message`);
  assert.equal(first.room, 'demo', `${label}: the auth names the room`);
  assert.match(first.clientId, AUTH_ID, `${label}: the auth names a well-formed clientId`);
  const tokens = ['creatorToken', 'sessionToken'].filter(k => k in first);
  assert.ok(tokens.length <= 1, `${label}: at most one token field, got ${tokens.join(',')}`);
  return first;
}

test('SEC-TOK-1 U: through a scripted session no socket URL carries a credential and every first message is the auth message', async () => {
  const g = await startedGuest();
  g.sockets[0].open();
  const guestAuth = assertAuthFirst(g.sockets[0], 'guest start');
  assert.deepEqual(guestAuth, { type: 'auth', room: 'demo', clientId: 'guest1' });

  const a = await startedHost();
  a.sockets[0].open();
  assert.deepEqual(assertAuthFirst(a.sockets[0], 'host start'), { type: 'auth', room: 'demo', clientId: 'host1', creatorToken: 'creator-tok' });
  const id = await joinedHost(a);
  a.sockets[0].close();
  await flush();
  assert.equal(a.sockets.length, 2, 'the drop reconnects once');
  a.sockets[1].open();
  assert.deepEqual(assertAuthFirst(a.sockets[1], 'host reconnect'), { type: 'auth', room: 'demo', clientId: id, sessionToken: 'sess-tok' });
  await a.ctx.handleHostMessage({ type: 'joined', admin: id, token: 'sess-tok2', members: [id], seq: 0 });
  a.sockets[1].readyState = 3;
  a.sockets[1].onerror({});
  a.sockets[1].onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(a.sockets.length, 3, 'the 1006 failure reconnects once');
  a.sockets[2].open();
  assert.deepEqual(assertAuthFirst(a.sockets[2], 'host reconnect after 1006'), { type: 'auth', room: 'demo', clientId: id, sessionToken: 'sess-tok2' });
  for (const s of [...g.sockets, ...a.sockets]) assert.equal(s.sent.filter(m => m.type === 'auth').length, 1, 'one auth per socket');
});

test('SEC-TOK-1 W: the auth message goes out on the socket whose open fired, never on a stale one', async () => {
  const a = await startedGuest();
  const stale = a.sockets[0];
  a.ctx.leave();
  a.ctx.attachGuest({ secret: new Uint8Array(16).fill(1), admission: a.admission, onState: update => a.calls.onState.push(update) });
  a.ctx.attachMedia({ stream: { getTracks: () => [{ stop() {} }] }, name: 'Ada' });
  a.ctx.bindControls();
  await flush();
  await flush();
  assert.equal(a.sockets.length, 2);
  const current = a.sockets[1];
  assert.equal(a.run('state.ws') === current, true, 'the new socket is current');
  const staleBefore = stale.sent.length; // leave() said goodbye on it
  assert.equal(stale.sent.filter(m => m.type === 'auth').length, 0, 'the stale socket never opened, so no auth yet');
  stale.open();
  assert.equal(stale.sent.length, staleBefore, 'a stale socket opening sends nothing on itself');
  assert.deepEqual(current.sent, [], 'a stale socket opening sends nothing on the current socket');
  current.open();
  assert.deepEqual(current.sent.filter(m => m.type === 'auth'), [{ type: 'auth', room: 'demo', clientId: 'guest2' }], 'the current socket sends exactly one auth');
  assert.equal(stale.sent.filter(m => m.type === 'auth').length, 0, 'the stale socket still carries no auth');
  assert.equal(current.sent.filter(m => m.type === 'auth').length, 1, 'the current socket never receives two auth messages');
});

async function assertReknockIdentity(a) {
  assert.equal(a.sockets.length, 2, 'exactly two sockets');
  const [first, second] = a.sockets;
  for (const s of [first, second]) assert.doesNotMatch(s.url, /\?/, 'no query');
  const a0 = first.sent[0];
  const a1 = second.sent[0];
  assert.equal(a0?.type, 'auth', 'the first socket opened with the auth message');
  assert.equal(a1?.type, 'auth', 'the re-knock socket opened with the auth message');
  assert.equal(a1.room, a0.room, 'same room');
  assert.ok(a1.clientId, 'the re-knock clientId is non-empty');
  assert.match(a1.clientId, AUTH_ID);
  assert.notEqual(a1.clientId, a0.clientId, 'the re-knock presents a fresh clientId');
  for (const m of [a0, a1]) assert.ok(!('creatorToken' in m) && !('sessionToken' in m), 'a guest auth carries no token');
}

test('SEC-TOK-1 V1: a dropped guest re-knocks with a fresh clientId on the auth message', async () => {
  const a = await startedGuest();
  a.sockets[0].open();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.guestDropped();
  await flush();
  a.sockets[1].open();
  await assertReknockIdentity(a);
  a.ctx.guestDropped();
  await flush();
  assert.equal(a.sockets.length, 2, 'a second drop opens no third socket');
});

test('SEC-TOK-1 V2: a drop during a pending stay decision re-knocks with a fresh clientId on the auth message', async () => {
  const stay = { reason: 'not-now', message: 'The host will let you in soon', label: 'Server said', effect: 'stay' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const a = await startedGuest({ outcomeResult: async () => { await gate; return stay; } });
  a.sockets[0].open();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  const handling = a.ctx.handleGuestMessage({ type: 'outcome', outcome: { knockId: 'AQ==', decision: 'not-now' } });
  await flush();
  a.ctx.guestDropped();
  release();
  await handling;
  await flush();
  a.sockets[1].open();
  await assertReknockIdentity(a);
});

test('SEC-TOK-1 V3: a drop while sharing re-knocks with a fresh clientId on the auth message', async () => {
  const a = await startedGuest();
  a.sockets[0].open();
  await a.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  a.ctx.shareStream = picked('browser', { label: 'Tab audio' });
  a.run("state.share = { stream: shareStream, surface: 'browser', hasSound: true, windowLine: null }; state.sharePending = true;");
  a.ctx.guestDropped();
  await flush();
  a.sockets[1].open();
  await assertReknockIdentity(a);
});

// Slice 3 (UX-04 Task 4): chat transport in the legacy session.
function chatApp() {
  const a = app();
  inGroup(a);
  a.run(`state.security = 'verified'; globalThis.sentFrames = []; globalThis.chatEvents = []; globalThis.opened = [];
    globalThis.sealCount = 0; globalThis.failed = 0; globalThis.epochNow = 1; failSession = () => { failed++; };
    state.ws = { readyState: 1, send: data => sentFrames.push(JSON.parse(data)) }; globalThis.WebSocket = { OPEN: 1 };
    attachChat(e => chatEvents.push(e));
    Object.assign(state.mls, {
      epoch: () => BigInt(epochNow),
      create_app_message: () => new Uint8Array([0xC0, ++sealCount]),
      open_app_message: (_, data) => {
        opened.push(data);
        if (data[0] === 0xEE) throw new Error('aead');
        return { data: new Uint8Array([104, 105]), sender: { kind: 'member', identity: new TextEncoder().encode('alice'), signatureKey: new Uint8Array([6]) } };
      },
      group_extensions: () => ({ latchHost: { signatureKey: new Uint8Array([6]) } }),
    });`);
  return a;
}
const b64 = bytes => Buffer.from(bytes).toString('base64');

test('chat A4.1: sendChat seals with MLS and puts only the sealed bytes on the wire', () => {
  const a = chatApp();
  const result = a.run(`sendChat(new TextEncoder().encode('secret words'))`);
  assert.equal(result.ok, true);
  const frames = a.run('sentFrames');
  assert.equal(frames.length, 1);
  assert.deepEqual(Object.keys(frames[0]).sort(), ['data', 'type']);
  assert.equal(frames[0].type, 'chat');
  assert.equal(frames[0].data, b64([0xC0, 1]));
});

test('chat A4.2: sendChat refuses before the call is verified and sends nothing', () => {
  const a = chatApp();
  a.run(`state.security = 'securing'`);
  assert.equal(a.run(`sendChat(new Uint8Array([1])).ok`), false);
  a.run(`state.security = 'verified'; state.inGroup = false`);
  assert.equal(a.run(`sendChat(new Uint8Array([1])).ok`), false);
  assert.equal(a.run('sentFrames.length'), 0);
});

test('chat A4.3: an unreadable chat frame is dropped on both paths and never ends the session', async () => {
  const a = chatApp();
  await a.ctx.handleGuestMessage({ type: 'chat', data: b64([0xEE]) });
  await a.ctx.handleHostMessage({ type: 'chat', data: b64([0xEE]) });
  assert.equal(a.run('opened.length'), 2);
  assert.equal(a.run('failed'), 0);
  assert.equal(a.run('chatEvents.length'), 0);
  assert.equal(a.run('state.lastSeq'), 0, 'chat never touches the commit sequence');
});

test('chat A4.4: our echo after a commit from someone else is marked crossed', async () => {
  const a = chatApp();
  a.run(`sendChat(new Uint8Array([1]))`);
  await a.ctx.onMlsCommit({ seq: 1, from: 'alice', data: 'Yg==' }); // inGroup's fake accepts it
  a.ctx.onChat({ type: 'chat', data: b64([0xC0, 1]) });
  const events = a.run('chatEvents');
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ type: 'delivered', ref: 1, crossed: true }]);
  assert.equal(a.run('opened.length'), 0, 'our own echo is recognised by its bytes, never opened');
});

test('chat A4.5: our own commit after sending does not mark our message crossed', async () => {
  const a = chatApp();
  a.run(`sendChat(new Uint8Array([1]))`);
  a.run('epochNow++'); // our commit self-merges before it is sent (E9)
  a.ctx.send({ type: 'mls-commit', data: 'Yw==' });
  await a.ctx.onMlsCommit({ seq: 1, from: 'bob', data: 'Yw==' }); // our own commit's echo
  a.ctx.onChat({ type: 'chat', data: b64([0xC0, 1]) });
  assert.equal(a.run('chatEvents[0].crossed'), false);
});

test('chat A4.6: chat-refused names the oldest pending send and never ends the session', async () => {
  const a = chatApp();
  a.run(`sendChat(new Uint8Array([1])); sendChat(new Uint8Array([2]))`);
  a.ctx.onChat({ type: 'chat', data: b64([0xC0, 1]) });
  await a.ctx.handleHostMessage({ type: 'chat-refused', reason: 'rate', retryAfterMs: 1200 });
  const events = JSON.parse(JSON.stringify(a.run('chatEvents')));
  assert.deepEqual(events[1], { type: 'refused', ref: 2, reason: 'rate', retryAfterMs: 1200 });
  assert.equal(a.run('failed'), 0);
});

test('chat A4.7: the sender comes from MLS, not from the server envelope', () => {
  const a = chatApp();
  a.run(`state.host = { names: new Map([['alice', 'Alice K']]) }`);
  a.ctx.onChat({ type: 'chat', from: 'mallory', data: b64([0x01]) });
  const event = a.run('chatEvents[0]');
  assert.equal(event.type, 'received');
  assert.equal(event.from.clientId, 'alice');
  assert.equal(event.from.rosterName, 'Alice K');
  assert.equal(event.from.isHost, true);
});

test('chat A4.8: a chat frame before the Welcome is ignored and never opened', () => {
  const a = chatApp();
  a.run('state.inGroup = false');
  a.ctx.onChat({ type: 'chat', data: b64([0x01]) });
  assert.equal(a.run('opened.length'), 0);
});

test('chat A4.9: leave forgets pending sends and tells the bridge to reset', () => {
  const a = chatApp();
  a.run(`sendChat(new Uint8Array([1])); state.ws.close = () => {}; state.localStream = null;`);
  a.ctx.leave();
  assert.equal(a.run('state.chat.pending.length'), 0);
  assert.equal(a.run('chatEvents[chatEvents.length - 1].type'), 'reset');
});

// Slice 4: host and co-host moderation (AGENTS.md §3 E).
const modMsg = (from, action, extra = {}) => ({ type: 'host-directive', from, directive: { action, ...extra } });

test('S4 A1: a mute from the host or a co-host turns our mic off with a notice; anyone else is ignored', () => {
  const a = directiveApp();
  const v = watch(a);
  a.run("state.clientId = 'carol'; globalThis.mic = { kind: 'audio', enabled: true, stop() {} }; state.localStream = { getTracks: () => [mic] };");
  a.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] });
  a.ctx.onHostDirective(modMsg('mallory', 'mute_participant', { target: 'carol' }));
  a.ctx.onHostDirective(modMsg('carol', 'mute_all'));
  assert.equal(a.run('mic.enabled'), true, 'a guest, or ourselves, cannot mute us');
  assert.equal(v.last().notice, null);
  a.ctx.onHostDirective(modMsg('bob', 'mute_participant', { target: 'carol' }));
  assert.equal(a.run('mic.enabled'), false, 'a co-host mutes');
  assert.equal(v.last().mic, false, 'the mute state is published');
  assert.equal(v.last().notice, 'Muted by host');
  a.run('mic.enabled = true;');
  a.ctx.onHostDirective(modMsg('alice', 'mute_all'));
  assert.equal(a.run('mic.enabled'), false, 'the host mutes all');
  a.ctx.leave();
  assert.equal(v.last().notice, null, 'the notice ends with the session');
});

test('S4 A2: roles and the lock come from the host only, in seq order, and show in the roster', () => {
  const a = directiveApp();
  const v = watch(a);
  a.run("state.clientId = 'bob'; state.members = new Set(['alice', 'bob', 'carol']);");
  a.ctx.applyDirectiveState({ host: 'alice', seq: 0, multiPinAll: true, multiPin: false });
  const role = id => v.last().people.find(p => p.id === id).role;
  assert.equal(role('alice'), 'host');
  assert.equal(v.last().cohost, false);
  a.ctx.onHostDirective(modMsg('carol', 'promote_cohost', { target: 'bob', seq: 1 }));
  assert.equal(v.last().cohost, false, 'a guest promotes nobody');
  a.ctx.onHostDirective(modMsg('alice', 'promote_cohost', { target: 'bob', seq: 1 }));
  a.ctx.onHostDirective(modMsg('alice', 'lock_room', { enabled: true, seq: 2 }));
  assert.equal(v.last().cohost, true);
  assert.equal(role('bob'), 'cohost');
  assert.equal(role('carol'), 'guest');
  assert.equal(v.last().locked, true);
  a.ctx.onHostDirective(modMsg('alice', 'demote_cohost', { target: 'bob', seq: 1 }));
  assert.equal(v.last().cohost, true, 'a repeated seq changes nothing');
  a.ctx.onHostDirective(modMsg('alice', 'demote_cohost', { target: 'bob', seq: 3 }));
  assert.equal(v.last().cohost, false);
  a.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] });
  assert.equal(v.last().cohost, false, 'an older snapshot rolls nothing back');
  assert.equal(v.last().locked, true);
});

test('S4 A3: the host sends every moderation; a guest sends none until promoted, and then only mute and remove', async () => {
  const h = await startedHost();
  const id = await joinedHost(h, { directives: { host: '', seq: 0, multiPinAll: true, multiPin: false } });
  const hostSent = () => h.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  h.ctx.muteParticipant(id); // never ourselves
  h.ctx.muteParticipant('bob');
  h.ctx.muteAll();
  h.ctx.removeParticipant('bob');
  h.ctx.setCohost('bob', true);
  h.ctx.setCohost('bob', false);
  h.ctx.lockRoom(true);
  h.ctx.endMeeting();
  assert.deepEqual(hostSent(), [
    { action: 'mute_participant', target: 'bob' }, { action: 'mute_all' }, { action: 'kick_participant', target: 'bob' },
    { action: 'promote_cohost', target: 'bob' }, { action: 'demote_cohost', target: 'bob' },
    { action: 'lock_room', enabled: true }, { action: 'end_meeting' },
  ]);

  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const guestSent = () => g.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  const all = () => {
    g.ctx.muteParticipant('carol'); g.ctx.muteAll(); g.ctx.removeParticipant('carol');
    g.ctx.setCohost('carol', true); g.ctx.lockRoom(true); g.ctx.endMeeting();
  };
  all();
  assert.deepEqual(guestSent(), [], 'a guest sends no moderation');
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: [g.run('state.clientId')] });
  all();
  assert.deepEqual(guestSent(), [{ action: 'mute_participant', target: 'carol' }, { action: 'mute_all' }, { action: 'kick_participant', target: 'carol' }],
    'a co-host mutes and removes; roles, the lock and the end stay the host\'s');
});

test('S4 A4: removed or ended by a moderator ends the session on its card, with no re-knock or reconnect', async () => {
  for (const [reason, kind] of [['removed-by-host', 'removed'], ['meeting-ended', 'meetingEnded']]) {
    const g = await startedGuest();
    const v = watch(g);
    g.sockets[0].readyState = 3;
    g.sockets[0].onclose({ code: 1008, reason });
    await flush();
    assert.equal(g.sockets.length, 1, `${reason}: no re-knock`);
    assert.equal(v.last().ended, kind);
    assert.equal(g.calls.onState.length, 0, `${reason}: not the gate`);
    assert.equal(g.run('state.mls'), null, `${reason}: MLS state freed`);
  }
  const g = await startedGuest();
  const gv = watch(g);
  await g.ctx.handleGuestMessage({ type: 'meeting_ended', from: 'alice' });
  assert.equal(gv.last().ended, 'meetingEnded');

  const h = await startedHost();
  const hv = watch(h);
  await joinedHost(h);
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ code: 1008, reason: 'meeting-ended' });
  await flush();
  assert.equal(h.sockets.length, 1, 'the host does not reconnect into an ended meeting');
  assert.equal(hv.last().ended, 'meetingEnded');
  assert.equal(h.run('state.authority'), null, 'the worker and its keys are gone');
});

// Send to waiting room (docs/superpowers/plans/2026-11-25-send-to-waiting-room.md).
test('send to waiting: the host and a co-host send it, never for themselves; a plain guest sends nothing', async () => {
  const h = await startedHost();
  const id = await joinedHost(h, { directives: { host: '', seq: 0, multiPinAll: true, multiPin: false } });
  const hostSent = () => h.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  h.ctx.sendToWaiting(id);
  h.ctx.sendToWaiting('');
  h.ctx.sendToWaiting('bob');
  assert.deepEqual(hostSent(), [{ action: 'send_to_waiting', target: 'bob' }]);

  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const guestSent = () => g.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  g.ctx.sendToWaiting('carol');
  assert.deepEqual(guestSent(), [], 'a guest sends nothing');
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: [g.run('state.clientId')] });
  g.ctx.sendToWaiting('carol');
  assert.deepEqual(guestSent(), [{ action: 'send_to_waiting', target: 'carol' }]);
  // A full waiting room refuses the send; the co-host's session goes on.
  await g.ctx.handleGuestMessage({ type: 'error', code: 'waiting-full', error: 'the waiting room is full', clientId: 'carol' });
  assert.equal(g.run('state.inGroup'), true, 'a waiting-full refusal is not fatal');
});

test('send to waiting: the guest knocks again with its pass, its chat is cleared, and a later drop still gets its re-knock', async () => {
  const g = await startedGuest();
  g.admission.RETURNED_TEXT = 'moved-here';
  const v = watch(g);
  const chat = [];
  g.ctx.attachChat(e => chat.push(e));
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const before = g.run('state.clientId');
  await g.ctx.handleGuestMessage({ type: 'returned', returnPass: 'cGFzcw==' });
  g.sockets[0].readyState = 3;
  g.sockets[0].onclose({ code: 1008, reason: 'returned-to-waiting' });
  await flush();
  assert.equal(g.sockets.length, 2, 'the guest knocks again');
  assert.equal(v.last().ended, null, 'the visit is not ended on a card');
  assert.equal(g.calls.onState.length, 0, 'not back at the gate');
  assert.ok(chat.some(e => e.type === 'reset'), 'the chat from before is cleared');
  assert.notEqual(g.run('state.clientId'), before, 'a fresh clientId');
  assert.equal(g.run('state.inGroup'), false);
  g.sockets[1].open();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't2', members: [], seq: 0 });
  const knock = g.sockets[1].sent.find(m => m.type === 'knock');
  assert.equal(knock.knock.returnPass, 'cGFzcw==', 'the knock carries the pass');
  assert.equal(g.document.getElementById('status').textContent, 'moved-here');
  assert.equal(v.last().knock.note, 'moved-here', 'the waiting screen says why');

  // The pass went with that knock only, and the one automatic re-knock is still there.
  g.ctx.guestDropped();
  await flush();
  assert.equal(g.sockets.length, 3, 'a real drop still re-knocks once');
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't3', members: [], seq: 0 });
  assert.equal(g.sockets[2].sent.find(m => m.type === 'knock').knock.returnPass, undefined, 'the pass is spent');
});

test('send to waiting: the knock again waits for the messages before the close, so the pass rides it', async () => {
  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  // An earlier message is still being handled when 'returned' and the close arrive.
  g.run(`globalThis.realHandle = handleGuestMessage;
    globalThis.stall = new Promise(resolve => { globalThis.release = resolve; });
    handleGuestMessage = async msg => { if (msg.type === 'stall') { await globalThis.stall; return; } return globalThis.realHandle(msg); };`);
  g.sockets[0].onmessage({ data: JSON.stringify({ type: 'stall' }) });
  g.sockets[0].onmessage({ data: JSON.stringify({ type: 'returned', returnPass: 'cGFzcw==' }) });
  g.sockets[0].readyState = 3;
  g.sockets[0].onclose({ code: 1008, reason: 'returned-to-waiting' });
  await flush();
  assert.equal(g.sockets.length, 1, 'no knock again before the earlier messages are handled');
  g.run('globalThis.release(); handleGuestMessage = globalThis.realHandle;');
  await flush();
  assert.equal(g.sockets.length, 2, 'the guest knocks again');
  g.sockets[1].open();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't2', members: [], seq: 0 });
  assert.equal(g.sockets[1].sent.find(m => m.type === 'knock').knock.returnPass, 'cGFzcw==', 'the knock carries the pass');
});

test('send to waiting: back at the gate, the next knock is a new one, not a return', async () => {
  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('state.guest.returned = true; state.guest.returnPass = "cGFzcw==";');
  g.ctx.guestBackToGate('denied', 'no', 'label');
  assert.equal(g.run('state.guest.returned'), false, 'the "moved you" line is gone');
  assert.equal(g.run('state.guest.returnPass'), null, 'no pass rides a knock from the gate');
});

test('send to waiting: a returning knock is marked in the host\'s and a co-host\'s waiting room', async () => {
  const h = await startedHost();
  await joinedHost(h);
  const hv = watch(h);
  await h.ctx.handleHostMessage({ type: 'knock', clientId: 'guest9',
    knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==', returning: true } });
  await h.ctx.handleHostMessage({ type: 'knock', clientId: 'guest8',
    knock: { knockId: 'Ag==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });
  assert.deepEqual(hv.last().waiting.map(p => p.returning), [true, undefined]);

  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const gv = watch(g);
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: [g.run('state.clientId')] });
  await g.ctx.handleGuestMessage({ type: 'knock', clientId: 'w1', knock: { knockId: 'AQ==', kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==', returning: true } });
  assert.deepEqual(gv.last().waiting.map(p => p.returning), [true]);
});

test('host reclaim: a host link refused at the door ends on its own card, with no reconnect', async () => {
  for (const [reason, kind] of [['host-here', 'hostHere'], ['no-host', 'roomGone']]) {
    const h = await startedHost();
    const v = watch(h);
    h.sockets[0].readyState = 3;
    h.sockets[0].onclose({ code: 1008, reason });
    await flush();
    assert.equal(h.sockets.length, 1, `${reason}: no reconnect`);
    assert.equal(v.last().ended, kind, `${reason}: its own card`);
  }
});

test('host reclaim: a host pass outside the group makes no group, uploads nothing, and may only end the meeting', async () => {
  const h = await startedHost();
  const v = watch(h);
  const id = h.run('state.clientId');
  await h.ctx.handleHostMessage({ type: 'joined', clientId: id, token: 'pass-tok', hostPass: true });
  assert.equal(v.last().hostPass, true);
  assert.equal(v.last().role, 'host');
  assert.equal(h.mlsCalls.createGroup?.length ?? 0, 0, 'no group is created');
  assert.equal(h.calls.fetch?.length ?? 0, 0, 'no key package is uploaded');
  assert.deepEqual([...h.run('mediaCalls')], [], 'no media starts');
  assert.ok(!h.sockets[0].sent.some(m => m.type === 'ready'), 'it never announces ready');
  h.ctx.lockRoom(true);
  h.ctx.endMeeting();
  assert.deepEqual(h.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive), [{ action: 'end_meeting' }]);
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ code: 1006, reason: '' });
  await flush();
  assert.equal(h.sockets.length, 1, 'a pass holder has no seat to reconnect to');
  assert.equal(v.last().ended, 'lostLine');
});

test('S4 A5: a refused moderation is survivable; a departed co-host loses the role', async () => {
  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  for (const code of ['not-moderator', 'directive-target']) {
    await g.ctx.handleGuestMessage({ type: 'error', code, error: code, clientId: 'carol' });
  }
  await assert.rejects(g.ctx.handleGuestMessage({ type: 'error', error: 'only the ready host may send host directives' }));

  const h = await startedHost();
  const v = watch(h);
  const id = h.run('state.clientId');
  await joinedHost(h, { members: [id, 'bob'], directives: { host: id, seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] } });
  h.run('publish()');
  assert.equal(v.last().people.find(p => p.id === 'bob').role, 'cohost');
  await h.ctx.handleHostMessage({ type: 'member-left', clientId: 'bob' });
  assert.equal(h.run("state.directives.cohosts.ids.includes('bob')"), false);
});

// A removal rotates the invite on the server (invite.go, rotateKeepWaitingLocked).
test('S4 A6: a removal leaves the rotation to the server, and its fresh invite becomes the host\'s link', async () => {
  const enc = new TextEncoder();
  const h = await startedHost({ members: ['bob', 'carol'].map((id, i) => ({ identity: enc.encode(id), index: i + 1 })) });
  const v = watch(h);
  const id = h.run('state.clientId');
  await joinedHost(h, { members: [id, 'bob', 'carol'] });
  const old = { inviteId: 'old-id-123456789012345', inviteSecret: 'old-sec-123456789012345678901234567890123' };
  await h.ctx.handleHostMessage({ type: 'invite-created', invite: old });
  const socket = h.sockets[0];
  socket.sent.length = 0;

  h.ctx.removeParticipant('bob');
  await h.ctx.handleHostMessage({ type: 'member-left', clientId: 'bob' });
  assert.deepEqual(h.mlsCalls.remove, [1], 'only the removed guest is committed out');
  assert.ok(!socket.sent.some(m => m.type === 'invite-revoke' || m.type === 'invite-create'),
    'the client sends no Rotate of its own: that would empty the waiting room');

  const fresh = { inviteId: 'new-id-123456789012345', inviteSecret: 'new-sec-123456789012345678901234567890123' };
  await h.ctx.handleHostMessage({ type: 'invite-rotated', invite: fresh });
  assert.equal(h.run('state.host.invite.inviteId'), fresh.inviteId);
  assert.equal(h.run('state.host.invite.inviteSecret'), fresh.inviteSecret);
  assert.equal(h.run('state.host.liveSecret'), true);
  assert.equal(v.last().notice, 'Guest removed — invite link refreshed');
  assert.ok(!socket.sent.some(m => m.type === 'invite-revoke' || m.type === 'invite-create'), 'nothing is sent back');
  assert.equal(h.run("state.members.has('carol')"), true, 'the remaining member stays');
  assert.equal(socket.readyState, 1, 'the host stays connected');
  assert.equal(h.run('state.inGroup'), true);

  // Inside the host's own Rotate, a removal's invite leaves that Rotate to finish.
  h.run('state.host.rotatePending = true');
  await h.ctx.handleHostMessage({ type: 'invite-rotated', invite: old });
  assert.equal(h.run('state.host.rotatePending'), true);
});

test('S4 A6: a co-host hears a removal\'s fresh invite as a notice', async () => {
  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const v = watch(g);
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: [g.run('state.clientId')] });
  await g.ctx.handleGuestMessage({ type: 'invite-rotated', invite: { inviteId: 'new-id-123456789012345', inviteSecret: 'new-sec-123456789012345678901234567890123' } });
  assert.equal(v.last().notice, 'Guest removed — invite link refreshed');
  assert.ok(!g.sockets[0].sent.some(m => m.type === 'invite-revoke' || m.type === 'invite-create'), 'a co-host manages no invites');
});

// Slice 5: co-hosts list the waiting room and relay their answers; the host's client acts.
const knockFor = (clientId, knockId) => ({ type: 'knock', clientId, knock: { knockId, kpHash: 'Ag==', proof: 'Aw==', nameCt: 'BA==' } });

test('S5 A1: a co-host lists knocks by their sealed names and relays Let in, Not today and Admit all', async () => {
  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const me = g.run('state.clientId');
  const v = watch(g);
  g.run("state.guest.admission.decryptDisplayName = async (keys, who) => (who.clientId === 'w1' ? 'Wendy' : null);");
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false });
  await g.ctx.handleGuestMessage(knockFor('w0', 'Bw=='));
  assert.deepEqual(v.last().waiting, [], 'a plain guest lists no one');
  g.ctx.applyDirectiveState({ host: 'alice', seq: 2, multiPinAll: true, multiPin: false, cohosts: [me] });
  await g.ctx.handleGuestMessage(knockFor('w1', 'AQ=='));
  await g.ctx.handleGuestMessage(knockFor('w2', 'Ag=='));
  const keys = () => v.last().waiting.map(p => p.key);
  assert.deepEqual(keys(), ['01', '02']);
  assert.deepEqual(v.last().waiting.map(p => p.name), ['Wendy', 'Someone'], 'an unopened name shows the placeholder');
  const sent = () => g.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  g.ctx.answerKnock('01', 'notNow');
  g.ctx.answerKnock('01', 'letIn');
  g.ctx.answerKnock('01', 'letIn');
  g.ctx.answerKnock('02', 'deny');
  assert.deepEqual(sent(), [{ action: 'admit_guest', target: 'w1' }, { action: 'deny_guest', target: 'w2' }], 'no Not now, and one relay per row');
  assert.deepEqual(v.last().waiting.map(p => p.busy), [true, true]);
  await g.ctx.handleGuestMessage({ type: 'error', code: 'directive-target', error: 'gone', clientId: 'w2' });
  assert.deepEqual(v.last().waiting.map(p => p.busy), [true, false], 'a refused relay frees its row');
  await g.ctx.handleGuestMessage({ type: 'knock-withdrawn', clientId: 'w1', knock: { knockId: 'AQ==' } });
  assert.deepEqual(keys(), ['02']);
  g.ctx.admitAll();
  assert.deepEqual(sent().at(-1), { action: 'admit_all' });
  g.ctx.onHostDirective(modMsg('alice', 'demote_cohost', { target: me, seq: 3 }));
  assert.deepEqual(v.last().waiting, [], 'a demoted co-host lists no one');
  g.ctx.leave();
});

test('S5 A2: the host acts on a co-host\'s relay through its own prompt; Admit all lets guests in one at a time', async () => {
  const a = await startedHost();
  const id = a.run('state.clientId');
  await joinedHost(a, { directives: { host: id, seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] } });
  await a.ctx.handleHostMessage(knockFor('guest9', 'AQ=='));
  await a.ctx.handleHostMessage(knockFor('guest8', 'Ag=='));
  const relay = (from, action, target) => a.ctx.handleHostMessage({ type: 'host-directive', from, directive: { action, ...(target ? { target } : {}) } });
  await relay('carol', 'admit_guest', 'guest9');
  await relay('carol', 'admit_all');
  await flush();
  assert.equal(a.calls.letIn.length, 0, 'only a co-host\'s relay is acted on');
  await relay('bob', 'admit_guest', 'guest9');
  await relay('bob', 'deny_guest', 'guest8');
  await flush();
  assert.deepEqual(a.calls.letIn.map(k => k.clientId), ['guest9']);
  assert.deepEqual(a.calls.deny.map(k => k.clientId), ['guest8']);

  a.run("globalThis.gates = []; globalThis.order = []; state.host.admitted.letIn = k => new Promise(r => { order.push(k.clientId); gates.push(() => r('admitted')); });");
  await a.ctx.handleHostMessage(knockFor('guest7', 'Aw=='));
  await a.ctx.handleHostMessage(knockFor('guest6', 'BA=='));
  await relay('bob', 'admit_all');
  await flush();
  assert.deepEqual([...a.run('order')], ['guest7'], 'the second waits for the first');
  a.run('gates[0]()');
  await flush(); await flush();
  assert.deepEqual([...a.run('order')], ['guest7', 'guest6']);
  a.run('gates[1]()');
  await flush();
  assert.equal(a.run('state.host.prompts.size'), 0, 'everyone listed was let in');
  a.ctx.admitAll(); // the host's own button with no one waiting: nothing to do
  assert.deepEqual([...a.run('order')], ['guest7', 'guest6']);
});

// Slice 6: the host and co-hosts turn guest screen share and guest chat off.
test('S6 A1: guest share and chat toggles come from the host or a co-host only, in seq order, and are published', () => {
  const a = directiveApp();
  const v = watch(a);
  a.run("state.clientId = 'carol'; state.members = new Set(['alice', 'bob', 'carol']);");
  a.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] });
  assert.equal(v.last().guestShareDisabled, false);
  assert.equal(v.last().guestChatDisabled, false);
  a.ctx.onHostDirective(modMsg('carol', 'disable_guest_share', { enabled: true, seq: 2 }));
  a.ctx.onHostDirective(modMsg('mallory', 'disable_guest_chat', { enabled: true, seq: 2 }));
  assert.equal(v.last().guestShareDisabled, false, 'a guest turns nothing off');
  assert.equal(v.last().guestChatDisabled, false);
  a.ctx.onHostDirective(modMsg('alice', 'disable_guest_share', { enabled: true, seq: 2 }));
  a.ctx.onHostDirective(modMsg('bob', 'disable_guest_chat', { enabled: true, seq: 3 }));
  assert.equal(v.last().guestShareDisabled, true, 'the host turns guest share off');
  assert.equal(v.last().guestChatDisabled, true, 'a co-host turns guest chat off');
  a.ctx.onHostDirective(modMsg('alice', 'disable_guest_chat', { enabled: false, seq: 3 }));
  assert.equal(v.last().guestChatDisabled, true, 'a repeated seq changes nothing');
  a.ctx.onHostDirective(modMsg('alice', 'disable_guest_share', { seq: 4 }));
  assert.equal(v.last().guestShareDisabled, true, 'a toggle without enabled is ignored');
  a.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: ['bob'] });
  assert.equal(v.last().guestChatDisabled, true, 'an older snapshot rolls nothing back');
  a.ctx.applyDirectiveState({ host: 'alice', seq: 5, multiPinAll: true, multiPin: false, cohosts: ['bob'], guestShareDisabled: true });
  assert.equal(v.last().guestShareDisabled, true, 'a join snapshot carries the toggles');
  assert.equal(v.last().guestChatDisabled, false);
});

test('S6 A2: the host and a co-host send the guest toggles; a guest sends none', async () => {
  const h = await startedHost();
  await joinedHost(h, { directives: { host: '', seq: 0, multiPinAll: true, multiPin: false } });
  const hostSent = () => h.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  h.ctx.setGuestShareDisabled(true);
  h.ctx.setGuestChatDisabled(false);
  assert.deepEqual(hostSent(), [{ action: 'disable_guest_share', enabled: true }, { action: 'disable_guest_chat', enabled: false }]);

  const g = await startedGuest();
  await g.ctx.handleGuestMessage({ type: 'joined', token: 't', members: [], seq: 0 });
  g.run('refreshMediaKey = async () => {}; startMedia = async () => {};');
  g.calls.receive[0].onAdmitted();
  await flush();
  const guestSent = () => g.sockets[0].sent.filter(m => m.type === 'host-directive').map(m => m.directive);
  g.ctx.setGuestShareDisabled(true);
  g.ctx.setGuestChatDisabled(true);
  assert.deepEqual(guestSent(), [], 'a guest sends no toggle');
  g.ctx.applyDirectiveState({ host: 'alice', seq: 1, multiPinAll: true, multiPin: false, cohosts: [g.run('state.clientId')] });
  g.ctx.setGuestChatDisabled(true);
  assert.deepEqual(guestSent(), [{ action: 'disable_guest_chat', enabled: true }], 'a co-host sends one');
});

test('S6 A3: while guest chat is off, a guest sender is marked textOff; the host and a co-host are not', () => {
  const a = chatApp();
  a.run(`state.directives = freshDirectives(); state.directives.host = 'h1'; state.directives.cohosts.ids = ['bob'];
    globalThis.sender = 'alice'; globalThis.hostKey = new Uint8Array([9]);
    state.mls.open_app_message = () => ({ data: new Uint8Array([104]), sender: { identity: new TextEncoder().encode(sender), signatureKey: new Uint8Array([6]) } });
    state.mls.group_extensions = () => ({ latchHost: { signatureKey: hostKey } });`);
  const received = () => a.run('chatEvents[chatEvents.length - 1].from.textOff');
  a.ctx.onChat({ type: 'chat', data: b64([0x01]) });
  assert.equal(received(), false, 'guest chat on: nobody is textOff');
  a.ctx.onHostDirective(modMsg('h1', 'disable_guest_chat', { enabled: true, seq: 1 }));
  a.ctx.onChat({ type: 'chat', data: b64([0x02]) });
  assert.equal(received(), true, 'a guest is textOff');
  a.run("sender = 'bob'");
  a.ctx.onChat({ type: 'chat', data: b64([0x03]) });
  assert.equal(received(), false, 'a co-host still chats');
  a.run("sender = 'h1'; hostKey = new Uint8Array([6])");
  a.ctx.onChat({ type: 'chat', data: b64([0x04]) });
  assert.equal(received(), false, 'the host still chats');
});

test('S6 A4: while guest share is off, a guest share is blocked and never opens the picker; a co-host still shares', async () => {
  const c = await captureApp();
  c.a.run(`state.host = null; state.directives = freshDirectives(); state.directives.host = 'h1';
    state.directives.guestShare = { on: true, seq: 1 }; publish();`);
  assert.equal(c.share().blocked, true);
  await c.a.ctx.shareScreen();
  assert.equal(c.calls.length, 0, 'getDisplayMedia is never reached');
  assert.equal(c.starts(), 0);
  c.a.run(`state.directives.cohosts = { ids: ['alice'], seq: 2 }; publish();`);
  assert.equal(c.share().blocked, false, 'a co-host is not a guest');
  c.pick(picked('browser'));
  await c.a.ctx.shareScreen();
  assert.equal(c.starts(), 1);
});

// Owner ruling 2026-11-22: everyone sees everyone's name (from the host, as it let them in), and a
// resting camera shows its still life to everyone. Each member says its camera in the group; the
// host adds the names.
function peerApp() {
  const a = chatApp();
  a.run(`state.readySent = true; globalThis.sealed = []; state.mls.create_app_message = (_, bytes) => { sealed.push(new TextDecoder().decode(bytes).trim()); return new Uint8Array([0xC0, ++sealCount]); };
    globalThis.peerSay = (sender, key, body) => { state.mls.open_app_message = () => ({ data: new TextEncoder().encode(JSON.stringify(body)), sender: { identity: new TextEncoder().encode(sender), signatureKey: key } }); };`);
  return a;
}

test('peers: a guest takes names only from the host MLS proves, and a camera state from anyone', () => {
  const a = peerApp();
  const v = watch(a);
  a.run(`state.members = new Set(['bob', 'h1', 'alice']);
    peerSay('mallory', new Uint8Array([9]), { v: 2, kind: 'state', camera: true, names: { alice: 'Not Alice', h1: 'Not Theo' } });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x01]) });
  const person = id => v.last().people.find(p => p.id === id);
  assert.equal(person('alice').name, undefined, 'a non-host list is dropped');
  a.run(`peerSay('h1', new Uint8Array([6]), { v: 2, kind: 'state', camera: false, names: { h1: 'Theo', alice: 'Ada‮' } });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x02]) });
  assert.equal(person('h1').name, 'Theo');
  assert.equal(person('alice').name, 'Ada�', 'a bidi override is neutralised');
  assert.equal(person('h1').camera, false, 'the host said its camera rests');
  a.run(`peerSay('alice', new Uint8Array([7]), { v: 2, kind: 'state', camera: true });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x03]) });
  assert.equal(person('alice').camera, true);
  assert.equal(person('alice').name, 'Ada�', 'a camera state keeps the names');
  assert.equal(a.run('chatEvents.length'), 0, 'the chat view never sees a state');
  a.run(`state.mls.open_app_message = () => ({ data: new TextEncoder().encode(JSON.stringify({ v: 2, id: 'm1', ts: 1, kind: 'msg', body: 'hi' })), sender: { identity: new TextEncoder().encode('alice'), signatureKey: new Uint8Array([7]) } });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x04]) });
  assert.equal(a.run('chatEvents[0].from.rosterName'), 'Ada�', 'chat names the sender as the host let them in');
});

test('peers: the host says its own name, the names it let in, its camera and mic; a guest says only its camera and mic', () => {
  const h = peerApp();
  h.run(`state.host = { names: new Map([['alice', 'Ada'], ['gone', 'Old']]) }; state.media = { name: ' Theo ' };
    state.members = new Set(['bob', 'alice']); state.localStream = { getTracks: () => [{ kind: 'video', enabled: false }, { kind: 'audio', enabled: true }] };`);
  h.ctx.announceSelf();
  assert.deepEqual(JSON.parse(h.run('sealed[0]')), { v: 2, kind: 'state', camera: false, mic: true, names: { bob: 'Theo', alice: 'Ada' } });
  const g = peerApp();
  g.run(`state.localStream = { getTracks: () => [{ kind: 'video', enabled: true }] };`);
  g.ctx.announceSelf();
  assert.deepEqual(JSON.parse(g.run('sealed[0]')), { v: 2, kind: 'state', camera: true, mic: false });
});

test('peers: turning the camera off says so; nothing goes out before the key is verified or before ready', () => {
  const a = peerApp();
  a.run(`globalThis.track = { kind: 'video', enabled: true }; state.localStream = { getTracks: () => [track] };`);
  a.ctx.setCamera(false);
  assert.deepEqual(JSON.parse(a.run('sealed[0]')), { v: 2, kind: 'state', camera: false, mic: false });
  a.run(`state.security = 'securing'`);
  a.ctx.setCamera(true);
  assert.equal(a.run('sealed.length'), 1);
  // A host's first key lands before its ready, and the server closes a socket that chats first.
  a.run(`state.security = 'verified'; state.readySent = false`);
  a.ctx.setCamera(false);
  assert.equal(a.run('sealed.length'), 1, 'nothing before ready');
});

// Owner bug 2026-12-03: a guest's mic state never showed. Each member says its mic with its camera.
test('peers: turning the mic off or on says so, and so does a mute from the host', () => {
  const a = peerApp();
  a.run(`globalThis.mic = { kind: 'audio', enabled: true }; state.localStream = { getTracks: () => [{ kind: 'video', enabled: true }, mic] };`);
  a.ctx.setMic(false);
  assert.deepEqual(JSON.parse(a.run('sealed[0]')), { v: 2, kind: 'state', camera: true, mic: false });
  a.ctx.setMic(true);
  assert.deepEqual(JSON.parse(a.run('sealed[1]')), { v: 2, kind: 'state', camera: true, mic: true });
  a.run(`state.clientId = 'carol'`);
  a.ctx.applyDirectiveState({ host: 'h1', seq: 1, multiPinAll: true, multiPin: false, cohosts: [] });
  a.ctx.onHostDirective(modMsg('h1', 'mute_participant', { target: 'carol' }));
  assert.equal(a.run('mic.enabled'), false);
  assert.deepEqual(JSON.parse(a.run('sealed[sealed.length - 1]')), { v: 2, kind: 'state', camera: true, mic: false },
    'the room hears the host muted us');
});

test('peers: a mic state from anyone reaches the roster; an envelope without one leaves it unknown', () => {
  const a = peerApp();
  const v = watch(a);
  a.run(`state.members = new Set(['bob', 'alice', 'carol', 'dave']);
    peerSay('alice', new Uint8Array([7]), { v: 2, kind: 'state', camera: true, mic: false });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x01]) });
  const person = id => v.last().people.find(p => p.id === id);
  assert.equal(person('alice').mic, false);
  a.run(`peerSay('alice', new Uint8Array([7]), { v: 2, kind: 'state', camera: true, mic: true });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x02]) });
  assert.equal(person('alice').mic, true, 'unmuting says so');
  // A client from before the mic was said sends only its camera; a mic that is not true or false says nothing.
  a.run(`peerSay('carol', new Uint8Array([8]), { v: 2, kind: 'state', camera: false });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x03]) });
  a.run(`peerSay('dave', new Uint8Array([9]), { v: 2, kind: 'state', camera: true, mic: 'yes' });`);
  a.ctx.onChat({ type: 'chat', data: b64([0x04]) });
  assert.equal('mic' in person('carol'), false);
  assert.equal(person('carol').camera, false, 'its camera still counts');
  assert.equal('mic' in person('dave'), false);
  assert.equal(person('dave').camera, true);
  assert.equal(a.run('chatEvents.length'), 0, 'the chat view never sees a state');
});

test('peers: our own announcement echo stays out of chat, a crossed one is said again, a refused one retried', async () => {
  const a = peerApp();
  a.ctx.announceSelf();
  a.ctx.onChat({ type: 'chat', data: a.run('sentFrames[0].data') });
  assert.equal(a.run('chatEvents.length'), 0, 'the echo is not a chat delivery');
  a.ctx.announceSelf();
  a.run('state.chat.foreignCommits += 1');
  a.ctx.onChat({ type: 'chat', data: a.run('sentFrames[1].data') });
  assert.equal(a.run('sealed.length'), 3, 'crossed by a commit: said again');
  a.ctx.onChatRefused({ type: 'chat-refused', reason: 'rate', retryAfterMs: 5 });
  assert.equal(a.run('chatEvents.length'), 0, 'the refusal is not a chat refusal');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(a.run('sealed.length'), 4, 'retried after the wait');
});

test('peers: the host says the names again once a newcomer is a member, with the newcomer named', async () => {
  const h = peerApp();
  h.run(`state.host = { names: new Map([['ines', 'Ines']]), departed: new Set(), admitting: new Set(['ines']), prompts: new Map() };
    state.media = { name: 'Theo' }; state.members = new Set(['bob']);`);
  await h.ctx.handleHostMessage({ type: 'member-joined', clientId: 'ines' });
  assert.deepEqual(JSON.parse(h.run('sealed[sealed.length - 1]')).names, { bob: 'Theo', ines: 'Ines' });
});

// Slice 7: pooled receive slots. A fake /bridge socket records what the page sends it.
function poolApp() {
  const sockets = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.sent = []; this.readyState = 0; this.closed = false; sockets.push(this); }
    send(data) { this.sent.push(data); }
    close() { this.closed = true; this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    drop() { this.readyState = 3; this.onclose?.(); }
  }
  FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1;
  let now = 10_000;
  const clock = { now: () => now, advance: ms => { now += ms; } };
  class DateStub extends Date { static now() { return clock.now(); } }
  const a = app({ WebSocket: FakeSocket, location: { protocol: 'https:', host: 'room.test' }, Date: DateStub });
  a.run(`globalThis.signaled = []; state.ws = { readyState: 1, send: data => signaled.push(JSON.parse(data)), close() {} };
    state.pc = { close() {} }; state.clientId = 'me'; state.generation = 1;`);
  // The stub clock stands still, so a pending retry would re-arm forever: end() clears it.
  return { ...a, sockets, clock, signaled: () => JSON.parse(JSON.stringify(a.run('signaled'))), end: () => a.run('closePool()') };
}

test('pooled constraints: every source off by default, at most 9 cameras and 2 shares on', () => {
  const a = poolApp();
  const ids = ['me', ...Array.from({ length: 12 }, (_, i) => `p${i}`), 'p0', 'x.share', 'y.share', 'z.share', 'bad id', ''];
  const msg = JSON.parse(JSON.stringify(a.ctx.bridgeConstraints(ids, 'me')));
  assert.equal(msg.colibriClass, 'ReceiverVideoConstraints');
  assert.deepEqual(msg.defaultConstraints, { maxHeight: 0 });
  const names = Object.keys(msg.constraints);
  assert.deepEqual(names, [...Array.from({ length: 9 }, (_, i) => `p${i}-v0`), 'x-v1', 'y-v1']);
  assert.equal(names.length, 11);
  for (const name of names) assert.ok(msg.constraints[name].maxHeight > 0);
  assert.ok(!names.includes('me-v0'), 'own camera is never asked for');
  assert.deepEqual(JSON.parse(JSON.stringify(a.ctx.bridgeConstraints([], 'me'))),
    { colibriClass: 'ReceiverVideoConstraints', defaultConstraints: { maxHeight: 0 }, constraints: {} });
});

test('pooled constraints: the share view sets each height; bad hints fall back to the defaults', () => {
  const a = poolApp();
  const heights = msg => Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(msg)).constraints).map(([k, v]) => [k, v.maxHeight]));
  // Share on the stage: the share full size, the strip's people as thumbnails.
  assert.deepEqual(heights(a.ctx.bridgeConstraints(['x.share', 'p1', 'p2'], 'me', { heights: { 'x.share': 1080 }, other: 180 })),
    { 'p1-v0': 180, 'p2-v0': 180, 'x-v1': 1080 });
  // Swapped: the gallery at a medium height, the share card small.
  assert.deepEqual(heights(a.ctx.bridgeConstraints(['p1', 'x.share'], 'me', { heights: { 'x.share': 240 }, other: 540 })),
    { 'p1-v0': 540, 'x-v1': 240 });
  // No hints, or hints that are not whole pixels up to 2160: 720 for a camera, 1080 for a share.
  assert.deepEqual(heights(a.ctx.bridgeConstraints(['p1', 'x.share'], 'me')), { 'p1-v0': 720, 'x-v1': 1080 });
  assert.deepEqual(heights(a.ctx.bridgeConstraints(['p1', 'x.share'], 'me', { heights: { p1: -5, 'x.share': 9999 }, other: 'big' })),
    { 'p1-v0': 720, 'x-v1': 1080 });
});

test('setVisibleTiles carries the share view hints into the constraints it sends', () => {
  const a = poolApp();
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 'tok' });
  a.sockets[0].open();
  a.ctx.setVisibleTiles(['p1', 'x.share'], { heights: { 'x.share': 1080 }, other: 180 });
  const last = JSON.parse(a.sockets[0].sent.at(-1));
  assert.deepEqual(last.constraints, { 'p1-v0': { maxHeight: 180 }, 'x-v1': { maxHeight: 1080 } });
  a.end();
});

test('pooled share choices survive a missing video slot, and only the selected sources get constraints', () => {
  const a = poolApp();
  a.run(`globalThis.shareIds = null;
    state.members = new Set(['p1', 'p2']);
    state.view = view => { shareIds = view.remoteShareIds; };`);
  const shares = () => Array.from(a.run('shareIds') ?? []);
  a.ctx.onShareState({ clientId: 'p1', sharing: true });
  assert.deepEqual(shares(), [], 'the shipped path does not publish pooled share metadata');

  a.ctx.handleHostMessage({ type: 'bridge-token', token: 'tok' });
  a.sockets[0].open();
  a.ctx.onShareState({ clientId: 'p2', sharing: true });
  assert.deepEqual(shares(), ['p1', 'p2']);
  assert.deepEqual(Array.from(a.ctx.videoTiles()), []);

  a.ctx.setVisibleTiles(['p2.share', 'p1'], { heights: { 'p2.share': 1080 }, other: 180 });
  assert.deepEqual(JSON.parse(a.sockets[0].sent.at(-1)), {
    colibriClass: 'ReceiverVideoConstraints',
    defaultConstraints: { maxHeight: 0 },
    constraints: { 'p1-v0': { maxHeight: 180 }, 'p2-v1': { maxHeight: 1080 } },
  });
  a.ctx.onShareState({ clientId: 'p1', sharing: false });
  assert.deepEqual(shares(), ['p2']);
  a.end();
});

test('a bridge-token opens /bridge once and sends constraints on open and on each change only', () => {
  const a = poolApp();
  a.ctx.setVisibleTiles(['p1', 'p2']);
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 'tok/+=' });
  assert.equal(a.sockets.length, 1);
  assert.equal(a.sockets[0].url, 'wss://room.test/bridge?token=tok%2F%2B%3D');
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 'second' });
  assert.equal(a.sockets.length, 1, 'a token while a channel is opening opens no second one');
  a.sockets[0].open();
  assert.deepEqual(Object.keys(JSON.parse(a.sockets[0].sent[0]).constraints), ['p1-v0', 'p2-v0']);
  a.ctx.setVisibleTiles(['p1', 'p2']);
  assert.equal(a.sockets[0].sent.length, 1, 'an unchanged page sends nothing');
  a.ctx.setVisibleTiles(['p3', 'p1.share']);
  assert.deepEqual(Object.keys(JSON.parse(a.sockets[0].sent[1]).constraints), ['p3-v0', 'p1-v1']);
  assert.deepEqual(a.signaled(), [{ type: 'page', pageSize: 8 }], 'the first token declares page size 8 (9 video mids), once');
  a.end();
});

test('a closed bridge asks for a new token no sooner than once a second, and reopens on it', async () => {
  const a = poolApp();
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 't1' });
  a.sockets[0].open();
  a.clock.advance(200);
  a.sockets[0].drop();
  assert.deepEqual(a.signaled(), [{ type: 'page', pageSize: 8 }], 'not within 1.1 s of the last token');
  a.clock.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 950));
  assert.deepEqual(a.signaled().slice(1), [{ type: 'bridge-token' }]);
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 't2' });
  assert.equal(a.sockets.length, 2);
  a.ctx.setVisibleTiles(['p4']);
  a.sockets[1].open();
  assert.deepEqual(Object.keys(JSON.parse(a.sockets[1].sent[0]).constraints), ['p4-v0'], 'the new channel gets the current page');
  a.end();
});

test('a refused bridge-token request is not fatal; a bridge that never opens stops asking', async () => {
  const a = poolApp();
  assert.equal(a.ctx.poolRefused({ type: 'error', error: 'bridge-token requires a media endpoint' }), true);
  assert.equal(a.ctx.poolRefused({ type: 'error', error: 'something else' }), false);
  assert.equal(a.ctx.poolRefused({ type: 'error', error: 'page sooner than 250ms after the last' }), true);
  await a.ctx.handleHostMessage({ type: 'error', error: 'bridge-token sooner than 1s after the last' });
  a.run('clearTimeout(state.pool.timer)');
  for (let i = 0; i < 5; i++) {
    a.clock.advance(2000);
    a.ctx.openBridge(`t${i}`);
    a.sockets.at(-1).drop();
    a.run('clearTimeout(state.pool.timer)');
  }
  const asked = a.signaled().length;
  a.clock.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(a.signaled().length, asked, 'after five failed channels no further token is asked for');
  assert.match(a.run("document.getElementById('log').textContent"), /bridge channel unavailable/);
  a.end();
});

test('page-map relabels pooled tiles and the speaking audio without any offer', () => {
  const a = poolApp();
  a.ctx.publish = () => {};
  a.run(`
    globalThis.mk = () => ({ isConnected: true, srcObject: {} });
    for (const key of ['r0v/video', 'r1v/video', 's0v/video', 'alice/video']) { const el = mk(); state.remoteTiles.set(key, el); shownVideo.add(el); }
    state.remoteTiles.set('r0a/audio', mk());
    state.remoteTiles.set('r1a/audio', mk());`);
  const ids = () => JSON.parse(JSON.stringify(a.ctx.videoTiles().map(t => t.id)));
  const speakers = () => JSON.parse(JSON.stringify(a.ctx.audioTiles().map(t => t.id)));
  assert.deepEqual(ids(), ['alice'], 'pooled tiles stay hidden until the page-map names them');
  assert.deepEqual(speakers(), []);
  a.ctx.handleHostMessage({ type: 'page-map', slots: [
    { mid: 'r0v', clientId: 'p1' }, { mid: 'r1v', clientId: '' }, { mid: 's0v', clientId: 'p2' },
    { mid: 'r0a', clientId: 'p1' }, { mid: 'r1a', clientId: 'me' }, { mid: 'audio', clientId: 'p9' },
  ] });
  assert.deepEqual(ids(), ['p1', 'p2.share', 'alice']);
  assert.deepEqual(speakers(), ['p1'], 'an owner not in the room, or this member, labels nothing');
  // The bridge moves r0v and r0a to another sender: same mids, same elements, new labels.
  const before = a.run(`state.remoteTiles.get('r0v/video')`);
  a.ctx.handleHostMessage({ type: 'page-map', slots: [{ mid: 'r0v', clientId: 'p7' }, { mid: 'r0a', clientId: 'p7' }, { mid: 's0v', clientId: 'p2' }] });
  assert.deepEqual(ids(), ['p7', 'p2.share', 'alice']);
  assert.deepEqual(speakers(), ['p7']);
  assert.equal(a.run(`state.remoteTiles.get('r0v/video')`), before, 'the tile element is kept');
  a.end();
});

test('pooled share audio plays for the member the page-map names, once they share', () => {
  const a = poolApp();
  const appended = [];
  a.run(`document.getElementById('grid').appendChild = el => { globalThis.appendedEl = el; };
    globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } };
    globalThis.document.createElement = () => ({ remove() {} });`);
  a.ctx.publish = () => {};
  const track = { kind: 'audio' };
  a.ctx.holdShareAudio({ track, streams: [{ id: 's1a' }], transceiver: { mid: 's1a' } });
  a.run(`state.sharers.add('p3')`);
  assert.equal(a.run('globalThis.appendedEl'), undefined, 'no page-map yet: nothing plays');
  a.ctx.handleHostMessage({ type: 'page-map', slots: [{ mid: 's1a', clientId: 'p3' }] });
  assert.ok(a.run('globalThis.appendedEl'), 'the share audio element is attached');
  assert.equal(a.run('[...state.shareAudio.values()][0].member'), 'p3');
  void appended;
  a.end();
});

test('the shipped path is unchanged: member stream ids pass through and leave closes the bridge', () => {
  const a = poolApp();
  assert.equal(a.ctx.tileLabel('alice'), 'alice');
  assert.equal(a.ctx.tileLabel('alice.share'), 'alice.share');
  a.ctx.handleHostMessage({ type: 'bridge-token', token: 't' });
  a.sockets[0].open();
  a.ctx.leave();
  assert.equal(a.sockets[0].closed, true);
  assert.equal(a.run('state.pool.bridge'), null);
  assert.equal(a.run('state.pool.pageMap.size'), 0);
});

test('a pooled tile the bridge was not asked for shows no video; asking for it shows it again', () => {
  const a = poolApp();
  a.ctx.publish = () => {};
  a.run(`
    globalThis.mk = () => ({ isConnected: true, srcObject: {} });
    for (const key of ['r0v/video', 'r1v/video', 's0v/video', 'alice/video']) { const el = mk(); state.remoteTiles.set(key, el); shownVideo.add(el); }`);
  a.ctx.handleHostMessage({ type: 'page-map', slots: [{ mid: 'r0v', clientId: 'p1' }, { mid: 'r1v', clientId: 'p2' }, { mid: 's0v', clientId: 'p3' }] });
  const ids = () => JSON.parse(JSON.stringify(a.ctx.videoTiles().map(t => t.id)));
  assert.deepEqual(ids(), ['p1', 'p2', 'p3.share', 'alice'], 'before the first ask every tile shows');
  // Ten cameras on show: the tenth is past the nine the bridge is asked for.
  a.ctx.setVisibleTiles(['p3.share', ...Array.from({ length: 9 }, (_, i) => `x${i}`), 'p2', 'p1']);
  assert.deepEqual(ids(), ['p3.share', 'alice'], 'cameras past the cap keep their place but show no frozen frame');
  a.ctx.setVisibleTiles(['p1', 'p2', 'p3.share']);
  assert.deepEqual(ids(), ['p1', 'p2', 'p3.share', 'alice']);
  a.end();
});

// Direct chats (owner ruling 2026-11-23): each pair talks through a two-person MLS group of its
// own. Three real LatchClients share one room group; a stand-in relay does what direct.go does:
// it sends each frame to `to` only, writing `from` itself, and drops a frame to anyone absent.
function directRoom({ timers = false } = {}) {
  const { LatchClient } = require('./pkg-node/latch_mls.js');
  const roomId = new TextEncoder().encode('dm-room');
  // The lower clientId always makes the pair group: 'a1' < 'b2' < 'c3'.
  const ids = ['a1', 'b2', 'c3'];
  const clients = ids.map(id => new LatchClient(new TextEncoder().encode(id)));
  clients[0].create_group(roomId);
  for (const [i, c] of clients.entries()) {
    if (i === 0) continue;
    const { commit, welcome } = clients[0].add_member(roomId, c.key_package(), new TextEncoder().encode(ids[i]));
    for (let j = 1; j < i; j++) { clients[j].process_message(roomId, commit); clients[j].accept_staged_commit(roomId); }
    c.join_from_welcome(welcome);
  }
  const wire = []; // every frame any page sent, with its sender
  const due = [];  // timers, run by hand when `timers` is set
  const pages = {};
  for (const [i, id] of ids.entries()) {
    const extra = { crypto: require('node:crypto').webcrypto };
    if (timers) Object.assign(extra, { setTimeout: (f, ms) => { due.push({ f, ms }); return due.length; }, clearTimeout: () => {} });
    const a = app(extra);
    a.run(`globalThis.events = []; globalThis.failed = 0; failSession = () => { failed++; };
      state.security = 'verified'; state.inGroup = true; state.readySent = true; attachChat(e => events.push(e));`);
    const st = a.run('state');
    st.mls = clients[i]; st.groupId = roomId; st.clientId = id;
    for (const other of ids) if (other !== id) st.members.add(other);
    st.ws = { readyState: 1, send: data => wire.push({ from: id, msg: JSON.parse(data) }) };
    pages[id] = a;
  }
  let cursor = 0;
  // Deliver everything on the wire, and whatever the deliveries send in turn.
  const pump = (filter = () => true) => {
    while (cursor < wire.length) {
      const { from, msg } = wire[cursor++];
      if (msg.type !== 'direct' || !filter(from, msg)) continue;
      const to = pages[msg.to];
      if (!to || !to.run('state').members.has(from)) continue;
      to.ctx.onDirect({ type: 'direct', from, kind: msg.kind, ...(msg.data ? { data: msg.data } : {}) });
    }
  };
  const received = id => JSON.parse(JSON.stringify(pages[id].run('events'))).filter(e => e.type === 'direct-received');
  const text = e => Buffer.from(Object.values(e.data)).toString();
  return { ids, clients, pages, wire, due, pump, received, text, roomId, free() { clients.forEach(c => c.free()); } };
}

test('direct D1: the higher clientId opens with a key package; only the receiver hears anything', () => {
  const r = directRoom();
  try {
    const result = r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('to-a1-only'))`);
    assert.equal(result.ok, true);
    r.pump();
    const got = r.received('a1');
    assert.equal(got.length, 1);
    assert.equal(r.text(got[0]), 'to-a1-only');
    assert.equal(got[0].from.clientId, 'b2');
    assert.deepEqual(r.wire.map(w => [w.from, w.msg.to, w.msg.kind]), [['b2', 'a1', 'kp'], ['a1', 'b2', 'welcome'], ['b2', 'a1', 'msg']]);
    for (const { msg } of r.wire) {
      assert.deepEqual(Object.keys(msg).filter(k => !['type', 'to', 'kind', 'data', 'ref'].includes(k)), []);
      assert.ok(!Buffer.from(msg.data ?? '', 'base64').includes(Buffer.from('to-a1')), 'no plaintext on the wire');
    }
    assert.equal(r.wire.some(w => w.msg.to === 'c3' || w.from === 'c3'), false, 'c3 is never involved');
    assert.equal(r.pages.c3.run('events.length'), 0);
    // The pair is ready both ways now: one frame each, no setup.
    r.pages.a1.run(`sendDirect('b2', new TextEncoder().encode('back'))`);
    r.pump();
    assert.equal(r.text(r.received('b2')[0]), 'back');
    assert.equal(r.wire.length, 4);
    assert.equal(r.pages.a1.run('failed') + r.pages.b2.run('failed'), 0);
  } finally { r.free(); }
});

test('direct D2: the lower clientId opens by asking for a key package', () => {
  const r = directRoom();
  try {
    r.pages.a1.run(`sendDirect('c3', new TextEncoder().encode('one')); sendDirect('c3', new TextEncoder().encode('two'))`);
    r.pump();
    assert.deepEqual(r.received('c3').map(r.text), ['one', 'two'], 'messages typed during setup go out in order');
    assert.deepEqual(r.wire.map(w => w.msg.kind), ['kp-request', 'kp', 'welcome', 'msg', 'msg']);
  } finally { r.free(); }
});

test('direct D3: both starting at once still delivers both sides\' messages', () => {
  const r = directRoom();
  try {
    r.pages.a1.run(`sendDirect('b2', new TextEncoder().encode('from-a1'))`);
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('from-b2'))`);
    r.pump();
    assert.deepEqual(r.received('b2').map(r.text), ['from-a1']);
    assert.deepEqual(r.received('a1').map(r.text), ['from-b2']);
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('later'))`);
    r.pump();
    assert.deepEqual(r.received('a1').map(r.text), ['from-b2', 'later']);
  } finally { r.free(); }
});

test('direct D4: a key package the server made under the peer\'s name is refused and nothing is sent', () => {
  const { LatchClient } = require('./pkg-node/latch_mls.js');
  const r = directRoom();
  const forger = new LatchClient(new TextEncoder().encode('b2'));
  try {
    r.pages.a1.ctx.onDirect({ type: 'direct', from: 'b2', kind: 'kp', data: b64(forger.key_package()) });
    assert.equal(r.wire.length, 0, 'no Welcome went out');
    assert.equal(r.pages.a1.run('state.dm.pairs.size'), 0);
    // A Welcome into a group the forger made is refused the same way.
    const gid = new Uint8Array([7, 7, 7]);
    forger.create_group(gid);
    const { welcome } = forger.add_member(gid, r.clients[2].key_package(), new TextEncoder().encode('c3'));
    r.pages.c3.ctx.onDirect({ type: 'direct', from: 'b2', kind: 'welcome', data: b64(welcome) });
    assert.equal(r.clients[2].has_group(gid), false);
    assert.equal(r.pages.a1.run('failed') + r.pages.c3.run('failed'), 0, 'a bad frame never ends the session');
  } finally { forger.free(); r.free(); }
});

test('direct D5: a message whose MLS sender is not the pair is dropped', () => {
  const r = directRoom();
  try {
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('hi'))`);
    r.pump();
    const relabelled = r.wire.at(-1).msg;
    // The server says c3 sent b2's message: a1 has no pair with c3, so nothing opens.
    r.pages.a1.ctx.onDirect({ type: 'direct', from: 'c3', kind: 'msg', data: relabelled.data });
    assert.equal(r.received('a1').length, 1, 'only the honest delivery was shown');
  } finally { r.free(); }
});

test('direct D6: a peer leaving drops the pair group and fails what was waiting for it', async () => {
  const r = directRoom();
  try {
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('first'))`);
    r.pump();
    const gid = r.pages.a1.run('state.dm.pairs.get("b2").gid');
    assert.equal(r.clients[0].has_group(gid), true);
    r.pages.a1.run(`state.host = null; state.directives = null; dropPair('b2'); state.members.delete('b2')`);
    assert.equal(r.clients[0].has_group(gid), false);
    assert.equal(r.clients[0].has_group(r.roomId), true, 'the room group stays');
    // Queued for c3, who never answers, then c3 leaves.
    r.pages.a1.run(`sendDirect('c3', new TextEncoder().encode('waiting'))`);
    r.pages.a1.run(`dropPair('c3')`);
    const refused = JSON.parse(JSON.stringify(r.pages.a1.run('events'))).filter(e => e.type === 'direct-refused');
    assert.deepEqual(refused.map(e => e.reason), ['gone']);
    assert.equal(r.pages.a1.run(`sendDirect('b2', new Uint8Array([1])).reason`), 'gone', 'no one to send to');
  } finally { r.free(); }
});

test('direct D7: a peer that never answers is asked three times, then the waiting messages fail', () => {
  const r = directRoom({ timers: true });
  try {
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('lost'))`);
    for (let i = 0; i < 3; i++) r.due.shift().f(); // a1 never answers
    const kinds = r.wire.map(w => w.msg.kind);
    assert.deepEqual(kinds, ['kp', 'kp', 'kp']);
    const refused = JSON.parse(JSON.stringify(r.pages.b2.run('events'))).filter(e => e.type === 'direct-refused');
    assert.deepEqual(refused, [{ type: 'direct-refused', ref: 1, reason: 'offline' }]);
  } finally { r.free(); }
});

test('direct D8: direct-refused names the ref; leave drops every pair and resets the bridge', () => {
  const r = directRoom();
  try {
    r.pages.b2.run(`sendDirect('a1', new TextEncoder().encode('x'))`);
    r.pump();
    r.pages.b2.ctx.onDirectRefused({ type: 'direct-refused', ref: 1, reason: 'off' });
    r.pages.b2.ctx.onDirectRefused({ type: 'direct-refused', reason: 'rate' }); // setup frame: no ref, no event
    const events = JSON.parse(JSON.stringify(r.pages.b2.run('events'))).filter(e => e.type === 'direct-refused');
    assert.deepEqual(events, [{ type: 'direct-refused', ref: 1, reason: 'off' }]);
    const gid = r.pages.b2.run('state.dm.pairs.get("a1").gid');
    r.pages.b2.run('resetChat()');
    assert.equal(r.clients[1].has_group(gid), false);
    assert.equal(r.pages.b2.run('state.dm.pairs.size'), 0);
  } finally { r.free(); }
});

// --- Visible encryption v1: the room code and the host's ask to compare it ---

test('the room code is four groups of five digits from the first 20 authenticator bytes', () => {
  const a = app();
  assert.equal(a.run('verifyCode(Uint8Array.from({ length: 32 }, (_, i) => i))'), '09060 60585 12110 63635');
  assert.equal(a.run('verifyCode(new Uint8Array(20).fill(255))'), '27775 27775 27775 27775', 'the largest chunk stays exact');
  assert.equal(a.run('verifyCode(new Uint8Array(20))'), '00000 00000 00000 00000', 'leading zeros are kept');
  assert.equal(a.run('verifyCode(Uint8Array.from({ length: 32 }, (_, i) => i))'),
    a.run('verifyCode(Uint8Array.from({ length: 20 }, (_, i) => i))'), 'only the first 20 bytes count');
  assert.equal(a.run('verifyCode(new Uint8Array(19))'), null, 'too short: no code');
  assert.equal(a.run('verifyCode(null)'), null);
  assert.notEqual(a.run('verifyCode(Uint8Array.from({ length: 20 }, (_, i) => i ^ (i === 19 ? 1 : 0)))'),
    a.run('verifyCode(Uint8Array.from({ length: 20 }, (_, i) => i))'), 'one changed bit changes the code');
});

test('each installed epoch publishes its own room code with the epoch it belongs to', async () => {
  const a = app();
  a.run(`globalThis.views = []; state.view = v => views.push(v);
    state.inGroup = true; state.groupId = new Uint8Array([1]); state.clientId = 'bob';
    let epoch = 4n;
    state.mls = { epoch: () => epoch, epoch_authenticator: () => new Uint8Array(32).fill(Number(epoch)) };
    state.authority = { install: async () => epoch, close() {}, idle: async () => {} };
    globalThis.bump = () => { epoch++; };`);
  await a.ctx.refreshMediaKey();
  assert.deepEqual({ ...a.run('views.at(-1).verify') }, { epoch: 4, code: a.run('verifyCode(new Uint8Array(32).fill(4))') });
  a.run('bump()');
  await a.ctx.refreshMediaKey();
  assert.deepEqual({ ...a.run('views.at(-1).verify') }, { epoch: 5, code: a.run('verifyCode(new Uint8Array(32).fill(5))') });
  a.run('state.mls.epoch_authenticator = () => { throw new Error("gone"); }');
  await a.ctx.refreshMediaKey();
  assert.equal(a.run('views.at(-1).verify'), null, 'no authenticator: no code, and the call goes on');
  assert.equal(a.run('views.at(-1).security'), 'verified');
  a.run('leave()');
  assert.equal(a.run('state.verify'), null, 'leaving clears the code');
  assert.equal(a.run('state.verifyAsk'), null);
});

function verifyRoom(a, { host }) {
  a.run(`globalThis.sent = []; globalThis.chatEvents = []; chatEmit = e => chatEvents.push(e);
    state.ws = { readyState: 1, send(s) { sent.push(JSON.parse(s)); }, close() {} };
    state.inGroup = true; state.groupId = new Uint8Array([1]); state.security = 'verified'; state.clientId = 'me';
    state.host = ${host ? '{ prompts: new Map(), names: new Map() }' : 'null'};
    globalThis.sealed = [];
    state.mls = {
      create_app_message: (_, bytes) => { sealed.push(new TextDecoder().decode(bytes)); return new TextEncoder().encode('sealed' + sealed.length); },
      group_extensions: () => ({ latchHost: { signatureKey: new Uint8Array([6]) } }),
    };`);
}

test('the host asks the room to compare codes in one sealed chat frame; its echo reaches no chat', async () => {
  const a = app();
  verifyRoom(a, { host: true });
  const result = a.run('askVerify()');
  assert.equal(result.ok, true);
  assert.deepEqual([...a.run('sealed')], ['{"v":2,"kind":"verify"}'], 'the ask carries no code, epoch or name');
  const frames = a.run('sent').filter(m => m.type === 'chat');
  assert.equal(frames.length, 1, 'one frame, shaped like any chat message');
  assert.deepEqual(Object.keys(frames[0]).sort(), ['data', 'type']);
  assert.equal(a.run('state.verifyAsk.fromHost'), false, 'the host sees its own ask');
  a.ctx.onChat({ type: 'chat', data: frames[0].data });
  assert.equal(a.run('chatEvents.length'), 0, 'the echo is not a delivered chat message');
  assert.equal(a.run('state.verifyRefs.size'), 0);
});

test('a host ask sealed before a commit everyone took is asked again once its echo shows the crossing', () => {
  const a = app();
  verifyRoom(a, { host: true });
  a.run('askVerify()');
  const first = a.run('sent').filter(m => m.type === 'chat')[0];
  a.run('state.chat.foreignCommits++');
  a.ctx.onChat({ type: 'chat', data: first.data });
  assert.equal(a.run('sealed.length'), 2, 'asked again in the new epoch');
  assert.equal(a.run('chatEvents.length'), 0);
});

test('a guest can\'t ask, and a refused ask leaves the chat untouched', () => {
  const a = app();
  verifyRoom(a, { host: false });
  assert.deepEqual({ ...a.run('askVerify()') }, { ok: false, reason: 'not-host' });
  assert.equal(a.run('sealed.length'), 0);
  const h = app();
  verifyRoom(h, { host: true });
  h.run('askVerify()');
  h.ctx.onChatRefused({ type: 'chat-refused', reason: 'rate' });
  assert.equal(h.run('chatEvents.length'), 0, 'no refusal reaches the chat panel');
  assert.equal(h.run('state.verifyRefs.size'), 0);
});

for (const [who, key, counts] of [['the MLS-proven host', '[6]', true], ['anyone else', '[7]', false]]) {
  test(`a guest opens the compare drawer only on an ask from ${who}`, () => {
    const a = app();
    verifyRoom(a, { host: false });
    a.run(`globalThis.views = []; state.view = v => views.push(v);
      state.mls.open_app_message = () => ({ sender: { identity: new TextEncoder().encode('them'), signatureKey: new Uint8Array(${key}) },
        data: new TextEncoder().encode('{"v":2,"kind":"verify"}') });`);
    a.ctx.onChat({ type: 'chat', data: 'eA==' });
    assert.equal(a.run('chatEvents.length'), 0, 'an ask never reaches the chat');
    if (counts) {
      assert.deepEqual({ ...a.run('state.verifyAsk') }, { seq: 1, fromHost: true });
      assert.deepEqual({ ...a.run('views.at(-1).verifyAsk') }, { seq: 1, fromHost: true });
    } else {
      assert.equal(a.run('state.verifyAsk'), null);
    }
  });
}

test('an ask with anything extra is not an ask', () => {
  const a = app();
  for (const text of ['{"v":2,"kind":"verify","epoch":3}', '{"kind":"verify","v":2}', '{"v":1,"kind":"verify"}', ' {"v":2,"kind":"verify"}']) {
    assert.equal(a.run(`isVerifyAsk(new TextEncoder().encode(${JSON.stringify(text)}))`), false, text);
  }
  assert.equal(a.run('isVerifyAsk(new TextEncoder().encode(\'{"v":2,"kind":"verify"}\'))'), true);
});
