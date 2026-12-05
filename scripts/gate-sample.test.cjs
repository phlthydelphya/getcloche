'use strict';
// Tests for scripts/gate-sample.cjs. The end-to-end tests run the real sampler (PowerShell and
// all) against short stand-in commands through --command; nothing here starts the project gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const SAMPLER = path.join(__dirname, 'gate-sample.cjs');
const lib = require('./gate-sample.cjs');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSampler(sampleDir, command, extra = []) {
  return cp.spawnSync(process.execPath, [SAMPLER, '--sample-dir', sampleDir, '--interval-ms', '500', '--command', command, ...extra], {
    encoding: 'utf8', timeout: 180000,
  });
}

const rows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

test('stand-in run: host series, cadence, process table, environment and a no-timeout summary', () => {
  const work = tmp('gs-a-');
  const sleeper = path.join(work, 'sleeper.cjs');
  // A child node process that sleeps about 3 s, as the kit describes.
  fs.writeFileSync(sleeper, "setTimeout(function () { process.exit(0); }, 3000);\n");
  const dir = path.join(work, 'sample');
  const r = runSampler(dir, `"${process.execPath}" "${sleeper}"`);
  assert.equal(r.status, 0, `sampler exit ${r.status}: ${r.stderr}`);

  const host = rows(path.join(dir, 'host.csv'));
  assert.ok(host.length - 1 >= 2, `host series has ${host.length - 1} samples, need at least 2`);
  assert.match(host[0], /^tick,time_utc,mono_ms,gap_ms,tick_work_ms,cpu_pct,avail_mb,commit_mb,pages_in_per_s,disk_read_bps,defender_cpu_s,sampler_cpu_s,main_alive,forks_alive,other_vitest_procs$/);

  const results = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'));
  assert.equal(typeof results.cadence.achieved_median_ms, 'number', 'achieved cadence is recorded');
  assert.equal(results.cadence.booked_ms, 500);
  assert.ok(results.cadence.samples >= 2);

  const procs = rows(path.join(dir, 'processes.csv'));
  assert.ok(procs.some((l) => /,start,/.test(l)) && procs.some((l) => /,end,/.test(l)), 'process table has a start and an end snapshot');
  assert.ok(procs.some((l) => /,node,/.test(l)), 'the process table lists node by name');

  const env = JSON.parse(fs.readFileSync(path.join(dir, 'environment.json'), 'utf8'));
  assert.equal(env.node_version, process.version);
  assert.equal(typeof env.available_parallelism, 'number');
  assert.ok(env.os && typeof env.os.power_plan === 'string' && env.os.power_plan.length > 0, 'power plan recorded');
  assert.ok('parent_process_affinity_mask' in env.os);

  const summary = fs.readFileSync(path.join(dir, 'summary.txt'), 'utf8');
  assert.match(summary, /no timeout: no reading on H1 to H6/);
  assert.match(summary, /cadence: booked 500 ms, achieved median/);
  assert.equal(results.timeout.timed_out, false);
  assert.ok(fs.existsSync(path.join(dir, 'gate-logs')), 'the gate log directory exists');
  assert.ok(fs.existsSync(path.join(dir, 'sampler.ps1')), 'the sampler script that ran is kept');
});

test('a run whose child names vitest records the main process, its forks and the shell wall clock, and not another session\'s Vitest', () => {
  const work = tmp('gs-b-');
  // Someone else's Vitest run on the same host: not a descendant of the sampled command.
  const otherDir = path.join(work, 'other', 'node_modules', 'vitest');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'vitest.cjs'), 'setTimeout(function () { process.exit(0); }, 20000);\n');
  const other = cp.spawn(process.execPath, [path.join(otherDir, 'vitest.cjs'), 'run'], { stdio: 'ignore', windowsHide: true });
  try {
    const vdir = path.join(work, 'node_modules', 'vitest');
    fs.mkdirSync(path.join(vdir, 'dist', 'workers'), { recursive: true });
    const fork = path.join(vdir, 'dist', 'workers', 'forks.js');
    fs.writeFileSync(fork, 'const end = Date.now() + 3500; while (Date.now() < end) { Math.sqrt(Math.random()); }\n');
    const main = path.join(vdir, 'vitest.cjs');
    fs.writeFileSync(main, [
      "const { spawn } = require('node:child_process');",
      'let open = 2;',
      'for (let i = 0; i < 2; i++) {',
      "  spawn(process.execPath, [" + JSON.stringify(fork) + "], { stdio: 'ignore' }).on('exit', () => { if (--open === 0) process.exit(0); });",
      '}',
      '',
    ].join('\n'));
    const dir = path.join(work, 'sample');
    const r = runSampler(dir, `"${process.execPath}" "${main}" run`);
    assert.equal(r.status, 0, `sampler exit ${r.status}: ${r.stderr}`);

    const results = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'));
    assert.equal(results.shell_step.length, 1, 'one main process');
    assert.ok(results.shell_step[0].wall_clock_s >= 3, `shell wall clock ${results.shell_step[0].wall_clock_s}`);
    assert.equal(results.shell_step[0].exit_source, 'handle', 'exit time comes from the process handle');
    assert.equal(results.forks.seen, 2);
    const life = rows(path.join(dir, 'lifecycle.csv'));
    assert.equal(life.filter((l) => l.startsWith('fork,')).length, 2);
    const vit = rows(path.join(dir, 'vitest.csv'));
    assert.ok(vit.some((l) => l.startsWith('fork,')) && vit.some((l) => l.startsWith('main,')));
    assert.ok(!/forks\.js|vitest\.cjs/.test(fs.readFileSync(path.join(dir, 'vitest.csv'), 'utf8')), 'no command line is written');
    // The other session's process is load, not the gate's.
    assert.ok(results.other_vitest.max_at_once >= 1, 'the other Vitest process is counted as load');
    assert.ok(!life.some((l) => l.startsWith(`main,${other.pid},`)), 'the other Vitest process is not the gate\'s main process');
    assert.ok(vit.some((l) => l.startsWith(`other_main,`) && l.split(',')[3] === String(other.pid)), 'its rows carry the other_ role');
  } finally {
    other.kill();
  }
});

test('the sampler refuses a gate skip, an unknown argument and a non-empty sample directory', () => {
  assert.throws(() => lib.parseArgs(['--sample-dir', 'x', '--skip', 'shell']), /unknown argument --skip/);
  assert.throws(() => lib.parseArgs(['--sample-dir', 'x', '--allow-dirty']), /unknown argument/);
  assert.throws(() => lib.parseArgs([]), /--sample-dir is required/);
  assert.throws(() => lib.parseArgs(['--sample-dir', 'x', '--interval-ms', '50']), /between 200 and 10000/);
  const work = tmp('gs-c-');
  fs.writeFileSync(path.join(work, 'keep.txt'), 'record\n');
  const r = cp.spawnSync(process.execPath, [SAMPLER, '--sample-dir', work, '--command', 'node -v'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not empty/);
  assert.equal(fs.readFileSync(path.join(work, 'keep.txt'), 'utf8'), 'record\n');
});

// ----- the reading rule, on synthetic series -----

const T0 = Date.parse('2026-10-17T10:00:00.000Z');
const series = (n, f) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * 1000, ...f(i) }));
const base = (over) => ({
  fork: { startMs: T0, endMs: T0 + 62000 },
  forkRows: series(62, (i) => ({ cpu_s: i * 0.5 })),
  mainRows: series(62, (i) => ({ cpu_s: i * 0.1 })),
  familyRows: series(62, (i) => ({ pid: 1, cpu_s: i * 0.5 })),
  hostRows: series(62, () => ({ cpu_pct: 100, avail_mb: 3000, pages_in: 100, disk_bps: 1e6, defender_cpu_s: 0 })),
  nLogical: 12,
  ...over,
});

test('reading rule: steady fork CPU, host saturated by other processes -> H1 or H5', () => {
  const r = lib.readFork(base({}));
  assert.equal(r.applicable, true);
  assert.equal(r.supports.length, 1);
  assert.match(r.supports[0], /^H1 or H5/);
  assert.equal(r.h6_left_open, false);
  assert.ok(r.metrics.other_share_of_host_cpu > 0.9, 'family used 0.5 core of 12');
});

test('reading rule: host saturated by the Vitest family itself gives no H1 or H5 reading', () => {
  const family = Array.from({ length: 12 }, (_, p) => series(62, (i) => ({ pid: p, cpu_s: i * 1 }))).flat();
  const r = lib.readFork(base({ familyRows: family }));
  assert.ok(!r.supports.some((s) => /^H1/.test(s)));
  assert.equal(r.h6_left_open, true);
});

test('reading rule: low memory, many hard faults, flat fork -> H2', () => {
  const r = lib.readFork(base({
    forkRows: series(62, () => ({ cpu_s: 1 })),
    hostRows: series(62, () => ({ cpu_pct: 40, avail_mb: 500, pages_in: 9000, disk_bps: 1e6, defender_cpu_s: 0 })),
  }));
  assert.deepEqual(r.supports.map((s) => s.split(':')[0]), ['H2']);
});

test('reading rule: Defender CPU high -> H3', () => {
  const r = lib.readFork(base({
    hostRows: series(62, (i) => ({ cpu_pct: 30, avail_mb: 3000, pages_in: 100, disk_bps: 1e6, defender_cpu_s: i * 0.6 })),
  }));
  assert.ok(r.supports.some((s) => /^H3/.test(s)));
});

test('reading rule: flat fork while the main process is pinned -> H4', () => {
  const r = lib.readFork(base({
    forkRows: series(62, () => ({ cpu_s: 1 })),
    mainRows: series(62, (i) => ({ cpu_s: i * 1 })),
    hostRows: series(62, () => ({ cpu_pct: 30, avail_mb: 3000, pages_in: 100, disk_bps: 1e6, defender_cpu_s: 0 })),
  }));
  assert.deepEqual(r.supports.map((s) => s.split(':')[0]), ['H4']);
});

test('reading rule: nothing met leaves H6 open; too few samples is not applicable', () => {
  const quiet = lib.readFork(base({
    forkRows: series(62, (i) => ({ cpu_s: i * 0.1 })),
    hostRows: series(62, () => ({ cpu_pct: 30, avail_mb: 3000, pages_in: 100, disk_bps: 1e6, defender_cpu_s: 0 })),
  }));
  assert.equal(quiet.applicable, true);
  assert.equal(quiet.h6_left_open, true);
  const few = lib.readFork(base({ forkRows: series(2, (i) => ({ cpu_s: i })) }));
  assert.equal(few.applicable, false);
});

test('analysis of a recorded directory with a timeout applies the rule to the fork alive 55 s or longer', () => {
  const dir = tmp('gs-d-');
  fs.mkdirSync(path.join(dir, 'gate-logs'));
  const iso = (ms) => new Date(ms).toISOString();
  const host = ['tick,time_utc,mono_ms,gap_ms,tick_work_ms,cpu_pct,avail_mb,commit_mb,pages_in_per_s,disk_read_bps,defender_cpu_s,sampler_cpu_s,main_alive,forks_alive'];
  const vit = ['role,time_utc,mono_ms,pid,ppid,start_utc,cpu_s,ws_mb,threads,handles'];
  for (let i = 0; i < 65; i++) {
    host.push(`${i + 1},${iso(T0 + i * 1000)},${i * 1000},${i ? 1000 : ''},200,100,3000,9000,100,1000000,${i * 0.01},${i * 0.05},1,1`);
    vit.push(`fork,${iso(T0 + i * 1000)},${i * 1000},500,400,${iso(T0)},${(i * 0.5).toFixed(2)},300,10,200`);
    vit.push(`main,${iso(T0 + i * 1000)},${i * 1000},400,300,${iso(T0 - 5000)},${(i * 0.1).toFixed(2)},300,10,200`);
  }
  fs.writeFileSync(path.join(dir, 'host.csv'), `${host.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'vitest.csv'), `${vit.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'lifecycle.csv'), [
    'role,pid,ppid,start_utc,first_seen_utc,exit_utc,exit_source,final_cpu_s,lifetime_s,flag_alive_ge_flag_s',
    `fork,500,400,${iso(T0)},${iso(T0)},${iso(T0 + 64000)},handle,32,64,true`,
    `main,400,300,${iso(T0 - 5000)},${iso(T0)},${iso(T0 + 65000)},handle,6,70,true`,
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'processes.csv'), 'snapshot,time_utc,kind,name,pid,cpu_s,ws_mb\n');
  fs.writeFileSync(path.join(dir, 'gate-logs', 'shell.log'), 'Error: [vitest-pool]: Failed to start forks worker for test files x.\nCaused by: Error: [vitest-pool-runner]: Timeout waiting for worker to respond\n');
  const a = lib.analyse(dir, { intervalMs: 1000, logicalCpus: 12, orchestratorCpuS: 0.5 });
  assert.equal(a.timeout.timed_out, true);
  assert.equal(a.forks.flagged_alive_ge_flag_s.length, 1);
  assert.equal(a.readings.length, 1);
  assert.match(a.readings[0].reading.supports[0], /^H1 or H5/);
  assert.equal(a.shell_step[0].wall_clock_s, 70);
  const text = lib.summaryText({ label: '', commit: 'abc', tree: 't', commandKind: 'k', exitCode: 1, startedUtc: 's', endedUtc: 'e', gateResultLine: null }, a);
  assert.ok(!/no timeout: no reading/.test(text));
  assert.match(text, /supports H1 or H5/);
});

test('reading rule: each condition is required, so a single missing condition gives no reading', () => {
  const quietHost = (over) => series(62, () => ({ cpu_pct: 30, avail_mb: 3000, pages_in: 100, disk_bps: 1e6, defender_cpu_s: 0, ...over }));
  // Fork flat and the main process idle: no H4.
  const idleMain = lib.readFork(base({ forkRows: series(62, () => ({ cpu_s: 1 })), hostRows: quietHost({}) }));
  assert.ok(!idleMain.supports.some((s) => /^H4/.test(s)));
  // Fork growing but the host not saturated: no H1 or H5.
  const notSaturated = lib.readFork(base({ hostRows: quietHost({}) }));
  assert.ok(!notSaturated.supports.some((s) => /^H1/.test(s)));
  // Low memory and many faults but the fork is growing: no H2.
  const growing = lib.readFork(base({ hostRows: quietHost({ avail_mb: 500, pages_in: 9000 }) }));
  assert.ok(!growing.supports.some((s) => /^H2/.test(s)));
  // Fork flat, many faults, memory fine: no H2.
  const memoryFine = lib.readFork(base({ forkRows: series(62, () => ({ cpu_s: 1 })), hostRows: quietHost({ pages_in: 9000 }) }));
  assert.ok(!memoryFine.supports.some((s) => /^H2/.test(s)));
});
