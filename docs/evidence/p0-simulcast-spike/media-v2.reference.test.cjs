// Design conformance checks only. The production collision regression remains separate and RED.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hkdfSync } = require('node:crypto');
const vectors = require('./media-v2-vectors.json');
const real = require('./media-v2-real-group.json');
const ref = require('./media-v2.reference.cjs');
const bytes = hex => Buffer.from(hex, 'hex');
const epoch = BigInt(vectors.epoch_decimal);
const domain = {
  groupId: bytes(vectors.group_id_hex), epoch, leaf: vectors.leaf,
  contextHash: bytes(vectors.context_hash_hex), suite: parseInt(vectors.mls_suite_hex, 16),
};
const FS = ref.FRAME_SUITE;
const secret = bytes(vectors.exporter_secret_hex);
const root = bytes(vectors.sender_root_hex);
const meta = f => ({ codec: f.codec, prefix: f.prefix_length, epoch, leaf: vectors.leaf,
  serial: f.worker_serial, counter: f.frame_counter });

test('HKDF agrees with RFC 5869 A.1 before application vectors', () => {
  const actual = Buffer.from(hkdfSync('sha256', Buffer.alloc(22, 11),
    Buffer.from(Array.from({ length: 13 }, (_, i) => i)),
    Buffer.from(Array.from({ length: 10 }, (_, i) => 240 + i)), 42));
  assert.equal(actual.toString('hex'),
    '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
});

test('canonical exporter bytes and root agree with the independent Python oracle', () => {
  assert.equal(ref.sha256(bytes(vectors.group_context_tls_hex)).toString('hex'), vectors.context_hash_hex);
  const context = ref.exporterContext(domain);
  assert.equal(context.length, 52 + domain.groupId.length);
  assert.equal(context.toString('hex'), vectors.exporter_context_hex);
  assert.equal(ref.senderRoot(secret, context).toString('hex'), vectors.sender_root_hex);
});

for (const f of vectors.frames) {
  test(`${f.name}: exact worker key, nonce, AAD, wire bytes and authenticated round trip`, async () => {
    assert.equal(ref.workerKey(root, f.worker_serial, FS).toString('hex'), f.key_hex);
    assert.equal(ref.header(meta(f)).toString('hex'), f.header_hex);
    const wire = await ref.seal(root, meta(f), bytes(f.plain_hex));
    assert.equal(wire.toString('hex'), f.wire_hex);
    assert.equal(wire.length, bytes(f.plain_hex).length + 46);
    const parsed = ref.parse(wire, f.codec, f.prefix_length);
    assert.equal(parsed.epoch, epoch);
    assert.equal(parsed.nonce.toString('hex'), f.nonce_hex);
    assert.equal(parsed.aad.toString('hex'), f.aad_hex);
    assert.deepEqual(await ref.open(wire, { ...meta(f), root }), bytes(f.plain_hex));
  });
}

test('each exporter context component separates roots and each serial separates worker keys', () => {
  const contexts = [domain, { ...domain, leaf: domain.leaf + 1 }, { ...domain, suite: 1 },
    { ...domain, epoch: epoch + 16n }, { ...domain, groupId: Buffer.from('another-group') },
    { ...domain, contextHash: Buffer.alloc(32, 23) }];
  const roots = contexts.map(d => ref.senderRoot(secret, ref.exporterContext(d)));
  assert.equal(new Set(roots.map(r => r.toString('hex'))).size, 6);
  const keys = roots.flatMap(r => [0, 1, 0xffffffff].map(s => ref.workerKey(r, s, FS).toString('hex')));
  assert.equal(new Set(keys).size, 18);
});

test('three senders and three workers encrypt concurrent layers without duplicate pairs', async () => {
  const seen = new Set();
  const jobs = [];
  for (let leaf = 0; leaf < 3; leaf++) for (let serial = 0; serial < 3; serial++) {
    const senderRoot = ref.senderRoot(secret, ref.exporterContext({ ...domain, leaf }));
    const key = ref.workerKey(senderRoot, serial, FS).toString('hex');
    for (let counter = 0; counter < 12; counter++) {
      // All identities/inputs are deterministic; no nonce RNG is used.
      const m = { epoch, leaf, serial, counter, codec: 2, prefix: counter % 2 ? 3 : 10 };
      jobs.push(ref.seal(senderRoot, m, Buffer.alloc(32, counter)).then(wire => {
        const nonce = ref.parse(wire, m.codec, m.prefix).nonce.toString('hex');
        const pair = key + ':' + nonce;
        assert.equal(seen.has(pair), false, 'repeated encryption key/nonce'); seen.add(pair);
      }));
    }
  }
  await Promise.all(jobs);
  assert.equal(seen.size, 108);
});

test('every one-byte mutation of a keyframe wire is rejected', async () => {
  const f = vectors.frames[0]; const wire = bytes(f.wire_hex);
  for (let i = 0; i < wire.length; i++) {
    const tampered = Buffer.from(wire); tampered[i] ^= 1;
    await assert.rejects(ref.open(tampered, { ...meta(f), root }), `byte ${i} accepted`);
  }
});

test('unknown epoch or leaf and codec mismatch are rejected before deriving a key', async () => {
  const f = vectors.frames[0]; const wire = bytes(f.wire_hex);
  await assert.rejects(ref.open(wire, { ...meta(f), epoch: epoch + 16n, root: null }), /unknown epoch/);
  await assert.rejects(ref.open(wire, { ...meta(f), leaf: vectors.leaf + 1, root: null }), /unknown leaf/);
  assert.throws(() => ref.parse(wire, 1, 1), /unsupported codec/);
  assert.throws(() => ref.parse(wire, 2, 3), /unsupported codec/);
});

test('strict parser rejects truncation, appended bytes, bad lengths, versions and suites', () => {
  const f = vectors.frames[0]; const wire = bytes(f.wire_hex);
  for (let size = 0; size < wire.length; size++) {
    assert.throws(() => ref.parse(wire.subarray(0, size), 2, 10));
  }
  assert.throws(() => ref.parse(Buffer.concat([wire, Buffer.from([0])]), 2, 10));
  for (const [offset, value] of [[wire.length - 6, 1], [wire.length - 30, 1],
    [wire.length - 29, 2], [wire.length - 28, 3], [wire.length - 27, 9]]) {
    const bad = Buffer.from(wire); bad[offset] = value;
    assert.throws(() => ref.parse(bad, 2, 10));
  }
});

test('maximum frame and empty payload round trip; oversized frames fail closed', async () => {
  const f = vectors.frames[2]; const m = meta(f);
  for (const size of [m.prefix, ref.MAX_FRAME]) {
    const plain = Buffer.alloc(size, 17);
    // Distinct counter for each separate synthetic encryption under this key.
    const wire = await ref.seal(root, { ...m, counter: size }, plain);
    assert.deepEqual(await ref.open(wire, { ...m, root }), plain);
  }
  await assert.rejects(ref.seal(root, m, Buffer.alloc(ref.MAX_FRAME + 1)), /invalid frame size/);
  assert.throws(() => ref.parse(Buffer.alloc(ref.MAX_FRAME + 47), 1, 1), /invalid wire size/);
});

test('serialization rejects unsafe/wrapped integers and ambiguous context lengths', () => {
  for (const n of [-1, 2 ** 32, 1.1, NaN]) assert.throws(() => ref.uint(n, 4));
  for (const n of [-1n, 1n << 64n, Number(epoch)]) assert.throws(() => ref.uint(n, 8));
  for (const groupId of [Buffer.alloc(0), Buffer.alloc(65536)]) {
    assert.throws(() => ref.exporterContext({ ...domain, groupId }));
  }
  assert.throws(() => ref.exporterContext({ ...domain, contextHash: Buffer.alloc(31) }));
  assert.equal(ref.uint(0xffffffff, 4).toString('hex'), 'ffffffff');
});

test('attempt and GHASH budgets include aborted reservations and never overrun', () => {
  const count = new ref.Usage(); count.attempts = 2 ** 20 - 1;
  count.reserve(17, 17); // ceil(17/16) twice plus length block = 5.
  assert.equal(count.blocks, 5);
  assert.throws(() => count.reserve(0, 0), /key usage exhausted/);
  assert.equal(count.attempts, 2 ** 20);
  const blocks = new ref.Usage(); blocks.blocks = 2 ** 28 - 5;
  blocks.reserve(17, 17);
  assert.equal(blocks.blocks, 2 ** 28);
  assert.throws(() => blocks.reserve(0, 0), /key usage exhausted/);
  assert.equal(blocks.attempts, 1);
});

test('suite 0x004F is in C: the vectors carry it and a hard-coded 0x0001 gives a different root', () => {
  assert.equal(vectors.mls_suite_hex, '004f');
  assert.equal(ref.exporterContext(domain).subarray(4, 6).toString('hex'), '004f');
  assert.throws(() => ref.exporterContext({ ...domain, suite: undefined }), /invalid mls suite/);
  assert.notEqual(ref.senderRoot(secret, ref.exporterContext({ ...domain, suite: 1 })).toString('hex'),
    vectors.sender_root_hex);
});

test('F2 test 9: frame_suite is bound into worker_info; suite 1 and a test-only 2 derive different keys', () => {
  const k1 = ref.workerKey(root, 3, 1); const k2 = ref.workerKey(root, 3, 2);
  assert.notEqual(k1.toString('hex'), k2.toString('hex'));
  assert.equal(k2.toString('hex'), vectors.suite2_worker_key_hex);
  // worker_info is exactly LMW2 || u32(serial) || u8(frame_suite): 9 bytes.
  const info = Buffer.concat([Buffer.from('LMW2'), ref.uint(3, 4), ref.uint(1, 1)]);
  assert.equal(info.length, 9);
  assert.equal(Buffer.from(hkdfSync('sha256', root, Buffer.alloc(32), info, 16)).toString('hex'), vectors.frames[0].key_hex);
  assert.throws(() => ref.workerKey(root, 3, 0));
  assert.throws(() => ref.workerKey(root, 3, 256));
  assert.throws(() => ref.workerKey(root, 3));
});

test('F2 test 10 (R1, header-check drop): an altered header suite byte is dropped by the header check before any key is derived', async () => {
  const f = vectors.frames[0]; const wire = bytes(f.wire_hex);
  for (const value of [0, 2, 0xff]) {
    const bad = Buffer.from(wire); bad[wire.length - 29] = value;
    assert.throws(() => ref.parse(bad, f.codec, f.prefix_length), /invalid suite/);
    await assert.rejects(ref.open(bad, { ...meta(f), root }), /invalid suite/);
  }
});

test('real OpenMLS group vector (mls-wasm test-utils): C, root usage, K, header, AAD and wire', async () => {
  const gc = bytes(real.group_context_tls_hex);
  assert.equal(gc.readUInt16BE(2), 0x004f, 'GroupContext carries the pinned suite');
  assert.equal(real.mls_suite_hex, '004f');
  assert.equal(ref.sha256(gc).toString('hex'), real.context_hash_hex);
  const rEpoch = BigInt(real.epoch_decimal);
  assert.equal(gc.readBigUInt64BE(4 + 1 + bytes(real.group_id_hex).length), rEpoch);
  const context = ref.exporterContext({ groupId: bytes(real.group_id_hex), epoch: rEpoch, leaf: real.leaf,
    contextHash: ref.sha256(gc), suite: gc.readUInt16BE(2) });
  assert.equal(context.toString('hex'), real.exporter_context_hex, 'C re-derived from the group suite');
  const rRoot = bytes(real.sender_root_hex);
  assert.equal(rRoot.length, 32);
  assert.equal(real.frames.length, 4);
  for (const f of real.frames) {
    const m = { codec: f.codec, prefix: f.prefix_length, epoch: rEpoch, leaf: real.leaf,
      serial: f.worker_serial, counter: f.frame_counter };
    assert.equal(ref.workerKey(rRoot, f.worker_serial, FS).toString('hex'), f.key_hex);
    assert.equal(ref.header(m).toString('hex'), f.header_hex);
    const wire = await ref.seal(rRoot, m, bytes(f.plain_hex));
    assert.equal(wire.toString('hex'), f.wire_hex);
    assert.equal(ref.parse(wire, f.codec, f.prefix_length).aad.toString('hex'), f.aad_hex);
    assert.deepEqual(await ref.open(wire, { ...m, root: rRoot }), bytes(f.plain_hex));
  }
});
