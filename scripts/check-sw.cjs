// scripts/check-sw.cjs
const { readFileSync, existsSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const dist = join(__dirname, '../client/dist');
if (!existsSync(join(dist, 'sw.js'))) { console.error('run npm run build first'); process.exit(1); }
const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
const problems = [];

// Precache list must contain only static assets: no api, ws, room paths or crypto worker.
const urls = [...sw.matchAll(/url:\s*"([^"]+)"/g)].map(m => m[1]);
for (const u of urls) {
  if (/^(api|ws)(\/|$)/.test(u) || /^[A-Za-z0-9_-]{1,64}$/.test(u)) problems.push(`precache contains ${u}`);
  if (u === 'crypto-worker.js') problems.push('crypto-worker.js must not be precached');
}
if (!urls.some(u => u === 'index.html')) problems.push('index.html missing from precache');
// Workbox serialises the navigation denylist as `denylist:[/^\/api\//,/^\/ws/,...]`; both must be present.
const deny = /denylist:\[([^\]]*(?:\[[^\]]*\][^\]]*)*)\]/.exec(sw);
if (!deny || !deny[1].includes(String.raw`/^\/api\//`) || !deny[1].includes(String.raw`/^\/ws/`)) problems.push('navigation denylist must cover /api and /ws');
if (/registerRoute\([^)]*\/api/.test(sw)) problems.push('runtime route for /api present');
if (!readdirSync(dist).includes('manifest.webmanifest')) problems.push('manifest.webmanifest missing');
// FU-2: a new worker waits until a tab asks for it with SKIP_WAITING, so a deploy never reloads a call.
const skips = sw.match(/skipWaiting\(\)/g) ?? [];
if (skips.length !== 1 || !/SKIP_WAITING[^;]{0,40}skipWaiting\(\)/.test(sw)) problems.push('skipWaiting must run only on a SKIP_WAITING message');

if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log(`service worker ok (${urls.length} precached files)`);
