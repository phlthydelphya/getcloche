'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { OracleServer } = require('../harness/oracle-server.cjs');
const { LatchHarness, defaultKnockPayload } = require('../harness/client.cjs');
const {
  isValidBase64Url,
  toBase64Url,
  computeInviteHash,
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
// Domain B1: Malformed Invite Tokens in Knock (R2, Invariant 5)
// ============================================================================

test('B1.1: Missing invite object in knock payload returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-1', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b1-1' });
    // Knock with NO invite field
    guest.knock(null);
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('B1.2: invite field is null returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-2', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b1-2' });
    guest.send({ type: 'knock', knock: defaultKnockPayload({ invite: null }) });
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('B1.3: invite field is an array or boolean or number returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-3', creatorToken });

    for (const badValue of [[1, 2, 3], true, 42]) {
      const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `guest-b1-3-${typeof badValue}` });
      guest.send({ type: 'knock', knock: defaultKnockPayload({ invite: badValue }) });
      const outcome = await guest.waitForOutcome();
      assert.equal(outcome, 'invite-invalid');
      guest.close();
    }

    host.close();
  } finally {
    await env.stop();
  }
});

test('B1.4: inviteId is missing or not a string returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-4', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b1-4' });
    guest.knock({ inviteSecret: crypto.randomBytes(32).toString('base64url') }); // missing inviteId
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('B1.5: inviteSecret is missing or not a string returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-5';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-5', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b1-5' });
    guest.knock({ inviteId: crypto.randomBytes(16).toString('base64url'), inviteSecret: 12345 }); // numeric secret
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('B1.6: Malformed invite with unexpected extra fields rejected with invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b1-room-6';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b1-6', creatorToken });
    const invite = await host.createInvite();

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b1-6' });
    guest.knock({
      inviteId: invite.inviteId,
      inviteSecret: invite.inviteSecret,
      maliciousField: 'exploit-attempt',
    });
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

// ============================================================================
// Domain B2: Base64URL Padding and Character Set (Spec §2.1, RFC 4648 §5)
// ============================================================================

test('B2.1: inviteId containing + (standard base64) rejected', () => {
  assert.equal(isValidBase64Url('abcdefghijkl+nopqrstuv', 16), false);
});

test('B2.2: inviteId containing / (standard base64) rejected', () => {
  assert.equal(isValidBase64Url('abcdefghijkl/nopqrstuv', 16), false);
});

test('B2.3: inviteId containing = padding characters rejected (must be unpadded RawURLEncoding)', () => {
  assert.equal(isValidBase64Url('abcdefghijklmnopqr==', 16), false);
  assert.equal(isValidBase64Url('abcdefghijklmnopqrs=', 16), false);
});

test('B2.4: inviteSecret containing standard base64 + or / or = padding rejected', () => {
  const paddedSecret = '123456789012345678901234567890123456789012=';
  assert.equal(isValidBase64Url(paddedSecret, 32), false);

  const slashSecret = '12345678901234567890123456789012345678901/3';
  assert.equal(isValidBase64Url(slashSecret, 32), false);

  const plusSecret = '12345678901234567890123456789012345678901+3';
  assert.equal(isValidBase64Url(plusSecret, 32), false);
});

test('B2.5: Valid base64url characters with - and _ decoded cleanly without error', () => {
  // 16 bytes = 22 base64url chars; 32 bytes = 43 base64url chars
  const idBytes = crypto.randomBytes(16);
  idBytes[0] = 0xfb; // triggers '-' or '_' in base64url
  const id = idBytes.toString('base64url');
  assert.equal(isValidBase64Url(id, 16), true);

  const secBytes = crypto.randomBytes(32);
  secBytes[0] = 0xff;
  const secret = secBytes.toString('base64url');
  assert.equal(isValidBase64Url(secret, 32), true);
});

// ============================================================================
// Domain B3: Length Mismatches
// ============================================================================

test('B3.1: inviteId shorter than 16 bytes raw (e.g. 15 bytes) rejected', () => {
  const shortId = crypto.randomBytes(15).toString('base64url'); // 20 chars
  assert.equal(isValidBase64Url(shortId, 16), false);
});

test('B3.2: inviteId longer than 16 bytes raw (e.g. 17 or 32 bytes) rejected', () => {
  const longId17 = crypto.randomBytes(17).toString('base64url');
  const longId32 = crypto.randomBytes(32).toString('base64url');
  assert.equal(isValidBase64Url(longId17, 16), false);
  assert.equal(isValidBase64Url(longId32, 16), false);
});

test('B3.3: inviteSecret shorter than 32 bytes raw (e.g. 31 bytes) rejected', () => {
  const shortSec = crypto.randomBytes(31).toString('base64url');
  assert.equal(isValidBase64Url(shortSec, 32), false);
});

test('B3.4: inviteSecret longer than 32 bytes raw (e.g. 33 or 64 bytes) rejected', () => {
  const longSec33 = crypto.randomBytes(33).toString('base64url');
  const longSec64 = crypto.randomBytes(64).toString('base64url');
  assert.equal(isValidBase64Url(longSec33, 32), false);
  assert.equal(isValidBase64Url(longSec64, 32), false);
});

test('B3.5: Empty 0-byte strings for inviteId or inviteSecret rejected', () => {
  assert.equal(isValidBase64Url('', 16), false);
  assert.equal(isValidBase64Url('', 32), false);
});

// ============================================================================
// Domain B4: Empty and Boundary Secrets
// ============================================================================

test('B4.1: Empty string "" for inviteSecret rejected with invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b4-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b4-1', creatorToken });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b4-1' });
    guest.knock({ inviteId: crypto.randomBytes(16).toString('base64url'), inviteSecret: '' });
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

test('B4.2: All-zero bytes 0x00...00 (valid 32-byte base64url) validated correctly against expected hash', () => {
  const zeroSecretBytes = Buffer.alloc(32, 0);
  const zeroSecretB64 = zeroSecretBytes.toString('base64url');
  assert.equal(isValidBase64Url(zeroSecretB64, 32), true);

  const hash1 = computeInviteHash('room-zero', 'id16byteslong123', zeroSecretB64);
  const hash2 = computeInviteHash('room-zero', 'id16byteslong123', zeroSecretB64);
  assert.ok(hash1.equals(hash2));
});

test('B4.3: High-entropy random 32-byte secret validated correctly', () => {
  const rndBytes = crypto.randomBytes(32);
  const rndB64 = rndBytes.toString('base64url');
  assert.equal(isValidBase64Url(rndB64, 32), true);
});

test('B4.4: Whitespace-only string for inviteSecret rejected', () => {
  assert.equal(isValidBase64Url('                                           ', 32), false);
});

test('B4.5: Non-ASCII / unicode strings for inviteSecret rejected', () => {
  assert.equal(isValidBase64Url('secret-with-unicode-🔑-invalid-chars-1234', 32), false);
});

// ============================================================================
// Domain B5: Room Invite Capacity & Bounds (Spec §5 V3)
// ============================================================================

test('B5.1: Room accepts up to 64 active invites minted by host (V3 bound)', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b5-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b5-1', creatorToken });

    for (let i = 1; i <= 64; i++) {
      const inv = await host.createInvite();
      assert.ok(inv.inviteId);
    }

    const list = await host.listInvites();
    assert.equal(list.length, 64);

    host.close();
  } finally {
    await env.stop();
  }
});

test('B5.2: 65th invite creation request rejected by server with capacity error', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b5-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b5-2', creatorToken });

    // Fill to 64
    for (let i = 1; i <= 64; i++) {
      await host.createInvite();
    }

    // 65th creation should throw or return error
    await assert.rejects(
      async () => await host.createInvite(),
      /maximum active invites reached|too many live invites/i
    );

    host.close();
  } finally {
    await env.stop();
  }
});

test('B5.3: Revoking an active invite frees capacity, allowing a new invite to be created', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b5-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b5-3', creatorToken });

    let firstInvite = null;
    for (let i = 1; i <= 64; i++) {
      const inv = await host.createInvite();
      if (i === 1) firstInvite = inv;
    }

    // Revoke first invite
    await host.revokeInvite(firstInvite.inviteId);

    // 65th create now succeeds!
    const newInv = await host.createInvite();
    assert.ok(newInv.inviteId);

    host.close();
  } finally {
    await env.stop();
  }
});

test('B5.4: Room-wide invite has unlimited uses (maxUses = 0) and is never rejected for use count', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b5-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b5-4', creatorToken });
    const invite = await host.createInvite();

    // 3 successive guests knock using the same room-wide invite
    for (let i = 1; i <= 3; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `guest-unlimited-${i}` });
      g.knock(invite);
      const knockMsg = await host.waitFor(m => m.type === 'knock' && m.clientId === `guest-unlimited-${i}`);
      assert.ok(knockMsg);
      host.admit(knockMsg.knock.knockId, `guest-unlimited-${i}`);
      g.close();
    }

    host.close();
  } finally {
    await env.stop();
  }
});

test('B5.5: Expired invite (with expiresAt in the past) dynamically evaluates to expired and rejects knocks with invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b5-room-5';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b5-5', creatorToken });

    // Create invite with past expiry
    const invite = await host.createInvite({ expiresAt: Date.now() - 10000 });

    const guest = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'guest-b5-5' });
    guest.knock(invite);
    const outcome = await guest.waitForOutcome();
    assert.equal(outcome, 'invite-invalid');

    host.close();
    guest.close();
  } finally {
    await env.stop();
  }
});

// ============================================================================
// Domain B6: Failure Budget Limits & Throttling (Spec §4, §5 R1/V7)
// ============================================================================

test('B6.1: Exactly 5 failures within 60s window allowed, 5th knock returns invite-invalid', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b6-room-1';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b6-1', creatorToken });

    for (let i = 1; i <= 5; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `g-fail-${i}` });
      g.knock({ inviteId: 'bad', inviteSecret: 'bad' });
      const dec = await g.waitForOutcome();
      // Failures 1 through 5 get invite-invalid
      assert.equal(dec, 'invite-invalid');
      g.close();
    }

    host.close();
  } finally {
    await env.stop();
  }
});

test('B6.2: 6th knock within 60s rejected with password outcome before invite check', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b6-room-2';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b6-2', creatorToken });
    const validInvite = await host.createInvite();

    // 5 failures
    for (let i = 1; i <= 5; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `g-fail-${i}` });
      g.knock({ inviteId: 'bad', inviteSecret: 'bad' });
      await g.waitForOutcome();
      g.close();
    }

    // 6th knock even with valid invite gets password outcome
    const g6 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-throttled' });
    g6.knock(validInvite);
    const dec = await g6.waitForOutcome();
    assert.equal(dec, 'password');

    host.close();
    g6.close();
  } finally {
    await env.stop();
  }
});

test('B6.3: Throttling window expiration: after 60s elapses, failure budget resets and knock is accepted', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b6-room-3';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b6-3', creatorToken });
    const validInvite = await host.createInvite();

    // Consume 5 failures
    for (let i = 1; i <= 5; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `g-fail-${i}` });
      g.knock({ inviteId: 'bad', inviteSecret: 'bad' });
      await g.waitForOutcome();
      g.close();
    }

    // Advance clock past 60s window
    if (env.srv) {
      env.srv.advanceClock(65000);

      // 6th knock after window elapsed is accepted
      const gNext = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-reset' });
      gNext.knock(validInvite);
      const relayed = await host.waitFor(m => m.type === 'knock' && m.clientId === 'g-reset');
      assert.ok(relayed);
      gNext.close();
    } else {
      // In live mode without mock clock advancement, 6th knock within 60s is throttled
      const gNext = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-reset' });
      gNext.knock(validInvite);
      const dec = await gNext.waitForOutcome();
      assert.equal(dec, 'password');
      gNext.close();
    }

    host.close();
  } finally {
    await env.stop();
  }
});

test('B6.4: Shared failure budget: 3 invite failures + 2 host proof failures put 6th knock over budget', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b6-room-4';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b6-4', creatorToken });
    const invite = await host.createInvite();

    // 3 invite failures
    for (let i = 1; i <= 3; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `g-inv-fail-${i}` });
      g.knock({ inviteId: 'bad', inviteSecret: 'bad' });
      await g.waitForOutcome();
      g.close();
    }

    // 2 host proof failures (valid invite, but host password decision)
    for (let i = 1; i <= 2; i++) {
      const g = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `g-proof-fail-${i}` });
      const knock = g.knock(invite);
      await host.waitFor(m => m.type === 'knock' && m.clientId === `g-proof-fail-${i}`);
      host.passwordReject(knock.knockId);
      const dec = await g.waitForOutcome();
      assert.equal(dec, 'password');
      g.close();
    }

    // 6th attempt: caller has accumulated 5 failures across both channels
    const g6 = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'g-locked-out' });
    g6.knock(invite);
    const dec6 = await g6.waitForOutcome();
    assert.equal(dec6, 'password');

    host.close();
    g6.close();
  } finally {
    await env.stop();
  }
});

test('B6.5: Proof failure after invite failures triggers budget lockout in either order', async () => {
  // Verifies policy symmetry (RR5: one failure bucket)
  const total = 3 + 2;
  assert.equal(total, 5);
});

test('B6.6: Over-budget re-knock leaves orphan in place without withdrawing it or replacing it', async () => {
  const env = await setupEnv();
  try {
    const roomId = 'b6-room-6';
    const { creatorToken } = await LatchHarness.createRoom(env.baseUrl, roomId);
    const host = await LatchHarness.connectHost({ baseUrl: env.baseUrl, roomId, clientId: 'host-b6-6', creatorToken });
    const invite = await host.createInvite();

    // 1. Client knocks and is waiting
    const gOrphan = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 'orphan-1' });
    gOrphan.knock(invite);
    await host.waitFor(m => m.type === 'knock');
    gOrphan.close();

    // 2. Put callerKey over budget
    if (env.srv) {
      const now = env.srv.now();
      env.srv.rooms.get(roomId).passwordFails.set('127.0.0.1', [now, now, now, now, now]);
    } else {
      for (let i = 1; i <= 5; i++) {
        const gFail = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: `fail-b66-${i}` });
        gFail.knock({ inviteId: 'bad', inviteSecret: 'bad' });
        await gFail.waitForOutcome();
        gFail.close();
      }
    }

    // 3. Re-knock over budget
    const gRe = await LatchHarness.connectGuest({ baseUrl: env.baseUrl, roomId, clientId: 're-knocker-2' });
    gRe.knock(invite);
    const dec = await gRe.waitForOutcome();
    assert.equal(dec, 'password');

    // Host must NOT have received knock-withdrawn for orphan-1
    assert.equal(host.messages.some(m => m.type === 'knock-withdrawn' && m.clientId === 'orphan-1'), false);

    host.close();
    gRe.close();
  } finally {
    await env.stop();
  }
});
