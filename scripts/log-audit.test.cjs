'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scanLogText, auditGoSource, GO_LOG_ALLOW, auditCompose, auditJul, auditRc, auditJvmArgs, auditJvmEnv } = require('./lib/log-audit.cjs');
const { laneFor } = require('./lib/gate-lanes.cjs');

test('L1: the scanner counts address lines and never returns the addresses', () => {
  const r = scanLogText('JVB INFO: Pair succeeded 203.0.113.7:50000 -> 198.51.100.2:10000\nmember left\n\nremote [2001:db8::1]:443\n');
  assert.deepEqual(r, { lines: 3, addressLines: 2, distinctAddresses: 3 });
  assert.equal(JSON.stringify(r).includes('203.0.113.7'), false);
});

test('L2: clock times and Docker stamps are not addresses', () => {
  const r = scanLogText('2026-10-04T04:43:08.123456789Z meet-signal 2026/10/04 04:43:08.123456 member left\n');
  assert.deepEqual(r, { lines: 1, addressLines: 0, distinctAddresses: 0 });
});

test('L3: a log call that is not on the allowlist is reported with its place', () => {
  const text = 'package signal\n\nfunc f() {\n\th.log.Printf("joined %s", m.ID)\n}\n';
  assert.deepEqual(auditGoSource([{ path: 'meet-signal/internal/signal/x.go', text }]), [
    'meet-signal/internal/signal/x.go:4: server log call is not on the allowlist: h.log.Printf("joined %s", m.ID)',
  ]);
});

test('L4: every allowlisted call passes, and so does building SDP into a buffer', () => {
  const text = `${GO_LOG_ALLOW.map((l) => `\t${l}`).join('\n')}\n\tfmt.Fprintf(&b, "a=ssrc:%d cname:mixedmslabel\\r\\n", audioSSRC)\n\treturn fmt.Sprintf("%d", n)\n`;
  assert.deepEqual(auditGoSource([{ path: 'a.go', text }]), []);
});

test('L5: writing straight to stdout or stderr, with println, or with a builtin panic, is a log call', () => {
  const text = '\tfmt.Fprintf(os.Stderr, "peer %s", r.RemoteAddr)\n\tprintln(roomID)\n\tfmt.Println(m.ID)\n\tpanic(fmt.Sprintf("room %s", roomID))\n';
  assert.equal(auditGoSource([{ path: 'a.go', text }]).length, 4);
});

test('L6: the log audit files are in the red lane', () => {
  for (const p of ['scripts/log-audit.cjs', 'scripts/log-audit.test.cjs', 'scripts/lib/log-audit.cjs']) {
    assert.equal(laneFor(p).lane, 'red', p);
  }
});

const GOOD_COMPOSE = `name: latch

services:
  jvb:
    image: jitsi/jvb:stable-10741
    volumes:
      - ./jvb/custom-jvb.conf:/config/custom-jvb.conf
      - ./jvb/logging.properties:/defaults/logging.properties:ro
      - ./jvb/videobridge.rc:/usr/share/jitsi-videobridge/lib/videobridge.rc:ro
    expose:
      - "8080"
    ports:
      - "\${JVB_PORT:-10000}:\${JVB_PORT:-10000}/udp"
    logging:
      driver: "none"

  meet-signal:
    ports:
      - "\${HTTP_PORT:-8080}:8080"
    logging:
      driver: "none"
`;

test('L7: the shipped compose file passes as written', () => {
  assert.deepEqual(auditCompose(GOOD_COMPOSE), []);
});

test('L8: each control missing from the compose file is reported', () => {
  const noDriver = GOOD_COMPOSE.replace('    logging:\n      driver: "none"\n\n  meet-signal', '\n  meet-signal');
  assert.deepEqual(auditCompose(noDriver), ['docker-compose.yml: jvb must set logging driver "none" (NOLOG-01)']);
  const jsonFile = GOOD_COMPOSE.replace(/driver: "none"\n$/, 'driver: json-file\n');
  assert.deepEqual(auditCompose(jsonFile), ['docker-compose.yml: meet-signal must set logging driver "none" (NOLOG-01)']);
  const noMount = GOOD_COMPOSE.replace('      - ./jvb/logging.properties:/defaults/logging.properties:ro\n', '');
  assert.deepEqual(auditCompose(noMount), ['docker-compose.yml: jvb must mount ./jvb/logging.properties at /defaults/logging.properties (NOLOG-01)']);
  const noRc = GOOD_COMPOSE.replace('      - ./jvb/videobridge.rc:/usr/share/jitsi-videobridge/lib/videobridge.rc:ro\n', '');
  assert.deepEqual(auditCompose(noRc), ['docker-compose.yml: jvb must mount ./jvb/videobridge.rc at /usr/share/jitsi-videobridge/lib/videobridge.rc (NOLOG-01)']);
  const logFile = GOOD_COMPOSE.replace('    image: jitsi/jvb:stable-10741\n', '    image: jitsi/jvb:stable-10741\n    environment:\n      JVB_LOG_FILE: /config/jvb.log\n');
  assert.deepEqual(auditCompose(logFile), ['docker-compose.yml: jvb must not set JVB_LOG_FILE or SENTRY_DSN (NOLOG-01)']);
  const rest = GOOD_COMPOSE.replace('      - "${JVB_PORT:-10000}:${JVB_PORT:-10000}/udp"\n', '      - "${JVB_PORT:-10000}:${JVB_PORT:-10000}/udp"\n      - "18080:8080"\n');
  assert.deepEqual(auditCompose(rest), ['docker-compose.yml: jvb must not publish its REST port 8080 (NOLOG-01)']);
});

test('L9: the bridge logging file must be exactly off', () => {
  assert.deepEqual(auditJul('# comment\nhandlers=\n.level=OFF\n'), []);
  for (const bad of ['handlers=\n.level=INFO\n', 'handlers=java.util.logging.ConsoleHandler\n.level=OFF\n', 'handlers=\n.level=OFF\norg.ice4j.level=INFO\n', '']) {
    assert.equal(auditJul(bad).length, 1, JSON.stringify(bad));
  }
});

const RC = 'JAVA_SYS_PROPS="$JAVA_SYS_PROPS -XX:-HeapDumpOnOutOfMemoryError -XX:+ErrorFileToStderr -XX:-UsePerfData -XX:-CreateCoredumpOnCrash -XX:-DumpReplayDataOnError"';

test('L10: the bridge start file must switch off the five JVM files, with LF endings', () => {
  assert.deepEqual(auditRc(`# comment\n${RC}\n`), []);
  for (const bad of [RC.replace(' -XX:-HeapDumpOnOutOfMemoryError', ''), RC.replace(' -XX:-CreateCoredumpOnCrash', ''), RC.replace('-XX:+ErrorFileToStderr', '-XX:-ErrorFileToStderr'), `${RC}\nVIDEOBRIDGE_DEBUG_OPTIONS="-Xdebug"`, `${RC}\r\n`, '']) {
    assert.equal(auditRc(`${bad}\n`).length, 1, JSON.stringify(bad));
  }
});

test('L11: the running JVM must have each of the five files off, and the last flag wins', () => {
  // The image's own flags (jvb.sh:22) come first; videobridge.rc's come later.
  const image = ['java', '-Xmx3072m', '-XX:+UseG1GC', '-XX:+HeapDumpOnOutOfMemoryError', '-XX:HeapDumpPath=/tmp'];
  const ours = ['-XX:-HeapDumpOnOutOfMemoryError', '-XX:+ErrorFileToStderr', '-XX:-UsePerfData', '-XX:-CreateCoredumpOnCrash', '-XX:-DumpReplayDataOnError'];
  assert.deepEqual(auditJvmArgs([...image, ...ours, '-cp', 'x', 'org.jitsi.videobridge.MainKt']), []);
  assert.deepEqual(auditJvmArgs(image), [
    'jvb: the running JVM lacks -XX:-HeapDumpOnOutOfMemoryError, or a later flag undoes it (NOLOG-01)',
    'jvb: the running JVM lacks -XX:+ErrorFileToStderr, or a later flag undoes it (NOLOG-01)',
    'jvb: the running JVM lacks -XX:-UsePerfData, or a later flag undoes it (NOLOG-01)',
    'jvb: the running JVM lacks -XX:-CreateCoredumpOnCrash, or a later flag undoes it (NOLOG-01)',
    'jvb: the running JVM lacks -XX:-DumpReplayDataOnError, or a later flag undoes it (NOLOG-01)',
  ]);
  assert.deepEqual(auditJvmArgs([...ours, ...image]), ['jvb: the running JVM lacks -XX:-HeapDumpOnOutOfMemoryError, or a later flag undoes it (NOLOG-01)']);
});

test('L12: the running JVM must not have _JAVA_OPTIONS, which beats its arguments', () => {
  // JAVA_TOOL_OPTIONS and JDK_JAVA_OPTIONS lose to the command line (E23); _JAVA_OPTIONS wins.
  assert.deepEqual(auditJvmEnv(['PATH=/usr/bin', 'JAVA_TOOL_OPTIONS=-Xmx1g', 'MY_JAVA_OPTIONS=x', '']), []);
  assert.deepEqual(auditJvmEnv(['PATH=/usr/bin', '_JAVA_OPTIONS=-XX:+HeapDumpOnOutOfMemoryError']), ['jvb: the running JVM has _JAVA_OPTIONS set, which overrides its arguments (NOLOG-01)']);
});
