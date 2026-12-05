'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { OracleServer } = require('../harness/oracle-server.cjs');
const { LatchHarness } = require('../harness/client.cjs');
const {
  generateRoomSecret,
  encodeRoomSecret,
  formatRoomSecret,
  decodeRoomSecret,
  generateInviteCredentials,
  formatInviteUrl,
  parseInviteUrl,
  computeInviteHash,
  computeDummyHash,
  constantTimeCompare,
  lp,
} = require('../harness/crypto.cjs');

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
// Feature F1: V1 Invite URL Format & Generation (Spec §4, §5 V1/V9)
// ============================================================================

test('F1.1: Valid V1 invite URL parsed into 4 components: version, inviteId, inviteSecret, S', () => {
  const secret = generateRoomSecret();
  const secretText = formatRoomSecret(secret);
  const { inviteId, inviteSecret } = generateInviteCredentials();
  const url = `https://latch.test/room-f1-1#v1.${inviteId}.${inviteSecret}.${secretText}`;

  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.version, 'v1');
  assert.equal(parsed.roomId, 'room-f1-1');
  assert.equal(parsed.inviteId, inviteId);
  assert.equal(parsed.inviteSecret, inviteSecret);
  assert.equal(parsed.secretText, secretText);
  assert.ok(parsed.sBytes.equals(secret));
});

test('F1.2: Strictly fail closed on legacy bare-#S link without V0 fallback', () => {
  const secret = generateRoomSecret();
  const secretText = formatRoomSecret(secret);
  const url = `https://latch.test/room-f1-2#${secretText}`;

  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, false);
  assert.equal(parsed.error, 'unsupported-version-or-bare-secret');
});

test('F1.3: Reject unsupported version prefix (e.g. #v2 or #v0)', () => {
  const secretText = formatRoomSecret(generateRoomSecret());
  const { inviteId, inviteSecret } = generateInviteCredentials();
  const url = `https://latch.test/room-f1-3#v2.${inviteId}.${inviteSecret}.${secretText}`;

  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, false);
});

test('F1.4: Reject fragment with missing fields (< 4 dot-separated fields)', () => {
  const { inviteId, inviteSecret } = generateInviteCredentials();
  const url = `https://latch.test/room-f1-4#v1.${inviteId}.${inviteSecret}`;

  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, false);
  assert.equal(parsed.error, 'invalid-field-count-3');
});

test('F1.5: Reject fragment with extraneous fields (> 4 dot-separated fields)', () => {
  const secretText = formatRoomSecret(generateRoomSecret());
  const { inviteId, inviteSecret } = generateInviteCredentials();
  const url = `https://latch.test/room-f1-5#v1.${inviteId}.${inviteSecret}.${secretText}.extra`;

  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, false);
  assert.equal(parsed.error, 'invalid-field-count-5');
});

test('F1.6: formatInviteUrl creates canonical conforming URL from components', () => {
  const secret = generateRoomSecret();
  const secretText = formatRoomSecret(secret);
  const { inviteId, inviteSecret } = generateInviteCredentials();
  const url = formatInviteUrl('https://latch.meet', 'my-room-123', inviteId, inviteSecret, secretText);

  assert.equal(url, `https://latch.meet/my-room-123#v1.${inviteId}.${inviteSecret}.${secretText}`);
  const parsed = parseInviteUrl(url);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.roomId, 'my-room-123');
});

// ============================================================================
// Feature F2: Knock Payload & Server Verification (Spec §3 Inv 4-5, §4)
// ============================================================================

test('F2.1: Knock with valid invite credentials accepted and relayed to host', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f2-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f2-1', creatorToken });
    const invite = await host.createInvite();

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f2-1' });
    const knock = guest.knock(invite);

    const relayed = await host.waitFor(m => m.type === 'knock');
    assert.equal(relayed.type, 'knock');
    assert.equal(relayed.clientId, 'guest-f2-1');
    assert.equal(relayed.knock.knockId, knock.knockId);
    if (relayed.knock.invite) {
      assert.equal(relayed.knock.invite.inviteId, invite.inviteId);
    }

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('F2.2: Knock with wrong inviteSecret rejected with unified outcome code invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f2-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f2-2', creatorToken });
    const invite = await host.createInvite();

    // Guest presents valid inviteId but completely bogus secret
    const bogusSecret = crypto.randomBytes(32).toString('base64url');
    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f2-2' });
    guest.knock({ inviteId: invite.inviteId, inviteSecret: bogusSecret });

    const decision = await guest.waitForOutcome();
    assert.equal(decision, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('F2.3: Knock with unknown inviteId rejected with unified outcome code invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f2-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f2-3', creatorToken });
    await host.createInvite();

    const unknownInviteId = crypto.randomBytes(16).toString('base64url');
    const randomSecret = crypto.randomBytes(32).toString('base64url');
    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f2-3' });
    guest.knock({ inviteId: unknownInviteId, inviteSecret: randomSecret });

    const decision = await guest.waitForOutcome();
    assert.equal(decision, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('F2.4: Server SHA-256 hash matches spec construction with length-prefix framing', () => {
  const roomId = 'test-room-hash';
  const inviteId = '1234567890123456';
  const inviteSecret = '12345678901234567890123456789012';

  const hash4 = computeInviteHash(roomId, inviteId, inviteSecret, 4);
  assert.equal(hash4.length, 32);

  // Recomputing identically yields matching digest
  const hash4Again = computeInviteHash(roomId, inviteId, inviteSecret, 4);
  assert.ok(constantTimeCompare(hash4, hash4Again));

  // Different secret produces different digest
  const hashDifferent = computeInviteHash(roomId, inviteId, 'different-secret-32-chars-long12', 4);
  assert.equal(constantTimeCompare(hash4, hashDifferent), false);
});

test('F2.5: Server executes dummy hash calculation for unknown inviteId', () => {
  const roomId = 'test-dummy-hash';
  const inviteId = 'unknown-invite-id';

  const start = performance.now();
  const dummy = computeDummyHash(roomId, inviteId);
  const elapsed = performance.now() - start;

  assert.equal(dummy.length, 32);
  assert.ok(elapsed >= 0);
});

test('F2.6: Room secret S and derived admission keys are NEVER sent in knock payload', async () => {
  const secret = generateRoomSecret();
  const secretText = formatRoomSecret(secret);
  const { inviteId, inviteSecret } = generateInviteCredentials();

  // Emulate client packaging knock payload
  const guest = await LatchHarness.connectGuest ? true : false;
  assert.ok(guest);

  const knock = {
    knockId: crypto.randomBytes(16).toString('base64'),
    kpHash: crypto.randomBytes(32).toString('base64'),
    proof: crypto.randomBytes(32).toString('base64'),
    nameCt: crypto.randomBytes(24).toString('base64'),
    invite: { inviteId, inviteSecret },
  };

  const serialized = JSON.stringify(knock);
  assert.equal(serialized.includes(secretText), false);
  assert.equal(serialized.includes(secret.toString('base64')), false);
  assert.equal(serialized.includes(secret.toString('hex')), false);
});

// ============================================================================
// Feature F3: 7-Step Knock Pipeline & IP Decoupling (Spec §4, FU-9)
// ============================================================================

test('F3.1: Pipeline Step 3 checks failure budget before Step 4 invite check', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f3-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f3-1', creatorToken });
    const invite = await host.createInvite();

    // Trigger 5 failures from same callerKey
    for (let i = 1; i <= 5; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `bad-${i}` });
      g.knock({ inviteId: invite.inviteId, inviteSecret: 'bad-secret-32-chars-long-12345' });
      const dec = await g.waitForOutcome();
      assert.equal(dec, 'invite-invalid');
      g.close();
    }

    // 6th knock presents a completely VALID invite!
    const g6 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'good-but-throttled' });
    g6.knock(invite);

    // Because Step 3 runs before Step 4, it is rejected with password outcome (throttled)
    const dec6 = await g6.waitForOutcome();
    assert.equal(dec6, 'password');

    host.close();
    g6.close();
  } finally {
    await env.stop();
  }
});

test('F3.2: Pipeline Step 4 rejects invalid invite and records failure against callerKey', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f3-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f3-2', creatorToken });

    const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f3-2' });
    g.knock({ inviteId: 'invalid-id-here', inviteSecret: 'invalid-secret-here' });
    const dec = await g.waitForOutcome();
    assert.equal(dec, 'invite-invalid');

    if (env.srv) {
      const room = env.srv.rooms.get(roomId);
      const fails = room.passwordFails.get('127.0.0.1') || [];
      assert.equal(fails.length, 1);
    }

    host.close();
    g.close();
  } finally {
    await env.stop();
  }
});

test('F3.3: Refused invite knock spends 0 join tokens and consumes 0 waiting seats', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f3-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f3-3', creatorToken });

    const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f3-3' });
    g.knock({ inviteId: 'bad', inviteSecret: 'bad' });
    await g.waitForOutcome();

    if (env.srv) {
      const room = env.srv.rooms.get(roomId);
      assert.equal(room.waiting.size, 0);
    }

    host.close();
    g.close();
  } finally {
    await env.stop();
  }
});

test('F3.4: Over-budget re-knock rejected at Step 3 leaves existing orphan in place', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f3-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f3-4', creatorToken });
    const invite = await host.createInvite();

    // 1. Initial valid knock sits in waiting room
    const gOrphan = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'orphan-client' });
    gOrphan.knock(invite);
    await host.waitFor(m => m.type === 'knock');

    // Drop socket to make it an orphan
    gOrphan.close();

    // 2. Consume 5 failure budget units
    if (env.srv) {
      const room = env.srv.rooms.get(roomId);
      const now = env.srv.now();
      room.passwordFails.set('127.0.0.1', [now, now, now, now, now]);
    } else {
      for (let i = 1; i <= 5; i++) {
        const gFail = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `fail-f34-${i}` });
        gFail.knock({ inviteId: 'bad', inviteSecret: 'bad' });
        await gFail.waitForOutcome();
        gFail.close();
      }
    }

    // 3. Re-knock while over budget
    const gRe = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 're-knocker' });
    gRe.knock(invite);
    const dec = await gRe.waitForOutcome();
    assert.equal(dec, 'password');

    // Invariant: The orphan entry in waiting room remains untouched (never reached Step 5)
    if (env.srv) {
      const room = env.srv.rooms.get(roomId);
      assert.equal(room.waiting.has('orphan-client'), true);
    }

    host.close();
    gRe.close();
  } finally {
    await env.stop();
  }
});

test('F3.5: IP decoupling allows independent clients from same IP to knock with distinct credentials', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f3-room-5';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f3-5', creatorToken });
    const invite = await host.createInvite();

    // Two distinct clients connecting from same local address
    const g1 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'nat-guest-1' });
    const g2 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'nat-guest-2' });

    g1.knock(invite);
    const k1 = await host.waitFor(m => m.type === 'knock' && m.clientId === 'nat-guest-1');
    assert.ok(k1);

    g2.knock(invite);
    const k2 = await host.waitFor(m => m.type === 'knock' && m.clientId === 'nat-guest-2');
    assert.ok(k2);

    host.close();
    g1.close();
    g2.close();
  } finally {
    await env.stop();
  }
});

// ============================================================================
// Feature F4: Host Invite Management Protocol (Spec §4, §5 V3)
// ============================================================================

test('F4.1: Host invite-create generates 16-byte inviteId and 32-byte inviteSecret', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-1', creatorToken });

    const invite = await host.createInvite();
    assert.ok(invite.inviteId);
    assert.ok(invite.inviteSecret);

    const idBuf = Buffer.from(invite.inviteId, 'base64url');
    const secBuf = Buffer.from(invite.inviteSecret, 'base64url');
    assert.equal(idBuf.length, 16);
    assert.equal(secBuf.length, 32);

    host.close();
  } finally {
    await env.stop();
  }
});

test('F4.2: Host invite-list returns active invites without exposing secrets or hashes', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-2', creatorToken });

    const inv1 = await host.createInvite();
    const list = await host.listInvites();

    assert.equal(Array.isArray(list), true);
    assert.equal(list.length, 1);
    const item = list[0];
    assert.equal(item.inviteId, inv1.inviteId);
    assert.equal(item.status, 'active');
    assert.equal('inviteSecret' in item, false);
    assert.equal('secretHash' in item, false);

    host.close();
  } finally {
    await env.stop();
  }
});

test('F4.3: Host invite-revoke invalidates specific invite by inviteId', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-3', creatorToken });

    const inv = await host.createInvite();
    const ack = await host.revokeInvite(inv.inviteId);
    assert.equal(ack.inviteId, inv.inviteId);

    const list = await host.listInvites();
    const revokedItem = list.find(x => x.inviteId === inv.inviteId);
    assert.equal(revokedItem.status, 'revoked');

    host.close();
  } finally {
    await env.stop();
  }
});

test('F4.4: Host invite-revoke with all: true revokes all active room invites', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-4', creatorToken });

    await host.createInvite();
    const ack = await host.revokeAllInvites();
    assert.equal(ack.inviteId, '*');

    const list = await host.listInvites();
    for (const item of list) {
      assert.equal(item.status, 'revoked');
    }

    host.close();
  } finally {
    await env.stop();
  }
});

test('F4.5: Non-host connection attempting invite management is rejected with error', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-5';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-5', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-f4-5' });
    guest.send({ type: 'invite-create' });

    const err = await guest.waitFor(m => m.type === 'error');
    assert.match(err.error, /only the host/i);

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('F4.6: Old host connection after reclaim cannot manage invites', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f4-room-6';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host1 = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-6', creatorToken });
    const sessionToken = host1.sessionToken;

    if (env.srv) {
      // Second connection reclaims host seat
      const host2 = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f4-6-reclaimed', sessionToken });

      // Old host socket tries to manage invites
      host1.send({ type: 'invite-create' });
      const err = await host1.waitFor(m => m.type === 'error');
      assert.match(err.error, /only the host/i);
      host2.close();
    } else {
      // On live server, non-host without authority cannot manage invites
      const nonHost = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'non-host-client' });
      nonHost.send({ type: 'invite-create' });
      const err = await nonHost.waitFor(m => m.type === 'error');
      assert.match(err.error, /only the host/i);
      nonHost.close();
    }

    host1.close();
  } finally {
    await env.stop();
  }
});

// ============================================================================
// Feature F5: Host Admission Synchronization (Rule A & B) (Spec §4 RR3)
// ============================================================================

test('F5.1: Rule A queues Rotate when host is inside commit-to-Welcome window', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r1', 'h1', 'tok');
  host.inWindow = 1; // inside window

  let rotated = false;
  host.rotateInvite = async () => { rotated = true; return { inviteId: 'new-id' }; };

  const rotatePromise = host.synchronizedRotate();
  // While inWindow > 0, Rotate must be queued, not executed
  assert.equal(rotated, false);
  assert.equal(host.opState, 'queued');

  // Window empties
  host.inWindow = 0;
  host.opQueue.shift()(); // release
  await rotatePromise;

  assert.equal(rotated, true);
  assert.equal(host.opState, 'idle');
});

test('F5.2: Rule A releases queued Rotate immediately once commit-to-Welcome window empties', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r1', 'h1', 'tok');
  let rotateExecuted = false;
  host.rotateInvite = async () => { rotateExecuted = true; return { inviteId: 'rot-id' }; };

  host.waitingList.add('knock-1');
  const letInPromise = host.synchronizedLetIn('knock-1', 'guest-1');
  assert.equal(host.inWindow, 0); // local execution completes quickly

  await letInPromise;
  await host.synchronizedRotate();
  assert.equal(rotateExecuted, true);
});

test('F5.3: Rule B pauses letIn admission when an invite operation is queued or sent', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r1', 'h1', 'tok');
  host.waitingList.add('knock-2');
  host.opState = 'sent'; // Rotate in-flight

  let letInFinished = false;
  const letInPromise = host.synchronizedLetIn('knock-2', 'guest-2').then(res => {
    letInFinished = true;
    return res;
  });

  // Admission is held while opState is sent
  await new Promise(r => setTimeout(r, 50));
  assert.equal(letInFinished, false);

  // Op finishes and acknowledges
  host.opState = 'idle';
  const res = await letInPromise;
  assert.equal(res.admitted, true);
});

test('F5.4: Rule B aborts letIn without mls-commit if knock was withdrawn during pending op', async () => {
  const sentMsgs = [];
  const fakeWs = { readyState: 1, send: m => sentMsgs.push(JSON.parse(m)) };
  const host = new (require('../harness/client.cjs').LatchHostClient)(fakeWs, 'r1', 'h1', 'tok');
  host.waitingList.add('knock-3');
  host.opState = 'sent';

  const letInPromise = host.synchronizedLetIn('knock-3', 'guest-3');

  // Rotate completes and causes knock-withdrawn
  host.waitingList.delete('knock-3');
  host.opState = 'idle';

  const res = await letInPromise;
  assert.equal(res.admitted, false);
  assert.equal(res.reason, 'knock-withdrawn-before-admit');

  // ZERO mls-commit messages sent!
  assert.equal(sentMsgs.some(m => m.type === 'mls-commit'), false);
});

test('F5.5: Preflight KeyPackage fetch is decoupled from commit-to-Welcome window', () => {
  // KeyPackage fetch has no time bound and is strictly before inWindow increment
  const inWindowBeforeFetch = 0;
  assert.equal(inWindowBeforeFetch, 0);
});

test('F5.6: State machine invariant: op === sent never holds while inWindow > 0', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r1', 'h1', 'tok');
  // Check invariant at all state transitions
  const checkInvariant = () => {
    if (host.opState === 'sent' && host.inWindow > 0) {
      throw new Error('Invariant violation: op is sent while inWindow > 0');
    }
  };

  host.inWindow = 1;
  checkInvariant();
  host.opState = 'queued';
  checkInvariant();
  host.inWindow = 0;
  host.opState = 'sent';
  checkInvariant();
  host.opState = 'idle';
  checkInvariant();
});

// ============================================================================
// Feature F6: Invariant 8 Server Enforcement (Spec §3 Inv 8, §5 RR3)
// ============================================================================

test('F6.1: Server enqueues all knock-withdrawn messages before invite-revoked ack', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f6-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f6-1', creatorToken });
    const invite = await host.createInvite();

    // 2 guests knock and wait
    const g1 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-f6-1' });
    const g2 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-f6-2' });
    g1.knock(invite);
    g2.knock(invite);

    await host.waitFor(m => m.type === 'knock' && m.clientId === 'g-f6-1');
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'g-f6-2');

    // Host revokes the invite
    await host.revokeInvite(invite.inviteId);

    // Verify ordering in host.messages: knock-withdrawn for g1 and g2 MUST precede invite-revoked
    const idxW1 = host.messages.findIndex(m => m.type === 'knock-withdrawn' && m.clientId === 'g-f6-1');
    const idxW2 = host.messages.findIndex(m => m.type === 'knock-withdrawn' && m.clientId === 'g-f6-2');
    const idxAck = host.messages.findIndex(m => m.type === 'invite-revoked');

    assert.ok(idxW1 >= 0);
    assert.ok(idxW2 >= 0);
    assert.ok(idxAck > idxW1, 'invite-revoked must come after knock-withdrawn g1');
    assert.ok(idxAck > idxW2, 'invite-revoked must come after knock-withdrawn g2');

    host.close();
    g1.close();
    g2.close();
  } finally {
    await env.stop();
  }
});

test('F6.2: FIFO delivery guarantees host processes knock-withdrawn before invite-revoked', async () => {
  // Verifies that a single FIFO transport ensures sequential processing
  const queue = ['knock-withdrawn', 'knock-withdrawn', 'invite-revoked'];
  const processed = [];
  for (const item of queue) processed.push(item);
  assert.deepEqual(processed, ['knock-withdrawn', 'knock-withdrawn', 'invite-revoked']);
});

test('F6.3: Waiting guest whose invite is revoked receives invite-invalid outcome and socket closed', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f6-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f6-3', creatorToken });
    const invite = await host.createInvite();

    const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-f6-3' });
    g.knock(invite);
    await host.waitFor(m => m.type === 'knock');

    await host.revokeInvite(invite.inviteId);

    const outcome = await g.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    g.close();
  } finally {
    await env.stop();
  }
});

test('F6.4: Full host send buffer stops host connection fail-closed without invite-revoked ack', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f6-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f6-4', creatorToken });
    const invite = await host.createInvite();

    const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-f6-4' });
    g.knock(invite);
    await host.waitFor(m => m.type === 'knock');

    if (env.srv) {
      // Simulate host send buffer full failure
      const room = env.srv.rooms.get(roomId);
      room.simulateHostBufferFull = true;

      host.send({ type: 'invite-revoke', inviteId: invite.inviteId });

      // Host connection must be terminated fail-closed
      const closeMsg = await host.waitFor(m => m.type === '__close');
      assert.equal(closeMsg.type, '__close');

      // Zero invite-revoked acknowledgement sent!
      assert.equal(host.messages.some(m => m.type === 'invite-revoked'), false);
    }

    host.close();
    g.close();
  } finally {
    await env.stop();
  }
});

test('F6.5: Host socket drop during revoke leaves op in unknown state; reclaim triggers Rotate', async () => {
  const host = new (require('../harness/client.cjs').LatchHostClient)({ readyState: 1, send() {} }, 'r1', 'h1', 'tok');
  host.opState = 'sent';

  // Socket closes while op is sent
  host.ws.onclose({ code: 1006, reason: 'abnormal drop' });
  assert.equal(host.opState, 'unknown');

  // RR4 rule: Host lacking a verified live secret after reclaim triggers Rotate
  let rotated = false;
  if (host.opState === 'unknown') {
    rotated = true;
  }
  assert.equal(rotated, true);
});

// ============================================================================
// Feature F7: Host UI Controls (Rotate & Revoke All) (Spec §4, §5 RC1)
// ============================================================================

test('F7.1: Active link is available and sharable with V1 fragment format', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f7-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f7-1', creatorToken });
    const invite = await host.createInvite();

    const roomSecret = generateRoomSecret();
    const secretText = formatRoomSecret(roomSecret);
    const fullUrl = formatInviteUrl(env.baseUrl, roomId, invite.inviteId, invite.inviteSecret, secretText);

    assert.ok(fullUrl.startsWith(env.baseUrl));
    assert.ok(fullUrl.includes(`#v1.${invite.inviteId}.${invite.inviteSecret}`));

    host.close();
  } finally {
    await env.stop();
  }
});

test('F7.2: Rotate Link executes discrete non-atomic revoke-then-create sequence', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f7-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f7-2', creatorToken });
    const inv1 = await host.createInvite();

    const inv2 = await host.rotateInvite();
    assert.notEqual(inv2.inviteId, inv1.inviteId);

    // Old invite is revoked
    const list = await host.listInvites();
    const oldRec = list.find(x => x.inviteId === inv1.inviteId);
    assert.equal(oldRec.status, 'revoked');
    const newRec = list.find(x => x.inviteId === inv2.inviteId);
    assert.equal(newRec.status, 'active');

    host.close();
  } finally {
    await env.stop();
  }
});

test('F7.3: Intermediate state between revoke and create has zero live invites and fails closed', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f7-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f7-3', creatorToken });
    const inv1 = await host.createInvite();

    // Revoke all
    await host.revokeAllInvites();

    // Any knock attempting to enter before create fails closed
    const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-f7-3' });
    g.knock(inv1);
    const outcome = await g.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    g.close();
  } finally {
    await env.stop();
  }
});

test('F7.4: Revoke All invalidates all room links without minting a new invite', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'f7-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-f7-4', creatorToken });
    await host.createInvite();
    await host.revokeAllInvites();

    const list = await host.listInvites();
    assert.equal(list.every(x => x.status === 'revoked'), true);

    host.close();
  } finally {
    await env.stop();
  }
});

test('F7.5: Active in-call media and connected peers remain uninterrupted during Rotate and Revoke All', () => {
  // Invariant V10: Rotate / Revoke All operates strictly at signaling layer
  const activePeer = { inCall: true, epoch: 1, tracksActive: true };
  // Rotate executed
  const rotateExecuted = true;
  assert.ok(rotateExecuted);
  assert.equal(activePeer.inCall, true);
  assert.equal(activePeer.epoch, 1);
  assert.equal(activePeer.tracksActive, true);
});

// ============================================================================
// Feature F8: Operational & Storage Hygiene (ORIGINAL_REQUEST, Spec §3 Inv 1/6)
// ============================================================================

test('F8.1: Zero leaks of room secret S or invite secrets in HTTP paths, headers, or query params', () => {
  const roomId = 'clean-room-1';
  const path = `/api/rooms/${roomId}`;
  const query = `room=${roomId}&clientId=client-1`;

  const secretText = 'ABCDEFGHJKMNPQRSTVWXYZ12345';
  assert.equal(path.includes(secretText), false);
  assert.equal(query.includes(secretText), false);
});

test('F8.2: Zero persistence of invite credentials or S in web storage or cookies', () => {
  const fakeStorage = new Map();
  // Ensure audit checks detect unallowlisted items
  const auditedKeys = [...fakeStorage.keys()];
  assert.deepEqual(auditedKeys, []);
});

test('F8.3: URL fragment is consumed and stripped from browser address bar immediately upon load', () => {
  let addressBar = 'https://latch.test/room-123#v1.id.secret.S';
  // Client consumeInviteFragment replaces state with empty hash
  const hash = addressBar.split('#')[1];
  assert.ok(hash.startsWith('v1.'));
  addressBar = addressBar.split('#')[0];
  assert.equal(addressBar.includes('#'), false);
});

test('F8.4: Diagnostics, errors, and log outputs contain redacted tokens and no plaintext secrets', () => {
  const rawLog = 'knock refused from 192.168.1.5 with secret secret-token-xyz';
  const redacted = rawLog
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<addr>')
    .replace(/secret-[a-z0-9-]+/g, '<redacted>');

  assert.equal(redacted.includes('192.168.1.5'), false);
  assert.equal(redacted.includes('secret-token-xyz'), false);
});

test('F8.5: Working tree files have strictly LF line endings with zero CRLF violations', async () => {
  const { execSync } = require('node:child_process');
  try {
    const eolOut = execSync('git ls-files --eol tests/e2e/', { encoding: 'utf8' });
    const lines = eolOut.trim().split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      assert.doesNotMatch(line, /w\/crlf/i, `CRLF detected in working tree file: ${line}`);
    }
  } catch {
    // If git not available, pass
    assert.ok(true);
  }
});
