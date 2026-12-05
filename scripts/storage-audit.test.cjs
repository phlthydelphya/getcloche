const { test } = require('node:test');
const assert = require('node:assert/strict');
const { auditStorage } = require('./lib/storage-audit.cjs');

// Fake Playwright page: runs the evaluated function against stubbed browser globals.
function fakePage({ local = {}, session = 0, dbs = [], cookie = '', caches = {} } = {}) {
  const globals = {
    localStorage: local,
    sessionStorage: { length: session },
    indexedDB: { databases: async () => dbs.map(name => ({ name })) },
    document: { cookie },
    caches: {
      keys: async () => Object.keys(caches),
      open: async n => ({ keys: async () => caches[n].map(url => ({ url })) }),
    },
  };
  return {
    async evaluate(fn, arg) {
      const saved = {};
      for (const k of Object.keys(globals)) {
        saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
        Object.defineProperty(globalThis, k, { value: globals[k], configurable: true, writable: true });
      }
      try { return await fn(arg); } finally {
        for (const k of Object.keys(globals)) {
          if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k];
        }
      }
    },
  };
}

test('empty storage and allowlisted prefs are clean', async () => {
  assert.deepEqual(await auditStorage(fakePage()), []);
  assert.deepEqual(await auditStorage(fakePage({ local: { 'latch.pref.theme': 'x', 'latch.pref.volume': '1' } })), []);
  assert.deepEqual(await auditStorage(fakePage({ local: {
    'latch.pref.camera': 'c', 'latch.pref.mic': 'm', 'latch.pref.speaker': 's',
  } })), []);
});

test('unlisted localStorage key, sessionStorage, IndexedDB and cookies are reported', async () => {
  const bad = await auditStorage(fakePage({ local: { deviceId: 'a' }, session: 1, dbs: ['db1'], cookie: 'a=b' }));
  assert.deepEqual(bad, ['localStorage:deviceId', 'sessionStorage not empty', 'indexedDB:db1', 'cookies present']);
});

test('cache entries for /api, /ws and room-shaped paths are reported; shell assets are not', async () => {
  const base = 'http://x.test';
  const bad = await auditStorage(fakePage({ caches: { c: [
    `${base}/api/rooms/abc/meta`, `${base}/ws`, `${base}/some-room`,
    `${base}/assets/app.js`, `${base}/`, `${base}/offline`,
  ] } }));
  assert.deepEqual(bad, ['caches:/api/rooms/abc/meta', 'caches:/ws', 'caches:/some-room', 'caches:/offline']);
});

test('invite credentials and secret tokens in localStorage or sessionStorage are reported', async () => {
  const bad = await auditStorage(fakePage({
    local: {
      'latch.inviteId': 'test-inv-id-1234567890',
      'latch.inviteSecret': 'test-inv-sec-1234567890123456789012345678901',
    },
    session: 1,
  }));
  assert.deepEqual(bad, [
    'localStorage:latch.inviteId',
    'localStorage:latch.inviteSecret',
    'sessionStorage not empty',
  ]);
});
