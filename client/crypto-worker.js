// Media v2 encoded-frame encryption (P-0a M3). Never emit an unencrypted frame.
// Contract: docs/superpowers/specs/2026-09-24-p0-media-v2-contract.md
// wire = [clear codec prefix][AES-GCM ciphertext + 16-byte tag][H: 24 bytes][F: 6 bytes]
// H = version 2, suite 1, codec, prefix length, epoch u64, leaf u32, serial u32, counter u32
// F = 00 18 'L' 'C' 'H' '2'.  Nonce = H[12..24] = leaf || serial || counter. No randomness.
//
// Ownership: the page's MediaAuthority creates this worker, grants it one serial and one
// MessagePort in a single bootstrap message, then sends every command over that port.
// A second bootstrap is fatal. The worker holds the only frame counter for its serial;
// it never resets while the worker lives and never wraps.
const MAX_FRAME = 2 ** 20;
const COUNTER_LIMIT = 2 ** 32;
const MAX_ATTEMPTS = 2 ** 20;
const MAX_BLOCKS = 2 ** 28;
const RETAINED_EPOCHS = 16; // the current descriptor and the 15 before it
const KEY_CACHE_LIMIT = 256;
const MAX_DERIVATIONS = 32;
const MAX_ROSTER = 1024;
const WIRE_OVERHEAD = 30; // H (24) + F (6)
const MAX_WIRE = MAX_FRAME + 16 + WIRE_OVERHEAD; // the 16-byte tag included: 2^20 + 46
const USAGE_LIMIT_ERROR = 'media key usage limit reached; rejoin required';
const AAD_LABEL = Uint8Array.from('latch-media-frame-v2\0', c => c.charCodeAt(0));
const FOOTER = Uint8Array.of(0x00, 0x18, 0x4c, 0x43, 0x48, 0x32);
const KDF_SALT = new Uint8Array(32);
const LMW2 = Uint8Array.of(0x4c, 0x4d, 0x57, 0x32);

// UNBOUND -> BOUND -> DEAD. A worker is bound once; sending and receiving additionally
// need an installed descriptor, and are suspended by `paused`.
let phase = 'UNBOUND';
let port = null;
let workerSerial = -1;
let nextFrameCounter = 0;
let paused = false;
let exhausted = false;
let generation = 0; // bumped by pause, wipe, removal and failure: in-flight work must not complete
let lastInstallGeneration = -1n; // BigInt: the page's transition generation cannot wrap (contract 2)
let boundLeaf = -1;
let send = null; // { epoch, hash, key, attempts, blocks } for the current epoch's send key
let latestEpoch = -1n;
const descriptors = new Map(); // epoch (decimal string) -> { hash, roots: Map(leaf -> HKDF key) }; roots cover the roster minus self
const recvKeys = new Map(); // `${epoch}:${leaf}:${serial}` -> AES key, insertion order = LRU order
const pendingDerivations = new Map(); // same key -> Promise of the derived key
let keyUpdates = Promise.resolve();
// Drop-reason counters, counts only. Never keys, ids tied to a participant, frame bytes or
// plaintext. Deliberately never reset, so a full session can be classified at the end.
const dropStats = { decoded: 0, notEnabled: 0, unknownType: 0, tooShort: 0, badFooter: 0, badHeader: 0,
  unknownEpoch: 0, unknownLeaf: 0, saturated: 0, generationChanged: 0, authFailed: 0 };

function reply(message) {
  if (port) port.postMessage(message); else postMessage(message);
}

function wipeAll() {
  descriptors.clear();
  recvKeys.clear();
  send = null;
  latestEpoch = -1n;
}

// Terminal failure: revoke everything and refuse all further commands.
function fail(message) {
  phase = 'DEAD';
  generation++;
  wipeAll();
  reply({ operation: 'error', error: message });
}

// Terminal for sending: no reset, no refresh, no new epoch revives it. Only reachable
// while sending() holds, so the failure is reported exactly once.
function exhaust() {
  exhausted = true;
  reply({ operation: 'error', error: USAGE_LIMIT_ERROR });
}

const isU32 = value => Number.isInteger(value) && value >= 0 && value < COUNTER_LIMIT;
const toBytes = value => {
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value && typeof value.byteLength === 'number') return new Uint8Array(value);
  return null;
};
const sameBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

function receiving() { return phase === 'BOUND' && !paused && latestEpoch >= 0n; }
function sending() { return receiving() && !exhausted && send !== null; }

// The negotiated kind comes from the transform's options, never from the wire.
function expectedShape(kind, type) {
  if (kind === 'audio') return type === undefined ? { codec: 1, prefix: 1 } : null;
  if (kind === 'video') {
    if (type === 'key') return { codec: 2, prefix: 10 };
    if (type === 'delta') return { codec: 2, prefix: 3 };
  }
  return null;
}

function buildAad(clear, header) {
  const aad = new Uint8Array(AAD_LABEL.length + 1 + clear.length + header.length + FOOTER.length);
  let at = 0;
  aad.set(AAD_LABEL, at); at += AAD_LABEL.length;
  aad[at++] = clear.length;
  aad.set(clear, at); at += clear.length;
  aad.set(header, at); at += header.length;
  aad.set(FOOTER, at);
  return aad;
}

function blocksFor(payloadLength, aadLength) {
  return Math.ceil(aadLength / 16) + Math.ceil(payloadLength / 16) + 1;
}

async function encodeFunction(frame, controller, kind) {
  const shape = expectedShape(kind, frame.type);
  if (!sending() || !shape || frame.data.byteLength < shape.prefix || frame.data.byteLength > MAX_FRAME) return;
  // Everything below up to the encrypt call is synchronous: the counter and the key
  // budget are reserved before the first await, and a reservation is never refunded.
  const binding = send;
  const started = generation;
  const payloadLength = frame.data.byteLength - shape.prefix;
  const aadLength = AAD_LABEL.length + 1 + shape.prefix + 24 + FOOTER.length;
  const charge = blocksFor(payloadLength, aadLength);
  if (nextFrameCounter >= COUNTER_LIMIT || binding.attempts >= MAX_ATTEMPTS || binding.blocks + charge > MAX_BLOCKS) {
    exhaust();
    return;
  }
  const counter = nextFrameCounter++;
  binding.attempts++;
  binding.blocks += charge;
  const header = new Uint8Array(24);
  const view = new DataView(header.buffer);
  header[0] = 2; header[1] = 1; header[2] = shape.codec; header[3] = shape.prefix;
  view.setBigUint64(4, binding.epoch);
  view.setUint32(12, boundLeaf);
  view.setUint32(16, workerSerial);
  view.setUint32(20, counter);
  const clear = new Uint8Array(frame.data, 0, shape.prefix).slice();
  const aad = buildAad(clear, header);
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: header.subarray(12), additionalData: aad, tagLength: 128 },
      binding.key, new Uint8Array(frame.data, shape.prefix));
    if (started !== generation || binding !== send || !sending()) return;
    const out = new Uint8Array(shape.prefix + ciphertext.byteLength + WIRE_OVERHEAD);
    out.set(clear);
    out.set(new Uint8Array(ciphertext), shape.prefix);
    out.set(header, shape.prefix + ciphertext.byteLength);
    out.set(FOOTER, out.length - FOOTER.length);
    frame.data = out.buffer;
    controller.enqueue(frame);
  } catch { /* Crypto failure drops the frame; its reservation stays burnt. */ }
}

function receiveKey(epoch, leaf, serial, rootKey) {
  const id = `${epoch}:${leaf}:${serial}`;
  const cached = recvKeys.get(id);
  if (cached) return { id, key: Promise.resolve(cached) }; // remember() re-touches it after authentication
  const pending = pendingDerivations.get(id);
  if (pending) return { id, key: pending };
  if (pendingDerivations.size >= MAX_DERIVATIONS) return null;
  const info = new Uint8Array(9);
  info.set(LMW2);
  new DataView(info.buffer).setUint32(4, serial);
  info[8] = 1;
  const derived = crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: KDF_SALT, info },
    rootKey, { name: 'AES-GCM', length: 128 }, false, ['decrypt']);
  pendingDerivations.set(id, derived);
  const done = () => { if (pendingDerivations.get(id) === derived) pendingDerivations.delete(id); };
  derived.then(done, done);
  return { id, key: derived };
}

function remember(id, key) {
  recvKeys.delete(id); // delete then set: the Map's insertion order is the LRU order
  recvKeys.set(id, key);
  while (recvKeys.size > KEY_CACHE_LIMIT) recvKeys.delete(recvKeys.keys().next().value);
}

async function decodeFunction(frame, controller, kind) {
  const started = generation;
  const shape = expectedShape(kind, frame.type);
  if (!receiving() || !shape) {
    dropStats[!receiving() ? 'notEnabled' : 'unknownType']++;
    return;
  }
  const length = frame.data.byteLength;
  if (length < 47 || length > MAX_WIRE) { dropStats.tooShort++; return; }
  const data = new Uint8Array(frame.data);
  if (!sameBytes(data.subarray(length - FOOTER.length), FOOTER)) { dropStats.badFooter++; return; }
  const header = data.subarray(length - WIRE_OVERHEAD, length - FOOTER.length);
  const payloadEnd = length - WIRE_OVERHEAD;
  if (header[0] !== 2 || header[1] !== 1 || header[2] !== shape.codec || header[3] !== shape.prefix
    || payloadEnd < shape.prefix + 16) {
    dropStats.badHeader++;
    return;
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const epoch = view.getBigUint64(4).toString();
  const leaf = view.getUint32(12);
  const serial = view.getUint32(16);
  const descriptor = descriptors.get(epoch);
  if (!descriptor) { dropStats.unknownEpoch++; return; }
  const rootKey = descriptor.roots.get(leaf);
  if (!rootKey) { dropStats.unknownLeaf++; return; } // not in the roster, or our own leaf
  const lookup = receiveKey(epoch, leaf, serial, rootKey);
  if (!lookup) { dropStats.saturated++; return; }
  try {
    const key = await lookup.key;
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: header.subarray(12), tagLength: 128,
        additionalData: buildAad(data.subarray(0, shape.prefix), header) },
      key, data.subarray(shape.prefix, payloadEnd));
    if (started !== generation || !receiving()) {
      dropStats.generationChanged++;
      return;
    }
    remember(lookup.id, key); // only an authenticated frame earns a cache slot
    const out = new Uint8Array(shape.prefix + plaintext.byteLength);
    out.set(data.subarray(0, shape.prefix));
    out.set(new Uint8Array(plaintext), shape.prefix);
    frame.data = out.buffer;
    dropStats.decoded++;
    controller.enqueue(frame);
  } catch { dropStats.authFailed++; /* Crypto failure drops the frame. */ }
}

// Validate an install's payload completely before any state changes. Throws on any defect.
function parseInstall(data) {
  const { descriptor, sendKey, serial, generation: installGeneration } = data;
  if (serial !== workerSerial) throw new Error('install serial does not match the bootstrap serial');
  if (typeof installGeneration !== 'bigint' || installGeneration < 0n) throw new Error('invalid install generation');
  const key = toBytes(sendKey);
  if (!key || key.length !== 16) throw new Error('invalid send key');
  if (!descriptor || typeof descriptor.epoch !== 'bigint' || descriptor.epoch < 0n || descriptor.epoch >= (1n << 64n)) {
    throw new Error('invalid descriptor epoch');
  }
  const hash = toBytes(descriptor.contextHash);
  if (!hash || hash.length !== 32) throw new Error('invalid context hash');
  if (!isU32(descriptor.selfLeaf) || !Array.isArray(descriptor.roster) || descriptor.roster.length > MAX_ROSTER
    || !Array.isArray(descriptor.roots)) {
    throw new Error('invalid descriptor');
  }
  const roster = new Set(descriptor.roster);
  if (roster.size !== descriptor.roster.length || !descriptor.roster.every(isU32) || !roster.has(descriptor.selfLeaf)) {
    throw new Error('invalid roster');
  }
  if (boundLeaf >= 0 && descriptor.selfLeaf !== boundLeaf) throw new Error('self leaf changed');
  const roots = new Map();
  for (const entry of descriptor.roots) {
    const root = entry && toBytes(entry.root);
    if (!entry || !isU32(entry.leaf) || entry.leaf === descriptor.selfLeaf || !roster.has(entry.leaf)
      || roots.has(entry.leaf) || !root || root.length !== 32) {
      throw new Error('invalid root entry');
    }
    roots.set(entry.leaf, root.slice());
  }
  if (roots.size !== roster.size - 1) throw new Error('roots must cover the roster except self');
  return { installGeneration, key: key.slice(), epoch: descriptor.epoch, hash: hash.slice(), roster, roots,
    selfLeaf: descriptor.selfLeaf, removal: data.removal === true };
}

async function install(data) {
  let parsed;
  try { parsed = parseInstall(data); } catch (error) { fail(error.message); return; }
  if (parsed.installGeneration < lastInstallGeneration) {
    reply({ operation: 'rejected', requestId: data.requestId, reason: 'stale generation' });
    return;
  }
  const epochKey = parsed.epoch.toString();
  const existing = descriptors.get(epochKey);
  if (existing && !parsed.removal) {
    if (!sameBytes(existing.hash, parsed.hash)) { fail('context hash conflict at an installed epoch'); return; }
    lastInstallGeneration = parsed.installGeneration;
    // Same epoch and hash: an idempotent acknowledgement. Nothing is imported or reset.
    reply({ operation: 'keyReady', requestId: data.requestId, generation: parsed.installGeneration, epoch: parsed.epoch });
    return;
  }
  if (parsed.epoch <= latestEpoch) { fail('refusing to activate an older epoch'); return; }
  const sendKey = await crypto.subtle.importKey('raw', parsed.key, 'AES-GCM', false, ['encrypt']);
  const roots = new Map();
  for (const [leaf, root] of parsed.roots) {
    roots.set(leaf, await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveKey']));
  }
  // Pauses cancel frame work and stale resumes, not serialized key imports. An
  // install never enables frames; a terminal wipe/failure still revokes it.
  if (phase !== 'BOUND') return;
  if (parsed.removal) {
    generation++; // in-flight decrypts and encrypts from before the removal may not complete
    descriptors.clear();
    recvKeys.clear();
  }
  boundLeaf = parsed.selfLeaf;
  descriptors.set(epochKey, { hash: parsed.hash, roots });
  while (descriptors.size > RETAINED_EPOCHS) {
    const oldest = [...descriptors.keys()].reduce((a, b) => (BigInt(a) < BigInt(b) ? a : b));
    descriptors.delete(oldest);
    for (const id of [...recvKeys.keys()]) if (id.startsWith(`${oldest}:`)) recvKeys.delete(id);
  }
  latestEpoch = parsed.epoch;
  send = { epoch: parsed.epoch, hash: parsed.hash, key: sendKey, attempts: 0, blocks: 0 };
  lastInstallGeneration = parsed.installGeneration;
  reply({ operation: 'keyReady', requestId: data.requestId, generation: parsed.installGeneration, epoch: parsed.epoch });
}

function onPortMessage(event) {
  const data = event.data || {};
  if (phase === 'DEAD') return Promise.resolve();
  switch (data.operation) {
    case 'stats':
      reply({ operation: 'stats', requestId: data.requestId, stats: { ...dropStats } });
      return Promise.resolve();
    case 'wipeKeys': // leave, removal of self, teardown: terminal
      phase = 'DEAD';
      generation++;
      wipeAll();
      return Promise.resolve();
    case 'setEnabled':
      if (!data.enabled) {
        paused = true;
        generation++;
        return Promise.resolve();
      }
      break;
    case 'install':
      break;
    default:
      reply({ operation: 'error', requestId: data.requestId, error: 'unsupported command' });
      return Promise.resolve();
  }
  const started = generation;
  keyUpdates = keyUpdates.then(async () => {
    if (phase !== 'BOUND') return;
    if (data.operation === 'install') await install(data);
    else if (started === generation) paused = false; // a later pause cancels this resume
  }).catch(error => fail(error.message));
  return keyUpdates;
}

// The one and only global control message is the bootstrap. A failed bootstrap spends
// the worker's single chance: it never becomes usable.
onmessage = (event) => {
  const data = event.data || {};
  if (data.operation !== 'bootstrap') {
    reply({ operation: 'error', error: 'global control message refused' });
    return Promise.resolve();
  }
  if (phase !== 'UNBOUND') {
    fail('second bootstrap refused');
    return Promise.resolve();
  }
  const extras = Object.keys(data).filter(name => !['operation', 'port', 'serial', 'requestId'].includes(name));
  if (extras.length || !isU32(data.serial) || !data.port || typeof data.port.postMessage !== 'function') {
    fail('invalid bootstrap');
    return Promise.resolve();
  }
  workerSerial = data.serial;
  port = data.port;
  port.onmessage = onPortMessage;
  phase = 'BOUND';
  return Promise.resolve();
};

onrtctransform = (event) => {
  const { readable, writable, options } = event.transformer;
  const run = options.operation === 'encode' ? encodeFunction : decodeFunction;
  const kind = options.kind;
  readable.pipeThrough(new TransformStream({ transform: (frame, controller) => run(frame, controller, kind) })).pipeTo(writable)
    .catch(error => reply({ operation: 'error', error: error.message }));
};
