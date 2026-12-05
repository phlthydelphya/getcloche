'use strict';
// NOLOG-01: what the servers may write about a call, which is nothing. Pure
// functions: scripts/check-privacy.cjs runs the static audits and
// scripts/log-audit.cjs the live one.

// IPv4, IPv6 with four or more groups, or IPv6 with "::". A clock time has two colons.
const ADDRESS = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}\b/gi;

// Counts only. The addresses are never returned or printed.
function scanLogText(text) {
  const seen = new Set();
  let lines = 0;
  let addressLines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    lines++;
    const hits = line.match(ADDRESS);
    if (!hits) continue;
    addressLines++;
    for (const h of hits) seen.add(h.toLowerCase());
  }
  return { lines, addressLines, distinctAddresses: seen.size };
}

// Every line the Go service may write, as exact source text. A log call that is
// not listed fails the audit. Startup lines name configuration. Fault lines are
// fixed text; one carries a closed-enum reason and a small count.
const GO_LOG_ALLOW = [
  'logger := log.New(os.Stdout, "meet-signal ", log.LstdFlags|log.Lmicroseconds)',
  'log.Fatal(err)',
  'logger.Printf("listening on %s (JVB at %s, static %s, share slots %d, tls %t, fips140 enabled %t module %s)",',
  'log.Fatal(srv.ListenAndServe())',
  'log.Fatal(srv.ListenAndServeTLS("", ""))',
  'logger.Printf("JVB healthy at %s", jvbURL)',
  'logger.Printf("warning: JVB not healthy after 90s, starting anyway")',
  'logger.Printf("waiting for JVB at %s ...", jvbURL)',
  'h.log.Printf("expire endpoint failed")',
  'h.log.Printf("expire conference failed")',
  'h.log.Printf("send queue full, kicking member")',
  'h.log.Printf("answer rejected: reason=%s count=%d", reason, m.answerRejects)',
  'h.log.Printf("message rejected")',
  // A builtin panic outside a handler is written to stderr by the Go runtime.
  // The three in the tree carry a rand.Read or json.Marshal error.
  'panic(err)',
  // The next three are removed by Task 3.
  'h.log.Printf("room closed")',
  'h.log.Printf("member left")',
  'h.log.Printf("upgrade: %v", err)',
];

const GO_LOG_CALL = /\.(?:Print|Printf|Println|Fatal|Fatalf|Fatalln|Panic|Panicf|Panicln)\(|\bslog\.|\bprintln\(|\bprint\(|\bpanic\(|\bos\.Std(?:err|out)\b/;

// files: [{ path, text }] of non-test Go source.
function auditGoSource(files) {
  const problems = [];
  for (const { path, text } of files) {
    text.replace(/\r/g, '').split('\n').forEach((line, i) => {
      const src = line.trim();
      if (src.startsWith('//') || !GO_LOG_CALL.test(src)) return;
      if (!GO_LOG_ALLOW.includes(src)) problems.push(`${path}:${i + 1}: server log call is not on the allowlist: ${src}`);
    });
  }
  return problems;
}

// The lines of one service's block in a compose file (4+ spaces of indent).
function serviceBlock(composeText, name) {
  const lines = composeText.replace(/\r/g, '').split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {0,2}\S/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

// The shipped compose file: no container log is kept, and the bridge's logging is off.
function auditCompose(composeText) {
  const problems = [];
  for (const name of ['jvb', 'meet-signal']) {
    const block = serviceBlock(composeText, name);
    if (block == null) { problems.push(`docker-compose.yml: service ${name} not found (NOLOG-01)`); continue; }
    if (!/^ {4}logging:\n {6}driver: "none"$/m.test(block)) problems.push(`docker-compose.yml: ${name} must set logging driver "none" (NOLOG-01)`);
    if (/\b(?:JVB_LOG_FILE|SENTRY_DSN)\b/.test(block)) problems.push(`docker-compose.yml: ${name} must not set JVB_LOG_FILE or SENTRY_DSN (NOLOG-01)`);
  }
  const jvb = serviceBlock(composeText, 'jvb') || '';
  if (!/^ {6}- \.\/jvb\/logging\.properties:\/defaults\/logging\.properties:ro$/m.test(jvb)) problems.push('docker-compose.yml: jvb must mount ./jvb/logging.properties at /defaults/logging.properties (NOLOG-01)');
  if (!/^ {6}- \.\/jvb\/videobridge\.rc:\/usr\/share\/jitsi-videobridge\/lib\/videobridge\.rc:ro$/m.test(jvb)) problems.push('docker-compose.yml: jvb must mount ./jvb/videobridge.rc at /usr/share/jitsi-videobridge/lib/videobridge.rc (NOLOG-01)');
  if (/^ {6}- "?[^\n]*:8080"?$/m.test(jvb)) problems.push('docker-compose.yml: jvb must not publish its REST port 8080 (NOLOG-01)');
  return problems;
}

// The bridge's java.util.logging file: no handlers, root level OFF, nothing else.
function auditJul(text) {
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return JSON.stringify(lines) === JSON.stringify(['handlers=', '.level=OFF'])
    ? []
    : ['jvb/logging.properties must be exactly "handlers=" and ".level=OFF" (NOLOG-01)'];
}

// The five files the bridge's JVM would otherwise write: a heap dump on an
// out-of-memory error (the image's jvb.sh asks for one in /tmp), an error
// report on a crash, a performance-counter file while it runs, a core dump
// on a crash where the host allows one, and a compiler replay file.
const JVM_OFF = ['-XX:-HeapDumpOnOutOfMemoryError', '-XX:+ErrorFileToStderr', '-XX:-UsePerfData', '-XX:-CreateCoredumpOnCrash', '-XX:-DumpReplayDataOnError'];
const RC_LINE = `JAVA_SYS_PROPS="$JAVA_SYS_PROPS ${JVM_OFF.join(' ')}"`;

// jvb/videobridge.rc: that one line, nothing else, LF endings. The image's
// start script sources it; a CR joins the last flag and the JVM never starts.
function auditRc(text) {
  if (text.includes('\r')) return ['jvb/videobridge.rc must have LF line endings (NOLOG-01)'];
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return JSON.stringify(lines) === JSON.stringify([RC_LINE])
    ? []
    : [`jvb/videobridge.rc must be exactly: ${RC_LINE} (NOLOG-01)`];
}

// The running JVM's arguments, one per element. For each flag the last +/- wins.
function auditJvmArgs(args) {
  const problems = [];
  for (const want of JVM_OFF) {
    const name = want.slice(5);
    const last = args.filter((a) => a === `-XX:+${name}` || a === `-XX:-${name}`).pop();
    if (last !== want) problems.push(`jvb: the running JVM lacks ${want}, or a later flag undoes it (NOLOG-01)`);
  }
  return problems;
}

// The running JVM's environment, one NAME=value per element. The JVM reads
// _JAVA_OPTIONS after its command line, so a flag there undoes JVM_OFF and
// never shows in the arguments.
function auditJvmEnv(env) {
  return env.some((e) => e.startsWith('_JAVA_OPTIONS='))
    ? ['jvb: the running JVM has _JAVA_OPTIONS set, which overrides its arguments (NOLOG-01)']
    : [];
}

module.exports = { scanLogText, auditGoSource, GO_LOG_ALLOW, auditCompose, auditJul, auditRc, auditJvmArgs, auditJvmEnv };
