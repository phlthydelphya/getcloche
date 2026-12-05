#!/usr/bin/env node
'use strict';
// GATE-FLAKE-1 sampler: runs the unchanged project gate as a child and records, from outside,
// what the host and the Vitest processes were doing while it ran.
//
// It is an observer. It changes no timeout, retry, test, assertion, worker count, pool, Vitest
// config or gate step, and it never passes --skip or --allow-dirty (rule 4 of the directive).
// The gate is started exactly as `npm run gate -- --log-dir <sample-dir>/gate-logs`.
//
// usage: node scripts/gate-sample.cjs --sample-dir <dir> [--interval-ms 1000] [--label <text>]
//          [--command <shell command>]   (tests only: replaces `npm run gate`)
// Details: scripts/gate-sample.md. Reading rule: READING_RULE below, fixed before any run.
//
// SE3: no command line, path argument, environment variable, user name or address is written
// for any process. Processes are recorded by name only. A command line is matched in memory to
// find the Vitest processes and then dropped.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SAMPLER_VERSION = 1;
const USAGE = [
  'usage: node scripts/gate-sample.cjs --sample-dir <dir> [--interval-ms 1000] [--label <text>] [--max-minutes 120]',
  '  runs `npm run gate -- --log-dir <dir>/gate-logs` (unchanged, no --skip) and samples the host and Vitest around it.',
  '  --command <cmd> replaces the gate for tests only. See scripts/gate-sample.md.',
  '',
].join('\n');

// The reading rule for each timed-out fork (analysis of 2026-10-17, section (d) item 9). The
// analysis names the five readings but gives no numbers; these thresholds are this tool's
// choice, fixed here before the first diagnostic run, and are UNVERIFIED as calibrations (no
// passing and failing run has been measured with them). A change to a number is a change to the
// rule and is recorded in the usage note. They are written into every results.json.
const READING_RULE = Object.freeze({
  window_s: 60, // the start window of Vitest 5.0.1 (START_TIMEOUT = 6e4), counted from fork creation
  flag_s: 55, // a fork alive at least this long is flagged
  fork_growing_min_cores: 0.2, // fork CPU seconds per second at or above this: steady growth
  fork_flat_max_cores: 0.05, // below this: flat
  host_saturated_median_pct: 90, // median host CPU in the window at or above this: saturated
  other_share_min: 0.5, // share of host CPU not used by Vitest processes: "mostly by other processes"
  low_avail_mb: 1024, // minimum available memory in the window below this: low
  high_pages_in_per_s: 2000, // median hard page faults per second at or above this: high
  defender_high_cores: 0.25, // Defender CPU seconds per second at or above this: high
  disk_high_read_bps: 100 * 1024 * 1024, // median disk read bytes per second at or above this: high
  main_pinned_min_cores: 0.9, // main Vitest CPU seconds per second at or above this: pinned
});

// ---------------------------------------------------------------------------------------------
// The PowerShell sampler. Embedded so the tool is one file; the exact text that ran is written to
// <sample-dir>/sampler.ps1. No backtick and no dollar-brace sequence may appear in it.
const PS_SAMPLER = String.raw`
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [Parameter(Mandatory = $true)][string]$StopFile,
  [Parameter(Mandatory = $true)][string]$ReadyFile,
  [Parameter(Mandatory = $true)][string]$RootFile,
  [int]$IntervalMs = 1000,
  [int]$MaxMinutes = 120,
  [int]$SnapshotEverySec = 10,
  [int]$FlagSec = 55,
  [int]$ParentPid = 0
)
$ErrorActionPreference = 'Stop'
$nl = [string][char]10
$enc = New-Object System.Text.UTF8Encoding($false)
function Iso($d) { $d.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
function Open-Writer($name, $header) {
  $w = New-Object System.IO.StreamWriter((Join-Path $OutDir $name), $false, $enc)
  $w.NewLine = $nl
  $w.AutoFlush = $true
  $w.WriteLine($header)
  return $w
}
$hostW = Open-Writer 'host.csv' 'tick,time_utc,mono_ms,gap_ms,tick_work_ms,cpu_pct,avail_mb,commit_mb,pages_in_per_s,disk_read_bps,defender_cpu_s,sampler_cpu_s,main_alive,forks_alive,other_vitest_procs'
$vitW = Open-Writer 'vitest.csv' 'role,time_utc,mono_ms,pid,ppid,start_utc,cpu_s,ws_mb,threads,handles'
$lifeW = Open-Writer 'lifecycle.csv' 'role,pid,ppid,start_utc,first_seen_utc,exit_utc,exit_source,final_cpu_s,lifetime_s,flag_alive_ge_flag_s'
$procW = Open-Writer 'processes.csv' 'snapshot,time_utc,kind,name,pid,cpu_s,ws_mb'
$logW = Open-Writer 'sampler.log' 'time_utc,event,detail'
function Log($ev, $detail) { $logW.WriteLine((Iso ([DateTime]::UtcNow)) + ',' + $ev + ',' + $detail) }

$clock = [System.Diagnostics.Stopwatch]::StartNew()

# Process handles for exact exit times and final CPU. System.Diagnostics.Process cannot give the
# exit time of a process it did not start, so the Win32 calls are used directly.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GsK {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
}
"@

# Counters. A counter that cannot be created or read is logged by name and left blank; a blank is
# never replaced by a made-up value.
$counters = @{}
$counterSpec = [ordered]@{
  cpu = @('Processor', '% Processor Time', '_Total')
  avail = @('Memory', 'Available MBytes', '')
  commit = @('Memory', 'Committed Bytes', '')
  pages = @('Memory', 'Pages Input/sec', '')
  disk = @('PhysicalDisk', 'Disk Read Bytes/sec', '_Total')
}
foreach ($k in $counterSpec.Keys) {
  $s = $counterSpec[$k]
  try {
    if ($s[2] -ne '') { $c = New-Object System.Diagnostics.PerformanceCounter($s[0], $s[1], $s[2]) }
    else { $c = New-Object System.Diagnostics.PerformanceCounter($s[0], $s[1]) }
    $null = $c.NextValue()
    $counters[$k] = $c
  } catch {
    $counters[$k] = $null
    Log 'counter_unavailable' ($k + ':' + $_.Exception.GetType().Name)
  }
}
function Read-Counter($k, $scale) {
  $c = $counters[$k]
  if ($null -eq $c) { return '' }
  try { return [math]::Round($c.NextValue() / $scale, 1) } catch { Log 'counter_read_failed' $k; return '' }
}

$defender = $null
$defenderState = 'absent'
try {
  $defender = Get-Process -Name MsMpEng -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($defender) { $null = $defender.TotalProcessorTime.TotalSeconds; $defenderState = 'readable' }
} catch { $defender = $null; $defenderState = 'denied' }
function Read-Defender {
  if ($null -eq $defender) { return $defenderState }
  try { $defender.Refresh(); return [math]::Round($defender.TotalProcessorTime.TotalSeconds, 2) } catch { return 'denied' }
}
$self = [System.Diagnostics.Process]::GetCurrentProcess()

# Environment readings that need the OS (the Node side adds the rest).
$envInfo = [ordered]@{}
$envInfo.powershell_version = $PSVersionTable.PSVersion.ToString()
try { $envInfo.power_plan = ((powercfg /getactivescheme) -join ' ').Trim() } catch { $envInfo.power_plan = 'UNREADABLE:' + $_.Exception.GetType().Name }
try {
  $pp = Get-Process -Id $ParentPid -ErrorAction Stop
  $envInfo.parent_process_affinity_mask = '0x' + $pp.ProcessorAffinity.ToInt64().ToString('X')
  $envInfo.parent_process_priority = $pp.PriorityClass.ToString()
} catch { $envInfo.parent_process_affinity_mask = 'UNREADABLE:' + $_.Exception.GetType().Name }
try { $envInfo.boot_time_utc = Iso ((Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime).LastBootUpTime) } catch { $envInfo.boot_time_utc = 'UNREADABLE:' + $_.Exception.GetType().Name }
$envInfo.logical_processors = [Environment]::ProcessorCount
$envInfo.defender_cpu = $defenderState
$cs = [ordered]@{}
foreach ($k in $counterSpec.Keys) { $cs[$k] = ($null -ne $counters[$k]) }
$envInfo.counters_available = $cs
[System.IO.File]::WriteAllText((Join-Path $OutDir 'environment-os.json'), (($envInfo | ConvertTo-Json -Depth 4) + $nl), $enc)

# One CIM session and one WQL query per sample for the whole run: this costs the sampler a ninth of
# the CPU of a per-call Get-CimInstance with -Filter (measured on this host, 2026-10-17).
$cim = New-CimSession
$procQuery = "SELECT ProcessId,ParentProcessId,CommandLine,CreationDate,UserModeTime,KernelModeTime,WorkingSetSize,ThreadCount,HandleCount FROM Win32_Process WHERE Name='node.exe'"

$snapCount = 0
function Take-Snapshot($kind) {
  $script:snapCount++
  $stamp = Iso ([DateTime]::UtcNow)
  $rows = New-Object System.Collections.Generic.List[string]
  # One CIM query: unlike Process.TotalProcessorTime it needs no per-process exception for protected
  # processes, so it costs far less CPU. Names only; no command line is requested.
  foreach ($p in @(Get-CimInstance -CimSession $cim -Query 'SELECT Name,ProcessId,UserModeTime,KernelModeTime,WorkingSetSize FROM Win32_Process')) {
    $cpu = [math]::Round(([double]$p.UserModeTime + [double]$p.KernelModeTime) / 1e7, 2)
    $nm = ([string]$p.Name -replace '[,
]', '_') -replace '.exe$', ''
    $rows.Add($script:snapCount.ToString() + ',' + $stamp + ',' + $kind + ',' + $nm + ',' + $p.ProcessId + ',' + $cpu + ',' + [math]::Round($p.WorkingSetSize / 1MB, 1))
  }
  $procW.WriteLine(($rows -join $nl))
}

$tracked = @{}
$foreign = @{}
$treeMemo = @{}
$rootPid = 0
# Is this process inside the process tree of the command the Node side started? Other sessions on
# this machine run Vitest too; only the gate's own processes are the gate's. Ancestors are looked up
# only for a new candidate and remembered.
function In-Tree([int]$start) {
  if ($script:rootPid -le 0) { return $false }
  $cur = $start
  $path = New-Object System.Collections.Generic.List[int]
  $res = $false
  for ($i = 0; $i -lt 16; $i++) {
    if ($cur -le 0) { break }
    if ($cur -eq $script:rootPid) { $res = $true; break }
    if ($script:treeMemo.ContainsKey($cur)) { $res = $script:treeMemo[$cur]; break }
    $path.Add($cur)
    $r = @(Get-CimInstance -CimSession $cim -Query ('SELECT ParentProcessId FROM Win32_Process WHERE ProcessId=' + $cur))
    if ($r.Count -eq 0) { break }
    $cur = [int]$r[0].ParentProcessId
  }
  foreach ($x in $path) { $script:treeMemo[$x] = $res }
  return $res
}
function Finalize($key, $exitUtc, $src, $finalCpu) {
  $t = $tracked[$key]
  if ($t.done) { return }
  $t.done = $true
  $life = ''
  if ($exitUtc) { $life = [math]::Round(($exitUtc - $t.start).TotalSeconds, 1) }
  $flag = ''
  if ($life -ne '') { $flag = ($life -ge $FlagSec).ToString().ToLower() }
  $ex = ''
  if ($exitUtc) { $ex = Iso $exitUtc }
  $lifeW.WriteLine($t.role + ',' + $t.pid + ',' + $t.ppid + ',' + (Iso $t.start) + ',' + $t.first + ',' + $ex + ',' + $src + ',' + $finalCpu + ',' + $life + ',' + $flag)
  if ($t.handle -ne [IntPtr]::Zero) { [void][GsK]::CloseHandle($t.handle); $t.handle = [IntPtr]::Zero }
}

$tick = 0
$prevTickStart = $null
$lastSnapMs = 0
Take-Snapshot 'start'
$null = New-Item -ItemType File -Path $ReadyFile -Force

function Do-Tick {
  $tickStart = $clock.ElapsedMilliseconds
  $gap = ''
  if ($null -ne $script:prevTickStart) { $gap = $tickStart - $script:prevTickStart }
  $script:prevTickStart = $tickStart
  $script:tick++
  $now = [DateTime]::UtcNow
  $stamp = Iso $now
  $mainAlive = ''
  $forksAlive = ''
  $otherCount = ''
  if ($script:rootPid -le 0 -and (Test-Path -LiteralPath $RootFile)) {
    try { $script:rootPid = [int]((Get-Content -LiteralPath $RootFile -Raw).Trim()) } catch { }
  }
  try {
    $procs = @(Get-CimInstance -CimSession $cim -Query $procQuery)
    $seen = @{}
    $nMain = 0
    $nFork = 0
    $nOther = 0
    $rows = New-Object System.Collections.Generic.List[string]
    foreach ($p in $procs) {
      $cl = [string]$p.CommandLine
      $role = $null
      if ($cl -match 'vitest[\\/]dist[\\/]workers[\\/]forks') { $role = 'fork' }
      elseif (($cl -match 'vitest') -and ($cl -match '(^|\s)run(\s|$)') -and ($cl -notmatch '(npm|npx)-cli')) { $role = 'main' }
      $cl = $null
      if (-not $role) { continue }
      $created = $p.CreationDate.ToUniversalTime()
      $key = $p.ProcessId.ToString() + '|' + $created.ToString('o')
      $mine = $tracked.ContainsKey($key)
      if (-not $mine) {
        if (-not $foreign.ContainsKey($key)) { $foreign[$key] = -not (In-Tree ([int]$p.ParentProcessId)) }
        $mine = -not $foreign[$key]
        if ($mine) { $treeMemo[[int]$p.ProcessId] = $true }
      }
      if (-not $mine) {
        # A Vitest process of someone else's run: recorded as load, never as the gate's.
        $nOther++
        $role = 'other_' + $role
      } else {
        $seen[$key] = $true
        if ($role -eq 'main') { $nMain++ } else { $nFork++ }
      }
      if ($mine -and -not $tracked.ContainsKey($key)) {
        $h = [GsK]::OpenProcess(0x1000, $false, [uint32]$p.ProcessId)
        if ($h -ne [IntPtr]::Zero) {
          # Keep the handle only if it is the process the query listed (the creation times agree).
          $c0 = 0L; $e0 = 0L; $k0 = 0L; $u0 = 0L
          if ([GsK]::GetProcessTimes($h, [ref]$c0, [ref]$e0, [ref]$k0, [ref]$u0)) {
            if ([math]::Abs(([DateTime]::FromFileTimeUtc($c0) - $created).TotalMilliseconds) -gt 50) { [void][GsK]::CloseHandle($h); $h = [IntPtr]::Zero }
          } else { [void][GsK]::CloseHandle($h); $h = [IntPtr]::Zero }
        }
        $tracked[$key] = @{ role = $role; pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; start = $created; first = $stamp; handle = $h; done = $false }
      }
      $cpu = [math]::Round(([double]$p.UserModeTime + [double]$p.KernelModeTime) / 1e7, 2)
      $rows.Add($role + ',' + $stamp + ',' + $tickStart + ',' + $p.ProcessId + ',' + $p.ParentProcessId + ',' + (Iso $created) + ',' + $cpu + ',' + [math]::Round($p.WorkingSetSize / 1MB, 1) + ',' + $p.ThreadCount + ',' + $p.HandleCount)
    }
    if ($rows.Count -gt 0) { $vitW.WriteLine(($rows -join $nl)) }
    $mainAlive = $nMain
    $forksAlive = $nFork
    $otherCount = $nOther
    # Anything tracked and no longer listed has exited. The handle gives the exact exit time and
    # final CPU; without one the exit is only known to be before this tick.
    foreach ($key in @($tracked.Keys)) {
      $t = $tracked[$key]
      if ($t.done -or $seen.ContainsKey($key)) { continue }
      $exitUtc = $null
      $src = 'poll_upper_bound'
      $fc = ''
      if ($t.handle -ne [IntPtr]::Zero) {
        $c1 = 0L; $e1 = 0L; $k1 = 0L; $u1 = 0L; $code = [uint32]259
        if ([GsK]::GetProcessTimes($t.handle, [ref]$c1, [ref]$e1, [ref]$k1, [ref]$u1) -and [GsK]::GetExitCodeProcess($t.handle, [ref]$code) -and $code -ne 259 -and $e1 -gt 0) {
          $exitUtc = [DateTime]::FromFileTimeUtc($e1)
          $fc = [math]::Round(($k1 + $u1) / 1e7, 2)
          $src = 'handle'
        }
      }
      if (-not $exitUtc) { $exitUtc = $now }
      Finalize $key $exitUtc $src $fc
    }
  } catch {
    Log 'process_query_failed' $_.Exception.GetType().Name
  }
  $selfCpu = ''
  try { $self.Refresh(); $selfCpu = [math]::Round($self.TotalProcessorTime.TotalSeconds, 2) } catch { }
  $line = $script:tick.ToString() + ',' + $stamp + ',' + $tickStart + ',' + $gap + ',' + '@WORK@' + ',' + (Read-Counter 'cpu' 1) + ',' + (Read-Counter 'avail' 1) + ',' + (Read-Counter 'commit' 1MB) + ',' + (Read-Counter 'pages' 1) + ',' + (Read-Counter 'disk' 1) + ',' + (Read-Defender) + ',' + $selfCpu + ',' + $mainAlive + ',' + $forksAlive + ',' + $otherCount
  if (($tickStart - $script:lastSnapMs) -ge ($SnapshotEverySec * 1000)) {
    $script:lastSnapMs = $tickStart
    try { Take-Snapshot 'periodic' } catch { Log 'snapshot_failed' $_.Exception.GetType().Name }
  }
  $work = $clock.ElapsedMilliseconds - $tickStart
  $hostW.WriteLine($line.Replace('@WORK@', [string]$work))
}

$nextAt = $clock.ElapsedMilliseconds
while ($clock.Elapsed.TotalMinutes -lt $MaxMinutes -and -not (Test-Path -LiteralPath $StopFile)) {
  try { Do-Tick } catch { Log 'tick_failed' $_.Exception.GetType().Name }
  $nextAt += $IntervalMs
  $delay = $nextAt - $clock.ElapsedMilliseconds
  if ($delay -gt 0) { Start-Sleep -Milliseconds $delay }
  elseif (-$delay -gt $IntervalMs) { $nextAt = $clock.ElapsedMilliseconds }
}
try { Do-Tick } catch { Log 'tick_failed' $_.Exception.GetType().Name }
try { Take-Snapshot 'end' } catch { Log 'snapshot_failed' $_.Exception.GetType().Name }
foreach ($key in @($tracked.Keys)) {
  if (-not $tracked[$key].done) { Finalize $key $null 'alive_at_end' '' }
}
Log 'stopped' ('ticks=' + $tick)
try { $cim.Dispose() } catch { }
foreach ($w in @($hostW, $vitW, $lifeW, $procW, $logW)) { $w.Dispose() }
`;

// ---------------------------------------------------------------------------------------------
// Small helpers.

function parseArgs(argv) {
  const opts = { sampleDir: null, intervalMs: 1000, label: '', command: null, maxMinutes: 120, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--sample-dir') opts.sampleDir = value();
    else if (a === '--interval-ms') opts.intervalMs = Number(value());
    else if (a === '--label') opts.label = value();
    else if (a === '--command') opts.command = value();
    else if (a === '--max-minutes') opts.maxMinutes = Number(value());
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument ${a} (the gate takes no passthrough arguments here)`);
  }
  if (!opts.help) {
    if (!opts.sampleDir) throw new Error('--sample-dir is required');
    if (!(opts.intervalMs >= 200 && opts.intervalMs <= 10000)) throw new Error('--interval-ms must be between 200 and 10000');
    if (!(opts.maxMinutes >= 1 && opts.maxMinutes <= 600)) throw new Error('--max-minutes must be between 1 and 600');
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v === '' || v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v));
const round = (v, d = 2) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

function percentile(values, p) {
  const v = values.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}
const median = (values) => percentile(values, 50);
const mean = (values) => {
  const v = values.filter((x) => x !== null && x !== undefined);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

function readCsv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const lines = text.split('\n').filter((l) => l.length);
  if (!lines.length) return [];
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const f = l.split(',');
    const o = {};
    head.forEach((h, i) => {
      o[h] = f[i] === undefined ? '' : f[i];
    });
    return o;
  });
}

function git(args) {
  try {
    return cp.execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The reading rule applied to one timed-out fork. Pure: rows in, readings out.
//   fork:   { startMs, endMs }               endMs is the fork's exit (or last sighting)
//   forkRows, mainRows: [{ t, cpu_s }]       samples of this fork and of the main Vitest process
//   familyRows: [{ pid, t, cpu_s }]          samples of every Vitest process (forks and main)
//   hostRows: [{ t, cpu_pct, avail_mb, pages_in, disk_bps, defender_cpu_s }]
function readFork({ fork, forkRows, mainRows, familyRows, hostRows, nLogical, rule = READING_RULE }) {
  const lo = fork.startMs;
  const hi = Math.min(fork.startMs + rule.window_s * 1000, fork.endMs);
  const inWin = (r) => r.t >= lo && r.t <= hi;
  const fr = forkRows.filter(inWin).sort((a, b) => a.t - b.t);
  if (fr.length < 3) {
    return { applicable: false, reason: `only ${fr.length} sample(s) of this fork inside its first ${rule.window_s} s`, supports: [] };
  }
  const rate = (rows, key) => {
    const r = rows.filter((x) => x[key] !== null && x[key] !== undefined).sort((a, b) => a.t - b.t);
    if (r.length < 2 || r[r.length - 1].t <= r[0].t) return null;
    return (r[r.length - 1][key] - r[0][key]) / ((r[r.length - 1].t - r[0].t) / 1000);
  };
  const hr = hostRows.filter(inWin).sort((a, b) => a.t - b.t);
  const spanS = (fr[fr.length - 1].t - fr[0].t) / 1000;
  const forkRate = rate(fr, 'cpu_s');
  const mainRate = rate(mainRows.filter(inWin), 'cpu_s');
  const hostMedian = median(hr.map((r) => r.cpu_pct));
  const hostBusyCoreS = mean(hr.map((r) => r.cpu_pct)) === null ? null : (mean(hr.map((r) => r.cpu_pct)) / 100) * nLogical * spanS;
  const byPid = new Map();
  for (const r of familyRows.filter(inWin)) {
    if (!byPid.has(r.pid)) byPid.set(r.pid, []);
    byPid.get(r.pid).push(r);
  }
  let familyCpu = 0;
  for (const rows of byPid.values()) {
    rows.sort((a, b) => a.t - b.t);
    if (rows.length >= 2) familyCpu += rows[rows.length - 1].cpu_s - rows[0].cpu_s;
  }
  const otherShare = hostBusyCoreS && hostBusyCoreS > 0 ? Math.max(0, 1 - familyCpu / hostBusyCoreS) : null;
  const availMin = percentile(hr.map((r) => r.avail_mb), 0);
  const pagesMedian = median(hr.map((r) => r.pages_in));
  const diskMedian = median(hr.map((r) => r.disk_bps));
  const defenderRate = rate(hr.map((r) => ({ t: r.t, d: r.defender_cpu_s })), 'd');

  const grows = forkRate !== null && forkRate >= rule.fork_growing_min_cores;
  const flat = forkRate !== null && forkRate < rule.fork_flat_max_cores;
  const supports = [];
  if (grows && hostMedian !== null && hostMedian >= rule.host_saturated_median_pct && otherShare !== null && otherShare >= rule.other_share_min) {
    supports.push('H1 or H5: fork CPU grew steadily while host CPU was saturated, mostly by other processes');
  }
  if (flat && availMin !== null && availMin < rule.low_avail_mb && pagesMedian !== null && pagesMedian >= rule.high_pages_in_per_s) {
    supports.push('H2: hard faults high and available memory low while the fork CPU was flat');
  }
  if ((defenderRate !== null && defenderRate >= rule.defender_high_cores) || (diskMedian !== null && diskMedian >= rule.disk_high_read_bps)) {
    supports.push('H3: Defender CPU or disk reads high in the window');
  }
  if (flat && mainRate !== null && mainRate >= rule.main_pinned_min_cores) {
    supports.push('H4: fork CPU flat while the main Vitest process was pinned');
  }
  return {
    applicable: true,
    window: { from_ms: lo, to_ms: hi, samples: fr.length, span_s: round(spanS, 1) },
    metrics: {
      fork_cpu_cores: round(forkRate, 3),
      main_cpu_cores: round(mainRate, 3),
      host_cpu_median_pct: round(hostMedian, 1),
      other_share_of_host_cpu: round(otherShare, 3),
      avail_mb_min: availMin,
      pages_in_per_s_median: round(pagesMedian, 1),
      disk_read_bps_median: round(diskMedian, 0),
      defender_cores: round(defenderRate, 3),
    },
    supports,
    h6_left_open: supports.length === 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Analysis of a finished sample directory.

function countMatches(file, re) {
  try {
    return (fs.readFileSync(file, 'utf8').match(re) || []).length;
  } catch {
    return null;
  }
}

function analyse(dir, ctx) {
  const t = (s) => Date.parse(s);
  const hostRaw = readCsv(path.join(dir, 'host.csv'));
  const host = hostRaw.map((r) => ({
    t: t(r.time_utc), tick: num(r.tick), gap_ms: num(r.gap_ms), work_ms: num(r.tick_work_ms), cpu_pct: num(r.cpu_pct),
    avail_mb: num(r.avail_mb), commit_mb: num(r.commit_mb), pages_in: num(r.pages_in_per_s), disk_bps: num(r.disk_read_bps),
    defender_cpu_s: num(r.defender_cpu_s), sampler_cpu_s: num(r.sampler_cpu_s), other_vitest: num(r.other_vitest_procs),
  }));
  const vitAll = readCsv(path.join(dir, 'vitest.csv'));
  const otherRows = vitAll.filter((r) => r.role.startsWith('other_'));
  const vit = vitAll.filter((r) => !r.role.startsWith('other_')).map((r) => ({
    role: r.role, t: t(r.time_utc), pid: Number(r.pid), cpu_s: num(r.cpu_s), ws_mb: num(r.ws_mb),
  }));
  const life = readCsv(path.join(dir, 'lifecycle.csv')).map((r) => ({
    role: r.role, pid: Number(r.pid), startMs: t(r.start_utc), exitMs: r.exit_utc ? t(r.exit_utc) : null,
    exit_source: r.exit_source, lifetime_s: num(r.lifetime_s), final_cpu_s: num(r.final_cpu_s), start_utc: r.start_utc, exit_utc: r.exit_utc,
  }));

  const gaps = host.map((h) => h.gap_ms).filter((g) => g !== null);
  const cadence = {
    booked_ms: ctx.intervalMs,
    samples: host.length,
    achieved_median_ms: median(gaps),
    achieved_p95_ms: percentile(gaps, 95),
    achieved_max_ms: percentile(gaps, 100),
    gaps_over_twice_booked: gaps.filter((g) => g > 2 * ctx.intervalMs).length,
    tick_work_median_ms: median(host.map((h) => h.work_ms)),
    tick_work_max_ms: percentile(host.map((h) => h.work_ms), 100),
  };
  cadence.met_booked = cadence.achieved_median_ms !== null && cadence.achieved_median_ms <= 1.25 * ctx.intervalMs;

  // Shell step: the creation and exit of the main Vitest process.
  const mains = life.filter((l) => l.role === 'main').sort((a, b) => a.startMs - b.startMs);
  const shell = mains.length
    ? mains.map((m) => ({
      pid: m.pid, created_utc: m.start_utc, exit_utc: m.exit_utc || null, exit_source: m.exit_source,
      wall_clock_s: m.exitMs !== null ? round((m.exitMs - m.startMs) / 1000, 1) : null, final_cpu_s: m.final_cpu_s,
    }))
    : [];

  const forks = life.filter((l) => l.role === 'fork');
  const flagged = forks.filter((f) => (f.lifetime_s !== null && f.lifetime_s >= READING_RULE.flag_s) || f.exit_source === 'alive_at_end');
  const lifetimes = forks.map((f) => f.lifetime_s);

  const shellLog = path.join(dir, 'gate-logs', 'shell.log');
  const consoleLog = path.join(dir, 'console.txt');
  const failedStart = countMatches(shellLog, /Failed to start forks worker/g) ?? 0;
  const timeoutMsg = countMatches(shellLog, /Timeout waiting for worker to respond/g) ?? 0;
  const consoleFailed = countMatches(consoleLog, /Failed to start forks worker/g) ?? 0;
  const timedOut = failedStart > 0 || timeoutMsg > 0 || consoleFailed > 0;
  let testFiles = null;
  try {
    const m = fs.readFileSync(shellLog, 'utf8').match(/Test Files\s+(.*)/);
    if (m) testFiles = m[1].trim();
  } catch { /* no shell log: stand-in run or the step did not run */ }

  // Reading rule for each candidate fork, only when the log shows a timeout.
  const readings = [];
  if (timedOut) {
    const lastT = host.length ? host[host.length - 1].t : null;
    const mainRows = vit.filter((v) => v.role === 'main');
    const family = vit.map((v) => ({ pid: v.pid, t: v.t, cpu_s: v.cpu_s }));
    for (const f of flagged) {
      const rows = vit.filter((v) => v.role === 'fork' && v.pid === f.pid).map((v) => ({ t: v.t, cpu_s: v.cpu_s }));
      readings.push({
        fork_pid: f.pid, created_utc: f.start_utc, exit_utc: f.exit_utc || null, lifetime_s: f.lifetime_s,
        reading: readFork({
          fork: { startMs: f.startMs, endMs: f.exitMs ?? lastT },
          forkRows: rows, mainRows, familyRows: family, hostRows: host, nLogical: ctx.logicalCpus,
        }),
      });
    }
  }

  // Sampler overhead. Pwsh CPU is its own counter; the orchestrator's is process.cpuUsage; the
  // WMI provider host does the CIM work and is shared with other consumers, so its growth is an
  // upper bound on what the sampler cost there.
  const samplerCpu = host.map((h) => h.sampler_cpu_s).filter((x) => x !== null);
  const pwshCpu = samplerCpu.length > 1 ? samplerCpu[samplerCpu.length - 1] - samplerCpu[0] : null;
  const snaps = readCsv(path.join(dir, 'processes.csv'));
  const wmiByPid = new Map();
  for (const r of snaps.filter((s) => s.name === 'WmiPrvSE' && num(s.cpu_s) !== null)) {
    const e = wmiByPid.get(r.pid) || { first: Number(r.cpu_s), last: Number(r.cpu_s) };
    e.last = Number(r.cpu_s);
    wmiByPid.set(r.pid, e);
  }
  let wmiCpu = 0;
  for (const e of wmiByPid.values()) wmiCpu += e.last - e.first;
  const runS = host.length > 1 ? (host[host.length - 1].t - host[0].t) / 1000 : null;
  const overhead = {
    sampler_pwsh_cpu_s: round(pwshCpu),
    orchestrator_cpu_s: ctx.orchestratorCpuS,
    wmi_provider_cpu_growth_s_upper_bound: round(wmiCpu),
    sampled_span_s: round(runS, 1),
    share_of_one_logical_cpu_upper_bound: runS ? round(((pwshCpu ?? 0) + (ctx.orchestratorCpuS ?? 0) + wmiCpu) / runS, 3) : null,
  };

  const logLines = (() => {
    try {
      return fs.readFileSync(path.join(dir, 'sampler.log'), 'utf8').split('\n').slice(1).filter(Boolean);
    } catch {
      return [];
    }
  })();
  const loggedUnavailable = logLines.filter((l) => /counter_unavailable|counter_read_failed/.test(l));

  const unverified = [];
  if (loggedUnavailable.length) unverified.push(`counters that could not be read: ${[...new Set(loggedUnavailable.map((l) => l.split(',').slice(2).join(',')))].join('; ')}`);
  if (host.some((h) => h.defender_cpu_s === null)) unverified.push('Defender CPU is not a number in some or all samples (absent or denied); H3 cannot be read from it');
  if (!cadence.met_booked) unverified.push(`achieved cadence (median ${cadence.achieved_median_ms} ms) is above 1.25 times the booked ${ctx.intervalMs} ms`);
  if (logLines.some((l) => /tick_failed|process_query_failed/.test(l))) unverified.push('some samples failed; see sampler.log (exception type names only)');
  unverified.push('forks that lived less than one sampling interval can be missed between two samples');
  unverified.push('the "not scheduled" form of the H4 reading cannot be told apart from an idle main process with these counters');
  unverified.push('the numbers in READING_RULE are this tool\'s choice and have not been calibrated against a passing and a failing run');

  const forkVsFiles = testFiles ? `forks seen ${forks.length}; vitest reports Test Files: ${testFiles}` : `forks seen ${forks.length}; no shell.log Test Files line`;

  return {
    cadence, shell_step: shell,
    forks: {
      seen: forks.length, lifetime_median_s: median(lifetimes), lifetime_max_s: percentile(lifetimes, 100),
      flagged_alive_ge_flag_s: flagged.map((f) => ({ pid: f.pid, created_utc: f.start_utc, exit_utc: f.exit_utc || null, lifetime_s: f.lifetime_s, exit_source: f.exit_source })),
      cross_check: forkVsFiles,
    },
    timeout: { timed_out: timedOut, failed_to_start_in_shell_log: failedStart, timeout_waiting_in_shell_log: timeoutMsg, failed_to_start_in_console: consoleFailed },
    other_vitest: {
      max_at_once: percentile(host.map((h) => h.other_vitest), 100),
      distinct_pids: new Set(otherRows.map((r) => r.pid)).size,
      note: "Vitest processes outside the process tree of the sampled command (other sessions); counted as load, never as the gate's own",
    },
    readings, reading_rule: READING_RULE, overhead,
    memory: { avail_mb_min: percentile(host.map((h) => h.avail_mb), 0) },
    unverified,
  };
}

function summaryText(meta, a) {
  const L = [];
  L.push(`gate-sample ${meta.label ? `(${meta.label}) ` : ''}tool v${SAMPLER_VERSION}; commit ${meta.commit || 'unknown'}; tree ${meta.tree}`);
  L.push(`command: ${meta.commandKind}; exit code ${meta.exitCode}; ${meta.startedUtc} to ${meta.endedUtc}`);
  if (meta.gateResultLine) L.push(`gate result line: ${meta.gateResultLine}`);
  L.push('');
  L.push(`cadence: booked ${a.cadence.booked_ms} ms, achieved median ${a.cadence.achieved_median_ms} ms, p95 ${a.cadence.achieved_p95_ms} ms, max ${a.cadence.achieved_max_ms} ms over ${a.cadence.samples} samples; gaps over twice booked: ${a.cadence.gaps_over_twice_booked}; tick work median ${a.cadence.tick_work_median_ms} ms; booked cadence met: ${a.cadence.met_booked}`);
  if (a.shell_step.length) {
    for (const s of a.shell_step) L.push(`shell step (main Vitest pid ${s.pid}): created ${s.created_utc}, exit ${s.exit_utc || 'not seen'} (${s.exit_source}), wall clock ${s.wall_clock_s} s`);
  } else {
    L.push('shell step: no main Vitest process was observed (no process with vitest and run on its command line)');
  }
  L.push(`forks: ${a.forks.cross_check}; lifetime median ${a.forks.lifetime_median_s} s, max ${a.forks.lifetime_max_s} s; alive ${a.reading_rule.flag_s} s or longer: ${a.forks.flagged_alive_ge_flag_s.length}`);
  for (const f of a.forks.flagged_alive_ge_flag_s) L.push(`  flagged fork pid ${f.pid}: created ${f.created_utc}, exit ${f.exit_utc || 'not seen'} (${f.exit_source}), lifetime ${f.lifetime_s} s`);
  L.push(`other Vitest processes outside the gate's process tree: at most ${a.other_vitest.max_at_once} at once, ${a.other_vitest.distinct_pids} distinct`);
  L.push(`sampler cost: pwsh ${a.overhead.sampler_pwsh_cpu_s} CPU s, orchestrator ${a.overhead.orchestrator_cpu_s} CPU s, WMI provider growth up to ${a.overhead.wmi_provider_cpu_growth_s_upper_bound} CPU s over ${a.overhead.sampled_span_s} s; at most ${a.overhead.share_of_one_logical_cpu_upper_bound} of one logical CPU`);
  L.push('');
  if (!a.timeout.timed_out) {
    L.push('no timeout: no reading on H1 to H6');
  } else {
    L.push(`timeout seen: shell.log "Failed to start forks worker" x${a.timeout.failed_to_start_in_shell_log}, "Timeout waiting for worker to respond" x${a.timeout.timeout_waiting_in_shell_log}, console x${a.timeout.failed_to_start_in_console}`);
    if (!a.readings.length) {
      L.push('no fork alive 55 s or longer was observed, so the reading rule cannot be applied to any fork: no reading on H1 to H6 (observation incomplete)');
    }
    for (const r of a.readings) {
      L.push(`reading rule for fork pid ${r.fork_pid} (created ${r.created_utc}, lifetime ${r.lifetime_s} s):`);
      if (!r.reading.applicable) {
        L.push(`  not applicable: ${r.reading.reason}`);
        continue;
      }
      L.push(`  metrics: ${JSON.stringify(r.reading.metrics)}`);
      if (r.reading.supports.length) for (const s of r.reading.supports) L.push(`  supports ${s}`);
      else L.push('  none of the rule\'s conditions met: H6 is left open');
    }
  }
  L.push('');
  L.push('UNVERIFIED:');
  for (const u of a.unverified) L.push(`  - ${u}`);
  return `${L.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Environment record (Node side). The OS-side readings come from the PowerShell sampler.

function linkInfo(p) {
  try {
    const st = fs.lstatSync(p);
    return { exists: true, is_link: st.isSymbolicLink(), target: st.isSymbolicLink() ? fs.realpathSync(p) : null };
  } catch {
    return { exists: false, is_link: false, target: null };
  }
}

function pkgVersion(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

function newestMtime(dir, depth) {
  let best = null;
  const walk = (d, left) => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      try {
        const m = fs.statSync(p).mtimeMs;
        if (best === null || m > best) best = m;
        if (e.isDirectory() && left > 0) walk(p, left - 1);
      } catch { /* skip unreadable */ }
    }
  };
  walk(dir, depth);
  return best === null ? null : new Date(best).toISOString();
}

function nodeEnvironment() {
  return {
    node_version: process.version,
    vitest_version: pkgVersion('vitest'),
    vite_version: pkgVersion('vite'),
    jsdom_version: pkgVersion('jsdom'),
    links: {
      node_modules: linkInfo(path.join(ROOT, 'node_modules')),
      'client/node_modules': linkInfo(path.join(ROOT, 'client', 'node_modules')),
      'client/pkg': linkInfo(path.join(ROOT, 'client', 'pkg')),
      'client/pkg-node': linkInfo(path.join(ROOT, 'client', 'pkg-node')),
    },
    available_parallelism: os.availableParallelism(),
    logical_cpus: os.cpus().length,
    total_memory_mb: Math.round(os.totalmem() / 1048576),
    platform: `${process.platform} ${os.release()}`,
    vitest_default_max_workers_if_unset: Math.max(os.availableParallelism() - 1, 1),
    // A proxy for "has this suite run here before" (analysis H3): the newest file time under the
    // Vite cache of the installed packages. The cache is shared when node_modules is a junction.
    vite_cache_newest_mtime_utc: newestMtime(path.join(ROOT, 'node_modules', '.vite'), 3),
  };
}

// ---------------------------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (process.platform !== 'win32') throw new Error('this sampler reads Windows counters and runs on Windows only');
  const dir = path.resolve(opts.sampleDir);
  const real = opts.command === null;
  if (real) {
    const rel = path.relative(ROOT, dir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('--sample-dir is inside the repository; the gate needs a clean tree, so name a directory outside it');
    const dirty = git(['status', '--porcelain']);
    if (dirty === null) throw new Error('cannot read the git status of the repository');
    if (dirty) throw new Error('the tree is not clean; the gate would stop at once, so nothing was started');
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error('--sample-dir exists and is not empty; refusing to overwrite a record');
  fs.mkdirSync(path.join(dir, 'gate-logs'), { recursive: true });

  const stopFile = path.join(dir, 'sampler.stop');
  const readyFile = path.join(dir, 'sampler.ready');
  const rootFile = path.join(dir, 'root.pid');
  const psFile = path.join(dir, 'sampler.ps1');
  fs.writeFileSync(psFile, `${PS_SAMPLER.replace(/\r/g, '')}\n`);

  const sampler = cp.spawn('pwsh', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile,
    '-OutDir', dir, '-StopFile', stopFile, '-ReadyFile', readyFile, '-RootFile', rootFile,
    '-IntervalMs', String(opts.intervalMs), '-MaxMinutes', String(opts.maxMinutes), '-FlagSec', String(READING_RULE.flag_s),
    '-ParentPid', String(process.pid),
  ], { stdio: ['ignore', 'ignore', fs.openSync(path.join(dir, 'sampler.stderr.txt'), 'w')], windowsHide: true });
  let samplerExited = false;
  let samplerExitCode = null;
  sampler.on('exit', (c) => { samplerExited = true; samplerExitCode = c; });
  sampler.on('error', () => { samplerExited = true; samplerExitCode = 'spawn-error'; });

  for (let i = 0; i < 900 && !fs.existsSync(readyFile) && !samplerExited; i++) await sleep(200);
  if (!fs.existsSync(readyFile)) {
    if (!samplerExited) sampler.kill();
    process.stderr.write('the sampler did not become ready; the gate was NOT started (see sampler.stderr.txt in the sample directory)\n');
    return 3;
  }

  const gateLogs = path.join(dir, 'gate-logs');
  const command = real ? `npm run gate -- --log-dir ${JSON.stringify(gateLogs)}` : opts.command;
  const environment = { sampler_version: SAMPLER_VERSION, label: opts.label, ...nodeEnvironment() };
  const commit = git(['rev-parse', 'HEAD']);
  const tree = real ? 'clean (checked before start)' : 'not checked (stand-in command)';
  await sleep(2 * opts.intervalMs); // baseline samples before the child starts

  const startedUtc = new Date().toISOString();
  const consoleOut = fs.createWriteStream(path.join(dir, 'console.txt'));
  const child = cp.spawn(command, {
    cwd: ROOT, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GATE_SAMPLE_LOG_DIR: gateLogs },
  });
  if (child.pid) fs.writeFileSync(rootFile, `${child.pid}
`);
  child.stdout.on('data', (d) => { consoleOut.write(d); process.stdout.write(d); });
  child.stderr.on('data', (d) => { consoleOut.write(d); process.stderr.write(d); });
  const exitCode = await new Promise((resolve) => {
    child.on('error', () => resolve(4));
    child.on('close', (c) => resolve(c === null ? 4 : c));
  });
  const endedUtc = new Date().toISOString();
  await new Promise((r) => consoleOut.end(r));

  await sleep(opts.intervalMs + 500); // tail samples after the child ends
  fs.writeFileSync(stopFile, 'stop\n');
  for (let i = 0; i < 150 && !samplerExited; i++) await sleep(200);
  if (!samplerExited) sampler.kill();

  // Environment: merge the OS-side readings.
  try {
    environment.os = JSON.parse(fs.readFileSync(path.join(dir, 'environment-os.json'), 'utf8'));
  } catch {
    environment.os = null;
  }
  fs.writeFileSync(path.join(dir, 'environment.json'), `${JSON.stringify(environment, null, 2)}\n`);

  const cpuU = process.cpuUsage();
  let gateResultLine = null;
  try {
    const m = fs.readFileSync(path.join(dir, 'console.txt'), 'utf8').match(/^(GATE (?:PASS|FAIL) at .*)$/m);
    if (m) gateResultLine = m[1].replace(/\r/g, '');
  } catch { /* none */ }

  const meta = {
    label: opts.label, commit, tree, commandKind: real ? 'npm run gate (unchanged, no --skip)' : 'stand-in command (tests only)',
    exitCode, startedUtc, endedUtc, gateResultLine,
  };
  const a = analyse(dir, {
    intervalMs: opts.intervalMs,
    logicalCpus: environment.logical_cpus,
    orchestratorCpuS: round((cpuU.user + cpuU.system) / 1e6),
  });
  a.sampler_exit = { exited: samplerExited, code: samplerExitCode };
  if (!samplerExited || samplerExitCode !== 0) a.unverified.unshift(`the sampler process did not exit cleanly (exited ${samplerExited}, code ${samplerExitCode})`);
  fs.writeFileSync(path.join(dir, 'results.json'), `${JSON.stringify({ meta, environment_file: 'environment.json', ...a }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'summary.txt'), summaryText(meta, a));
  process.stdout.write(`\ngate-sample: wrote ${path.join(dir, 'summary.txt')}\n`);
  return exitCode;
}

module.exports = { READING_RULE, readFork, analyse, summaryText, percentile, median, parseArgs, PS_SAMPLER };

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => {
    process.stderr.write(`gate-sample: ${e.message}\n`);
    process.exit(2);
  });
}
