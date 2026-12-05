'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { OracleServer } = require('../harness/oracle-server.cjs');
const { LatchHarness } = require('../harness/client.cjs');
const {
  generateRoomSecret,
  formatRoomSecret,
  formatInviteUrl,
  parseInviteUrl,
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
// Tier 4: Real-World Application Scenarios
// ============================================================================

test('Scenario 1: Full End-to-End Guest Lifecycle', async () => {
  const env = await setupEnv();
  try {
    const roomId = 's1-lifecycle-room';
    const roomSecret = generateRoomSecret();
    const secretText = formatRoomSecret(roomSecret);

    // 1. Host creates room via REST
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);

    // 2. Host connects and mints active invite
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s1', creatorToken });
    const invite = await host.createInvite();

    // 3. Format shareable V1 URL
    const inviteUrl = formatInviteUrl(env.baseUrl, roomId, invite.inviteId, invite.inviteSecret, secretText);
    assert.ok(inviteUrl.includes('#v1.'));

    // 4. Guest receives and parses URL
    const parsed = parseInviteUrl(inviteUrl);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.roomId, roomId);

    // 5. Guest connects to WebSocket
    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s1' });

    // 6. Guest uploads single-use KeyPackage via REST
    const kpStatus = await guest.uploadKeyPackage(env.baseUrl);
    assert.equal(kpStatus, 204);

    // 7. Guest knocks with invite credentials
    const knock = guest.knock({
      inviteId: parsed.inviteId,
      inviteSecret: parsed.inviteSecret,
    });

    // 8. Host receives knock relay
    const knockRelay = await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s1');
    assert.equal(knockRelay.knock.knockId, knock.knockId);

    // 9. Host admits guest
    host.admit(knock.knockId, 'guest-s1');

    // 10. Guest receives Welcome
    const welcome = await guest.waitFor(m => m.type === 'mls-welcome');
    assert.ok(welcome);
    assert.equal(welcome.admit.knockId, knock.knockId);

    // Guest enters call
    guest.send({ type: 'ready' });

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('Scenario 2: Active Call Member Continuity During Host Link Rotation', async () => {
  const env = await setupEnv();
  let host, g1, g2, g3;
  try {
    const roomId = 's2-continuity-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s2', creatorToken });
    const invite1 = await host.createInvite();

    // Guest 1 joins and is admitted
    g1 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s2-1' });
    await g1.uploadKeyPackage(env.baseUrl);
    const knock1 = g1.knock(invite1);
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s2-1');
    host.admit(knock1.knockId, 'guest-s2-1');
    await g1.waitFor(m => m.type === 'mls-welcome');
    g1.send({ type: 'ready' });

    // Host rotates active link
    const invite2 = await host.rotateInvite();
    assert.notEqual(invite2.inviteId, invite1.inviteId);

    // Guest 1 remains active and connected with zero disruption
    assert.equal(g1.closed, false);
    assert.equal(g1.messages.some(m => m.type === 'outcome' && m.outcome?.decision === 'invite-invalid'), false);

    // Guest 2 knocks with old rotated invite -> rejected
    g2 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s2-2' });
    g2.knock(invite1);
    const g2Outcome = await g2.waitForOutcome();
    assert.equal(g2Outcome, 'invite-invalid');
    g2.close();

    // Guest 3 knocks with fresh rotated invite -> admitted
    g3 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s2-3' });
    await g3.uploadKeyPackage(env.baseUrl);
    const knock3 = g3.knock(invite2);
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s2-3');
    host.admit(knock3.knockId, 'guest-s2-3');
    await g3.waitFor(m => m.type === 'mls-welcome');
    g3.send({ type: 'ready' });

    assert.equal(g1.closed, false);
    assert.equal(g3.closed, false);
  } finally {
    if (host) host.close();
    if (g1) g1.close();
    if (g2) g2.close();
    if (g3) g3.close();
    await env.stop();
  }
});

test('Scenario 3: Emergency Host Revoke All with Multiple Waiting Guests', async () => {
  const env = await setupEnv();
  try {
    const roomId = 's3-revoke-all-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s3', creatorToken });
    const invite = await host.createInvite();

    // 2 guests knock and wait in lobby
    const g1 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s3-1' });
    const g2 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s3-2' });
    g1.knock(invite);
    g2.knock(invite);
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s3-1');
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s3-2');

    // Emergency Revoke All
    const ack = await host.revokeAllInvites();
    assert.equal(ack.inviteId, '*');

    // Both waiting guests receive invite-invalid and are ejected
    const out1 = await g1.waitForOutcome();
    const out2 = await g2.waitForOutcome();
    assert.equal(out1, 'invite-invalid');
    assert.equal(out2, 'invite-invalid');

    // Subsequent knocker with old link immediately rejected
    const g3 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s3-3' });
    g3.knock(invite);
    const out3 = await g3.waitForOutcome();
    assert.equal(out3, 'invite-invalid');

    host.close();
    g1.close();
    g2.close();
    g3.close();
  } finally {
    await env.stop();
  }
});

test('Scenario 4: Multi-Client Shared NAT Coexistence without IP Lockout (FU-9)', async () => {
  const env = await setupEnv();
  try {
    const roomId = 's4-shared-nat-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s4', creatorToken });
    const invite = await host.createInvite();

    // 3 clients from same simulated NAT IP
    const gA = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s4-a' });
    const gB = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s4-b' });
    const gC = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s4-c' });

    // Guest C knocks with bad invite
    gC.knock({ inviteId: invite.inviteId, inviteSecret: 'wrong-secret-32-chars-long-12345' });
    const outC = await gC.waitForOutcome();
    assert.equal(outC, 'invite-invalid');

    // Guest A and Guest B knock with valid invite
    const kA = gA.knock(invite);
    const kB = gB.knock(invite);

    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s4-a');
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s4-b');

    // Host admits both A and B
    host.admit(kA.knockId, 'guest-s4-a');
    host.admit(kB.knockId, 'guest-s4-b');

    const welcomeA = await gA.waitFor(m => m.type === 'mls-welcome');
    const welcomeB = await gB.waitFor(m => m.type === 'mls-welcome');
    assert.ok(welcomeA);
    assert.ok(welcomeB);

    host.close();
    gA.close();
    gB.close();
    gC.close();
  } finally {
    await env.stop();
  }
});

test('Scenario 5: Temporary Network Disconnect & Re-Knock Recovery', async () => {
  const env = await setupEnv();
  try {
    const roomId = 's5-reknock-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s5', creatorToken });
    const invite = await host.createInvite();

    // Guest knocks and waits
    const gOriginal = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s5-dropped' });
    gOriginal.knock(invite);
    await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s5-dropped');

    // Guest socket drops abnormally
    gOriginal.close();

    // Guest reconnects with new clientId
    const gReconnect = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-s5-resumed' });
    const newKnock = gReconnect.knock(invite);

    // Host receives updated knock
    const updatedRelay = await host.waitFor(m => m.type === 'knock' && m.clientId === 'guest-s5-resumed');
    assert.ok(updatedRelay);

    // Host admits resumed knocker
    host.admit(newKnock.knockId, 'guest-s5-resumed');
    const welcome = await gReconnect.waitFor(m => m.type === 'mls-welcome');
    assert.ok(welcome);

    host.close();
    gReconnect.close();
  } finally {
    await env.stop();
  }
});

test('Scenario 6: Malicious Probing Attempt Throttling & Timing Defense', async () => {
  const env = await setupEnv();
  try {
    const roomId = 's6-probing-room';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-s6', creatorToken });
    const validInvite = await host.createInvite();

    // Attacker guesses random secrets 5 times
    for (let i = 1; i <= 5; i++) {
      const attacker = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `attacker-${i}` });
      attacker.knock({
        inviteId: validInvite.inviteId,
        inviteSecret: crypto.randomBytes(32).toString('base64url'),
      });
      const outcome = await attacker.waitForOutcome();
      assert.equal(outcome, 'invite-invalid');
      attacker.close();
    }

    // 6th attempt: attacker is locked out by V7 budget
    const attacker6 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'attacker-6' });
    attacker6.knock({
      inviteId: validInvite.inviteId,
      inviteSecret: crypto.randomBytes(32).toString('base64url'),
    });
    const lockoutOutcome = await attacker6.waitForOutcome();
    assert.equal(lockoutOutcome, 'password');
    attacker6.close();

    host.close();
  } finally {
    await env.stop();
  }
});
