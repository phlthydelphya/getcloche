# gate-sample: GATE-FLAKE-1 measurement wrapper

`scripts/gate-sample.cjs` runs the unchanged project gate as a child and records, from outside, what the host and the Vitest processes were doing while it ran. It exists to answer the open question in the GATE-FLAKE-1 analysis of 2026-10-17 (section (d), items 1 to 9): which of H1 to H6 explains a fork that misses Vitest's 60 s worker-start window.

It changes nothing about the gate: no timeout, retry, test, assertion, worker count, pool, Vitest config or gate step, and it never passes `--skip` or `--allow-dirty`. It accepts no gate arguments. Windows only (it reads Windows counters through PowerShell 7, `pwsh`).

## Use

```
node scripts/gate-sample.cjs --sample-dir C:/path/outside/the/repo/sample-1 [--interval-ms 1000] [--label text]
```

- `--sample-dir` must be a new or empty directory **outside** the repository (the gate needs a clean tree; the tool refuses a directory inside it, and refuses a dirty tree, before starting anything). The gate's own log directory is `<sample-dir>/gate-logs`.
- It runs `npm run gate -- --log-dir <sample-dir>/gate-logs` from the repository root and exits with the gate's exit code. A tool failure exits 2 (bad arguments or refused start) or 3 (the sampler never became ready; the gate was **not** started).
- One load run at a time (SG7/PL1): follow the lock-file and precondition steps in the task brief before starting.
- `--command <cmd>` replaces the gate, for tests only. `--max-minutes` bounds the sampler (default 120).

## What lands in the sample directory

| File | Content |
|---|---|
| `gate-logs/` | The whole gate log directory, including the unfiltered `shell.log`. |
| `console.txt` | The gate's console output, as printed. |
| `host.csv` | One row per sample: UTC time, gap since the previous sample, work time of the sample, total CPU %, available MB, commit charge MB, hard page faults per second (`Memory\Pages Input/sec`), disk read bytes per second, Defender (`MsMpEng`) cumulative CPU s, the sampler's own cumulative CPU s, live main and fork counts, and the number of Vitest processes outside the gate's own process tree. |
| `vitest.csv` | One row per sample per Vitest process: role (`main` or `fork`), pid, parent pid, creation time, cumulative CPU s, working set MB, threads, handles. A fork is a `node.exe` whose command line contains `vitest/dist/workers/forks`; the main process is one whose command line contains `vitest` and `run` (npm and npx wrappers excluded). Only processes in the process tree of the command the tool started count as the gate's; Vitest processes of other sessions on the same host are written with the roles `other_main` and `other_fork` and counted as load (`other_vitest` in `results.json`), never as the gate's. |
| `lifecycle.csv` | One row per Vitest process: creation, first sighting, exit, exit source (`handle` = exact time from the process handle, `poll_upper_bound` = only known to be before that sample, `alive_at_end`), final CPU s, lifetime, and whether it lived 55 s or longer. |
| `processes.csv` | Every process **by name only** (no command line, no path) with CPU s and working set MB, at the start, every 10 s and at the end. |
| `environment.json` | Node version, installed vitest, vite and jsdom versions, the `node_modules` (and `client/node_modules`, `client/pkg`, `client/pkg-node`) junction targets, `os.availableParallelism()`, logical CPUs, the gate process's affinity mask and priority, the power plan, boot time, which counters could be read, and a Vite-cache time that stands in for "has this suite run here before". |
| `results.json`, `summary.txt` | The numbers, and the reading rule applied (below). |
| `sampler.ps1`, `sampler.log`, `sampler.stderr.txt` | The exact sampler that ran, its event log (exception type names only) and its stderr. |

The shell step's wall clock is the creation and exit of the main Vitest process (`summary.txt`, `results.json` `shell_step`).

## Cadence

The sampler books `--interval-ms` (default 1000) and paces to a fixed schedule. The achieved gaps are measured with a stopwatch and reported (median, p95, max, number of gaps over twice the booked interval, and the work time of a sample). `summary.txt` says whether the booked cadence was met (median within 1.25 times the booking). Run 1 booked 500 ms and achieved a median of 1,312 ms; if the host is saturated this run can also fall behind, and the record will show it. Forks that live less than one interval can be missed between two samples; `summary.txt` prints the number of forks seen next to the `Test Files` count from `shell.log` as a cross-check.

## Reading rule (analysis section (d), item 9)

Applied to each fork alive 55 s or longer, and only when `shell.log` or the console contains `Failed to start forks worker` or `Timeout waiting for worker to respond`. The window is the fork's first 60 s. The analysis names the five readings but gives no numbers. These thresholds are this tool's choice, fixed in `READING_RULE` in the script before the first run, and **UNVERIFIED as calibrations**; changing one changes the rule and must be recorded.

| Reading | Condition (all in the window) |
|---|---|
| H1 or H5 | Fork CPU at least 0.20 core on average (steady growth) **and** median host CPU at least 90 % **and** at least 50 % of the host's busy CPU came from outside the Vitest processes. |
| H2 | Fork CPU below 0.05 core (flat) **and** minimum available memory below 1,024 MB **and** median hard faults at least 2,000 per second. |
| H3 | Defender CPU at least 0.25 core on average **or** median disk reads at least 100 MB/s. |
| H4 | Fork CPU flat **and** the main Vitest process at least 0.9 core on average (pinned). "Not scheduled" cannot be told apart from idle with these counters (UNVERIFIED). |
| none | No condition met: H6 is left open. |

Readings are independent; more than one can be printed. If the run has no timeout, `summary.txt` prints `no timeout: no reading on H1 to H6`; an unchanged re-run in the hope of a failure needs its own decision (rule 18). If the log shows a timeout but no fork alive 55 s or longer was seen, the summary says the observation is incomplete.

## Cost and limits

The sampler runs one persistent CIM session and a few performance counters per sample. Its own CPU is reported as the sampler's PowerShell CPU, the Node orchestrator's CPU, and the growth of the WMI provider host's CPU (an upper bound, because that process is shared). The first few seconds cost more than the steady state (PowerShell warm-up). It runs at normal priority and does not change the gate's priority or affinity.

A counter that cannot be read is logged by name, left blank and listed under UNVERIFIED in the summary; no value is ever substituted. The tool is not listed in `npm run test:scripts` (that list is in `package.json`, outside this change); run its test with `node --test scripts/gate-sample.test.cjs`.
