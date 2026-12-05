// P-0 stop-the-line reproducer (IR-L3). Was RED (90 !== 180) while nonce separation
// between workers was a random 64-bit prefix; GREEN under worker v2, where the nonce is
// leaf || serial || counter and each worker owns a serial granted at bootstrap.
// Run separately: node --test client/crypto-worker.p0.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

test('P-0 concurrent workers must not reuse an epoch-key nonce when prefixes collide', { timeout: 20000 }, async () => {
  // Fault injection models a possible 64-bit prefix collision: every random value is
  // identical. v2 draws none, so this must not matter. The two workers are even handed
  // the same key bytes, so only the nonce separates them.
  const crypto = { subtle: webcrypto.subtle, getRandomValues: bytes => bytes.fill(23) };
  const sharedKey = new Uint8Array(16).fill(1).buffer;
  const workers = await Promise.all(Array.from({ length: 2 }, async (_, serial) => {
    const ctx = vm.createContext({ crypto, TextEncoder, Uint8Array, ArrayBuffer,
      DataView, TransformStream, postMessage() {} });
    vm.runInContext(readFileSync(__dirname + '/crypto-worker.js', 'utf8'), ctx);
    const port = { postMessage() {}, onmessage: null };
    await ctx.onmessage({ data: { operation: 'bootstrap', port, serial } });
    await port.onmessage({ data: { operation: 'install', requestId: 'r', generation: 0n, serial, removal: false,
      sendKey: sharedKey, descriptor: { epoch: 1n, contextHash: new Uint8Array(32).fill(7), selfLeaf: 0,
        roster: [0], roots: [] } } });
    return ctx;
  }));
  const outputs = await Promise.all(workers.map(async w => {
    const frames = Array.from({ length: 90 }, (_, i) => ({
      data: Uint8Array.from({ length: 32 }, (_, j) => j + i).buffer,
      type: i % 2 ? 'delta' : 'key', timestamp: Math.floor(i / 3),
      getMetadata: () => ({ synchronizationSource: 100 + i % 3 }),
    }));
    let encrypted = 0;
    await Promise.all(frames.map(f => w.encodeFunction(f, { enqueue() { encrypted++; } }, 'video')));
    assert.equal(encrypted, 90, 'every frame must actually be encrypted');
    return frames.map(f => {
      assert.equal(f.data.byteLength, 78, 'ciphertext must include tag, 24-byte header and 6-byte footer');
      return Buffer.from(f.data).subarray(-18, -6).toString('hex'); // nonce = header bytes 12..24
    });
  }));
  for (const nonces of outputs) assert.equal(new Set(nonces).size, 90,
    'three concurrent streams within one worker must use distinct nonces');
  assert.equal(new Set(outputs.flat()).size, 180,
    'two workers sharing an epoch key must not reuse a nonce');
});
