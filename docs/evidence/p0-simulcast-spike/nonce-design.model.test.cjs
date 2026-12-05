// Executable design model, NOT production crypto, MLS, or browser validation.
// Admission models a trusted, one-use binding to a committed MLS sender domain.
// Implementing and proving that binding is a separate acceptance gate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const LIMIT = 0x100000000;

function u32(value) {
  assert.ok(Number.isSafeInteger(value) && value >= 0 && value < LIMIT, 'invalid uint32');
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

class Admission {
  constructor(context, leaf) {
    u32(leaf);
    this.context = context;
    this.leaf = leaf;
    this.claimed = false;
  }
  claim() {
    assert.equal(this.claimed, false, 'old sender authority cannot be recreated');
    this.claimed = true;
    return new Authority(this.context, this.leaf);
  }
}

class Authority {
  constructor(context, leaf) {
    this.context = context;
    this.leaf = leaf;
    this.nextWorker = 0;
    this.live = true;
  }
  spawn() {
    assert.ok(this.live, 'sender authority lost');
    assert.ok(this.nextWorker < LIMIT, 'worker serial exhausted');
    return new Encoder(this, this.nextWorker++);
  }
  reconnect() {
    assert.ok(this.live, 'sender authority lost');
    // Transport reconnect does not allocate or reset a crypto namespace.
  }
  advance(committedContext) {
    assert.ok(this.live, 'sender authority lost');
    // A verified MLS transition is a MODEL INPUT, not implemented here.
    this.context = committedContext;
  }
  destroy() { this.live = false; }
}

class Encoder {
  constructor(authority, serial) {
    this.authority = authority;
    this.serial = serial;
    this.nextFrame = 0;
    this.live = true;
  }
  install(context) {
    assert.ok(this.live && this.authority.live, 'encoder has no sending authority');
    assert.equal(context, this.authority.context, 'unverified key domain');
    // Deliberately no counter/serial assignment: duplicate install is idempotent.
  }
  async send(ledger, { abort = false, keyOverride } = {}) {
    assert.ok(this.live && this.authority.live, 'encoder has no sending authority');
    assert.ok(this.nextFrame < LIMIT, 'frame counter exhausted');
    const counter = this.nextFrame++; // Reservation precedes every await.
    const context = this.authority.context;
    await Promise.resolve();
    if (abort || !this.live || !this.authority.live) return null; // Burn reservation.
    if (context !== this.authority.context) return null;
    const leaf = this.authority.leaf;
    const nonce = Buffer.concat([u32(leaf), u32(this.serial), u32(counter)]).toString('hex');
    // Symbolic key domain, not a KDF. keyOverride only tests disjoint leaf fields.
    const key = keyOverride ?? JSON.stringify([context, leaf, this.serial]);
    ledger.record(key, nonce);
    return { key, nonce, counter, serial: this.serial, leaf };
  }
  stop() { this.live = false; }
}

class Ledger {
  constructor() { this.pairs = new Set(); }
  record(key, nonce) {
    const pair = JSON.stringify([key, nonce]);
    assert.equal(this.pairs.has(pair), false, 'repeated key/nonce pair');
    this.pairs.add(pair);
  }
}

test('three senders, three workers and concurrent streams have disjoint nonces', async () => {
  const ledger = new Ledger();
  const workers = [0, 1, 2].flatMap(leaf => {
    const a = new Admission('group-A/committed-context-7', leaf).claim();
    return [a.spawn(), a.spawn(), a.spawn()];
  });
  await Promise.all(workers.flatMap(w => Array.from({ length: 30 }, () =>
    w.send(ledger, { keyOverride: 'even-the-same-key-for-all-leaves' }))));
  assert.equal(ledger.pairs.size, 270);
});

test('duplicate install, reconnect and aborted frame do not reset counter', async () => {
  const a = new Admission('context-7', 4).claim();
  const w = a.spawn(); const ledger = new Ledger();
  assert.equal((await w.send(ledger)).counter, 0);
  w.install('context-7'); w.install('context-7'); a.reconnect();
  assert.equal(await w.send(ledger, { abort: true }), null);
  assert.equal((await w.send(ledger)).counter, 2);
  assert.throws(() => w.install('unverified-context'), /unverified key domain/);
});

test('worker replacement starts at zero only under a new serial', async () => {
  const a = new Admission('context-7', 4).claim(); const ledger = new Ledger();
  const old = a.spawn();
  const before = await old.send(ledger);
  old.stop();
  const replacement = await a.spawn().send(ledger);
  assert.equal(replacement.counter, 0);
  assert.notEqual(replacement.serial, before.serial);
  await assert.rejects(old.send(ledger), /no sending authority/);
});

test('lost authority drops pending frames and cannot be reclaimed from old admission', async () => {
  const admission = new Admission('context-7', 4);
  const a = admission.claim(); const ledger = new Ledger(); const w = a.spawn();
  const pending = w.send(ledger);
  a.destroy();
  assert.equal(await pending, null);
  assert.equal(ledger.pairs.size, 0);
  assert.throws(() => a.spawn(), /sender authority lost/);
  assert.throws(() => admission.claim(), /cannot be recreated/);
  await assert.rejects(w.send(ledger), /no sending authority/);
});

test('fresh admission after restart uses a new committed symbolic key domain', async () => {
  const ledger = new Ledger();
  const old = new Admission('group-A/context-7', 4).claim();
  const before = await old.spawn().send(ledger); old.destroy();
  // This is a MODEL INPUT, not proof of a real MLS fresh-admission handshake.
  const fresh = new Admission('group-A/context-8', 4).claim();
  const after = await fresh.spawn().send(ledger);
  assert.equal(before.nonce, after.nonce);
  assert.notEqual(before.key, after.key);
  assert.equal(ledger.pairs.size, 2);
});

test('tab duplication requires a different admitted leaf within the same context', async () => {
  const ledger = new Ledger();
  const first = new Admission('context-7', 4);
  await first.claim().spawn().send(ledger);
  assert.throws(() => first.claim(), /cannot be recreated/);
  await new Admission('context-7', 5).claim().spawn().send(ledger);
  assert.equal(ledger.pairs.size, 2);
});

test('full key context distinguishes epoch 7, epoch 23 and different transcript branches', async () => {
  const ledger = new Ledger();
  const frames = await Promise.all(['group-A/epoch-7/transcript-A',
    'group-A/epoch-23/transcript-B', 'group-A/epoch-7/transcript-C']
    .map(c => new Admission(c, 4).claim().spawn().send(ledger)));
  assert.equal(new Set(frames.map(f => f.key)).size, 3);
  assert.equal(new Set(frames.map(f => f.nonce)).size, 1);
});

test('committed epoch transition preserves allocators and drops stale pending frames', async () => {
  const a = new Admission('context-7', 4).claim(); const ledger = new Ledger();
  const w = a.spawn();
  await w.send(ledger);
  const stale = w.send(ledger);
  a.advance('context-8');
  assert.equal(await stale, null);
  w.install('context-8');
  assert.equal((await w.send(ledger)).counter, 2);
  assert.equal(a.spawn().serial, 1);
});

test('exact uint32 boundaries fail closed instead of wrapping', async () => {
  const a = new Admission('context-7', LIMIT - 1).claim();
  a.nextWorker = LIMIT - 1;
  const w = a.spawn(); w.nextFrame = LIMIT - 1;
  const last = await w.send(new Ledger());
  assert.equal(last.nonce, 'ffffffffffffffffffffffff');
  assert.throws(() => a.spawn(), /serial exhausted/);
  await assert.rejects(w.send(new Ledger()), /counter exhausted/);
  for (const n of [-1, LIMIT, 1.5, NaN]) assert.throws(() => u32(n), /invalid uint32/);
});

test('negative control: reusing a worker serial is detected', async () => {
  const a = new Admission('context-7', 4).claim(); const ledger = new Ledger();
  await a.spawn().send(ledger);
  a.nextWorker = 0; // Intentional model mutation; never production code.
  await assert.rejects(a.spawn().send(ledger), /repeated key\/nonce pair/);
});

test('negative control: resetting the counter on key reinstall is detected', async () => {
  const w = new Admission('context-7', 4).claim().spawn(); const ledger = new Ledger();
  await w.send(ledger); w.install('context-7');
  w.nextFrame = 0; // Intentional model mutation.
  await assert.rejects(w.send(ledger), /repeated key\/nonce pair/);
});

test('negative control: complete state clone defeats an isolated local authority', async () => {
  const ledger = new Ledger();
  const a = new Admission('context-7', 4).claim();
  // Bypass the one-use admission gate, as an isolated complete-state clone can.
  const clone = new Authority(a.context, a.leaf);
  clone.nextWorker = a.nextWorker;
  await a.spawn().send(ledger);
  await assert.rejects(clone.spawn().send(ledger), /repeated key\/nonce pair/);
});

test('negative control: reserving after an await admits a scheduling collision', async () => {
  const ledger = new Ledger(); let next = 0;
  const brokenSend = async () => {
    const counter = next;
    await Promise.resolve();
    next++;
    ledger.record('same-key', Buffer.concat([u32(4), u32(0), u32(counter)]).toString('hex'));
  };
  const results = await Promise.allSettled([brokenSend(), brokenSend()]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /repeated key\/nonce pair/);
});
