'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const {
  computeInviteHash,
  computeDummyHash,
  constantTimeCompare,
  isValidBase64Url,
  toBase64Url,
} = require('./crypto.cjs');

// RFC 6455 minimal WebSocket implementation for zero-dependency test oracle
class SimpleWebSocket {
  constructor(socket, isServer = true) {
    this.socket = socket;
    this.isServer = isServer;
    this.readyState = 1; // OPEN
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.buffer = Buffer.alloc(0);

    socket.on('data', chunk => this._handleData(chunk));
    socket.on('close', () => {
      this.readyState = 3; // CLOSED
      if (this.onclose) this.onclose({ code: 1000, reason: '' });
    });
    socket.on('error', err => {
      if (this.onerror) this.onerror(err);
    });
  }

  send(data) {
    if (this.readyState !== 1 || this.socket.destroyed) return;
    const payload = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    const len = payload.length;

    let header;
    if (len < 126) {
      header = Buffer.from([0x81, len]);
    } else if (len <= 65535) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }

    if (!this.isServer) {
      // Client-to-server frames must be masked
      const mask = crypto.randomBytes(4);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
      header[1] |= 0x80;
      this.socket.write(Buffer.concat([header, mask, masked]));
    } else {
      this.socket.write(Buffer.concat([header, payload]));
    }
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2; // CLOSING
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);

    let header = Buffer.from([0x88, payload.length]);
    if (!this.isServer) {
      const mask = crypto.randomBytes(4);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      header[1] |= 0x80;
      this.socket.write(Buffer.concat([header, mask, masked]));
    } else {
      this.socket.write(Buffer.concat([header, payload]));
    }

    this.socket.end();
    this.readyState = 3; // CLOSED
  }

  _handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let headerLen = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        headerLen = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      const totalLen = headerLen + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      let mask = null;
      if (isMasked) {
        mask = this.buffer.slice(headerLen, headerLen + 4);
      }

      const payload = this.buffer.slice(headerLen + maskLen, totalLen);
      this.buffer = this.buffer.slice(totalLen);

      if (isMasked && mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }

      if (opcode === 0x01) {
        // Text frame
        if (this.onmessage) this.onmessage({ data: payload.toString('utf8') });
      } else if (opcode === 0x08) {
        // Close frame
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.slice(2).toString('utf8') : '';
        this.readyState = 3;
        if (this.onclose) this.onclose({ code, reason });
        this.socket.end();
      } else if (opcode === 0x09) {
        // Ping -> send Pong
        const pong = Buffer.from([0x8a, 0x00]);
        this.socket.write(pong);
      }
    }
  }
}

class OracleServer {
  constructor(options = {}) {
    this.port = options.port || 0;
    this.host = options.host || '127.0.0.1';
    this.rooms = new Map(); // roomId -> RoomState
    this.server = null;
    this.nowFn = () => Date.now();
    this.timeOffsetMs = 0;
    this.maxInvitesPerRoom = 64;
    this.passwordRetryMax = 5;
    this.passwordRetryWindowMs = 60000; // 60s
  }

  now() {
    return this.nowFn() + this.timeOffsetMs;
  }

  advanceClock(ms) {
    this.timeOffsetMs += ms;
  }

  async start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handleHttp(req, res));
      this.server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        this.port = addr.port;
        this.url = `http://${this.host}:${this.port}`;
        this.wsUrl = `ws://${this.host}:${this.port}`;
        resolve(this);
      });
      this.server.on('error', reject);
    });
  }

  async stop() {
    return new Promise(resolve => {
      if (!this.server) return resolve();
      // Close all sockets
      for (const room of this.rooms.values()) {
        for (const member of room.members.values()) {
          if (member.ws) member.ws.close(1001, 'server shutdown');
        }
      }
      this.server.close(() => resolve());
    });
  }

  _getOrCreateRoom(roomId) {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        roomId,
        creatorToken: toBase64Url(crypto.randomBytes(16)),
        hostSessionToken: toBase64Url(crypto.randomBytes(16)),
        hostClientId: null,
        hostMember: null,
        invites: new Map(), // inviteId -> InviteState
        waiting: new Map(), // clientId -> WaitingEntry
        members: new Map(), // clientId -> MemberState
        keyPackages: new Map(), // clientId -> keyPackageBase64
        passwordFails: new Map(), // callerKey -> [timestamps]
        simulateHostBufferFull: false,
      };
      this.rooms.set(roomId, room);
    }
    return room;
  }

  _handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rooms') {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (!parsed.roomId || !/^[A-Za-z0-9_-]{1,64}$/.test(parsed.roomId)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('invalid request');
            return;
          }
          if (this.rooms.has(parsed.roomId)) {
            res.writeHead(409, { 'Content-Type': 'text/plain' });
            res.end('room exists');
            return;
          }
          const room = this._getOrCreateRoom(parsed.roomId);
          res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            roomId: room.roomId,
            tier: 'consumer',
            creatorToken: room.creatorToken,
          }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('invalid request');
        }
      });
      return;
    }

    // KeyPackages: POST /api/rooms/:roomId/keypackages
    const kpMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/keypackages(?:\/([^/]+))?$/);
    if (kpMatch) {
      const roomId = kpMatch[1];
      const targetClientId = kpMatch[2];
      const room = this.rooms.get(roomId);

      if (!room) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('no such room');
        return;
      }

      if (req.method === 'POST' && !targetClientId) {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
          try {
            const { clientId, keyPackage } = JSON.parse(body);
            room.keyPackages.set(clientId, keyPackage);
            res.writeHead(204);
            res.end();
          } catch {
            res.writeHead(400);
            res.end('bad keypackage payload');
          }
        });
        return;
      }

      if (req.method === 'GET' && targetClientId) {
        const kp = room.keyPackages.get(targetClientId);
        if (!kp) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('no keypackage');
          return;
        }
        room.keyPackages.delete(targetClientId); // Single-use consumption
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clientId: targetClientId, keyPackage: kp }));
        return;
      }
    }

    res.writeHead(404);
    res.end('not found');
  }

  _handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );

    const ws = new SimpleWebSocket(socket, true);
    const callerKey = req.headers['x-forwarded-for'] || socket.remoteAddress || '127.0.0.1';

    // The connection is authenticated by its first message, never by the
    // query string (SEC-TOK-1, as meet-signal ws_auth.go): {type:"auth",
    // room, clientId, creatorToken?, sessionToken?}, at most one token, both
    // IDs well formed, within 5 s. Anything else closes with a fixed reason.
    const authTimer = setTimeout(() => ws.close(1008, 'auth-timeout'), 5000);
    ws.onmessage = ev => {
      clearTimeout(authTimer);
      let auth;
      try { auth = JSON.parse(ev.data); } catch { auth = null; }
      const idOk = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
      const tokenOk = v => v === undefined || v === null || typeof v === 'string';
      if (!auth || typeof auth !== 'object' || Array.isArray(auth) || auth.type !== 'auth' || !idOk(auth.room) || !idOk(auth.clientId)
        || !tokenOk(auth.creatorToken) || !tokenOk(auth.sessionToken) || (auth.creatorToken && auth.sessionToken)) {
        ws.close(1008, 'bad-auth');
        return;
      }
      ws.onmessage = null;
      this._register(ws, callerKey, auth.room, auth.clientId, auth.creatorToken || null, auth.sessionToken || null);
    };
  }

  _register(ws, callerKey, roomId, clientId, creatorToken, sessionToken) {
    const room = this.rooms.get(roomId);
    if (!room) {
      ws.close(1008, 'no-host');
      return;
    }

    const member = {
      id: clientId,
      callerKey,
      ws,
      token: crypto.randomUUID(),
      isHost: false,
      ready: false,
    };

    // Host registration or reclaim
    if (creatorToken && creatorToken === room.creatorToken) {
      room.hostClientId = clientId;
      room.hostMember = member;
      member.isHost = true;
      room.creatorToken = null; // Single use creator token
    } else if (sessionToken && sessionToken === room.hostSessionToken) {
      room.hostClientId = clientId;
      room.hostMember = member;
      member.isHost = true;
    } else if (room.hostClientId === null && room.creatorToken === null) {
      // Room has no host
      member.isHost = false;
    }

    room.members.set(clientId, member);

    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        this._handleWsMessage(room, member, msg);
      } catch (err) {
        ws.send({ type: 'error', error: 'invalid json message' });
      }
    };

    ws.onclose = () => {
      room.members.delete(clientId);
      if (room.hostMember === member) {
        room.hostMember = null;
      }
    };

    // Send initial joined message
    ws.send({
      type: 'joined',
      admin: room.hostClientId,
      clientId,
      members: [...room.members.keys()],
      token: member.token,
      sessionToken: member.isHost ? room.hostSessionToken : undefined,
    });
  }

  _handleWsMessage(room, member, msg) {
    switch (msg.type) {
      case 'ready':
        member.ready = true;
        break;

      case 'invite-create':
        this._handleInviteCreate(room, member, msg);
        break;

      case 'invite-revoke':
        this._handleInviteRevoke(room, member, msg);
        break;

      case 'invite-list':
        this._handleInviteList(room, member, msg);
        break;

      case 'knock':
        this._handleKnock(room, member, msg);
        break;

      case 'outcome':
        this._handleOutcome(room, member, msg);
        break;

      case 'mls-commit':
      case 'mls-welcome':
        // Relay MLS messages to targets
        if (msg.to && room.members.has(msg.to)) {
          room.members.get(msg.to).ws.send({ ...msg, from: member.id });
        }
        break;

      case 'auth':
        // A second auth message ends the connection (SEC-TOK-1, as meet-signal readPump).
        member.ws.close(1008, 'bad-auth');
        break;

      default:
        member.ws.send({ type: 'error', error: `unknown message type: ${msg.type}` });
    }
  }

  _handleInviteCreate(room, member, msg) {
    if (!member.isHost || room.hostMember !== member) {
      member.ws.send({ type: 'error', error: 'only the host may manage invites' });
      return;
    }

    // Check bound (V3: at most 64 live invites)
    let liveCount = 0;
    for (const inv of room.invites.values()) {
      if (!inv.revoked) liveCount++;
    }
    if (liveCount >= this.maxInvitesPerRoom) {
      member.ws.send({ type: 'error', error: 'maximum active invites reached (64)' });
      return;
    }

    const inviteId = toBase64Url(crypto.randomBytes(16));
    const inviteSecret = toBase64Url(crypto.randomBytes(32));
    const secretHash = computeInviteHash(room.roomId, inviteId, inviteSecret);

    const inviteRecord = {
      id: inviteId,
      secretHash,
      createdAt: this.now(),
      expiresAt: msg.expiresAt || 0,
      uses: 0,
      maxUses: msg.maxUses || 0, // 0 = unlimited (room-wide)
      revoked: false,
    };

    room.invites.set(inviteId, inviteRecord);

    // Return secret to host exactly once
    member.ws.send({
      type: 'invite-created',
      invite: {
        inviteId,
        inviteSecret,
      },
    });
  }

  _handleInviteRevoke(room, member, msg) {
    if (!member.isHost || room.hostMember !== member) {
      member.ws.send({ type: 'error', error: 'only the host may manage invites' });
      return;
    }

    const revokeAll = msg.all === true || msg.inviteId === '*';
    const targetInviteId = msg.inviteId;

    if (!revokeAll && !targetInviteId) {
      member.ws.send({ type: 'error', error: 'missing inviteId or all flag' });
      return;
    }

    // Mark invites revoked
    if (revokeAll) {
      for (const inv of room.invites.values()) inv.revoked = true;
    } else {
      const inv = room.invites.get(targetInviteId);
      if (inv) inv.revoked = true;
    }

    // Invariant 8: Server enqueues all knock-withdrawn messages before invite-revoked ack
    const affectedKnocks = [];
    for (const [clientId, entry] of room.waiting.entries()) {
      if (revokeAll || entry.inviteId === targetInviteId) {
        affectedKnocks.push(entry);
        room.waiting.delete(clientId);
      }
    }

    // Check simulated send buffer full failure mode (RR3 / Invariant 8 fail-closed)
    if (room.simulateHostBufferFull && affectedKnocks.length > 0) {
      // Stop host connection immediately, send NO ack
      member.ws.close(1008, 'send buffer full during knock withdrawal');
      return;
    }

    // 1. Withdraw affected knocks: close guest with invite-invalid, send knock-withdrawn to host
    for (const entry of affectedKnocks) {
      const guest = room.members.get(entry.clientId);
      if (guest && guest.ws) {
        guest.ws.send({
          type: 'outcome',
          outcome: { decision: 'invite-invalid' },
        });
        guest.ws.close(1000, 'invite-invalid');
      }
      member.ws.send({
        type: 'knock-withdrawn',
        clientId: entry.clientId,
        knock: { knockId: entry.knockId },
      });
    }

    // 2. Only after all withdrawals enqueued, send revocation acknowledgement to host
    member.ws.send({
      type: 'invite-revoked',
      inviteId: revokeAll ? '*' : targetInviteId,
    });
  }

  _handleInviteList(room, member, msg) {
    if (!member.isHost || room.hostMember !== member) {
      member.ws.send({ type: 'error', error: 'only the host may manage invites' });
      return;
    }

    const list = [];
    const now = this.now();
    for (const inv of room.invites.values()) {
      let status = 'active';
      if (inv.revoked) status = 'revoked';
      else if (inv.expiresAt > 0 && now >= inv.expiresAt) status = 'expired';
      else if (inv.maxUses > 0 && inv.uses >= inv.maxUses) status = 'spent';

      // STRICT PRIVACY: NEVER return secret or secretHash
      list.push({
        inviteId: inv.id,
        createdAt: inv.createdAt,
        expiresAt: inv.expiresAt,
        uses: inv.uses,
        maxUses: inv.maxUses,
        status,
      });
    }

    member.ws.send({
      type: 'invite-list-resp',
      invites: list,
    });
  }

  _recordFailure(room, callerKey) {
    const list = room.passwordFails.get(callerKey) || [];
    list.push(this.now());
    room.passwordFails.set(callerKey, list);
  }

  _handleKnock(room, member, msg) {
    const knock = msg.knock;

    // Step 1: Payload structure validation on basic fields
    if (!knock || typeof knock !== 'object') {
      member.ws.send({ type: 'error', error: 'malformed knock payload' });
      member.ws.close(1008, 'malformed knock payload');
      return;
    }

    // Step 2: Pre-invite room sanity checks
    if (!room.hostMember) {
      member.ws.send({ type: 'outcome', outcome: { decision: 'no-host' } });
      member.ws.close(1008, 'no-host');
      return;
    }

    // Step 3: V7 Failure Budget Check (R1)
    const fails = room.passwordFails.get(member.callerKey) || [];
    const now = this.now();
    const activeFails = fails.filter(ts => now - ts < this.passwordRetryWindowMs);
    room.passwordFails.set(member.callerKey, activeFails);

    if (activeFails.length >= this.passwordRetryMax) {
      // Over budget: reject immediately with password outcome without reading invite
      member.ws.send({ type: 'outcome', outcome: { decision: 'password' } });
      member.ws.close(1008, 'password');
      return;
    }

    // Step 4: Invite Verification Gate (R2, Invariant 5)
    const invite = knock.invite;
    let inviteValid = false;

    if (
      invite &&
      typeof invite === 'object' &&
      !Array.isArray(invite) &&
      Object.keys(invite).length === 2 &&
      typeof invite.inviteId === 'string' &&
      typeof invite.inviteSecret === 'string' &&
      isValidBase64Url(invite.inviteId, 16) &&
      isValidBase64Url(invite.inviteSecret, 32)
    ) {
      const invRecord = room.invites.get(invite.inviteId);
      if (!invRecord) {
        // Unknown inviteId: compute dummy hash to prevent timing oracle
        computeDummyHash(room.roomId, invite.inviteId);
      } else {
        const computedHash = computeInviteHash(room.roomId, invite.inviteId, invite.inviteSecret);
        const match = constantTimeCompare(computedHash, invRecord.secretHash);
        const isExpired = invRecord.expiresAt > 0 && now >= invRecord.expiresAt;
        const isSpent = invRecord.maxUses > 0 && invRecord.uses >= invRecord.maxUses;

        if (match && !invRecord.revoked && !isExpired && !isSpent) {
          inviteValid = true;
        }
      }
    }

    if (!inviteValid) {
      // Unified public failure code: invite-invalid
      this._recordFailure(room, member.callerKey);
      member.ws.send({ type: 'outcome', outcome: { decision: 'invite-invalid' } });
      member.ws.close(1000, 'invite-invalid');
      return;
    }

    // Step 5: Orphan replacement by callerKey (only replaces entries whose connection is gone)
    for (const [waitingClientId, entry] of room.waiting.entries()) {
      const isLiveMember = room.members.has(waitingClientId) && room.members.get(waitingClientId).ws.readyState === 1;
      if (entry.callerKey === member.callerKey && !isLiveMember) {
        room.waiting.delete(waitingClientId);
        if (room.hostMember && room.hostMember.ws) {
          room.hostMember.ws.send({
            type: 'knock-withdrawn',
            clientId: waitingClientId,
            knock: { knockId: entry.knockId },
          });
        }
      }
    }

    // Step 6: P-S join rate spend (allowed here)

    // Step 7: Waiting caps, enqueue and relay
    const waitingEntry = {
      clientId: member.id,
      knockId: knock.knockId,
      kpHash: knock.kpHash,
      proof: knock.proof,
      nameCt: knock.nameCt,
      inviteId: knock.invite.inviteId,
      callerKey: member.callerKey,
      createdAt: now,
    };
    room.waiting.set(member.id, waitingEntry);

    // Relay knock to host
    if (room.hostMember && room.hostMember.ws) {
      room.hostMember.ws.send({
        type: 'knock',
        clientId: member.id,
        knock: msg.knock,
      });
    }
  }

  _handleOutcome(room, member, msg) {
    if (!member.isHost || room.hostMember !== member) {
      member.ws.send({ type: 'error', error: 'only the host may decide' });
      return;
    }

    const outcome = msg.outcome;
    if (!outcome || !outcome.knockId) return;

    let targetClientId = null;
    let targetEntry = null;
    for (const [cId, entry] of room.waiting.entries()) {
      if (entry.knockId === outcome.knockId) {
        targetClientId = cId;
        targetEntry = entry;
        break;
      }
    }

    if (!targetClientId) return; // Already withdrawn or gone

    const guest = room.members.get(targetClientId);
    if (outcome.decision === 'password') {
      this._recordFailure(room, targetEntry.callerKey);
      room.waiting.delete(targetClientId);
      if (guest && guest.ws) {
        guest.ws.send({ type: 'outcome', outcome: { decision: 'password' } });
        guest.ws.close(1008, 'password');
      }
    } else if (outcome.decision === 'decline') {
      room.waiting.delete(targetClientId);
      if (guest && guest.ws) {
        guest.ws.send({ type: 'outcome', outcome: { decision: 'decline' } });
        guest.ws.close(1000, 'declined');
      }
    } else if (outcome.decision === 'admit') {
      room.waiting.delete(targetClientId);
      // Wait for Welcome relay
    }
  }
}

module.exports = {
  OracleServer,
  SimpleWebSocket,
};
