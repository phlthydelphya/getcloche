'use strict';

const crypto = require('node:crypto');

const b64 = n => crypto.randomBytes(n).toString('base64');

function defaultKnockPayload(overrides = {}) {
  return {
    knockId: b64(16),
    kpHash: b64(32),
    proof: b64(32),
    nameCt: b64(24),
    ...overrides,
  };
}

class LatchHostClient {
  constructor(ws, roomId, clientId, sessionToken) {
    this.ws = ws;
    this.roomId = roomId;
    this.clientId = clientId;
    this.sessionToken = sessionToken;
    this.messages = [];
    this.listeners = [];
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;

    // Rule A and Rule B admission synchronization state
    this.inWindow = 0;
    this.opState = 'idle'; // 'idle' | 'queued' | 'sent' | 'unknown'
    this.opQueue = [];
    this.waitingList = new Set(); // active knockIds seen

    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        this.messages.push(msg);

        if (msg.type === 'knock' && msg.knock?.knockId) {
          this.waitingList.add(msg.knock.knockId);
        } else if (msg.type === 'knock-withdrawn' && msg.knock?.knockId) {
          this.waitingList.delete(msg.knock.knockId);
        }

        for (const l of this.listeners) l(msg);
      } catch {}
    };

    ws.onclose = ev => {
      this.closed = true;
      this.closeCode = ev.code;
      this.closeReason = ev.reason;
      if (this.opState === 'sent') {
        this.opState = 'unknown'; // Socket dropped with in-flight op
      }
      for (const l of this.listeners) l({ type: '__close', code: ev.code, reason: ev.reason });
    };
  }

  on(fn) {
    this.listeners.push(fn);
  }

  off(fn) {
    this.listeners = this.listeners.filter(l => l !== fn);
  }

  waitFor(predicate, timeoutMs = 3000, startIdx = 0) {
    return new Promise((resolve, reject) => {
      // Check existing messages first from startIdx
      for (let i = startIdx; i < this.messages.length; i++) {
        const msg = this.messages[i];
        if (predicate(msg)) return resolve(msg);
      }
      if (this.closed && predicate({ type: '__close', code: this.closeCode, reason: this.closeReason })) {
        return resolve({ type: '__close', code: this.closeCode, reason: this.closeReason });
      }

      const timer = setTimeout(() => {
        this.off(handler);
        reject(new Error(`Timeout (${timeoutMs}ms) waiting for message`));
      }, timeoutMs);

      const handler = msg => {
        if (predicate(msg)) {
          clearTimeout(timer);
          this.off(handler);
          resolve(msg);
        }
      };

      this.on(handler);
    });
  }

  send(msg) {
    if (this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  async createInvite(params = {}) {
    const startIdx = this.messages.length;
    this.send({ type: 'invite-create', ...params });
    const msg = await this.waitFor(m => m.type === 'invite-created' || m.type === 'error', 3000, startIdx);
    if (msg.type === 'error') throw new Error(msg.error);
    return msg.invite;
  }

  async revokeInvite(inviteId) {
    const startIdx = this.messages.length;
    this.send({ type: 'invite-revoke', inviteId });
    const msg = await this.waitFor(m => (m.type === 'invite-revoked' && m.inviteId === inviteId) || m.type === 'error', 3000, startIdx);
    if (msg.type === 'error') throw new Error(msg.error);
    return msg;
  }

  async revokeAllInvites() {
    const startIdx = this.messages.length;
    this.send({ type: 'invite-revoke', all: true });
    const msg = await this.waitFor(m => (m.type === 'invite-revoked' && (m.inviteId === '*' || m.inviteId === '' || !m.inviteId)) || m.type === 'error', 3000, startIdx);
    if (msg.type === 'error') throw new Error(msg.error);
    return msg;
  }

  async listInvites() {
    const startIdx = this.messages.length;
    this.send({ type: 'invite-list' });
    const msg = await this.waitFor(m => m.type === 'invite-list-resp' || m.type === 'error', 3000, startIdx);
    if (msg.type === 'error') throw new Error(msg.error);
    return msg.invites;
  }

  async rotateInvite() {
    // Discrete non-atomic Rotate: revoke all, then create fresh invite
    await this.revokeAllInvites();
    return await this.createInvite();
  }

  async uploadKeyPackage(baseUrl, keyPackage = b64(256), headers = {}) {
    const res = await fetch(`${baseUrl}/api/rooms/${this.roomId}/keypackages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ clientId: this.clientId, keyPackage }),
    });
    return res.status;
  }

  // Rule A & Rule B Synchronized Rotate
  async synchronizedRotate() {
    if (this.inWindow > 0) {
      // Rule A: inWindow > 0 -> queue operation locally
      this.opState = 'queued';
      await new Promise(resolve => this.opQueue.push(resolve));
    }

    this.opState = 'sent';
    try {
      const res = await this.rotateInvite();
      this.opState = 'idle';
      return res;
    } catch (err) {
      this.opState = 'idle';
      throw err;
    }
  }

  // Rule B Gated Admission
  async synchronizedLetIn(knockId, guestClientId) {
    // Rule B: If an op is queued or sent, wait until op completes (opState becomes idle)
    while (this.opState === 'queued' || this.opState === 'sent') {
      await new Promise(r => setTimeout(r, 10));
    }

    // Re-verify knock is still listed in waiting
    if (!this.waitingList.has(knockId)) {
      // Withdrawn! Exit without commit
      return { admitted: false, reason: 'knock-withdrawn-before-admit' };
    }

    // Enter commit-to-Welcome window
    this.inWindow++;
    try {
      this.send({
        type: 'outcome',
        outcome: { knockId, decision: 'admit' },
      });
      this.send({
        type: 'mls-commit',
        data: b64(64),
      });
      this.send({
        type: 'mls-welcome',
        to: guestClientId,
        data: b64(128),
        admit: { knockId, admitAuth: b64(32) },
      });
      return { admitted: true };
    } finally {
      this.inWindow--;
      if (this.inWindow === 0 && this.opQueue.length > 0) {
        const nextOp = this.opQueue.shift();
        nextOp();
      }
    }
  }

  admit(knockId, guestClientId) {
    this.send({
      type: 'outcome',
      outcome: { knockId, decision: 'admit' },
    });
    this.send({
      type: 'mls-commit',
      data: b64(64),
    });
    this.send({
      type: 'mls-welcome',
      to: guestClientId,
      data: b64(128),
      admit: { knockId, admitAuth: b64(32) },
    });
  }

  decline(knockId) {
    this.send({
      type: 'outcome',
      outcome: { knockId, decision: 'decline' },
    });
  }

  passwordReject(knockId) {
    this.send({
      type: 'outcome',
      outcome: { knockId, decision: 'password' },
    });
  }

  close() {
    this.ws.close();
  }
}

class LatchGuestClient {
  constructor(ws, roomId, clientId, token) {
    this.ws = ws;
    this.roomId = roomId;
    this.clientId = clientId;
    this.token = token;
    this.messages = [];
    this.listeners = [];
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;

    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        this.messages.push(msg);
        for (const l of this.listeners) l(msg);
      } catch {}
    };

    ws.onclose = ev => {
      this.closed = true;
      this.closeCode = ev.code;
      this.closeReason = ev.reason;
      for (const l of this.listeners) l({ type: '__close', code: ev.code, reason: ev.reason });
    };
  }

  on(fn) {
    this.listeners.push(fn);
  }

  off(fn) {
    this.listeners = this.listeners.filter(l => l !== fn);
  }

  waitFor(predicate, timeoutMs = 3000, startIdx = 0) {
    return new Promise((resolve, reject) => {
      for (let i = startIdx; i < this.messages.length; i++) {
        const msg = this.messages[i];
        if (predicate(msg)) return resolve(msg);
      }
      if (this.closed && predicate({ type: '__close', code: this.closeCode, reason: this.closeReason })) {
        return resolve({ type: '__close', code: this.closeCode, reason: this.closeReason });
      }

      const timer = setTimeout(() => {
        this.off(handler);
        reject(new Error(`Timeout (${timeoutMs}ms) waiting for guest message`));
      }, timeoutMs);

      const handler = msg => {
        if (predicate(msg)) {
          clearTimeout(timer);
          this.off(handler);
          resolve(msg);
        }
      };

      this.on(handler);
    });
  }

  send(msg) {
    if (this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  async uploadKeyPackage(baseUrl, keyPackage = b64(256), headers = {}) {
    const res = await fetch(`${baseUrl}/api/rooms/${this.roomId}/keypackages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ clientId: this.clientId, keyPackage }),
    });
    return res.status;
  }

  knock(inviteCredentials = null, overrides = {}) {
    const payload = defaultKnockPayload(overrides);
    if (inviteCredentials !== null) {
      payload.invite = inviteCredentials;
    }
    this.send({ type: 'knock', knock: payload });
    return payload;
  }

  sendRaw(rawPayload) {
    this.send(rawPayload);
  }

  async waitForOutcome(timeoutMs = 3000) {
    const msg = await this.waitFor(m => m.type === 'outcome' || m.type === '__close', timeoutMs);
    if (msg.type === 'outcome') return msg.outcome.decision;
    return `closed:${msg.code}:${msg.reason}`;
  }

  close() {
    this.ws.close();
  }
}

const TEST_RUN_NONCE = 'r' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);

function resolveRoomId(roomId) {
  if (process.env.LATCH_TEST_RUN_ID) {
    return `${process.env.LATCH_TEST_RUN_ID}-${roomId}`;
  }
  if (process.env.LATCH_TEST_URL) {
    return `${TEST_RUN_NONCE}-${roomId}`;
  }
  return roomId;
}

class LatchHarness {
  static async createRoom(baseUrl, roomId) {
    const finalRoomId = resolveRoomId(roomId);
    const res = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: finalRoomId }),
    });
    if (res.status !== 201) {
      throw new Error(`Failed to create room: HTTP ${res.status}`);
    }
    return await res.json();
  }

  static async connectHost({ baseUrl, roomId, clientId, creatorToken, sessionToken, headers = {} }) {
    const finalRoomId = resolveRoomId(roomId);
    const wsBase = baseUrl.replace(/^http/, 'ws');
    // The credentials travel in the first message, never in the URL (SEC-TOK-1).
    const auth = { type: 'auth', room: finalRoomId, clientId };
    if (creatorToken) auth.creatorToken = creatorToken;
    if (sessionToken) auth.sessionToken = sessionToken;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws`);
      const timer = setTimeout(() => reject(new Error('Host connect timeout')), 3000);

      ws.onopen = () => ws.send(JSON.stringify(auth));
      ws.onerror = err => reject(err);
      ws.onmessage = async ev => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'joined') {
            clearTimeout(timer);
            const client = new LatchHostClient(ws, finalRoomId, clientId, msg.sessionToken || sessionToken);
            client.token = msg.token;
            try {
              await client.uploadKeyPackage(baseUrl);
            } catch {}
            client.send({ type: 'ready' });
            resolve(client);
          }
        } catch (e) {
          reject(e);
        }
      };
    });
  }

  static async connectGuest({ baseUrl, roomId, clientId, headers = {} }) {
    const finalRoomId = resolveRoomId(roomId);
    const wsBase = baseUrl.replace(/^http/, 'ws');
    // The room and client IDs travel in the first message, never in the URL (SEC-TOK-1).
    const auth = { type: 'auth', room: finalRoomId, clientId };

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws`);
      const timer = setTimeout(() => reject(new Error('Guest connect timeout')), 3000);

      ws.onopen = () => ws.send(JSON.stringify(auth));
      ws.onerror = err => reject(err);
      ws.onmessage = ev => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'joined') {
            clearTimeout(timer);
            const client = new LatchGuestClient(ws, finalRoomId, clientId, msg.token);
            resolve(client);
          }
        } catch (e) {
          reject(e);
        }
      };
    });
  }
}

module.exports = {
  LatchHostClient,
  LatchGuestClient,
  LatchHarness,
  defaultKnockPayload,
};
