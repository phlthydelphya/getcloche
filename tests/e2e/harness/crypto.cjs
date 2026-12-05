'use strict';

const crypto = require('node:crypto');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHECK_ALPHABET = `${ALPHABET}*~$=U`;
const SECRET_BYTES = 16;
const VALUE_SYMBOLS = 26;
const CHECK_MODULUS = 37n;
const LIMIT = 1n << 128n;

function toBigInt(secret) {
  let value = 0n;
  for (const byte of secret) value = (value << 8n) | BigInt(byte);
  return value;
}

function generateRoomSecret() {
  return crypto.randomBytes(SECRET_BYTES);
}

function encodeRoomSecret(secret) {
  if (secret.length !== SECRET_BYTES) {
    throw new RangeError(`a room secret is ${SECRET_BYTES} bytes`);
  }
  const value = toBigInt(secret);
  let symbols = '';
  let rest = value;
  for (let i = 0; i < VALUE_SYMBOLS; i++) {
    symbols = ALPHABET[Number(rest & 31n)] + symbols;
    rest >>= 5n;
  }
  return symbols + CHECK_ALPHABET[Number(value % CHECK_MODULUS)];
}

function formatRoomSecret(secret) {
  return (encodeRoomSecret(secret).match(/.{1,4}/g) ?? []).join('-');
}

function normalizeRoomSecret(input) {
  return String(input)
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

function decodeRoomSecret(input) {
  const text = normalizeRoomSecret(input);
  if (text.length !== VALUE_SYMBOLS + 1) {
    throw new Error(`a room secret is ${VALUE_SYMBOLS + 1} symbols`);
  }
  const body = text.slice(0, VALUE_SYMBOLS);
  const check = text[VALUE_SYMBOLS];
  let value = 0n;
  for (const symbol of body) {
    const digit = ALPHABET.indexOf(symbol);
    if (digit < 0) throw new Error(`"${symbol}" is not a secret symbol`);
    value = value * 32n + BigInt(digit);
  }
  if (CHECK_ALPHABET.indexOf(check) < 0) {
    throw new Error(`"${check}" is not a check symbol`);
  }
  if (value >= LIMIT) {
    throw new Error('that secret is larger than 128 bits');
  }
  if (CHECK_ALPHABET[Number(value % CHECK_MODULUS)] !== check) {
    throw new Error('that secret has a typo in it');
  }
  const out = Buffer.alloc(SECRET_BYTES);
  let rest = value;
  for (let i = SECRET_BYTES - 1; i >= 0; i--) {
    out[i] = Number(rest & 255n);
    rest >>= 8n;
  }
  return out;
}

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromBase64Url(str) {
  if (typeof str !== 'string') throw new TypeError('Expected string');
  if (str.includes('=') || str.includes('+') || str.includes('/')) {
    throw new Error('Invalid base64url: contains padding or standard base64 characters');
  }
  const buf = Buffer.from(str, 'base64url');
  if (buf.toString('base64url') !== str) {
    throw new Error('Invalid base64url: non-canonical representation');
  }
  return buf;
}

function isValidBase64Url(str, expectedByteLen = null) {
  if (typeof str !== 'string') return false;
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return false;
  try {
    const buf = Buffer.from(str, 'base64url');
    if (buf.toString('base64url') !== str) return false;
    if (expectedByteLen !== null && buf.length !== expectedByteLen) return false;
    return true;
  } catch {
    return false;
  }
}

function lp(buf, lenBytes = 4) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const prefix = Buffer.alloc(lenBytes);
  if (lenBytes === 4) {
    prefix.writeUInt32BE(b.length, 0);
  } else if (lenBytes === 2) {
    prefix.writeUInt16BE(b.length, 0);
  } else {
    throw new Error(`Unsupported lenBytes: ${lenBytes}`);
  }
  return Buffer.concat([prefix, b]);
}

const INVITE_DOMAIN_PREFIX = Buffer.from('latch/invite/v1', 'utf8');
const DUMMY_SECRET = Buffer.alloc(32, 0x5a);

function computeInviteHash(roomId, inviteId, inviteSecret, lenBytes = 4) {
  const rBuf = Buffer.from(roomId, 'utf8');
  const iBuf = typeof inviteId === 'string' ? Buffer.from(inviteId, 'utf8') : Buffer.from(inviteId);
  const sBuf = typeof inviteSecret === 'string' ? Buffer.from(inviteSecret, 'utf8') : Buffer.from(inviteSecret);

  const hash = crypto.createHash('sha256');
  hash.update(INVITE_DOMAIN_PREFIX);
  hash.update(lp(rBuf, lenBytes));
  hash.update(lp(iBuf, lenBytes));
  hash.update(lp(sBuf, lenBytes));
  return hash.digest();
}

function computeDummyHash(roomId, inviteId, lenBytes = 4) {
  return computeInviteHash(roomId, inviteId, DUMMY_SECRET, lenBytes);
}

function constantTimeCompare(a, b) {
  const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateInviteCredentials() {
  const inviteIdBytes = crypto.randomBytes(16);
  const inviteSecretBytes = crypto.randomBytes(32);
  return {
    inviteId: toBase64Url(inviteIdBytes),
    inviteSecret: toBase64Url(inviteSecretBytes),
    inviteIdBytes,
    inviteSecretBytes,
  };
}

function formatInviteUrl(baseUrl, roomId, inviteId, inviteSecret, secretText) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanRoom = encodeURIComponent(roomId);
  return `${cleanBase}/${cleanRoom}#v1.${inviteId}.${inviteSecret}.${secretText}`;
}

function parseInviteUrl(urlOrFragment) {
  let fragment = urlOrFragment;
  let roomId = null;

  if (urlOrFragment.includes('#')) {
    const [pathPart, hashPart] = urlOrFragment.split('#', 2);
    fragment = hashPart;
    const match = pathPart.match(/\/([A-Za-z0-9_-]+)(?:\/|\?|$)/);
    if (match) {
      roomId = match[1];
    }
  }

  if (!fragment) {
    return { valid: false, error: 'missing-fragment', roomId };
  }

  // Strict check for legacy bare-S: must reject without fallback
  if (!fragment.startsWith('v1.')) {
    return { valid: false, error: 'unsupported-version-or-bare-secret', roomId };
  }

  const parts = fragment.split('.');
  if (parts.length !== 4) {
    return { valid: false, error: `invalid-field-count-${parts.length}`, roomId };
  }

  const [version, inviteId, inviteSecret, secretText] = parts;
  if (version !== 'v1') {
    return { valid: false, error: `invalid-version-${version}`, roomId };
  }

  if (!isValidBase64Url(inviteId, 16)) {
    return { valid: false, error: 'invalid-invite-id-shape', roomId };
  }

  if (!isValidBase64Url(inviteSecret, 32)) {
    return { valid: false, error: 'invalid-invite-secret-shape', roomId };
  }

  let sBytes = null;
  try {
    sBytes = decodeRoomSecret(secretText);
  } catch (err) {
    return { valid: false, error: `invalid-room-secret:${err.message}`, roomId };
  }

  return {
    valid: true,
    version,
    roomId,
    inviteId,
    inviteSecret,
    secretText,
    sBytes,
  };
}

module.exports = {
  SECRET_BYTES,
  generateRoomSecret,
  encodeRoomSecret,
  formatRoomSecret,
  normalizeRoomSecret,
  decodeRoomSecret,
  toBase64Url,
  fromBase64Url,
  isValidBase64Url,
  lp,
  computeInviteHash,
  computeDummyHash,
  constantTimeCompare,
  generateInviteCredentials,
  formatInviteUrl,
  parseInviteUrl,
};
