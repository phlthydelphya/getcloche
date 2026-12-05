// scripts/check-privacy.cjs
const { readFileSync, readdirSync, statSync, existsSync } = require('node:fs');
const { join, relative, sep } = require('node:path');

const root = join(__dirname, '..');
const problems = [];

function walk(dir, keep, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (['node_modules', 'pkg', 'pkg-node', 'dist', 'target'].includes(name)) continue;
    if (statSync(p).isDirectory()) walk(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}
const rel = p => relative(root, p).split(sep).join('/');
function scan(files, re, why) {
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (re.test(line)) problems.push(`${rel(f)}:${i + 1}: ${why}: ${line.trim()}`);
    });
  }
}

// 1. Browser storage APIs only in client/src/prefs.ts.
const storageRe = /\b(localStorage|sessionStorage|indexedDB|openDatabase)\b|document\.cookie|\bcaches\.(open|match|delete|keys|has)\b/;
const clientFiles = walk(join(root, 'client'), p =>
  /\.(ts|tsx|js)$/.test(p) && !/\.test\.(ts|tsx|cjs)$/.test(p) && !p.endsWith('vite.config.ts') &&
  rel(p) !== 'client/src/prefs.ts');
scan(clientFiles, storageRe, 'storage API outside src/prefs.ts');

// 2. Server logs must not carry identifiers.
const goFiles = walk(join(root, 'meet-signal'), p => p.endsWith('.go') && !p.endsWith('_test.go'));
scan(goFiles, /Printf\(.*\b(roomID|room\.ID|m\.ID|clientId|clientID|token|endpointID|meetingID)\b/, 'server log carries an identifier');

// 2b. Every server log call is on the allowlist (NOLOG-01).
const { auditGoSource, auditCompose, auditJul, auditRc } = require('./lib/log-audit.cjs');
problems.push(...auditGoSource(goFiles.map(p => ({ path: rel(p), text: readFileSync(p, 'utf8') }))));

// 2c. No container log is kept, the bridge's logging is off and its JVM writes no file (NOLOG-01).
problems.push(...auditCompose(readFileSync(join(root, 'docker-compose.yml'), 'utf8')));
const jul = join(root, 'jvb/logging.properties');
problems.push(...(existsSync(jul) ? auditJul(readFileSync(jul, 'utf8')) : ['jvb/logging.properties is missing (NOLOG-01)']));
const rc = join(root, 'jvb/videobridge.rc');
problems.push(...(existsSync(rc) ? auditRc(readFileSync(rc, 'utf8')) : ['jvb/videobridge.rc is missing (NOLOG-01)']));

// 3. The design system must not promise stateful, identity-retaining UI.
const designDocs = ['design/BRAND.md', 'design/cloche-ds/README.md', 'design/cloche-ds/SKILL.md']
  .map(p => join(root, p)).filter(existsSync);
scan(designDocs, /recent rooms|remember me|saved name|safety number/i, 'stateful UI in the design system');

if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('privacy checks passed');
