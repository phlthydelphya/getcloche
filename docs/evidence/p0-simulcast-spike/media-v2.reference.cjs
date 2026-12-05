// Specification reference only. No production imports; no MLS admission or worker authority.
const assert = require('node:assert/strict');
const { createHash, createHmac, hkdfSync, webcrypto } = require('node:crypto');
const MAX_FRAME = 2 ** 20;
const FRAME_SUITE = 1; // AES-GCM-128, header offset 1; the only accepted value.
const FOOTER = Buffer.from('00184c434832', 'hex');
const LABEL = Buffer.from('latch-media-frame-v2\0');
const sha256 = value => createHash('sha256').update(value).digest();

function uint(value, width) {
  if (width === 8) {
    assert.ok(typeof value === 'bigint' && value >= 0n && value < (1n << 64n), 'invalid uint64');
    const out = Buffer.alloc(8); out.writeBigUInt64BE(value); return out;
  }
  assert.ok(Number.isSafeInteger(value) && value >= 0 && value < 2 ** (8 * width), 'invalid uint');
  const out = Buffer.alloc(width); out.writeUIntBE(value, 0, width); return out;
}

// suite is the MLS cipher suite id READ FROM THE GROUP (Latch pins 0x004F), never a constant here.
function exporterContext({ groupId, epoch, leaf, contextHash, suite }) {
  assert.ok(Number.isInteger(suite) && suite > 0 && suite <= 0xffff, 'invalid mls suite');
  assert.ok(Buffer.isBuffer(groupId) && groupId.length > 0 && groupId.length <= 65535, 'invalid group id');
  assert.equal(contextHash.length, 32, 'invalid context hash');
  return Buffer.concat([Buffer.from('LMC2'), uint(suite, 2), uint(epoch, 8), uint(leaf, 4),
    uint(groupId.length, 2), groupId, contextHash]);
}

function expand(secret, info, length) {
  let previous = Buffer.alloc(0); let output = Buffer.alloc(0);
  for (let i = 1; output.length < length; i++) {
    assert.ok(i <= 255);
    previous = createHmac('sha256', secret).update(Buffer.concat([previous, info, Buffer.from([i])])).digest();
    output = Buffer.concat([output, previous]);
  }
  return output.subarray(0, length);
}

function expandLabel(secret, label, context, length) {
  const labelBytes = Buffer.from('MLS 1.0 ' + label);
  // RFC 9420 variable-length vectors; these fixed labels and contexts fit one byte.
  assert.ok(labelBytes.length < 64 && context.length < 64);
  return expand(secret, Buffer.concat([uint(length, 2), uint(labelBytes.length, 1), labelBytes,
    uint(context.length, 1), context]), length);
}

function senderRoot(exporterSecret, context) {
  assert.equal(exporterSecret.length, 32);
  return expandLabel(expandLabel(exporterSecret, 'latch-media-sender-v2', Buffer.alloc(0), 32),
    'exported', sha256(context), 32);
}

function workerKey(root, serial, frameSuite) {
  assert.equal(root.length, 32);
  assert.ok(Number.isInteger(frameSuite) && frameSuite > 0 && frameSuite <= 0xff, 'invalid frame suite');
  return Buffer.from(hkdfSync('sha256', root, Buffer.alloc(32),
    Buffer.concat([Buffer.from('LMW2'), uint(serial, 4), uint(frameSuite, 1)]), 16));
}

function validCodec(codec, prefix) {
  return (codec === 1 && prefix === 1) || (codec === 2 && (prefix === 3 || prefix === 10));
}

function header({ codec, prefix, epoch, leaf, serial, counter }) {
  assert.ok(validCodec(codec, prefix), 'unsupported codec/prefix');
  return Buffer.concat([Buffer.from([2, 1, codec, prefix]), uint(epoch, 8),
    uint(leaf, 4), uint(serial, 4), uint(counter, 4)]);
}

function aad(clear, h) {
  return Buffer.concat([LABEL, Buffer.from([clear.length]), clear, h, FOOTER]);
}

async function seal(root, meta, plain) {
  assert.ok(plain.length >= meta.prefix && plain.length <= MAX_FRAME, 'invalid frame size');
  const h = header(meta); const clear = plain.subarray(0, meta.prefix);
  const key = await webcrypto.subtle.importKey('raw', workerKey(root, meta.serial, FRAME_SUITE), 'AES-GCM', false, ['encrypt']);
  const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: h.subarray(12),
    additionalData: aad(clear, h), tagLength: 128 }, key, plain.subarray(meta.prefix));
  return Buffer.concat([clear, Buffer.from(encrypted), h, FOOTER]);
}

function parse(wire, expectedCodec, expectedPrefix) {
  assert.ok(wire.length >= 47 && wire.length <= MAX_FRAME + 46, 'invalid wire size');
  assert.ok(wire.subarray(-6).equals(FOOTER), 'invalid footer');
  const h = wire.subarray(-30, -6);
  assert.equal(h[0], 2, 'invalid version'); assert.equal(h[1], 1, 'invalid suite');
  const codec = h[2]; const prefix = h[3];
  assert.ok(validCodec(codec, prefix) && codec === expectedCodec && prefix === expectedPrefix,
    'unsupported codec/prefix');
  const payloadEnd = wire.length - 30;
  assert.ok(payloadEnd >= prefix + 16, 'truncated payload/tag');
  const clear = wire.subarray(0, prefix);
  return { suite: h[1], epoch: h.readBigUInt64BE(4), leaf: h.readUInt32BE(12), serial: h.readUInt32BE(16),
    counter: h.readUInt32BE(20), nonce: h.subarray(12),
    aad: aad(clear, h), clear, sealed: wire.subarray(prefix, payloadEnd) };
}

async function open(wire, { codec, prefix, epoch, leaf, root }) {
  const p = parse(wire, codec, prefix);
  assert.equal(p.epoch, epoch, 'unknown epoch'); assert.equal(p.leaf, leaf, 'unknown leaf');
  const key = await webcrypto.subtle.importKey('raw', workerKey(root, p.serial, p.suite), 'AES-GCM', false, ['decrypt']);
  const plain = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: p.nonce,
    additionalData: p.aad, tagLength: 128 }, key, p.sealed);
  return Buffer.concat([p.clear, Buffer.from(plain)]);
}

class Usage {
  constructor() { this.attempts = 0; this.blocks = 0; }
  reserve(payloadLength, aadLength) {
    assert.ok(Number.isSafeInteger(payloadLength) && payloadLength >= 0 && payloadLength <= MAX_FRAME);
    assert.ok(Number.isSafeInteger(aadLength) && aadLength >= 0 && aadLength <= MAX_FRAME);
    const blocks = Math.ceil(payloadLength / 16) + Math.ceil(aadLength / 16) + 1;
    assert.ok(this.attempts < 2 ** 20 && this.blocks + blocks <= 2 ** 28, 'key usage exhausted');
    this.attempts++; this.blocks += blocks; // No refund operation exists.
  }
}

module.exports = { uint, sha256, exporterContext, senderRoot, workerKey, header, seal, parse, open,
  Usage, MAX_FRAME, FOOTER, FRAME_SUITE };
