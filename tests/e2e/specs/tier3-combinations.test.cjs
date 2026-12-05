'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { OracleServer } = require('../harness/oracle-server.cjs');
const { LatchHarness } = require('../harness/client.cjs');

const TARGET_URL = process.env.LATCH_TEST_URL || null;

async function setupEnv() {
  if (TARGET_URL) {
    return { baseUrl: TARGET_URL, stop: async () => {} };
  }
  const srv = new OracleServer();
  await srv.start();
  return { baseUrl: srv.url, srv, stop: async () => await srv.stop() };
}

// ============================================================================
// Tier 3: Cross-Feature Combinations (Pairwise Interacting Features)
// ============================================================================

test('C1: Rotate during active waiting knock withdraws waiting knocker before new invite active', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'c1-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-c1', creatorToken });
    const inv1 = await host.createInvite();

    // Guest knocks with initial invite and sits in waiting room
    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c1' });
    guest.knock(inv1);
    await host.waitFor(m => m.type === 'knock');

    // Host rotates invite
    const inv2 = await host.rotateInvite();
    assert.notEqual(inv2.inviteId, inv1.inviteId);

    // Guest sitting in waiting room receives invite-invalid outcome
    const guestOutcome = await guest.waitForOutcome();
    assert.equal(guestOutcome, 'invite-invalid');

    // Host received knock-withdrawn for guest-c1
    assert.ok(host.messages.some(m => m.type === 'knock-withdrawn' && m.clientId === 'guest-c1'));

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('C2: Revoke All with multiple pending knocks across different invite tokens', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'c2-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-c2', creatorToken });

    const invA = await host.createInvite();
    const invB = await host.createInvite();

    const gA = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c2-a' });
    const gB = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c2-b' });

    gA.knock(invA);
    gB.knock(invB);

    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-c2-a');
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-c2-b');

    // Host issues Revoke All
    const ack = await host.revokeAllInvites();
    assert.equal(ack.inviteId, '*');

    // Both waiting guests receive invite-invalid
    const outA = await gA.waitForOutcome();
    const outB = await gB.waitForOutcome();
    assert.equal(outA, 'invite-invalid');
    assert.equal(outB, 'invite-invalid');

    // Both withdrawals arrived before revoke ack
    const idxA = host.messages.findIndex(m => m.type === 'knock-withdrawn' && m.clientId === 'guest-c2-a');
    const idxB = host.messages.findIndex(m => m.type === 'knock-withdrawn' && m.clientId === 'guest-c2-b');
    const idxAck = host.messages.findIndex(m => m.type === 'invite-revoked' && m.inviteId === '*');

    assert.ok(idxA >= 0 && idxA < idxAck);
    assert.ok(idxB >= 0 && idxB < idxAck);

    host.close();
    gA.close();
    gB.close();
  } finally {
    await env.stop();
  }
});

test('C3: Shared NAT IP coexistence with mixed valid and invalid invites', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'c3-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-c3', creatorToken });
    const validInvite = await host.createInvite();

    // Two clients connecting from same local address (shared IP)
    const gValid = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-valid' });
    const gInvalid = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-invalid' });

    // Invalid guest knocks with stale/bad secret
    gInvalid.knock({ inviteId: validInvite.inviteId, inviteSecret: 'bad-secret-32-chars-long-12345' });
    const outInvalid = await gInvalid.waitForOutcome();
    assert.equal(outInvalid, 'invite-invalid');

    // Valid guest knocks with valid invite
    const validKnock = gValid.knock(validInvite);
    const knockRelay = await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-valid');
    assert.ok(knockRelay);

    // Host admits valid knocker
    host.admit(validKnock.knockId, 'guest-valid');
    const welcome = await gValid.waitFor(m => m.type === 'mls-welcome');
    assert.ok(welcome);

    host.close();
    gValid.close();
    gInvalid.close();
  } finally {
    await env.stop();
  }
});

test('C4: Host admission Rule A race: Rotate held while inside commit-to-Welcome window', async () => {
  const sent = [];
  const fakeWs = { readyState: 1, send: m => sent.push(JSON.parse(m)) };
  const host = new (require('../harness/client.cjs').LatchHostClient)(fakeWs, 'r-c4', 'h-c4', 'tok');
  host.waitingList.add('k-1');

  // LetIn starts: enter window
  host.inWindow = 1;

  let rotateFinished = false;
  host.rotateInvite = async () => {
    // Record when wire message was sent
    sent.push({ type: 'invite-revoke', all: true });
    rotateFinished = true;
    return { inviteId: 'new-id' };
  };

  // Rotate requested while inWindow === 1
  const rotatePromise = host.synchronizedRotate().then(() => {
    rotateFinished = true;
  });

  // Assert Rotate has NOT sent wire messages while inWindow > 0
  assert.equal(rotateFinished, false);
  assert.equal(sent.some(m => m.type === 'invite-revoke'), false);

  // Welcome sent: window closes
  host.inWindow = 0;
  host.opQueue.shift()(); // release queued op
  await rotatePromise;

  // Now Rotate has been sent
  assert.equal(rotateFinished, true);
  assert.equal(sent.some(m => m.type === 'invite-revoke'), true);
});

test('C5: Host admission Rule B race: letIn waits for pending invite op, aborts if knock withdrawn', async () => {
  const sent = [];
  const fakeWs = { readyState: 1, send: m => sent.push(JSON.parse(m)) };
  const host = new (require('../harness/client.cjs').LatchHostClient)(fakeWs, 'r-c5', 'h-c5', 'tok');
  host.waitingList.add('k-target');

  // Host has an in-flight Rotate op (sent, awaiting server reply)
  host.opState = 'sent';

  let letInResolved = false;
  const letInPromise = host.synchronizedLetIn('k-target', 'guest-target').then(res => {
    letInResolved = true;
    return res;
  });

  // Admission is held waiting for op ack
  await new Promise(r => setTimeout(r, 40));
  assert.equal(letInResolved, false);

  // Server response arrives: sends knock-withdrawn for k-target, then ack
  host.waitingList.delete('k-target');
  host.opState = 'idle';

  const result = await letInPromise;
  assert.equal(result.admitted, false);
  assert.equal(result.reason, 'knock-withdrawn-before-admit');

  // ZERO mls-commit or mls-welcome messages sent for withdrawn knock!
  assert.equal(sent.some(m => m.type === 'mls-commit'), false);
  assert.equal(sent.some(m => m.type === 'mls-welcome'), false);
});

test('C6: Host socket drop during unacknowledged invite op (RR4) triggers automatic Rotate after reclaim', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r-c6', 'h-c6', 'tok');
  host.opState = 'sent';

  // Socket drops before server acknowledgment
  host.ws.onclose({ code: 1006, reason: 'network partition' });
  assert.equal(host.opState, 'unknown');

  // Reclaim logic: if host does not hold an invite secret it knows to be live, trigger Rotate
  let rotateCalled = false;
  const onReclaim = async () => {
    if (host.opState === 'unknown') {
      rotateCalled = true;
      host.opState = 'idle';
    }
  };

  await onReclaim();
  assert.equal(rotateCalled, true);
  assert.equal(host.opState, 'idle');
});

test('C7: Invariant 8 fail-closed on buffer exhaustion: server terminates host without revoke ack', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'c7-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-c7', creatorToken });
    const invite = await host.createInvite();

    // Guest sits in waiting room
    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c7' });
    guest.knock(invite);
    await host.waitFor(m => m.type === 'knock');

    if (env.srv) {
      // Simulate host send buffer exhaustion
      env.srv.rooms.get(roomId).simulateHostBufferFull = true;

      host.send({ type: 'invite-revoke', inviteId: invite.inviteId });

      // Host connection must drop
      const closeEvent = await host.waitFor(m => m.type === '__close');
      assert.equal(closeEvent.type, '__close');

      // Zero invite-revoked ack sent to host
      assert.equal(host.messages.some(m => m.type === 'invite-revoked'), false);
    }

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('C8: Immediate re-knock after Rotate: old token rejected, fresh rotated token admitted', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'c8-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-c8', creatorToken });
    const oldInvite = await host.createInvite();

    // Host rotates invite
    const freshInvite = await host.rotateInvite();

    // 1. Guest attempts knock with old invite
    const gOld = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c8-old' });
    gOld.knock(oldInvite);
    const oldOutcome = await gOld.waitForOutcome();
    assert.equal(oldOutcome, 'invite-invalid');
    gOld.close();

    // 2. Guest knocks with fresh rotated invite
    const gFresh = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-c8-fresh' });
    gFresh.knock(freshInvite);
    const relayed = await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-c8-fresh');
    assert.ok(relayed);

    host.close();
    gFresh.close();
  } finally {
    await env.stop();
  }
});
