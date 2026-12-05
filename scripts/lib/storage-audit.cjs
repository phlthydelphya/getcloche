// Browser-storage audit for the Latch shell. Only the preference keys in client/src/prefs.ts may exist.
const ALLOWED = ['latch.pref.theme', 'latch.pref.volume', 'latch.pref.camera', 'latch.pref.mic', 'latch.pref.speaker'];

/** Returns a list of storage violations for the page's origin; empty means clean. */
async function auditStorage(page) {
  return page.evaluate(async allowed => {
    const bad = [];
    for (const k of Object.keys(localStorage)) if (!allowed.includes(k)) bad.push(`localStorage:${k}`);
    if (sessionStorage.length) bad.push('sessionStorage not empty');
    if (indexedDB.databases) for (const d of await indexedDB.databases()) bad.push(`indexedDB:${d.name}`);
    if (document.cookie) bad.push('cookies present');
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        const u = new URL(req.url);
        if (/^\/(api|ws)(\/|$)/.test(u.pathname) || /^\/[A-Za-z0-9_-]{1,64}$/.test(u.pathname)) bad.push(`caches:${u.pathname}`);
      }
    }
    return bad;
  }, ALLOWED);
}

module.exports = { auditStorage, ALLOWED };
