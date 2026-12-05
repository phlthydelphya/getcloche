// Worker v2 (P-0a M3): frame layout H/F, nonce leaf||serial||counter, bootstrap-once
// port protocol, per-key budgets, receive caches, wipe-all-on-removal, no plaintext.
// Spec: docs/superpowers/specs/2026-09-24-p0-media-v2-contract.md and
// 2026-09-24-p0-sender-nonce-design.md (acceptance gates, "Acceptance gates and mutations").
// Every wire check opens or seals with the independent reference in
// docs/evidence/p0-simulcast-spike/media-v2.reference.cjs, so the AAD, header and
// KDF are cross-checked against code this worker does not share.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const ref = require('../docs/evidence/p0-simulcast-spike/media-v2.reference.cjs');

const WORKER_SOURCE = readFileSync(__dirname + '/crypto-worker.js', 'utf8');
const USAGE_LIMIT = 'media key usage limit reached; rejoin required';

// ---- harness ----
// `hooks` replaces a subtle method for one worker; getRandomValues throws because v2
// uses no randomness anywhere (probabilistic separation is rejected, IR-L3).
function worker(hooks = {}, globals = {}) {
  const events = [];
  const calls = { deriveKey: 0, encrypt: 0, decrypt: 0, importKey: 0 };
  const subtle = {};
  for (const name of Object.keys(calls)) {
    subtle[name] = (...args) => {
      calls[name]++;
      return (hooks[name] || ((...a) => webcrypto.subtle[name](...a)))(...args);
    };
  }
  const ctx = vm.createContext({
    crypto: { subtle, getRandomValues() { throw new Error('v2 must not use randomness'); } },
    Uint8Array, ArrayBuffer, DataView, TransformStream, WritableStream,
    postMessage: e => events.push({ channel: 'global', ...e }), ...globals });
  vm.runInContext(WORKER_SOURCE, ctx);
  const port = { postMessage: e => events.push({ channel: 'port', ...e }), onmessage: null };
  return {
    ctx, events, port, calls,
    run: code => vm.runInContext(code, ctx),
    boot: (serial = 0, extra = {}) => ctx.onmessage({ data: { operation: 'bootstrap', port, serial, ...extra } }),
    send: data => port.onmessage({ data }),
    ops: name => events.filter(e => e.operation === name),
  };
}

const rootFor = (epoch, leaf) => createHash('sha256').update(`root:${epoch}:${leaf}`).digest();
const hashFor = n => Buffer.alloc(32, n);
let requestCounter = 0;
// An install message exactly as MediaAuthority will build it: the send key is
// K = HKDF(R_self, serial) from the reference, the roots are the other leaves'.
function installMsg({ epoch = 1n, hash = 1, selfLeaf = 0, roster = [0, 1], serial = 0, generation = 0,
  removal = false, sendKey, extra = {} } = {}) {
  return {
    operation: 'install', requestId: `r${requestCounter++}`, generation: BigInt(generation), serial, removal,
    sendKey: sendKey || ref.workerKey(rootFor(epoch, selfLeaf), serial, 1),
    descriptor: { epoch, contextHash: hashFor(hash), selfLeaf, roster,
      roots: roster.filter(l => l !== selfLeaf).map(leaf => ({ leaf, root: rootFor(epoch, leaf) })) },
    ...extra,
  };
}
async function ready(opts = {}) {
  const w = worker(opts.hooks, opts.globals);
  await w.boot(opts.serial ?? 0);
  await w.send(installMsg(opts));
  return w;
}
const rawFrame = (type, length, seed) => ({
  data: Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff).buffer, type,
  timestamp: 42, getMetadata: () => ({ synchronizationSource: 7 }) });
const vframe = (type = 'key', length = 32, seed = 0) => rawFrame(type, length, seed);
const aframe = (length = 24, seed = 0) => rawFrame(undefined, length, seed); // audio frames carry no type
const sink = () => { const out = []; return { out, controller: { enqueue: f => out.push(f) } }; };
async function encode(w, frame, kind = 'video') {
  const s = sink(); await w.ctx.encodeFunction(frame, s.controller, kind); return s.out;
}
async function decode(w, frame, kind = 'video') {
  const s = sink(); await w.ctx.decodeFunction(frame, s.controller, kind); return s.out;
}
const wireOf = f => Buffer.from(f.data);
const headerOf = wire => wire.subarray(wire.length - 30, wire.length - 6);
const nonceOf = wire => wire.subarray(wire.length - 18, wire.length - 6).toString('hex');
const fields = wire => { const h = headerOf(wire);
  return { epoch: h.readBigUInt64BE(4), leaf: h.readUInt32BE(12), serial: h.readUInt32BE(16), counter: h.readUInt32BE(20) }; };
const copy = (frame, bytes) => ({ ...frame, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });
const kindOf = type => (type === undefined ? 'audio' : 'video');
const metaFor = (type, extra) => ({ codec: type === undefined ? 1 : 2, prefix: type === 'key' ? 10 : type === 'delta' ? 3 : 1, ...extra });
async function stats(w) {
  await w.send({ operation: 'stats', requestId: `s${requestCounter++}` });
  return w.ops('stats').at(-1).stats;
}
function onlyCounter(s, name, count = 1) {
  for (const [k, v] of Object.entries(s)) assert.equal(v, k === name ? count : 0, `counter ${k}`);
}
// Make a peer pair: `a` sends as leaf `la`, `b` receives as leaf `lb`.
async function pair(opts = {}) {
  const roster = opts.roster || [0, 1];
  const a = await ready({ serial: 0, selfLeaf: 0, roster, ...opts, hooks: undefined });
  const b = await ready({ serial: 1, selfLeaf: 1, roster, ...opts });
  return { a, b };
}

// ---- gate 3: bootstrap-once, serial ownership ----
test('encode and decode drop everything before bootstrap and before an install; nothing is forwarded', { timeout: 20000 }, async () => {
  const w = worker();
  assert.equal((await encode(w, vframe())).length, 0);
  assert.equal((await decode(w, vframe())).length, 0);
  await w.boot(0);
  assert.equal((await encode(w, vframe())).length, 0, 'bound but no key: silent, not plaintext');
  assert.equal((await decode(w, vframe())).length, 0);
});

test('bootstrap takes a transferred port and a u32 serial; the first message is the only one', { timeout: 20000 }, async () => {
  const w = worker();
  await w.boot(7);
  assert.equal(w.run('workerSerial'), 7);
  assert.equal(typeof w.port.onmessage, 'function', 'commands arrive on the port');
  w.events.length = 0;
  await w.boot(8); // a second bootstrap is fatal even for a new serial
  assert.equal(w.run('workerSerial'), 7, 'serial unchanged');
  assert.equal(w.run('phase'), 'DEAD');
  assert.ok(w.ops('error').length >= 1);
});

test('a second bootstrap, even byte-identical, kills the worker and cannot reset serial or counter', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 3 });
  await encode(w, vframe()); await encode(w, vframe());
  assert.equal(w.run('nextFrameCounter'), 2);
  await w.boot(3);
  assert.equal(w.run('nextFrameCounter'), 2, 'counter not reset by a second bootstrap');
  assert.equal(w.run('workerSerial'), 3);
  assert.equal((await encode(w, vframe())).length, 0, 'a dead worker sends nothing');
  assert.equal(w.run('nextFrameCounter'), 2);
});

test('bootstrap with a bad port or a non-u32 serial fails the worker; the single chance is spent', { timeout: 20000 }, async () => {
  for (const serial of [-1, 2 ** 32, 1.5, '1', null, undefined, NaN, 2n]) {
    const w = worker();
    await w.ctx.onmessage({ data: { operation: 'bootstrap', port: w.port, serial } });
    assert.equal(w.run('phase'), 'DEAD', `serial ${String(serial)}`);
    await w.boot(0);
    assert.equal(w.run('phase'), 'DEAD', 'no re-bootstrap after a failed one');
    assert.equal(w.port.onmessage, null, 'no command channel was bound');
  }
  const w = worker();
  await w.ctx.onmessage({ data: { operation: 'bootstrap', port: null, serial: 0 } });
  assert.equal(w.run('phase'), 'DEAD');
  const full = worker(); await full.boot(2 ** 32 - 1);
  assert.equal(full.run('workerSerial'), 2 ** 32 - 1, '2^32-1 is the last valid serial');
  assert.equal(full.run('phase'), 'BOUND');
});

test('the bootstrap carries no key material', { timeout: 20000 }, async () => {
  const w = worker();
  await w.boot(0, { sendKey: new Uint8Array(16).buffer });
  assert.equal(w.run('phase'), 'DEAD', 'a bootstrap with key fields is refused');
});

test('global control messages other than the one bootstrap are refused with no state change', { timeout: 20000 }, async () => {
  const w = worker();
  for (const operation of ['setKey', 'setEnabled', 'wipeKeys', 'stats', 'install']) {
    await w.ctx.onmessage({ data: { operation, key: new Uint8Array(32).buffer, keyIndex: 0, enabled: true } });
  }
  assert.equal(w.run('phase'), 'UNBOUND');
  await w.boot(0);
  await w.ctx.onmessage({ data: { operation: 'setKey', key: new Uint8Array(32).buffer, keyIndex: 0 } });
  await w.ctx.onmessage({ data: { operation: 'wipeKeys' } });
  assert.equal(w.run('phase'), 'BOUND', 'global messages after bootstrap do nothing');
  assert.equal((await encode(w, vframe())).length, 0);
});

test('legacy setKey over the port cannot create sending authority', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  await w.send({ operation: 'setKey', key: new Uint8Array(32).buffer, keyIndex: 0 });
  assert.equal(w.ops('error').length, 1, 'refused loudly, not ignored');
  assert.equal(w.run('phase'), 'BOUND', 'and with no state change');
  await w.send({ operation: 'setEnabled', enabled: true });
  assert.equal((await encode(w, vframe())).length, 0);
  assert.equal(w.ops('keyReady').length, 0);
});

test('a caller-supplied serial in an install is refused; the nonce serial is the bootstrap serial', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  await w.send(installMsg({ serial: 9, sendKey: ref.workerKey(rootFor(1n, 0), 9, 1) }));
  assert.equal(w.ops('keyReady').length, 0);
  assert.equal((await encode(w, vframe())).length, 0, 'fail closed');
  const ok = await ready({ serial: 4 });
  const [f] = await encode(ok, vframe());
  assert.equal(fields(wireOf(f)).serial, 4);
  const noSerial = worker(); await noSerial.boot(0);
  const msg = installMsg(); delete msg.serial;
  await noSerial.send(msg);
  assert.equal((await encode(noSerial, vframe())).length, 0);
});

test('two worker creations get their own serials and counters; repeated key messages keep the counter', { timeout: 20000 }, async () => {
  const a = await ready({ serial: 0 }); const b = await ready({ serial: 1 });
  const fa = []; const fb = [];
  for (let i = 0; i < 3; i++) { fa.push(...await encode(a, vframe())); fb.push(...await encode(b, vframe())); }
  assert.deepEqual(fa.map(f => fields(wireOf(f)).counter), [0, 1, 2]);
  assert.deepEqual(fb.map(f => fields(wireOf(f)).counter), [0, 1, 2]);
  assert.equal(new Set([...fa, ...fb].map(f => nonceOf(wireOf(f)))).size, 6);
  for (let i = 0; i < 3; i++) await a.send(installMsg({ serial: 0, generation: i })); // duplicate key messages
  const [next] = await encode(a, vframe());
  assert.equal(fields(wireOf(next)).counter, 3, 'duplicate installs never reset the counter');
});

// ---- wire format: reference interop (gate 1, gate 8) ----
for (const [name, type, len] of [['VP8 key', 'key', 40], ['VP8 delta', 'delta', 33], ['Opus', undefined, 30]]) {
  test(`${name}: worker output opens with the independent reference and the clear prefix is preserved`, async () => {
    const { a } = await pair();
    const frame = type === undefined ? aframe(len, 3) : vframe(type, len, 3);
    const plain = Buffer.from(frame.data);
    const [out] = await encode(a, frame, kindOf(type));
    const wire = wireOf(out);
    const prefix = type === 'key' ? 10 : type === 'delta' ? 3 : 1;
    assert.equal(wire.length, plain.length + 16 + 30, 'wire = prefix + payload + tag + H(24) + F(6)');
    assert.deepEqual(wire.subarray(0, prefix), plain.subarray(0, prefix), 'clear prefix is untouched');
    assert.deepEqual(wire.subarray(-6), ref.FOOTER);
    assert.deepEqual([...headerOf(wire).subarray(0, 4)], [2, 1, type === undefined ? 1 : 2, prefix]);
    const opened = await ref.open(wire, { ...metaFor(type), epoch: 1n, leaf: 0, root: rootFor(1n, 0) });
    assert.deepEqual(Buffer.from(opened), plain, 'the reference decrypts what the worker sealed (key, nonce, AAD)');
  });
  test(`${name}: worker decodes what the reference sealed`, async () => {
    const { b } = await pair();
    const frame = type === undefined ? aframe(len, 5) : vframe(type, len, 5);
    const plain = Buffer.from(frame.data);
    const meta = { ...metaFor(type), epoch: 1n, leaf: 0, serial: 11, counter: 5 };
    const wire = await ref.seal(rootFor(1n, 0), meta, plain);
    const out = await decode(b, copy(frame, wire), kindOf(type));
    assert.equal(out.length, 1);
    assert.deepEqual(Buffer.from(out[0].data), plain);
  });
}

test('the nonce is leaf || serial || counter and equals bytes 12..24 of the header', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0x0a0b0c0d, selfLeaf: 0x01020304, roster: [0x01020304, 5] });
  const [f] = await encode(w, vframe());
  const wire = wireOf(f);
  assert.equal(nonceOf(wire), '01020304' + '0a0b0c0d' + '00000000');
  assert.equal(fields(wire).epoch, 1n);
});

test('a frame whose header names a different epoch than the keys is authenticated by epoch, never by epoch mod 16', { timeout: 20000 }, async () => {
  // Epochs 1 and 17 are the same selector modulo 16 and must be separate keys.
  const a = await ready({ serial: 0, epoch: 1n, hash: 1 });
  const b = await ready({ serial: 1, selfLeaf: 1, epoch: 1n, hash: 1 });
  await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 17n, hash: 17, generation: 1 }));
  const [f1] = await encode(a, vframe());
  assert.equal(fields(wireOf(f1)).epoch, 1n);
  assert.equal((await decode(b, f1)).length, 1, 'epoch 1 still receives');
  await a.send(installMsg({ serial: 0, epoch: 17n, hash: 17, generation: 1 }));
  const [f17] = await encode(a, vframe());
  assert.equal(fields(wireOf(f17)).epoch, 17n, 'full epoch on the wire');
  assert.equal((await decode(b, f17)).length, 1);
  // A frame labelled epoch 17 but sealed under epoch 1's root is rejected, and vice versa.
  const forged = wireOf(f17).subarray(); const plain = Buffer.from(vframe().data);
  const under1 = await ref.seal(rootFor(1n, 0), { codec: 2, prefix: 10, epoch: 17n, leaf: 0, serial: 0, counter: 99 }, plain);
  assert.equal((await decode(b, copy(f17, under1))).length, 0, 'epoch-17 header under the epoch-1 root fails');
  assert.ok(forged.length > 0);
  // Rollover across the 4-bit boundary, leaf reuse across epochs.
  for (const epoch of [15n, 16n, 17n, 31n, 32n]) {
    const x = await ready({ serial: 0, epoch, hash: Number(epoch) });
    const y = await ready({ serial: 1, selfLeaf: 1, epoch, hash: Number(epoch) });
    const [fr] = await encode(x, vframe());
    assert.equal(fields(wireOf(fr)).leaf, 0, 'same leaf, new epoch');
    assert.equal((await decode(y, fr)).length, 1, `epoch ${epoch}`);
    const other = await ready({ serial: 1, selfLeaf: 1, epoch: epoch === 15n ? 31n : 15n, hash: 1 });
    assert.equal((await decode(other, fr)).length, 0, 'a frame from another epoch with the same selector is dropped');
  }
});

test('omitting any AAD component breaks interoperability with the reference in both directions', { timeout: 20000 }, async () => {
  // The reference binds label, prefix_length, clear prefix, H and F. A worker that leaves
  // any one out seals frames the reference cannot open and cannot open the reference's.
  const { a, b } = await pair();
  for (const [type, len] of [['key', 40], ['delta', 33], [undefined, 30]]) {
    const frame = type === undefined ? aframe(len, 9) : vframe(type, len, 9);
    const plain = Buffer.from(frame.data);
    const [out] = await encode(a, frame, kindOf(type));
    await ref.open(wireOf(out), { ...metaFor(type), epoch: 1n, leaf: 0, root: rootFor(1n, 0) });
    const sealed = await ref.seal(rootFor(1n, 0), { ...metaFor(type), epoch: 1n, leaf: 0, serial: 0, counter: 77 }, plain);
    assert.equal((await decode(b, copy(frame, sealed), kindOf(type))).length, 1);
  }
});

test('tampering any authenticated byte (prefix, ciphertext, tag, counter) drops the frame', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe('key', 48));
  const good = wireOf(f);
  const positions = [0, 3, 9, 10, 20, good.length - 31, good.length - 30 + 20, good.length - 30 + 23];
  const before = (await stats(b)).authFailed;
  for (const at of positions) {
    const bad = Buffer.from(good); bad[at] ^= 1;
    assert.equal((await decode(b, copy(f, bad))).length, 0, `byte ${at}`);
  }
  assert.equal((await decode(b, copy(f, good))).length, 1, 'the untampered frame still decodes');
  assert.equal((await stats(b)).authFailed, before + positions.length);
});

test('a reordered stream decodes; v2 adds no replay filter (non-claim)', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const frames = []; for (let i = 0; i < 5; i++) frames.push((await encode(a, vframe('delta', 40, i)))[0]);
  const order = [3, 0, 4, 1, 2, 2];
  let decoded = 0; for (const i of order) decoded += (await decode(b, copy(frames[i], wireOf(frames[i])), 'video')).length;
  assert.equal(decoded, 6, 'out-of-order and replayed frames both authenticate');
});

// ---- codec / prefix / type policy (C4) ----
test('the transform kind decides the codec: an undefined-type video frame is dropped, never treated as Opus', { timeout: 20000 }, async () => {
  const { a } = await pair();
  assert.equal((await encode(a, rawFrame(undefined, 32, 0), 'video')).length, 0, 'video with no type');
  assert.equal((await encode(a, vframe('empty'), 'video')).length, 0, 'video empty type');
  assert.equal((await encode(a, vframe('key'), 'audio')).length, 0, 'audio with a video type');
  assert.equal((await encode(a, vframe('key'), null)).length, 0, 'unknown kind');
  assert.equal((await encode(a, vframe('key'), 'screen')).length, 0, 'unknown kind');
  assert.equal(a.run('nextFrameCounter'), 0, 'refused frames consume nothing');
});

test('a header codec or prefix that does not match the negotiated kind and frame type is dropped', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const plain = Buffer.from(vframe('delta', 40).data);
  // Opus-labelled wire into a video-delta transform, VP8-key prefix into a delta transform, and so on.
  const cases = [
    [{ codec: 1, prefix: 1 }, 'video', 'delta'], [{ codec: 2, prefix: 10 }, 'video', 'delta'],
    [{ codec: 2, prefix: 3 }, 'video', 'key'], [{ codec: 2, prefix: 3 }, 'audio', undefined],
  ];
  for (const [shape, kind, type] of cases) {
    const wire = await ref.seal(rootFor(1n, 0), { ...shape, epoch: 1n, leaf: 0, serial: 0, counter: 1 }, plain);
    assert.equal((await decode(b, copy(rawFrame(type, 40, 0), wire), kind)).length, 0, JSON.stringify(shape) + kind);
  }
  const [f] = await encode(a, vframe('delta', 40));
  const good = wireOf(f);
  const h = good.length - 30;
  const derivesBefore = b.calls.deriveKey; let rejected = 0;
  const baseline = await stats(b);
  for (const [offset, value] of [[2, 1], [2, 0], [3, 7], [3, 0], [3, 10], [0, 3], [1, 2]]) {
    const bad = Buffer.from(good); bad[h + offset] = value;
    assert.equal((await decode(b, copy(f, bad))).length, 0, `header byte ${offset} = ${value}`);
    rejected++;
  }
  const s = await stats(b);
  assert.equal(s.badHeader - baseline.badHeader, rejected, 'refused from the header check itself');
  assert.equal(s.authFailed - baseline.authFailed, 0, 'not left for AES-GCM to catch');
  assert.equal(b.calls.deriveKey, derivesBefore, 'and refused before any key derivation');
  assert.equal((await decode(b, copy(f, good))).length, 1);
});

test('malformed lengths, footer, version, suite and unknown epoch or leaf are dropped and counted', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe('key', 48));
  const good = wireOf(f);
  const mutate = fn => { const c = Buffer.from(good); fn(c); return c; };
  const bad = [
    good.subarray(0, 46), good.subarray(0, good.length - 1), Buffer.concat([good, Buffer.from([0])]),
    mutate(c => { c[c.length - 1] ^= 1; }), mutate(c => { c[c.length - 6] = 1; }),
    mutate(c => { c[c.length - 30] = 1; }), mutate(c => { c[c.length - 30] = 3; }),
    mutate(c => { c[c.length - 29] = 2; }), mutate(c => { c[c.length - 29] = 0; }),
    mutate(c => { c[c.length - 30 + 11] ^= 1; }), // epoch low byte: unknown epoch
    mutate(c => { c[c.length - 30 + 15] = 9; }), // leaf: not in the roster
    Buffer.alloc(2 ** 20 + 47), Buffer.alloc(0),
  ];
  for (const wire of bad) assert.equal((await decode(b, copy(f, wire))).length, 0);
  const s = await stats(b);
  assert.equal(s.decoded, 0);
  assert.ok(s.unknownEpoch >= 1 && s.unknownLeaf >= 1 && s.badFooter >= 1 && s.badHeader >= 1 && s.tooShort >= 1);
  assert.equal((await decode(b, copy(f, good))).length, 1);
});

test('an over-limit wire with a valid trailer is refused on size, before any derivation', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe('key', 48));
  const good = wireOf(f);
  const trailer = good.subarray(good.length - 30);
  const derivesBefore = b.calls.deriveKey;
  const huge = Buffer.concat([Buffer.alloc(2 ** 20 + 47 - 30, 1), trailer]); // one byte over 2^20 + 46
  assert.equal(huge.length, 2 ** 20 + 47);
  assert.equal((await decode(b, copy(f, huge))).length, 0);
  const atLimit = Buffer.concat([Buffer.alloc(2 ** 20 + 46 - 30, 1), trailer]);
  assert.equal((await decode(b, copy(f, atLimit))).length, 0, 'garbage at exactly the limit still fails authentication');
  const s = await stats(b);
  assert.equal(s.tooShort, 1, 'the over-limit frame is a size refusal');
  assert.equal(s.authFailed, 1, 'the at-limit frame got as far as authentication');
  assert.equal(b.calls.deriveKey, derivesBefore + 1, 'only the at-limit frame derived a key');
});

test('a v1 frame, a plaintext frame and a downgrade attempt are dropped, never retried as another format', { timeout: 20000 }, async () => {
  const { b } = await pair();
  const v1 = new Uint8Array(60); v1[58] = 12; v1[59] = 0; // [.. 12][kid]
  assert.equal((await decode(b, copy(vframe(), v1))).length, 0);
  assert.equal((await decode(b, vframe('key', 80))).length, 0, 'plaintext');
  assert.equal(b.run('dropStats.decoded'), 0);
});

// ---- gate 4: burnt reservations, stale completions ----
test('the counter and the key budget are reserved synchronously, before the first await', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0 });
  const pending = encode(w, vframe('key', 32));
  assert.equal(w.run('nextFrameCounter'), 1, 'counter consumed before encrypt resolves');
  assert.equal(w.run('send.attempts'), 1);
  assert.equal(w.run('send.blocks'), 7, 'ceil(62/16)=4 AAD + ceil(22/16)=2 payload + 1 length block');
  await pending;
  const burst = [encode(w, aframe(), 'audio'), encode(w, vframe('delta')), encode(w, vframe('key'))];
  assert.equal(w.run('nextFrameCounter'), 4, 'three concurrent frames each reserved before any await');
  const outs = (await Promise.all(burst)).flat();
  assert.deepEqual(outs.map(f => fields(wireOf(f)).counter).sort(), [1, 2, 3]);
});

test('a crypto failure burns its counter and budget; the next frame uses a fresh value', { timeout: 20000 }, async () => {
  let fail = true;
  const w = await ready({ hooks: { encrypt: (...a) => (fail ? Promise.reject(new Error('boom')) : webcrypto.subtle.encrypt(...a)) } });
  assert.equal((await encode(w, vframe())).length, 0);
  fail = false;
  const [f] = await encode(w, vframe());
  assert.equal(fields(wireOf(f)).counter, 1, 'counter 0 was burnt');
  assert.equal(w.run('send.attempts'), 2);
});

test('an in-flight encryption completing after pause, epoch change, wipe or removal is not enqueued, and burns its counter', { timeout: 20000 }, async () => {
  for (const interrupt of ['pause', 'pause-resume', 'epoch', 'wipe', 'removal']) {
    let release; const gate = new Promise(r => { release = r; });
    const w = await ready({ hooks: { encrypt: async (...a) => { await gate; return webcrypto.subtle.encrypt(...a); } } });
    const pending = encode(w, vframe());
    if (interrupt === 'pause' || interrupt === 'pause-resume') await w.send({ operation: 'setEnabled', enabled: false });
    if (interrupt === 'pause-resume') await w.send({ operation: 'setEnabled', enabled: true });
    if (interrupt === 'epoch') await w.send(installMsg({ epoch: 2n, hash: 2, generation: 1 }));
    if (interrupt === 'wipe') await w.send({ operation: 'wipeKeys' });
    if (interrupt === 'removal') await w.send(installMsg({ epoch: 2n, hash: 2, generation: 1, removal: true }));
    release();
    assert.equal((await pending).length, 0, interrupt);
    assert.equal(w.run('nextFrameCounter'), 1, 'the reservation stays burnt');
  }
});

test('queued key installation cannot re-enable a revoked worker and never acknowledges', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  const installing = w.send(installMsg());
  await w.send({ operation: 'wipeKeys' });
  await installing;
  assert.equal((await encode(w, vframe())).length, 0);
  assert.equal(w.ops('keyReady').length, 0, 'no stale keyReady');
  await w.send(installMsg({ generation: 5 }));
  assert.equal((await encode(w, vframe())).length, 0, 'a wiped worker is terminal: no new install revives it');
  assert.equal(w.ops('keyReady').length, 0);
});

test('key-install race: a pause during import preserves the install acknowledgement without enabling old keys', async () => {
  let block = false; let reached; let release;
  const importing = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const w = await ready({ hooks: { importKey: async (...args) => {
    if (block) { block = false; reached(); await gate; }
    return webcrypto.subtle.importKey(...args);
  } } });
  await encode(w, vframe()); // reserve a counter before the transitions
  const oldWire = await ref.seal(rootFor(1n, 1),
    { codec: 2, prefix: 10, epoch: 1n, leaf: 1, serial: 0, counter: 0 }, Buffer.from(vframe().data));
  const old = () => copy(vframe(), oldWire);
  assert.equal((await decode(w, old())).length, 1, 'the earlier peer epoch decodes before removal');
  block = true;
  const installing = w.send(installMsg({ epoch: 2n, hash: 2, generation: 1 }));
  await importing;
  // A resume already queued when another removal pauses must stay cancelled.
  const resuming = w.send({ operation: 'setEnabled', enabled: true });
  await w.send({ operation: 'setEnabled', enabled: false });
  assert.equal((await encode(w, vframe())).length, 0, 'no frame while paused');
  release(); await installing; await resuming;
  assert.equal(w.ops('keyReady').length, 2, 'the interrupted install is acknowledged');
  assert.equal(w.ops('keyReady').at(-1).epoch, 2n);
  assert.equal((await encode(w, vframe())).length, 0, 'install and stale resume leave sending paused');
  await w.send(installMsg({ epoch: 3n, hash: 3, generation: 2, removal: true }));
  assert.equal((await encode(w, vframe())).length, 0, 'removal install alone never resumes');
  assert.equal(w.run('descriptors.size'), 1, 'removal discards all earlier descriptors');
  assert.equal(w.run('recvKeys.size'), 0, 'removal discards cached receive keys');
  await w.send({ operation: 'setEnabled', enabled: true });
  assert.equal((await decode(w, old())).length, 0, 'an earlier epoch cannot decode after removal');
  const sent = (await encode(w, vframe()))[0];
  assert.equal(fields(wireOf(sent)).epoch, 3n, 'only the removal epoch sends after resume');
  assert.equal(fields(wireOf(sent)).counter, 1, 'the frame counter was not reset');
});

test('key-install race: a pause before a queued install starts still acknowledges it and keeps frames paused', async () => {
  const w = worker(); await w.boot(0);
  const installing = w.send(installMsg());
  await w.send({ operation: 'setEnabled', enabled: false });
  await installing;
  assert.equal(w.ops('keyReady').length, 1, 'queued install survives a pause');
  assert.equal((await encode(w, vframe())).length, 0, 'acknowledgement does not enable frames');
  await w.send({ operation: 'wipeKeys' });
  await w.send(installMsg({ epoch: 2n, hash: 2, generation: 1 }));
  assert.equal(w.ops('keyReady').length, 1, 'terminal wipe still prevents new installs');
  assert.equal(w.run('descriptors.size'), 0);
});

test('keyReady acknowledges the install it answers; a stale generation is rejected without state change', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  await w.send(installMsg({ generation: 3 }));
  const ack = w.ops('keyReady').at(-1);
  assert.equal(ack.generation, 3n); assert.equal(ack.epoch, 1n);
  await encode(w, vframe());
  const stale = installMsg({ epoch: 2n, hash: 2, generation: 2 });
  await w.send(stale);
  assert.equal(w.ops('keyReady').length, 1, 'no ack for a stale command');
  assert.equal(w.ops('rejected').length, 1);
  assert.equal(w.run('send.epoch'), 1n, 'epoch unchanged');
  assert.equal(w.run('nextFrameCounter'), 1);
});

test('a wipe that lands while an install is importing keys leaves the worker dead, silent and unacknowledged', { timeout: 20000 }, async () => {
  let release; const gate = new Promise(r => { release = r; });
  let reached; const inImport = new Promise(r => { reached = r; });
  const w = worker({ importKey: async (...args) => { reached(); await gate; return webcrypto.subtle.importKey(...args); } });
  await w.boot(0);
  const installing = w.send(installMsg());
  await inImport;
  await w.send({ operation: 'wipeKeys' });
  release(); await installing;
  assert.equal(w.ops('keyReady').length, 0, 'a stale install never acknowledges');
  assert.equal(w.run('send'), null);
  assert.equal(w.run('descriptors.size'), 0);
  assert.equal((await encode(w, vframe())).length, 0);
});

// ---- idempotence, epoch order, context conflicts (gate 6) ----
test('same epoch and hash is an idempotent acknowledgement: counter, budget and send binding survive', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0 });
  for (let i = 0; i < 3; i++) await encode(w, vframe());
  const bindingBefore = w.run('send.attempts');
  for (const generation of [0, 1, 2]) await w.send(installMsg({ generation }));
  assert.equal(w.run('nextFrameCounter'), 3, 'no counter reset');
  assert.equal(w.run('send.attempts'), bindingBefore, 'no budget replenishment by reinstall');
  assert.equal(w.ops('keyReady').length, 4, 'each reinstall is acknowledged');
  // Pause and resume ("reconnect") keep everything too.
  await w.send({ operation: 'setEnabled', enabled: false });
  await w.send({ operation: 'setEnabled', enabled: true });
  assert.equal(w.run('nextFrameCounter'), 3);
  assert.equal((await encode(w, vframe()))[0] !== undefined, true);
  assert.equal(w.run('nextFrameCounter'), 4);
});

test('a new epoch gets a new key budget but the frame counter and serial carry on', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 5 });
  for (let i = 0; i < 4; i++) await encode(w, vframe());
  await w.send(installMsg({ serial: 5, epoch: 2n, hash: 2, generation: 1 }));
  assert.equal(w.run('send.attempts'), 0, 'fresh budget for the fresh key');
  assert.equal(w.run('send.blocks'), 0);
  const [f] = await encode(w, vframe());
  assert.deepEqual(fields(wireOf(f)), { epoch: 2n, leaf: 0, serial: 5, counter: 4 });
});

test('a second descriptor at the same epoch with a different context hash is fatal', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0, epoch: 4n, hash: 4 });
  await encode(w, vframe());
  await w.send(installMsg({ epoch: 4n, hash: 99, generation: 1 }));
  assert.equal(w.run('phase'), 'DEAD');
  assert.equal((await encode(w, vframe())).length, 0);
  assert.ok(w.ops('error').length >= 1);
});

test('activating an older epoch (stale Welcome or commit replay) fails closed', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0, epoch: 6n, hash: 6 });
  await w.send(installMsg({ epoch: 5n, hash: 5, generation: 1 }));
  assert.equal(w.run('phase'), 'DEAD');
  assert.equal((await encode(w, vframe())).length, 0);
});

test('an install that changes the self leaf, or has a malformed key or descriptor, fails closed', { timeout: 20000 }, async () => {
  const bad = [
    installMsg({ selfLeaf: 1, roster: [0, 1], generation: 1 }),
    installMsg({ generation: 1, sendKey: new Uint8Array(15) }),
    installMsg({ generation: 1, sendKey: new Uint8Array(32) }),
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor, epoch: 2 } },
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor, contextHash: new Uint8Array(31) } },
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor, roster: [1] } },
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor,
      roots: [{ leaf: 0, root: rootFor(2n, 0) }] } },
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor,
      roots: [{ leaf: 7, root: rootFor(2n, 7) }] } },
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1, roster: [0, 1, 2] }), descriptor: { ...installMsg({ epoch: 2n, hash: 2, roster: [0, 1, 2] }).descriptor,
      roots: [{ leaf: 1, root: rootFor(2n, 1) }] } }, // no root for roster member 2
    { ...installMsg({ epoch: 2n, hash: 2, generation: 1 }), descriptor: { ...installMsg({ epoch: 2n, hash: 2 }).descriptor,
      roots: [{ leaf: 1, root: new Uint8Array(31) }] } },
  ];
  for (const msg of bad) {
    const w = await ready({ serial: 0 });
    await w.send(msg);
    assert.equal(w.run('phase'), 'DEAD', JSON.stringify(Object.keys(msg)));
    assert.equal((await encode(w, vframe())).length, 0);
  }
});

// ---- pause / enable ----
test('pause stops sending and receiving but keeps keys; resume restores both', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [old] = await encode(a, vframe());
  await b.send({ operation: 'setEnabled', enabled: false });
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 0, 'paused worker drops');
  await a.send({ operation: 'setEnabled', enabled: false });
  assert.equal((await encode(a, vframe())).length, 0, 'paused worker must not send');
  await a.send({ operation: 'setEnabled', enabled: true });
  await b.send({ operation: 'setEnabled', enabled: true });
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 1, 'old-epoch key survived the pause');
  assert.equal((await encode(a, vframe())).length, 1);
});

test('resume before any key does not activate sending; install while paused stays paused until resumed', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  await w.send({ operation: 'setEnabled', enabled: true });
  assert.equal((await encode(w, vframe())).length, 0);
  await w.send({ operation: 'setEnabled', enabled: false });
  await w.send(installMsg());
  assert.equal((await encode(w, vframe())).length, 0, 'still paused');
  await w.send({ operation: 'setEnabled', enabled: true });
  assert.equal((await encode(w, vframe())).length, 1);
});

// ---- gate 7: boundaries and budgets ----
test('frame counter: 2^32-1 is the last permitted value; the next frame fails closed with no wrap', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 2 });
  w.run('nextFrameCounter = 2 ** 32 - 1');
  const [last] = await encode(w, vframe());
  assert.equal(fields(wireOf(last)).counter, 0xffffffff);
  assert.equal(w.run('nextFrameCounter'), 2 ** 32);
  for (let i = 0; i < 3; i++) assert.equal((await encode(w, vframe())).length, 0);
  assert.equal(w.run('nextFrameCounter'), 2 ** 32, 'did not wrap or move');
  assert.equal(w.ops('error').filter(e => e.error === USAGE_LIMIT).length, 1, 'one explicit failure');
  assert.equal(w.run('exhausted'), true);
  await w.send(installMsg({ serial: 2, epoch: 2n, hash: 2, generation: 1 }));
  assert.equal((await encode(w, vframe())).length, 0, 'a new epoch does not revive an exhausted counter');
  assert.equal(w.run('exhausted'), true, 'exhaustion is terminal for sending');
  assert.equal(w.ops('error').filter(e => e.error === USAGE_LIMIT).length, 1, 'still one failure report');
});

test('attempt budget: the 2^20th attempt succeeds, the next is refused, reinstall does not replenish', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0 });
  w.run('send.attempts = 2 ** 20 - 1');
  assert.equal((await encode(w, vframe())).length, 1);
  assert.equal(w.run('send.attempts'), 2 ** 20);
  await w.send(installMsg({ generation: 1 })); // same-key reinstall
  assert.equal(w.run('send.attempts'), 2 ** 20, 'no replenishment');
  assert.equal((await encode(w, vframe())).length, 0);
  assert.equal(w.run('nextFrameCounter'), 1, 'a refused frame reserves no counter');
  assert.equal(w.ops('error').filter(e => e.error === USAGE_LIMIT).length, 1);
  // Terminal: a fresh epoch's fresh budget does not restart a session that hit its limit.
  await w.send(installMsg({ epoch: 2n, hash: 2, generation: 2 }));
  assert.equal(w.run('exhausted'), true);
  assert.equal(w.run('send.attempts'), 0, 'the new key has its own budget...');
  assert.equal((await encode(w, vframe())).length, 0, '...but sending stays stopped: rejoin required');
  assert.equal(w.ops('error').filter(e => e.error === USAGE_LIMIT).length, 1);
});

test('GHASH block budget charges ceil(aad/16)+ceil(payload/16)+1, exactly, and refuses at 2^28', { timeout: 20000 }, async () => {
  // 32-byte VP8 key frame: AAD = 21+1+10+24+6 = 62 -> 4 blocks, payload 22 -> 2 blocks, +1 = 7.
  const exact = await ready({ serial: 0 });
  exact.run('send.blocks = 2 ** 28 - 7');
  assert.equal((await encode(exact, vframe('key', 32))).length, 1, 'fits exactly');
  assert.equal(exact.run('send.blocks'), 2 ** 28);
  const under = await ready({ serial: 0 });
  under.run('send.blocks = 2 ** 28 - 6');
  assert.equal((await encode(under, vframe('key', 32))).length, 0, 'a 7-block charge does not fit in 6');
  // Opus 24 bytes: AAD 21+1+1+24+6 = 53 -> 4, payload 23 -> 2, +1 = 7. Delta 40: AAD 56 -> 4, payload 37 -> 3, +1 = 8.
  const w = await ready({ serial: 0 });
  await encode(w, aframe(24), 'audio'); assert.equal(w.run('send.blocks'), 7);
  await encode(w, vframe('delta', 40)); assert.equal(w.run('send.blocks'), 15);
  await encode(w, vframe('key', 10)); assert.equal(w.run('send.blocks'), 15 + 4 + 0 + 1, 'empty payload still pays AAD and length block');
});

test('an oversized frame is refused before any reservation', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0 });
  assert.equal((await encode(w, vframe('key', 2 ** 20 + 1))).length, 0);
  assert.equal(w.run('nextFrameCounter'), 0);
  assert.equal((await encode(w, vframe('key', 5))).length, 0, 'shorter than the VP8 key prefix');
  assert.equal(w.run('nextFrameCounter'), 0);
  assert.equal((await encode(w, vframe('key', 2 ** 20))).length, 1, '2^20 exactly is allowed');
});

// ---- concurrent transforms (gate 2) ----
function transform(w, operation, kind) {
  const source = new TransformStream(); const writer = source.writable.getWriter();
  const out = []; const waiters = [];
  const writable = new WritableStream({ write(f) { out.push(f); waiters.splice(0).forEach(wake => wake()); } });
  w.ctx.onrtctransform({ transformer: { readable: source.readable, writable, options: { operation, kind } } });
  const until = n => (out.length >= n ? Promise.resolve() : new Promise(wake => waiters.push(wake)).then(() => until(n)));
  return { out, write: f => writer.write(f), until,
    async send(f) { const n = out.length + 1; await writer.write(f); await until(n); return out.at(-1); } };
}

test('three senders x three layers plus audio, concurrent, repeated timestamps and SSRCs: every nonce unique, every frame authenticates', { timeout: 20000 }, async () => {
  const roster = [0, 1, 2, 3];
  const senders = await Promise.all([0, 1, 2].map(i => ready({ serial: i, selfLeaf: i, roster })));
  const receiver = await ready({ serial: 3, selfLeaf: 3, roster });
  const streams = senders.map(w => ({
    layers: [0, 1, 2].map(() => transform(w, 'encode', 'video')), audio: transform(w, 'encode', 'audio') }));
  const writes = []; const expected = [];
  for (let round = 0; round < 6; round++) {
    streams.forEach((s, i) => {
      s.layers.forEach((layer, l) => {
        const f = vframe(round % 3 === 0 ? 'key' : 'delta', 40 + l, i * 31 + l); // same timestamp and SSRC every frame
        expected.push({ sender: i, plain: Buffer.from(f.data) }); writes.push(layer.write(f));
      });
      const a = aframe(30, i); expected.push({ sender: i, plain: Buffer.from(a.data) }); writes.push(s.audio.write(a));
    });
  }
  await Promise.all(writes);
  for (const s of streams) { await Promise.all(s.layers.map(l => l.until(6))); await s.audio.until(6); }
  const all = streams.flatMap(s => [...s.layers.flatMap(l => l.out), ...s.audio.out]);
  assert.equal(all.length, 3 * 4 * 6);
  const seen = new Set(all.map(f => `${fields(wireOf(f)).leaf}:${nonceOf(wireOf(f))}`));
  assert.equal(seen.size, all.length, 'no (key domain, nonce) repeats');
  assert.equal(new Set(all.map(f => nonceOf(wireOf(f)))).size, all.length, 'not even across leaves');
  senders.forEach((w, i) => {
    const mine = streams[i];
    const counters = [...mine.layers.flatMap(l => l.out), ...mine.audio.out].map(f => fields(wireOf(f)).counter).sort((x, y) => x - y);
    assert.deepEqual(counters, Array.from({ length: 24 }, (_, c) => c), `sender ${i}: one counter across layers and audio`);
  });
  // Authenticated round trip through a real receiver transform.
  let ok = 0;
  for (const [i, s] of streams.entries()) {
    for (const [kind, outs] of [['video', s.layers.flatMap(l => l.out)], ['audio', s.audio.out]]) {
      for (const f of outs) {
        const out = await decode(receiver, copy(f, wireOf(f)), kind);
        assert.equal(out.length, 1, `sender ${i}`);
        assert.ok(expected.some(e => e.sender === i && e.plain.equals(Buffer.from(out[0].data))));
        ok++;
      }
    }
  }
  assert.equal(ok, all.length);
});

test('encode transforms need a kind; frames from a transform with no kind are dropped', { timeout: 20000 }, async () => {
  const w = await ready({ serial: 0 });
  const t = transform(w, 'encode', undefined);
  await t.write(vframe()); await new Promise(r => setTimeout(r, 20));
  assert.equal(t.out.length, 0);
  assert.equal(w.run('nextFrameCounter'), 0);
});

test('share-audio Opus frames round-trip with one clear byte; tampered frames drop', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const shareAudio = transform(a, 'encode', 'audio'); const rx = transform(b, 'decode', 'audio');
  const f = aframe(60, 22); const original = Buffer.from(f.data);
  const enc = await shareAudio.send(f);
  const wire = wireOf(enc);
  assert.equal(wire[0], original[0], 'the Opus TOC byte stays clear');
  assert.notDeepEqual(wire.subarray(1, original.length), original.subarray(1));
  assert.equal(wire.length, original.length + 16 + 30);
  assert.deepEqual(Buffer.from((await rx.send(copy(enc, wire))).data), original);
  const before = rx.out.length;
  for (const at of [0, 1, wire.length - 40]) { const bad = Buffer.from(wire); bad[at] ^= 1; await rx.write(copy(enc, bad)); }
  const last = await rx.send(copy(enc, wire));
  assert.equal(rx.out.length, before + 1, 'three tampered frames drop; only the good one passes');
  assert.deepEqual(Buffer.from(last.data), original);
  assert.equal((await stats(b)).authFailed, 3);
});

// ---- receive: caches, bounds, removal (gate 6, gate 8) ----
test('retains the current epoch and the 15 before it; older descriptors and unknown epochs are dropped', { timeout: 20000 }, async () => {
  const a = await ready({ serial: 0, epoch: 1n, hash: 1 });
  const b = await ready({ serial: 1, selfLeaf: 1, epoch: 1n, hash: 1 });
  const framesByEpoch = new Map();
  for (let e = 1n; e <= 20n; e++) {
    if (e > 1n) {
      await a.send(installMsg({ serial: 0, epoch: e, hash: Number(e), generation: Number(e) }));
      await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: e, hash: Number(e), generation: Number(e) }));
    }
    framesByEpoch.set(e, (await encode(a, vframe()))[0]);
    assert.equal((await decode(b, copy(framesByEpoch.get(e), wireOf(framesByEpoch.get(e))))).length, 1); // caches a key for epoch e
  }
  assert.equal(b.run('descriptors.size'), 16);
  assert.deepEqual(Array.from(b.run('[...new Set([...recvKeys.keys()].map(k => k.split(":")[0]))].map(Number).sort((x, y) => x - y)')),
    Array.from({ length: 16 }, (_, i) => i + 5), 'derived keys of an evicted descriptor are purged with it');
  for (const [e, f] of framesByEpoch) {
    const out = await decode(b, copy(f, wireOf(f)));
    assert.equal(out.length, e >= 5n ? 1 : 0, `epoch ${e}`);
  }
  assert.ok((await stats(b)).unknownEpoch >= 4);
});

test('removal wipes every retained root and derived key before the new descriptor; stale decrypts do not enqueue', { timeout: 20000 }, async () => {
  const a = await ready({ serial: 0, epoch: 1n, hash: 1, roster: [0, 1, 2] });
  const b = await ready({ serial: 1, selfLeaf: 1, epoch: 1n, hash: 1, roster: [0, 1, 2] });
  const old = (await encode(a, vframe()))[0];
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 1);
  assert.ok(b.run('recvKeys.size') >= 1);
  await a.send(installMsg({ serial: 0, epoch: 2n, hash: 2, roster: [0, 1], generation: 1 }));
  const mid = (await encode(a, vframe()))[0];
  await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 2n, hash: 2, roster: [0, 1], generation: 1 }));
  assert.equal((await decode(b, copy(mid, wireOf(mid)))).length, 1);
  // Leaf 2 is removed: epoch 3 arrives with removal.
  await a.send(installMsg({ serial: 0, epoch: 3n, hash: 3, roster: [0, 1], generation: 2, removal: true }));
  const fresh = (await encode(a, vframe()))[0];
  await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 3n, hash: 3, roster: [0, 1], generation: 2 }));
  assert.equal((await decode(b, copy(fresh, wireOf(fresh)))).length, 1);
  assert.equal(b.run('recvKeys.size') >= 1, true);
  await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 4n, hash: 4, roster: [0, 1], generation: 3, removal: true }));
  assert.equal(b.run('descriptors.size'), 1, 'only the new descriptor survives a removal');
  assert.equal(b.run('recvKeys.size'), 0, 'every derived key is wiped');
  for (const f of [old, mid, fresh]) assert.equal((await decode(b, copy(f, wireOf(f)))).length, 0, 'old-epoch frames no longer decrypt');
  // In-flight decryption straddling the removal.
  let free; const hold = new Promise(r => { free = r; });
  let reached; const inDecrypt = new Promise(r => { reached = r; });
  const c = await ready({ serial: 1, selfLeaf: 1, epoch: 3n, hash: 3, roster: [0, 1],
    hooks: { decrypt: async (...args) => { reached(); await hold; return webcrypto.subtle.decrypt(...args); } } });
  const straddle = decode(c, copy(fresh, wireOf(fresh)));
  await inDecrypt;
  await c.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 4n, hash: 4, roster: [0, 1], generation: 1, removal: true }));
  free();
  assert.equal((await straddle).length, 0, 'plaintext is never enqueued after the wipe');
  assert.equal(c.run('recvKeys.size'), 0, 'and nothing is cached by the stale completion');
  assert.equal((await stats(c)).generationChanged, 1);
});

test('a non-removal commit keeps old receive keys; wipeKeys (leave, self-removal) wipes all and terminates', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const old = (await encode(a, vframe()))[0];
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 1);
  await b.send(installMsg({ serial: 1, selfLeaf: 1, epoch: 2n, hash: 2, generation: 1 }));
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 1, 'old epoch decodable after a normal commit');
  await b.send({ operation: 'wipeKeys' });
  assert.equal(b.run('phase'), 'DEAD');
  assert.equal(b.run('descriptors.size'), 0); assert.equal(b.run('recvKeys.size'), 0);
  assert.equal(b.run('send'), null);
  assert.equal((await decode(b, copy(old, wireOf(old)))).length, 0);
  assert.equal((await encode(b, vframe())).length, 0);
});

test('derived receive keys enter the cache only after authentication', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe('key', 48));
  for (let serial = 0; serial < 40; serial++) {
    // Valid header (known epoch and leaf), garbage ciphertext under a fresh serial each time.
    const bad = Buffer.from(wireOf(f)); bad.writeUInt32BE(serial + 100, bad.length - 30 + 16); bad[12] ^= 0xff;
    assert.equal((await decode(b, copy(f, bad))).length, 0);
  }
  assert.equal(b.run('recvKeys.size'), 0, 'forged frames cache no keys');
  assert.equal(b.run('pendingDerivations.size'), 0);
  assert.equal((await decode(b, copy(f, wireOf(f)))).length, 1);
  assert.equal(b.run('recvKeys.size'), 1, 'an authenticated frame does');
});

test('the derived-key cache is an LRU bounded at 256 across the session', { timeout: 20000 }, async () => {
  const { b } = await pair();
  const plain = Buffer.from(vframe('delta', 40).data);
  const frameFor = async serial => copy(vframe('delta'), await ref.seal(rootFor(1n, 0),
    { codec: 2, prefix: 3, epoch: 1n, leaf: 0, serial, counter: 0 }, plain));
  for (let serial = 0; serial < 300; serial++) assert.equal((await decode(b, await frameFor(serial))).length, 1);
  assert.equal(b.run('recvKeys.size'), 256);
  const derivesBefore = b.calls.deriveKey;
  assert.equal((await decode(b, await frameFor(299))).length, 1);
  assert.equal(b.calls.deriveKey, derivesBefore, 'recent serial served from cache');
  assert.equal((await decode(b, await frameFor(0))).length, 1);
  assert.equal(b.calls.deriveKey, derivesBefore + 1, 'the oldest serial was evicted and re-derived');
  // Touching an entry keeps it: serial 299 survives 300 more insertions (FIFO would drop it).
  const d1 = b.calls.deriveKey;
  for (let serial = 1000; serial < 1300; serial++) {
    await decode(b, await frameFor(serial)); await decode(b, await frameFor(299));
  }
  assert.equal(b.calls.deriveKey, d1 + 300, 'LRU keeps the touched entry: only the 300 new serials ever derive');
  assert.ok(b.run('recvKeys.size') <= 256);
});

test('at most 32 receive derivations are outstanding; the rest are dropped; duplicates coalesce', { timeout: 20000 }, async () => {
  let release; const gate = new Promise(r => { release = r; });
  let outstanding = 0; let peak = 0;
  const { b } = await (async () => {
    const hooks = { deriveKey: async (...args) => {
      outstanding++; peak = Math.max(peak, outstanding); await gate;
      try { return await webcrypto.subtle.deriveKey(...args); } finally { outstanding--; } } };
    return { b: await ready({ serial: 1, selfLeaf: 1, hooks }) };
  })();
  const plain = Buffer.from(vframe('delta', 40).data);
  const frameFor = async serial => copy(vframe('delta'), await ref.seal(rootFor(1n, 0),
    { codec: 2, prefix: 3, epoch: 1n, leaf: 0, serial, counter: 0 }, plain));
  const frames = []; for (let serial = 0; serial < 40; serial++) frames.push(await frameFor(serial));
  const run = frames.map(f => decode(b, f));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(b.calls.deriveKey, 32, 'only 32 derivations were started');
  assert.equal(peak, 32);
  release();
  const results = await Promise.all(run);
  assert.equal(results.filter(r => r.length === 1).length, 32);
  assert.equal((await stats(b)).saturated, 8, 'the other 8 were dropped, not queued');
  // Coalescing: ten frames of one serial derive once.
  let rel2; const gate2 = new Promise(r => { rel2 = r; });
  const c = await ready({ serial: 1, selfLeaf: 1, hooks: { deriveKey: async (...a) => { await gate2; return webcrypto.subtle.deriveKey(...a); } } });
  const same = []; for (let i = 0; i < 10; i++) same.push(decode(c, await frameFor(7)));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(c.calls.deriveKey, 1, 'duplicate key requests coalesce');
  rel2();
  assert.equal((await Promise.all(same)).filter(r => r.length === 1).length, 10);
});

// ---- plaintext, randomness, persistence (gate 5, gate 9) ----
test('no plaintext is ever forwarded: every refusal path leaves the controller untouched', { timeout: 20000 }, async () => {
  const cases = [];
  const unbound = worker(); cases.push(['unbound', unbound]);
  const bound = worker(); await bound.boot(0); cases.push(['bound', bound]);
  const paused = await ready(); await paused.send({ operation: 'setEnabled', enabled: false }); cases.push(['paused', paused]);
  const dead = await ready(); await dead.send({ operation: 'wipeKeys' }); cases.push(['dead', dead]);
  const spent = await ready(); spent.run('send.attempts = 2 ** 20'); cases.push(['exhausted', spent]);
  for (const [name, w] of cases) {
    for (const [type, kind] of [['key', 'video'], ['delta', 'video'], [undefined, 'audio']]) {
      assert.equal((await encode(w, type === undefined ? aframe() : vframe(type), kind)).length, 0, `${name} encode`);
      assert.equal((await decode(w, type === undefined ? aframe(80) : vframe(type, 80), kind)).length, 0, `${name} decode`);
    }
  }
});

test('the worker uses no randomness, no storage and no timers (nonce uniqueness is by construction)', { timeout: 20000 }, () => {
  for (const banned of ['getRandomValues', 'Math.random', 'indexedDB', 'localStorage', 'sessionStorage', 'caches', 'noncePrefix', 'setTimeout']) {
    assert.equal(WORKER_SOURCE.includes(banned), false, `crypto-worker.js must not mention ${banned}`);
  }
});

test('identical randomness cannot collide two workers: distinct serials give distinct nonces on the same key bytes', { timeout: 20000 }, async () => {
  const key = ref.workerKey(rootFor(1n, 0), 0, 1); // both workers are handed the SAME key bytes
  const ws = [];
  for (const serial of [0, 1]) {
    const w = worker(); await w.boot(serial);
    await w.send(installMsg({ serial, sendKey: key })); ws.push(w);
  }
  const out = (await Promise.all(ws.map(async w => (await Promise.all(Array.from({ length: 30 }, () => encode(w, vframe())))).flat()))).flat();
  assert.equal(new Set(out.map(f => nonceOf(wireOf(f)))).size, 60);
});

// ---- decode drop-reason counters ----
test('decode stats: disabled worker counts notEnabled only', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  assert.equal((await decode(w, vframe('key', 80))).length, 0);
  onlyCounter(await stats(w), 'notEnabled');
});
test('decode stats: unknown frame type or kind counts unknownType only', { timeout: 20000 }, async () => {
  const { b } = await pair();
  await decode(b, vframe('bogus', 80));
  onlyCounter(await stats(b), 'unknownType');
});
test('decode stats: short frame counts tooShort only', { timeout: 20000 }, async () => {
  const { b } = await pair();
  await decode(b, vframe('key', 20));
  onlyCounter(await stats(b), 'tooShort');
});
test('decode stats: bad footer counts badFooter only', { timeout: 20000 }, async () => {
  const { b } = await pair();
  await decode(b, vframe('key', 80));
  onlyCounter(await stats(b), 'badFooter');
});
test('decode stats: bad version counts badHeader only', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe());
  const bad = Buffer.from(wireOf(f)); bad[bad.length - 30] = 1;
  await decode(b, copy(f, bad));
  onlyCounter(await stats(b), 'badHeader');
});
test('decode stats: unknown epoch and unknown leaf are counted separately', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe());
  const wrongEpoch = Buffer.from(wireOf(f)); wrongEpoch[wrongEpoch.length - 30 + 11] = 9;
  await decode(b, copy(f, wrongEpoch));
  onlyCounter(await stats(b), 'unknownEpoch');
  const c = (await pair()).b;
  const wrongLeaf = Buffer.from(wireOf(f)); wrongLeaf[wrongLeaf.length - 30 + 15] = 9;
  await decode(c, copy(f, wrongLeaf));
  onlyCounter(await stats(c), 'unknownLeaf');
});
test('decode stats: header naming our own leaf counts unknownLeaf (we hold no root for ourselves)', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe());
  assert.equal((await decode(a, copy(f, wireOf(f)))).length, 0);
  onlyCounter(await stats(a), 'unknownLeaf');
  assert.equal(b.run('dropStats.decoded'), 0);
});
test('decode stats: generation bump mid-decrypt counts generationChanged only', { timeout: 20000 }, async () => {
  const { a } = await pair();
  const [f] = await encode(a, vframe());
  const b = await ready({ serial: 1, selfLeaf: 1, hooks: { decrypt: async (...args) => {
    b.run('generation++'); return webcrypto.subtle.decrypt(...args); } } });
  assert.equal((await decode(b, copy(f, wireOf(f)))).length, 0);
  onlyCounter(await stats(b), 'generationChanged');
});
test('decode stats: AES-GCM auth failure counts authFailed only', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [f] = await encode(a, vframe());
  const bad = Buffer.from(wireOf(f)); bad[12] ^= 1;
  await decode(b, copy(f, bad));
  onlyCounter(await stats(b), 'authFailed');
});
test('decode stats: authenticated frame increments decoded only', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const f = vframe(); const original = Buffer.from(f.data);
  await a.ctx.encodeFunction(f, { enqueue() {} }, 'video');
  const out = await decode(b, f);
  assert.deepEqual(Buffer.from(out[0].data), original);
  onlyCounter(await stats(b), 'decoded');
});

// ---- P-0a M4: conditions folded from the M3 review (F-M3-1..3, N-M3-1, N-M3-2) ----
// N-M3-2: the contract's transition generation is a BigInt (contract section 2, "use BigInt");
// the worker accepts only a non-negative BigInt and echoes it unchanged in keyReady.
test('N-M3-2: a BigInt install generation succeeds and keyReady echoes it unchanged, beyond 2^53', { timeout: 20000 }, async () => {
  const w = worker(); await w.boot(0);
  const huge = (1n << 70n) + 5n;
  await w.send(installMsg({ generation: huge }));
  const ack = w.ops('keyReady').at(-1);
  assert.equal(typeof ack.generation, 'bigint');
  assert.equal(ack.generation, huge);
  assert.equal(w.run('phase'), 'BOUND');
  assert.equal((await encode(w, vframe())).length, 1);
});

test('N-M3-2: a Number, negative, string or missing generation fails closed with no keyReady and no sending', { timeout: 20000 }, async () => {
  for (const bad of [1, 0, 1.5, -1n, '1', null, undefined]) {
    const w = worker(); await w.boot(0);
    await w.send(installMsg({ extra: { generation: bad } }));
    assert.equal(w.run('phase'), 'DEAD', `generation ${String(bad)} is fatal`);
    assert.equal(w.ops('keyReady').length, 0);
    assert.equal(w.ops('error').length, 1);
    assert.equal((await encode(w, vframe())).length, 0);
  }
});

// F-M3-1: two installs posted back to back with a slow first key import must complete in order.
async function slowFirstImportInstalls(secondRemoval, thirdRemoval) {
  let release; const gate = new Promise(r => { release = r; });
  let slow = false;
  const w = worker({ importKey: async (...args) => {
    if (slow) { slow = false; await gate; }
    return webcrypto.subtle.importKey(...args);
  } });
  await w.boot(0);
  await w.send(installMsg({ generation: 0 }));
  slow = true;
  const second = w.send(installMsg({ epoch: 2n, hash: 2, generation: 1, removal: secondRemoval }));
  const third = w.send(installMsg({ epoch: 3n, hash: 3, generation: 2, removal: thirdRemoval }));
  await new Promise(r => setTimeout(r, 25)); // a concurrent install 3 would finish inside this window
  release();
  await Promise.all([second, third]);
  return w;
}
for (const [name, secondRemoval, thirdRemoval] of [['(a) epoch 3 is a removal', false, true], ['(b) epochs 2 and 3 are both non-removal', false, false]]) {
  test(`F-M3-1: installs run strictly in order behind a slow first import ${name}`, { timeout: 20000 }, async () => {
    const w = await slowFirstImportInstalls(secondRemoval, thirdRemoval);
    assert.deepEqual(w.ops('keyReady').map(e => e.epoch), [1n, 2n, 3n]);
    assert.deepEqual(w.ops('keyReady').map(e => e.generation), [0n, 1n, 2n]);
    assert.equal(w.run('send.epoch'), 3n);
    assert.equal(w.run('latestEpoch'), 3n);
    assert.equal(w.run('phase'), 'BOUND');
  });
}

// F-M3-2: no key the worker holds can be exported.
test('F-M3-2: the send key, every receive root and every derived receive key are non-extractable', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  assert.equal(a.run('send.key.extractable'), false, 'send key');
  assert.equal(a.run('[...descriptors.values()][0].roots.get(1).extractable'), false, 'receive root');
  const [frame] = await encode(a, vframe());
  assert.equal((await decode(b, frame)).length, 1);
  assert.equal(b.run('recvKeys.size'), 1);
  assert.equal(b.run('[...recvKeys.values()][0].extractable'), false, 'derived receive key');
  for (const w of [a, b]) {
    assert.ok(w.run('[...descriptors.values()].every(d => [...d.roots.values()].every(k => k.extractable === false))'));
  }
});

// F-M3-3: a fatal install leaves no key material behind.
test('F-M3-3: a fatal install wipes the worker: DEAD, no descriptors, no receive keys, no send key', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [frame] = await encode(a, vframe());
  assert.equal((await decode(b, frame)).length, 1);
  assert.equal(b.run('recvKeys.size'), 1);
  await b.send(installMsg({ serial: 1, selfLeaf: 1, hash: 99, generation: 1 })); // same epoch, other hash: fatal
  assert.equal(b.run('phase'), 'DEAD');
  assert.equal(b.run('descriptors.size'), 0);
  assert.equal(b.run('recvKeys.size'), 0);
  assert.equal(b.run('send'), null);
  assert.equal(b.ops('error').length, 1);
  assert.equal((await decode(b, frame)).length, 0);
  assert.equal((await encode(b, vframe())).length, 0);
});

// N-M3-1: the roster is bounded at MAX_ROSTER (1024).
test('N-M3-1: a roster of 1024 is accepted; 1025 fails closed with no keyReady', { timeout: 20000 }, async () => {
  const big = n => installMsg({ roster: Array.from({ length: n }, (_, i) => i) });
  const ok = worker(); await ok.boot(0);
  await ok.send(big(1024));
  assert.equal(ok.run('phase'), 'BOUND');
  assert.equal(ok.ops('keyReady').length, 1);
  const over = worker(); await over.boot(0);
  await over.send(big(1025));
  assert.equal(over.run('phase'), 'DEAD');
  assert.equal(over.ops('keyReady').length, 0);
  assert.equal(over.run('descriptors.size'), 0);
  assert.equal((await encode(over, vframe())).length, 0);
});

// Package test 10 (F2 allocator amendment section 5, R1): a header suite byte altered after
// encryption is dropped by the header check before any key is derived; it is never tried under
// another key and no other suite is accepted on the wire.
test('package test 10: a frame whose header suite byte is altered after encryption is dropped before any key is derived', { timeout: 20000 }, async () => {
  const { a, b } = await pair();
  const [sent] = await encode(a, vframe('key'));
  const wire = wireOf(sent);
  assert.equal(headerOf(wire)[1], 1, 'suite 1 on the wire');
  for (const suite of [0, 2, 3, 255]) {
    const altered = Buffer.from(wire);
    altered[altered.length - 30 + 1] = suite; // header byte 1 is the frame suite
    const before = b.calls.deriveKey;
    assert.equal((await decode(b, copy(sent, altered))).length, 0, `suite ${suite} is dropped`);
    assert.equal(b.calls.deriveKey, before, `suite ${suite}: no key was derived`);
  }
  onlyCounter(await stats(b), 'badHeader', 4);
  assert.equal(b.run('recvKeys.size'), 0, 'and nothing entered the key cache');
  assert.equal((await decode(b, copy(sent, wire))).length, 1, 'the unaltered frame still decodes');
});

// Randomized (security truth pass, 2026-12-04): any change to a sealed frame, anywhere in it, and
// any random bytes of any length, must be dropped and never passed on, and must not stop the
// worker: the good frame still opens afterwards. A fixed seed keeps a failure reproducible;
// CRYPTO_FUZZ_SEED picks another.
test('random tampering and random frames are all dropped, never passed through', { timeout: 120000 }, async () => {
  let seed = Number(process.env.CRYPTO_FUZZ_SEED || 0x9e3779b9) >>> 0;
  const rand = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 2 ** 32;
  };
  const int = n => Math.floor(rand() * n);
  const { a, b } = await pair();
  const [f] = await encode(a, vframe('key', 48));
  const good = wireOf(f);
  const cases = [];
  // Every single bit of the frame flipped once: the whole frame must be authenticated.
  for (let i = 0; i < good.length; i++) {
    for (let bit = 0; bit < 8; bit++) {
      const c = Buffer.from(good);
      c[i] ^= 1 << bit;
      cases.push(c);
    }
  }
  for (let n = 0; n < 1500; n++) {
    const kind = int(4);
    if (kind === 0) {
      const c = Buffer.from(good);
      for (let k = 1 + int(4); k > 0; k--) c[int(c.length)] ^= 1 + int(255);
      cases.push(c);
    } else if (kind === 1) {
      cases.push(good.subarray(0, int(good.length)));
    } else if (kind === 2) {
      cases.push(Buffer.concat([good, Buffer.from(Array.from({ length: 1 + int(64) }, () => int(256)))]));
    } else {
      cases.push(Buffer.from(Array.from({ length: int(200) }, () => int(256))));
    }
  }
  for (const wire of cases) {
    const out = await decode(b, copy(f, wire));
    assert.equal(out.length, 0, `seed ${process.env.CRYPTO_FUZZ_SEED || 'default'}: a tampered or random frame was passed on (${wire.length} bytes)`);
  }
  assert.equal((await stats(b)).decoded, 0);
  assert.equal((await decode(b, copy(f, good))).length, 1, 'the worker still opens a good frame');
});
