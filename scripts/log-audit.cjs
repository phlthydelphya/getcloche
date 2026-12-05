#!/usr/bin/env node
'use strict';
// NOLOG-01 live audit. Run it after a real call on a stack brought up WITHOUT
// docker-compose.test.yml:
//   node scripts/log-audit.cjs --stack latch-check
// To count what a captured log holds (counts only, never the addresses):
//   node scripts/log-audit.cjs --scan <file>
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { auditJul, auditJvmArgs, auditJvmEnv, scanLogText } = require('./lib/log-audit.cjs');

function run(cmd, args) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

function auditStack(project) {
  const problems = [];
  for (const service of ['jvb', 'meet-signal']) {
    const id = run('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`, '--filter', `label=com.docker.compose.service=${service}`]).out.trim();
    if (!id) { problems.push(`${service}: no running container in project ${project}`); continue; }
    const type = run('docker', ['inspect', '--format', '{{.HostConfig.LogConfig.Type}}', id]).out.trim();
    if (type !== 'none') problems.push(`${service}: log driver is ${type || 'unknown'}, want none`);
    if (run('docker', ['inspect', '--format', '{{.LogPath}}', id]).out.trim() !== '') problems.push(`${service}: the daemon keeps a log file for this container`);
    const logs = run('docker', ['logs', id]);
    if (logs.ok || !/does not support reading/.test(logs.out)) problems.push(`${service}: docker logs returned output; want "configured logging driver does not support reading"`);
    if (service !== 'jvb') continue;
    const rendered = run('docker', ['exec', id, 'cat', '/config/logging.properties']);
    if (!rendered.ok) problems.push('jvb: could not read the rendered /config/logging.properties');
    else problems.push(...auditJul(rendered.out).map((p) => `jvb, rendered in the container: ${p}`));
    // The running JVM's arguments: its five dump, report and counter files are off.
    const args = run('docker', ['exec', id, 'sh', '-c', 'tr "\\0" "\\n" < /proc/$(pgrep -o java)/cmdline']);
    if (!args.ok || !args.out.trim()) problems.push("jvb: could not read the running JVM's arguments");
    else problems.push(...auditJvmArgs(args.out.split('\n')));
    // Its environment, read as the JVM's own user: root in the container is refused the file.
    const env = run('docker', ['exec', '-u', 'jvb', id, 'sh', '-c', 'tr "\\0" "\\n" < /proc/$(pgrep -o java)/environ']);
    if (!env.ok || !env.out.trim()) problems.push("jvb: could not read the running JVM's environment");
    else problems.push(...auditJvmEnv(env.out.split('\n')));
    // Log, dump and report files written since the container started (the rendered file is written at start).
    const files = run('docker', ['exec', id, 'sh', '-c', "find / -xdev -type f \\( -name '*.log' -o -name '*.log.*' -o -path '/var/log/jitsi/*' -o -name '*.hprof' -o -name 'hs_err*' -o -name 'core' -o -name 'core.*' -o -path '/tmp/hsperfdata_*/*' \\) -newer /config/logging.properties 2>/dev/null | wc -l"]);
    if (files.out.trim() !== '0') problems.push(`jvb: ${files.out.trim() || 'an unknown number of'} log, dump or report file(s) written inside the container; want 0`);
  }
  return problems;
}

function main([flag, value]) {
  if (flag === '--scan' && value) {
    const r = scanLogText(readFileSync(value, 'utf8'));
    console.log(`lines ${r.lines}, lines with an address ${r.addressLines}, distinct addresses ${r.distinctAddresses}`);
    process.exit(r.addressLines ? 1 : 0);
  }
  if (flag === '--stack' && value) {
    const problems = auditStack(value);
    if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
    console.log(`log audit passed: ${value} keeps no container log, the bridge's logging is off and its JVM writes no file`);
    return;
  }
  console.error('usage: log-audit.cjs --stack <compose project> | --scan <log file>');
  process.exit(2);
}

main(process.argv.slice(2));
