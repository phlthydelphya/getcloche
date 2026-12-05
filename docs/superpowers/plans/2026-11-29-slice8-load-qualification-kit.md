# Slice 8 kit: 20 / 40 / 60 pooled media load qualification

Owner directive 2026-11-28 ("Execute Slice 8"), with the six review fixes of the same day.
Phase 1 (this kit, the harness and the scripts) is built on branch `slice8/qualify`.
Phase 2 creates paid cloud resources. It starts only after the owner approves the shapes, the
cost and the teardown below with one word.

Shipped limits stay `Admit 50, MediaSlots 8, ShareSlots 2` until the 60 rung passes 3 times
in a row. The live Beta VM (`cloche-beta`) is read for its subnet and never changed.

## 1. Topology

| Host | Shape | Size | Count | Role |
|---|---|---|---|---|
| `cloche-s8-sut` | VM.Standard.A1.Flex (Ampere, aarch64) | 2 OCPU / 12 GB | 1 | System under test: `docker-compose.yml` + `docker-compose.pooled.yml`, `POOL_MEDIA_SLOTS` = rung, `POOL_ADMIT` = rung when above 50 |
| `cloche-s8-gen-1..4` | VM.Standard.E4.Flex (AMD, x86_64) | 12 OCPU (24 vCPU) / 24 GB each | 4 | Load: 2 Chrome browser servers each (`scripts/slice8/gen-server.cjs`). gen-1 also runs the coordinator. |

- The SUT has Beta's exact shape, so a pass says the Beta VM can hold 60, and a fail says the
  Beta VM must grow (review fix 1). The baseline runs on the SUT, not on Beta (fix 2).
- Load machines are x86, because Google Chrome has no Linux ARM build (fix 3).
- All hosts sit in Beta's subnet. Browsers reach the SUT on its **private** address only, so
  media and signaling stay inside the VCN and nothing new is exposed to the internet.
- One coordinator process drives every page on every load machine over Playwright's
  browser-server protocol (`POOL_BROWSERS`). The run keeps the Slice 7 steps, and the media
  work (encode, decode, decrypt) runs on the load machines.

### Sizing, from local measurement

On this laptop (Ryzen 5 5625U, 12 threads) the 12-publisher run, with the stack on the same
machine, averaged 93% CPU (max 100%). That is about 0.8 thread per publisher, the bridge
included. At 20 publishers the laptop sat at 98–100%, one tab lost its line, and admission
stalled at 17. So the laptop cannot qualify even 20.

60 publishers at about 1 vCPU each, under the 70% headroom bar, need about 86 vCPU.
4 × 24 vCPU = 96 vCPU gives 15 publishers per machine (about 62%). Memory peaked at 17.5 GB for
20 tabs on the laptop (desktop included), so 24 GB per 15 tabs leaves room.

## 2. Cost

Prices come from Oracle's public price-list API
(`apexapps.oracle.com/pls/apex/cetools/api/v1/products/?currencyCode=USD`, `lastUpdated`
2026-11-02, read 2026-11-29). The oracle.com pricing pages refuse automated reads (HTTP 403).

| Part number | Item | Price |
|---|---|---|
| B93113 | Compute Standard E4 OCPU | $0.025 per OCPU-hour |
| B93114 | Compute Standard E4 memory | $0.0015 per GB-hour |
| B93297 / B93298 | Compute Standard A1 OCPU / memory | free for the first 3,000 OCPU-hours and 18,000 GB-hours a month, then $0.01 / $0.0015 |
| B91961 / B91445 | Block volume | $0.0255 per GB-month; 200 GB free |
| B88327 | Outbound data, North America | first 10,240 GB a month free |

| | Hourly | 2 hours | 3 hours |
|---|---|---|---|
| 4 load machines (4 × (12 × $0.025 + 24 × $0.0015)) | $1.344 | $2.69 | $4.03 |
| SUT (A1 2 OCPU / 12 GB): Beta uses 2 of the 4 free OCPU, and Beta plus the SUT stay under 3,000 OCPU-hours this month | $0 | $0 | $0 |
| Boot volumes (5 × 50 GB, deleted at teardown) | under $0.01 | under $0.03 | under $0.03 |
| Data: private addresses inside the VCN; only SSH and results leave | $0 | $0 | $0 |

The expected total is $2.70–$4.05, inside the $5–10 budget. Tenancy limits allow 100 E4 cores
per availability domain; the plan uses 48.

## 3. If A1 capacity is unavailable

`provision.sh` tries every availability domain for up to 30 minutes (`A1_WAIT_MIN`). Beta's own
VM took 97 tries. If none is free, the script stops before creating any load machine. The
owner then chooses one of:

1. Wait and retry later. This costs nothing; load machines are created only after the SUT.
2. Run the SUT on `VM.Standard.E4.Flex` 1 OCPU (2 vCPU) / 12 GB at $0.043 per hour. This is a
   different CPU architecture, so the result is an estimate for Beta, not proof.
3. Qualify against Beta itself in a quiet window. This breaks the "Beta untouched" rule, so it
   needs an explicit owner exception.

## 4. Network

- New network security group `cloche-s8`, attached only to the slice8 hosts. Its ingress rules
  allow sources **inside the same group** only: TCP 18093 (SUT HTTP), UDP 10003 (SUT bridge
  media) and TCP 3000–3007 (browser servers).
- The subnet's security list is unchanged. It still allows SSH from anywhere and TCP 80/443 and
  UDP 10000 for Beta. The SUT's ports 18093 and 10003 are not on it, so the internet cannot
  reach them. The bridge's private REST stays on the SUT's loopback.
- Browser servers listen on each load machine's private address, at a path holding a fresh
  128-bit secret per run. The coordinator is their only client.
- Plain http on a private address is treated as a secure origin by
  `--unsafely-treat-insecure-origin-as-secure`. That flag is set only on the load machines'
  test browsers, for the SUT origin only.

## 5. Scripts (bash `set -euo pipefail`, shellcheck clean; none run yet against the cloud)

| Script | What it does |
|---|---|
| `scripts/slice8/provision.sh` | Prints the plan and its hourly cost. With `--yes`, it creates the security group, the SUT (A1 retry) and the load machines, waits for RUNNING and writes `~/.cloche-slice8/hosts`. Safe to rerun. |
| `scripts/slice8/ladder.sh setup` | Installs Docker on the SUT (Beta runbook steps, Docker key fingerprint checked). Installs Node (nodejs.org tarball checked against SHASUMS256) and Chrome (Playwright 1.58.2 installer) on the load machines. |
| `scripts/slice8/ladder.sh run N [CHURN] [LABEL]` | Ships the tree under test (tracked files of the checkout) to the SUT. Restarts the pooled stack at N seats, starts the samplers and browser servers, then runs the coordinator on gen-1. Collects results into `~/.cloche-slice8/results/N-LABEL/` and judges them. |
| `scripts/slice8/judge.cjs DIR` | Applies section 6's bars. Prints PASS / FAIL / INVALID and writes `judge.json`. |
| `scripts/slice8/teardown.sh` | Terminates every `cloche-s8-*` instance tagged `cloche-slice8=1` along with its boot volume, deletes the security group, lists anything left and exits 1 if anything is. It refuses to run if the set ever includes `cloche-beta`. Proven against an empty set: it reports "teardown complete" and changes nothing. |
| `scripts/slice8/sample.sh`, `jvb-sample.sh` | CPU, network and memory per host, and the bridge's `/colibri/stats`, every 5 s, as JSON lines. Numbers only. |

## 6. Pass criteria, per run

The SUT fails a run if any of bars 1–6 fails. Bar 7 checks that the load machines had headroom:
if it fails, the run is INVALID, says nothing about the SUT, and is rerun with more load
machines.

| # | Bar | Threshold |
|---|---|---|
| 1 | Functional: every Slice 7 check at every step, the talkers (8, 9, 10 and the last publisher), both shares, churn, flat decrypt failures, no page errors | all pass |
| 2 | Bridge loss (`overall_loss`, every 5 s sample in the run) | ≤ 0.01 |
| 3 | Decoded fps of remote tiles on show (15 fps source), measured per tile over 2 s at every step | worst step p10 ≥ 10, median ≥ 13 |
| 4 | Off-page video on the wire: camera receive mids carrying > 8 kbit/s whose source (by the bridge's VideoSourcesMap) was not asked for, or whose SSRC the map never named. The bridge's ForwardedSources claim is recorded but is not a bar (finding 2). | 0 |
| 5 | Admission to first decoded video frame, every join and rejoin, across machines (each page's clock offset is measured) | all have video; p95 ≤ 8,000 ms |
| 6 | MLS epoch agreement after 2 publishers leave, and again after they knock and return | each ≤ 10,000 ms |
| 7 | Load machine CPU (validity) | mean ≤ 70%, p95 ≤ 85% on every machine |

Also recorded without a bar: SUT CPU mean / p95 / max, bridge `stress_level` max, upload
bitrate, endpoints, unhealthy samples, re-offers per step, and page-map volume.

## 7. Ladder

1. `provision.sh` (dry run), then owner approval, then `provision.sh --yes`, then `ladder.sh setup`.
2. Baseline: `ladder.sh run 12 0 baseline`. This is the Slice 7 run on the SUT.
3. `ladder.sh run 20`, `ladder.sh run 40`, `ladder.sh run 60`, then `run 60` twice more.
   Qualified means 3 consecutive passes at 60.
4. A failed bar is a bug, fixed as its own task under the 3-strike rule before the ladder goes
   on. A fix lands in code everyone runs, so it gets the full gates. The load machines can be
   torn down while a fix is made, and re-provisioned after.
5. `teardown.sh` straight after the last run's results are copied. Its "no slice8 instance,
   boot volume or security group is left" line is part of the report.

Time: about 25 minutes of setup (the SUT's first ARM build is the long part). Runs take about
5 minutes at 12, 7 at 20, 12 at 40 and 18 at 60, so 3 × 60 takes about 55 minutes. That is
about 2 hours in all; the 3-hour figure covers one retry.

## 8. Harness changes (`scripts/pooled-acceptance.cjs`)

- `POOL_PUBLISHERS` (12..64, default 12: the Slice 7 run). The talker list ends with the last
  publisher, which at 12 is P11, so the Slice 7 run is unchanged.
- The 12-colour identity is replaced by a **block marker**: six light or dark cells carry the
  publisher index in binary, and a green or magenta band below them marks a camera or a share.
  It reads 64 publishers after decryption, at the 64 × 36 sampling the run already used.
- `POOL_BROWSERS`: remote browser servers; publisher i opens in browser i mod count.
- `POOL_CHURN`: the last N publishers close their tabs and then knock back in. The run checks
  that every member reaches one verified epoch past the previous one, after the leave and
  after the return.
- `POOL_REPORT`: a JSON report. Per step it holds tile counts, decoded fps (min / p10 /
  median), forwarded / asked / off-page video, camera mids live on the wire, and bridge stats.
  It also holds join-to-first-frame times and churn convergence times. There is no address,
  token, name or SDP in it; bridge stats keep numbers and flags only.
- Receivers are sampled all at once, so a step at 60 takes one 2 s window, not sixty.
- Check (c) is judged on the wire: each camera mid carrying video must hold a source the
  receiver asked for, according to the bridge's own SSRC map. A ForwardedSources message that
  disagrees is counted (`staleForwardedReceivers`) and logged. See finding 2.
- The host talks while the others are let in, so every joiner has a sound to receive.

## 9. Findings so far

1. **60 cannot be seated on the fiftyp stack as built.** `SetPoolMediaSlots` refuses any value
   above `Admit` (50). Added `SetPoolAdmit`, read from `POOL_ADMIT` (fiftyp only, called before
   the media-slot raise) with test `TestPooledSetAdmit`. The compose overlay passes both from
   the environment, with defaults 12 and empty. Shipped limits do not move (tested).
2. **Pre-existing on main: check (c) at the shares step fails on the bridge's message, not on
   the wire.** On today's main (laptop stack, 12 publishers), the shares step failed (c) in 6 of
   8 runs, the unmodified main harness included. Slice 7 passed it 3 times on 11-23; main has
   since gained the room-view and layout commits. In every failure, one or two receivers'
   ForwardedSources kept listing 6 cameras they no longer asked for, still after a 4 s second
   look. In the same moments the wire probe found only the 2 asked cameras carrying video
   ("camera mids live 2/asked 2"). So no off-page video flows: the bridge's claim goes stale.
   Check (c) now judges the wire and counts the stale claim. Why the bridge stops updating
   that message after the share layout change is open. It is a candidate bridge or client bug
   to look at after Slice 8, since it costs no bandwidth.
3. **The laptop cannot be the load generator.** At 12 publishers it averages 93% CPU and
   occasionally drops tabs ("We lost the private line"). At 20 it is at 100% and admission
   stalls. Local passes at 12 are noisy for that reason.
4. **Signaling volume to watch.** One 12-publisher run sends about 123,000 page-map messages
   (rough rate per member times members, about N squared). At 60 that could reach millions.
   The coordinator sees every frame too. If bar 1 or 5 fails at 40 or 60, check the page-map
   rate first.

## 10. Phase 3: promotion plan (after 3 passes at 60)

One commit, because the shipped path sizes every member's receive slots from `MediaSlots`
(review fix 5). Raising `MediaSlots` to 60 without the pooled offer would give each member 60
receive slots.

1. Make the pooled path the build default: the `fiftyp` files lose their build tag, and the
   default-path files they replace are deleted. `DefaultLimits` becomes `Admit 60,
   MediaSlots 60, ShareSlots 2`. `POOL_MEDIA_SLOTS` / `POOL_ADMIT` stay test-only or are removed.
2. Merge `jvb/custom-jvb.pooled.conf` into `jvb/custom-jvb.conf` (colibri-ws on the private
   network, `ssrc-limit` 11 video / 5 audio, loudest-only routing 5 + dominant). Keep the
   shipped `logging.properties`. The test logging overlay and its json-file logs stay test-only
   (NOLOG-01).
3. `/bridge` becomes public through Beta's Caddy (`deploy/caddy/Caddyfile*`). Caddy already
   reverse-proxies every path to meet-signal, websockets included, so **no new route** is
   needed, and the gate leaves it open like `/ws`. What it exposes: a websocket that
   meet-signal proxies to the bridge's colibri-ws on the private network. It is opened only
   with a bridge-token, an HMAC that meet-signal mints per member with a 32-byte key held in
   memory. The client sends ReceiverVideoConstraints. The bridge sends ForwardedSources,
   VideoSourcesMap, AudioSourcesMap and dominant-speaker events, which carry endpoint ids
   (per-session client ids) and source names, never addresses. A privacy and security review
   of that path (Section 6 checklist items 3 and 4) is part of the promotion commit's review.
4. Gates: Go `-race` 3×, `GODEBUG=fips140=only`, `npm test`, `test:shell`, `check:privacy`,
   `check:sw`, `build`, the browser smoke, and the pooled acceptance at 12 on the shipped
   default stack (no overlay). Commit locally, with 0 CRs, 0 private IPv4s and no AI
   attribution. Ask before pushing or deploying.

## 11. Not tested yet

- Every cloud path: `provision.sh --yes`, `ladder.sh`, cross-machine clocks, browser servers on
  private addresses, the SUT's ARM build. Only the dry run and the empty teardown have run.
- The coordinator against 60 pages, and the page-map volume at 40 / 60.
- Bar 4's wire probe during a failing shares step (finding 2).

## 12. Phase 2 results (2026-11-29, first cloud run)

Hosts: SUT A1 2 OCPU / 12 GB; 3 load machines (Oracle's daily creation limit refused the 4th
and two of three resizes), so gen-1 had 16 OCPU / 32 GB and gen-2 and gen-3 12 OCPU / 24 GB.
About one hour of paid time, roughly $1.10. Teardown reported "teardown complete"; the Beta
instance was never in scope.

| Rung | Verdict | Worst fps p10 / median | Join p95 | SUT CPU mean / p95 | Load CPU mean (max machine) | Page-maps |
|---|---|---|---|---|---|---|
| 12 baseline | PASS | 14.5 / 14.5 | 1,064 ms | 47% / 82% | 10% | 66,131 |
| 20 (run 1) | FAIL | 14.5 / 15 | 1,940 ms | 64% / 99% | 16% | 203,130 |
| 20 (run 2) | FAIL | 10 / 13.5 | 1,217 ms | 51% / 100% | 13% | 99,119 |
| 20 (run 3) | FAIL | 2.5 / 8 | 1,333 ms | 54% / 100% | 13% | 100,554 |
| 40, 60 | not run | | | | | |

Bridge loss stayed under 0.001 and bridge stress peaked at 1.32 in every run.

**Finding 5: the 20 rung fails on signaling, not on media.** All three runs at 20 failed the
same way. meet-signal logged `send queue full, kicking member` in bursts (94 times in run 3),
and the kicked members came back at the door, saw "We lost the private line", or found the
room full. The harness counted messages by type in run 3. Page-maps were about 95% of
signaling: 38,087 of about 41,500 messages in the first step. The busiest second for one
member held 168 messages, and 268 in a later step. The member send queue holds 64
(`hub.go`, `make(chan []byte, 64)`), so a writer that stalls for a quarter second on a SUT at
100% CPU loses the member. Finding 4 is the bottleneck. The load machines stayed under 22%, so
3 of them can drive 60.

CPU split over each run, from process CPU time: the bridge used 4 to 5 times the CPU of
meet-signal (run 3: 2 min 10 s against 27 s over about 3 minutes). Media forwarding (about
20,000 packets a second at 20) is the main load; page-maps are not. Page-maps match the
bridge's colibri-ws messages to clients almost one to one, so they are real changes, not
repeats: the loudest-five audio routing reshuffles while everyone talks.

Fix built 2026-11-29 (fiftyp path only, `page_fifty.go`): a member's first page-map change is
sent at once, and later changes inside a 120 ms window (`pageMapWindow`) are held, so only the
latest table is sent when the window ends, through the hub's timer seam and under `h.mu`, so
it stays behind the offers already queued. Test `TestPooledPageMapBurstSendsTheFirstAndTheLatest`:
50 owner changes give 1 page-map at once and 1 with the latest owners at the window's end;
without the hold it sees 50. Local pooled run at 12 passed with 12,227 page-maps (the cloud
baseline had 66,131), a busiest second of 31 messages per member, and no kicks.

The SUT sampler summed packets, not bytes, for interfaces whose names have six or more
characters (the A1 image's `enp0s6`, Docker's veths), which is why the SUT network column read
about 1 Mbit/s. Fixed in `sample.sh`.

Fix 1 removes the kicks; it does not lower the bridge's CPU. The 2 OCPU SUT sat at 100% with 20
publishers, so 40 and 60 need a larger SUT: `provision.sh` prints the A1 price for any size
(`SUT_OCPUS` / `SUT_MEM`). Re-qualify 20 on the 2 OCPU SUT, then 40 and 60 on the larger one.

## 13. Phase 2 re-run with Fix 1 (2026-11-29, second cloud run)

Hosts: one SUT at A1 8 OCPU / 48 GB and 3 load machines at E4 12 OCPU / 24 GB, so four
creations and no resize, inside Oracle's daily creation limit. For the 20 rung, CPUs 2-7 of the
SUT were taken offline through `/sys/devices/system/cpu/cpuN/online`, so the kernel, Docker and
the bridge saw 2 cores. Memory stayed at 48 GB; the earlier 2-core runs used about 1.1 GB, so
memory was not a factor. The cores were put back online for 40 and 60. Paid time was about
42 minutes on the load machines (about $0.70). `teardown.sh` ran on its own when the last run
ended and reported "teardown complete". Afterwards the tenancy held only `cloche-beta` and its
own attached boot volume, with no security group and no block volume. Beta was never changed.

| Rung | Verdict | Worst fps p10 / median | Join p95 | SUT CPU mean / max | Load CPU p95 / max (worst machine) | Max loss |
|---|---|---|---|---|---|---|
| 20 (2 cores) | FAIL (bar 5) | 14.5 / 15 | 912 ms, 20 of 21 joins with video | 62.9% / 96.7% | 31.9% / 37.1% | 0 |
| 40 | PASS | 14.5 / 15 | 978 ms, 41 of 41 | 40.2% / 61.1% | 56% / 58.6% | 0.000005 |
| 60 run 1 | FAIL (stopped at admission) | none measured | none measured | 61.3% / 87.7% | 77.7% / 78.2% | 0.000008 |
| 60 run 2 | FAIL (bar 1) | 14.5 / 15 | 1,333 ms, 61 of 61 | 54.7% / 88.7% | 76.8% / 79.2% | 0.00009 |
| 60 run 3 | PASS | 14.5 / 15 | 1,385 ms, 61 of 61 | 52.9% / 90.7% | 76.4% / 78.8% | 0.00003 |

Every run is valid: no load machine went above 85% CPU.

**Fix 1 works.** No member was kicked while a meeting was running, in any of the five runs. Every
`send queue full, kicking member` line came in the final second, when the harness closed all
tabs at once. `broadcastLocked` logs that line on every send to a member that is already
dropped and still in `room.Members`, so 1,403 lines at 60 are a few lines per closing tab, not
1,403 kicks.

**Finding 6: one room page crashed (60 run 1).** P32 was let in and reached "Encrypted"; the
batches after it were admitted. Then its page showed the route error screen ("This page didn't
load"), so the room had 59 members and the harness's 60 s wait for every media connection timed
out. That screen is `RouteErrorBoundary`, which catches an exception thrown while rendering. It
was not a failed code download. A failed `app.js` load shows "The call couldn't start" instead,
and both lazy chunks (`RoomGate`, `LegacyCallRoute`) load at the door, before the knock. Server
HTTP timeouts (`ReadHeaderTimeout` only) and file limits play no part, since the page had
already loaded its files. A jsdom probe that grew a guest's room from 33 to 60 people, with
tiles, talkers and camera flags changing (168 re-renders), did not throw. The harness keeps
console error text only under `POOL_DEBUG`, so the exception's message was not recorded. Runs 2
and 3 had no crash.

**Finding 7: a returning member can miss one video.** In 60 run 2, after two members left and
came back, returning P58 had one tile (P07) that never showed a frame, still after the second
look. In the 20 run, returning P19 recorded no first decoded frame at all, although every tile
check passed. Both cases came after a leave and return. Earlier cloud runs never reached the
churn step. The cause is not known. A missing keyframe request for a slot a returning member
is given is a candidate, not proven.

Qualification is not met: the 60 rung went FAIL, FAIL, PASS, and the bar is three passes in a
row. `DefaultLimits` stays `Admit 50, MediaSlots 8, ShareSlots 2`.

## 14. Third cloud run, with error capture (2026-11-30)

Same hosts as section 13 (A1 8 OCPU / 48 GB SUT, 3 E4 12 OCPU / 24 GB load machines), one
`provision.sh --yes`, `ladder.sh setup`, three runs at 60, and `teardown.sh` from an EXIT trap.
Paid time was about 26 minutes on the load machines (about $0.45). Teardown reported "teardown
complete"; afterwards the tenancy held only `cloche-beta` (RUNNING, created 2026-11-21) and its
own boot volume, with no security group and no block volume. Harness at 740d25fe for runs 1-2
and f2699ba7 for run 3.

| Run | Verdict | Cause | Load CPU p95 / max (worst machine) |
|---|---|---|---|
| 60 run 1 | FAIL (bar 1) | Finding 7: returning P58, tile P01 blank after the second look | 77.9% / 79.8% |
| 60 run 2 | FAIL (stopped at admission) | Finding 6: P44 hit `RouteErrorBoundary` | 77.9% / 81% |
| 60 run 3 | FAIL (stopped at admission) | Finding 6: P39 hit `RouteErrorBoundary` | 77.8% / 80.5% |

Every run is valid. Bridge loss stayed below 0.00001.

**Finding 6 is React error #185, "Maximum update depth exceeded".** Both crashed tabs logged
`Error: Minified React error #185` and then showed "This page didn't load". Both crashed during
admission, with 30 to 45 people in the room. React 19.3 counts a commit as nested when it
committed Sync, InputContinuous, Default or Transition lanes and still has Sync, InputContinuous or
Default work pending afterwards (`react-dom-client.production.js`, after `ensureRootIsScheduled`).
The count resets only after a commit with nothing pending, so a long run of commits that each
leave an update behind can reach 51 without any one component looping forever. The production
build names no component. Not the cause, by reading: unstable store selectors (none), ref
callbacks or layout effects that set state in gallery mode (none mounted), `onAdmitted` (stable),
the layout engine (it switches mode only for a share or a spotlight), and conditional
`setState` in `LegacyRoom` (all inside effects with deps). The next step is a build that names
the component (React development build, or a local real-browser storm of 45-person views).

**Finding 7: the slot's packets stop.** Run 1's dead-tile line: `after churn: P58 blank P01:
asked 720 page-map mids [r4v] bridge ssrcs [cam:1781071925] forwarded true rtp
[["r4v",{"offered":1781071925,"ssrc":1781071925,"bytes":6028,"frames":34,"kf":5}]]`. The
constraint, the page-map, the bridge map and the offered SSRC all agree, and the bridge lists the
source as forwarded. That mid decoded 34 frames (5 of them keyframes, about 2 s of video) and then
received no more bytes. The other returner, P59, showed P01 only on the second look. So the stall
is on the bridge side or on the wire, not in the page. Run 3's harness adds packets, loss,
PLI/FIR/NACK, ms since the last packet, track muted, and which mid the tile shows; run 3 stopped
before the churn step, so those fields are not yet seen.

Qualification is not met. `DefaultLimits` stays `Admit 50, MediaSlots 8, ShareSlots 2`.

## 15. Finding 6 worked locally, and the Finding 7 re-ask question (2026-11-30)

No cloud resource was used.

**The instrument.** `scripts/slice8/burst/nested-patch.mjs` patches React's development client so
it keeps its nested-update count in `globalThis.__latchNested` (React throws #185 past 50) and
traces each update scheduled once the count is high (count, lane, component, caller). The probe's
self-test (`selftest=1`, a deliberate layout-effect loop) reaches 51 and names the component.

**Reproduction attempts.** #185 did not reproduce on the laptop.

| Probe | Highest nested count |
|---|---|
| One-tab burst page (`scripts/slice8/burst/run.cjs`), fake pooled app.js, 45-60 people, CPU slowed 6-12x, newcomer and growing room | 3-4 |
| Real client on React's development build (`build-dev.mjs`) on a local `latch-pool` stack, 14 publishers, 2 churn | 3 in every tab, no React warning |
| Same, 24 publishers | laptop stalled at 17 let in (load 63 on 12 threads); 1 |

The field state (a tab let into 30-45 people on a load machine at 78%) is out of the laptop's reach.

**The chain the probes do show.** React 19.3 renders Sync, InputContinuous and Default lanes
together, and flushes a Sync commit's passive effects inside the commit, so an update scheduled
in those effects counts as nested. The traced chain: a Sync commit runs useTilePage's effect,
which calls `setShownIds`; useSyncExternalStore re-renders `LegacyLayout`; its effect calls
`setVisibleTiles`; app.js sees a new ask and calls `publish()` at once; `onView` was the route's
`setView`, so the view update is scheduled inside the commit. The field stack ends in a zustand
listener (`Set.forEach` in the `LegacyCallRoute` chunk) and is cut at 600 characters before its
caller, which fits this chain but does not prove it is the only path to 51.

**The fix.** `mountLegacyCall` (client/src/legacy/adapter.ts) hands the shell only the latest
view, at most once an animation frame, with a 100 ms timer for a hidden page (no frames).
Unmount drops a view that has not been delivered. No publish schedules a React update inside a
commit any more. On the burst probe, direct `setView` reads 3; through the adapter it reads 0-1,
and the growing-room run rendered the room 34 times instead of 87.

**Regression proof.** `client/src/legacy/LegacyCallRoute.burst.test.tsx` renders the real route
on the patched development React: a guest is let into 45 people, 15 more follow, every message
publishes, page-maps are held and coalesced as on the server, and the talker moves every 20 ms.
It asserts React's own count stays at 1 or below. With the adapter passing `onView` straight
through, it reads 3 and fails 3 runs out of 3.

**Finding 7: should a stalled tile re-assert ReceiverVideoConstraints once?** No, by the bridge's
code. In `jitsi/jvb:stable-10741`, `BitrateController.setBandwidthAllocationSettings` returns
without reallocating when `AllocationSettingsWrapper` reports no change, and app.js
`sendConstraints` already drops a message equal to the last one sent, so a literal re-assert
never reaches the allocator. A drop-and-restore would: but `AdaptiveSourceProjection.setTargetIndex`
only stores the target, and `accept()` already asks the sender for a keyframe on every packet
while the projection needs one and the target is above -1. Run 1 listed the stalled source as
forwarded, so its target was set. A toggle would add nothing the bridge was not already doing
while P01's packets reach it. Nothing is built for Finding 7. The next data: run 3's extra
dead-tile fields (packets, last packet, PLI/FIR) and the bridge's debug state for the stalled
receiver, in the next cloud run.

## 16. Fourth cloud run: #185 fix confirmed, Finding 7 traced to the bridge (2026-11-29)

Same hosts as section 14 (A1 8 OCPU / 48 GB SUT, 3 E4 12 OCPU / 24 GB load machines), harness at
9bd56995 (bridge view of a dead tile, read over ssh forwards on loopback only). Load machines ran
about 31 minutes (about $0.52). `teardown.sh` ran from the driver's EXIT trap and reported
"teardown complete"; a separate listing then showed only `cloche-beta` (RUNNING, created
2026-11-21) and its own boot volume, with no block volume and no security group.

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Verdict | FAIL (bar 1: after churn, P58 tile P06 blank) | PASS | PASS |
| Tile fps, worst step p10 / median | 14.5 / 14.5 | 14.5 / 15 | 14.5 / 15 |
| Join to first frame p95 | 1,274 ms, 61/61 | 1,359 ms, 61/61 | 1,359 ms, 61/61 |
| Epoch after leave / return | 638 / 678 ms | 501 / 733 ms | 682 / 791 ms |
| SUT CPU mean / p95 / max | 51.2 / 85.7 / 90.2% | 55.4 / 84.4 / 85.3% | 47.8 / 85.9 / 86.8% |
| Bridge stress max | 1.059 | 1.037 | 1.045 |
| Load CPU p95 / max (worst machine) | 76.3 / 78.9% | 76.7 / 78.6% | 75.1 / 79.8% |
| Max bridge loss | 0 | 0 | 0.0000016 |
| Tiles decoded only on the second look | 46 | 18 | 98 |

**Finding 6 is fixed.** No React #185 and no "This page didn't load" in any of the 180 tabs
(6f0d4473). Every run logged "PASS: no page errors".

**Bridge stress is a CPU plateau, not a burst.** stable-10741 computes stress as CPU use (steal
included) over `cpu-usage.load-threshold` 0.9 (`load-measurement = "cpu-usage"`, reducer off). It
stayed above 1.0 for 101-126 s in every run, from "everyone talking" through "two pins per
viewer", and was below 1.0 at "shares stopped". The 8-core SUT is near saturation with 60
people all talking.

**Finding 7: the bridge stopped forwarding one source to one returner.** Run 1's readout:
P58's browser received 13 packets for P06 on the offered SSRC (13 frames, 1 keyframe, 1 PLI) and
none for 9.5 s. The bridge view, two reads 2 s apart: P06's packets kept reaching the bridge
(31 in 2 s); P58's outgoing counter for that SSRC was 13 at the first read and 43 at the second.
So the bridge sent exactly the 13 packets the browser got, sent nothing for at least 10 s while
P06's video arrived, then resumed by itself. At the second read the allocation (target E0S0T2,
720 asked, forwarded true) and the projection (targetIndex 2, needsKeyframe false) were normal;
P58 had seen 23 SSRC remappings over its 11 video slots. Not the network and not the page.
Which bridge state held the gap (allocation off, or projection waiting for a keyframe) is not
proven: a single pair of reads came after the gap ended.

**Slow tile starts.** 18-98 tiles a run were blank 6 s after a layout change and fine 4 s later,
mostly at "shares stopped" (all 60 viewers go back to gallery together), with stress below 1.0.

**Candidate (not built): `cc.initial-max-height-px = 0` in `jvb/custom-jvb.pooled.conf`.** The
720 comes from the shipped config, whose path has no bridge channel. On the pooled path every
client sends ReceiverVideoConstraints when its channel opens, so 720 makes each new or returning
endpoint forward up to 11 sources before its own asks arrive, and then reallocate and remap.
JVB's reference.conf says a non-zero value "leads to a race condition where video media is sent
before clients are ready to receive it, resulting in excessive PLIs and delays displaying
video". Finding 7 has only hit returners. It does not explain the shares-stopped slow starts.
Not recommended, by the data: jitter on bulk constraint changes (stress peaks are not at share
teardown, and the bridge already coalesces keyframe requests per sender) and LastN / BWE tuning
(asks already cap video at 9 + 2; BWE read 20 Mbps, no oversending).

Qualification is not met (FAIL, PASS, PASS). `DefaultLimits` stays `Admit 50, MediaSlots 8,
ShareSlots 2`.

## 17. Fifth cloud run, with initial-max-height 0 (2026-11-30)

Same hosts as section 13 (A1 8 OCPU / 48 GB SUT, 3 E4 12 OCPU / 24 GB load machines), harness
and bridge config at d9273b68 (pooled `initial-max-height-px = 0`, 500 ms bridge view); the only
tree edit was this kit's uncommitted section 16. One `provision.sh --yes`, `ladder.sh setup`,
three runs at 60 (churn 2), and `teardown.sh` from an EXIT trap under a 120-minute cap. Paid
time 02:04-02:39 local, about 35 minutes on the load machines (about $0.59); the SUT stays
inside the A1 free allowance. Teardown reported "teardown complete"; a listing afterwards showed
only `cloche-beta` (RUNNING, created 2026-11-21) and its boot volume, no security group and no
block volume.

| Run | Verdict | Failed bar | Join p95 | Load CPU p95 (worst) | SUT busy p95 | Bridge stress max | Slow starts |
|---|---|---|---|---|---|---|---|
| s5-r1 | PASS | none | 1345 ms | 75.2% | 85.5% | 1.04 | 15 |
| s5-r2 | FAIL | 1: P25 tile P01 blank at "shares stopped" and "after churn" | 1274 ms | 74.3% | 86.8% | 1.07 | 46 |
| s5-r3 | FAIL | 1: P57 tile P00 blank at "gallery page 1, everyone talking" | 1272 ms | 75.4% | 85.8% | 1.05 | 37 |

Every other bar passed in all three runs: bridge loss at most 0.000035, worst-step fps p10 14.5
and median 15, zero unasked video on the wire, 61/61 joins with video, epochs agreed within
641 ms (leave) and 845 ms (return), no page errors (#185 stays gone). Every "send queue full"
line falls in the last 0.1 s of each signaling log, when all tabs close; there were no
mid-meeting kicks.

**Finding 7 is not only a returner problem.** P25 (r2) and P57 (r3) were never churned, and r3
failed before churn. `initial-max-height 0` did not stop it. The two cases look different:

- r2, P25 tile P01: the page receives steadily but cannot build frames. Between the two steps
  packets went 1113 -> 2727 and bytes 151,892 -> 372,870, with lost 0 and last packet 10 ms
  old, but frames received and decoded stayed at 1 (one keyframe). P25 sent PLIs 24 -> 59.
  The bridge view agreed on the SSRC (out SSRC = offered SSRC 4038808823), forwarded about
  15 packets/s in and out for P01, target E0S0T2, needsKeyframe false, and saw no keyframe
  from P01 in its 6 s window. The page's PLIs did not produce a keyframe the receiver could use.
- r3, P57 tile P00: the page got 16 packets (16 frames, 1 keyframe) and then nothing for 12 s.
  In the same window the bridge counted 89 packets in from P00 and 90 out to P57 on the
  offered SSRC 1045804380 (target E0S0T0, forwarded true). The bridge's counters say it sent;
  the browser's say nothing arrived. The tile was fine at the next step.

Neither case is proven at packet level: the bridge view and the page stats are counters, not
headers. Telling them apart needs, for the dead pair, the RTP sequence numbers, timestamps and
SSRC on both sides of the bridge (what the bridge wrote to the wire and what the receiving page
accepted), and whether P25's PLIs reached P01.

Qualification is not met (PASS, FAIL, FAIL). `DefaultLimits` stays `Admit 50, MediaSlots 8,
ShareSlots 2`.

## 18. Finding 7 capture tools, built and proved locally (2026-11-30)

Owner approved three capture-only additions, all test-only and off unless a run asks for them.
No change to `media.go`, the Colibri builder, `crypto-worker.js` or the shipped configs.

| Item | What it records | Switch |
|---|---|---|
| 1. Dead-tile counters | Receiver page: the frame decryptor's drop counts by reason since the step began (one worker serves the whole page, so page-wide); per receive mid, frames assembled, out of the jitter buffer and freezes. Bridge: packets dropped over the 6 s window by the receiver's SSRC rewriter, SRTP encrypt and unknown-SSRC check, and by the sender's SRTP decrypt, unknown payload type and missing encoding (each counts every stream of that endpoint). | always, in the dead-tile readout |
| 2. Chrome failure counts | Per load-machine browser: SRTP unprotect failures (libsrtp error codes; total failures from Chrome's "previous failure count", since it logs 1 in 100), RTP demux failures by SSRC, payload type, MID and renderer, and unsignaled-SSRC drops. `gen-N-chrome-log-K.json` | `S8_CHROME_LOG=1` |
| 3. Bridge packet headers | For each dead tile, the bridge's own capture of both endpoints for the 6 s window: what the sender sent the bridge, and what the bridge sent the receiver after SSRC rewriting. Kept: RTP header rows (seq, timestamp, SSRC), VP8 picture ids, keyframe and padding flags, sequence gaps, picture-id jumps, RTCP feedback (PLI, FIR, NACK, BYE). `pcap-headers.json` | `S8_PCAP=1` |

Each `bridge-<step>-<receiver>-<sender>.json` names the two endpoint ids under `pcap`; the
entries of `pcap-headers.json` carry the same ids, with `rx` (endpoint to bridge) or `tx` (bridge
to endpoint).

Run: `S8_CHROME_LOG=1 S8_PCAP=1 scripts/slice8/ladder.sh run 60 2 LABEL`. `meta.json` records
both switches; `judge.cjs` adds `chromeLog` and `bridgeCaptures` to its info line (not bars).

How the raw data is handled:

- Chrome's stderr goes straight from `chrome-logged.sh` into `chrome-log-count.cjs`, which keeps
  counts and at most 5 sample lines per kind with the log prefix (time, pid, thread), addresses
  and long hex removed. No raw log is written. (A `--log-file` gets the browser process only;
  the WebRTC lines come from renderers. The B3-era `scripts/lib/chrome-log.cjs` counts ICE lines
  through a temporary raw file and is left as it is.)
- `docker-compose.pcap.yml` mounts `jvb/custom-jvb.pcap.conf` (the pooled config plus
  `jmt.debug.pcap.enabled`; `start-enabled` stays false). The harness turns capture on and off
  for the two endpoints only (`POOL_JVB_PCAP=1`). After the run, `pcap-headers.py` runs inside
  the bridge container, reads every capture, deletes it, and prints headers only; the raw
  capture never leaves the container. The writer's addresses are fake (127.0.0.1, 192.0.2.0).

Not available: `packetsDiscarded`. Chrome 158 reports it for audio only; the video
`inbound-rtp` has no such field. The readout carries frame stages instead.

Local proof ($0, laptop, Chrome 158, jitsi/jvb stable-10741):

- `node scripts/slice8/chrome-log-probe.cjs`, 3/3 PASS. Through `gen-server.cjs` exactly as a
  load machine runs it: a clean pair counts nothing; an offer without the MID extension and SSRC
  lines counts 142-176 demux failures by SSRC; a loopback relay that flips one byte in every
  other RTP packet (188-194 flipped) counts SRTP failures (err=7, at least 101). The counts file
  holds no address, log time, pid or long hex.
- `node --test scripts/slice8/diag.test.cjs`, 3/3 PASS: synthetic Chrome lines (scrubbing,
  per-SSRC and per-renderer counts) and a synthetic capture with a known sequence gap, picture-id
  jump, PLI and padding packet; both captures, good and corrupt, are deleted.
- Three local rehearsals in a row of a diagnostic run (12 publishers, local `gen-server.cjs`
  with Chrome counting, pooled stack with the pcap overlay, `POOL_FORCE_READOUT=1` to run the
  dead-tile readout once on a healthy tile): all PASS; each produced the worker, frame-stage and
  bridge-drop lines, turned capture on/on then off/off, and gave 4 parsed captures (rx and tx of
  both endpoints, 0 sequence gaps, 0 picture-id jumps, RTCP present) with none left in the
  container.
- Gates: `npm run test:scripts` 198/198, `check:privacy` passed, `shellcheck -x` clean.

**Baseline to read the cloud run against.** Healthy local runs logged 12,676-15,251 Chrome demux
failures over 121-130 SSRCs (payload types 100 and 111) per 12-person run. A demux count on a
dead tile's SSRC therefore means something only against that baseline: the question is whether
the dead tile's offered SSRC is in `bySsrc` during its gap.

What the cloud run can then answer, per dead pair:

- r3 shape (bridge says it sent, page got nothing): the bridge's tx capture shows whether packets
  on the offered SSRC left the bridge with continuous sequence numbers; the Chrome counts show
  whether that SSRC failed SRTP or demux in the receiving browser.
- r2 shape (packets arrive, frames stay at 1): the tx capture shows the slot's VP8 picture ids
  across the gap (candidate 2: a picture-id jump when the slot changes source while sequence
  numbers stay continuous), whether a keyframe was sent, and the frame stages show where frames
  stop (not assembled, dropped by the decryptor, or not leaving the jitter buffer).
- PLIs: the receiver's rx capture holds the PLIs it sent; the sender's tx capture holds the PLIs
  the bridge passed on.

Cloud run not started; it waits for the owner's approval (about $0.60).

## 19. Sixth cloud run, with the Finding 7 capture tools on (2026-11-30)

Same hosts as section 17 (A1 8 OCPU / 48 GB SUT, 3 E4 12 OCPU / 24 GB load machines, 2
browsers each), tree at 28f5f219 with no edits, `S8_CHROME_LOG=1 S8_PCAP=1`. One
`provision.sh --yes`, `ladder.sh setup`, three runs at 60 (churn 2), and `teardown.sh` from an
EXIT trap under a 120-minute cap. Paid time 18:54-19:31 local, about 36 minutes on the load
machines (about $0.60); the SUT stays inside the A1 free allowance. Teardown reported
"teardown complete"; a listing afterwards showed only `cloche-beta` (RUNNING) and its boot
volume, no block volume and no security group.

| Run | Verdict | Join p95 | Worst-step fps p10 / median | Epoch leave / return | Load CPU p95 (worst) | SUT busy p95 | Bridge stress max | Slow starts |
|---|---|---|---|---|---|---|---|---|
| s6-r1 | PASS | 1427 ms | 14.5 / 15 | 659 / 715 ms | 78.7% | 83.5% | 1.07 | 64 |
| s6-r2 | PASS | 1395 ms | 14.5 / 15 | 674 / 667 ms | 77.4% | 83.3% | 1.06 | 121 |
| s6-r3 | PASS | 1316 ms | 14.5 / 15 | 558 / 792 ms | 79.5% | 83.0% | 1.02 | 44 |

Every bar passed in all three runs: bridge loss at most 0.000011, zero unasked video on the
wire, 61/61 joins with video, no page errors. No tile stayed blank, so the dead-tile readout,
the bridge view and the packet capture never ran (`pcap-headers.json` is an empty list in each
run). Chrome counted no SRTP failure and no unsignaled drop; demux failures were 446,329,
488,761 and 420,106 lines per run over the 6 browsers, the 60-person baseline for any later
dead SSRC. Every "send queue full" line falls in the last 0.06-0.16 s of each signaling log,
when all tabs close; there were no mid-meeting kicks.

**Three passes in a row at 60 (kit section 6).** Finding 7 did not occur, so its cause is still
unknown: the capture tools are in place for the next time it does. Across sessions 4-6 the 60
rung went 6 of 9 (2, 1 and 3). Promotion (section 10) waits for the owner's go-ahead. `DefaultLimits` stays
`Admit 50, MediaSlots 8, ShareSlots 2` until then.

## 20. Promotion to the shipped default (2026-11-30, local only)

Owner go-ahead after section 19. `main` fast-forwarded to `slice8/qualify` (the #185 per-frame
batching fix, the page-map hold and the capture tools came with it), then one promotion commit
on top. Not pushed, not deployed; the Beta VM is untouched.

What changed:

- **Pooled path is the build default.** The `fiftyp` files lost their build tag. Deleted the
  default-path files they replaced: `cmd/meet-signal/bridge_default.go`,
  `internal/signal/pool_default.go`, `internal/focus/colibri_caps_default.go` and its test. Every
  shipped hub calls `EnablePool` at start, mounts `/bridge` and asks JVB for `ssrc-rewriting`.
  The media-slot offer (`BuildParticipantOffer`) stays for a hub without the bridge (unit tests)
  and its golden tests are pinned at the 8-slot shape they were written for (`mediaSlotLimits`).
- **`DefaultLimits` = Admit 60, MediaSlots 60, ShareSlots 2.** `POOL_MEDIA_SLOTS`, `POOL_ADMIT`
  and `SetPoolMediaSlots` / `SetPoolAdmit` are gone: the binary reads no limit from the
  environment. Allocator tests that need slots to run out set `MediaSlots = 8` themselves.
- **`jvb/custom-jvb.conf` is the pooled config:** colibri-ws on the private network (port 9090,
  never published), `cc.initial-max-height-px = 0`, `ssrc-limit` 11 video / 5 audio, loudest-only
  routing 5 + dominant. `jvb/custom-jvb.pooled.conf` is deleted. `docker-compose.pooled.yml` now
  only publishes the bridge REST on loopback and keeps test logs; the pcap config includes the
  shipped one.
- **`/bridge` through Caddy:** no change. Caddy proxies every path; the Beta gate covers only
  the landing page, room creation and `beta_pass` URLs, so `/bridge` is open like `/ws`.
  `deploy/check-beta-exposure.cjs` passes on the merged config.
- **Regression proof:** `TestBuildHandlerMountsTheBridgeProxy` (a request without a valid
  bridge-token gets 401 from the shipped handler; with the mount removed it gets the SPA's 404).
- **Browser smoke (T-B1).** The bridge rewrites SSRCs per receiver, so the smoke finds each share
  at a receiver by its page-map (share mids carry the sharer's client id) and checks the slot
  cleared on the SSRCs that receiver saw. A receiver gets only the share video it has on show,
  and the share view shows one share until Both is picked, so browsers 0 and 1 pick Both. The
  B3 pin maps these two blocks back to their old text (`SLICE8_SMOKE_BLOCKS`), so its hash holds.

Local proof on the shipped stack (`docker-compose.yml` + `docker-compose.test.yml`, no pooled
overlay, Chrome 158):

- Pooled acceptance at 12: PASS 3/3.
- Browser smoke: T-B1 passed in every run that reached it (7/7). Two of five plain runs and one
  of thirteen instrumented runs failed earlier, in the room-fit check at 375x812, with "panel
  invite leaves the viewport": the invite panel enters with a 24 px slide
  (`cloche-flyout-enter`) and the check measures two animation frames after opening. Never three
  in a row, so `NON-BLOCKING_FLAKE` (AGENTS.md section 1); the panel code is unchanged here.
  Candidate fix, not built: wait for the panel's animations to finish before measuring.
- Gates, owner list, three passes in a row, all green each time: `go test -race -count=3 ./...`,
  `GODEBUG=fips140=only go test ./...`, `go vet ./...` (4 packages), `npm test` (464, 462 pass,
  the 2 opt-in `LATCH_FIFTYP` JS gates skipped as before), `typecheck`, `check:privacy`,
  `check:sw`, `build`. Once each: `test:shell` 997/997, `test:scripts` 199/199.
- `DefaultLimits` is now `Admit 60, MediaSlots 60, ShareSlots 2`. Finding 7 stays open; the
  capture tools (`S8_CHROME_LOG=1 S8_PCAP=1`) are ready for the next blank tile.

## 21. Beta deploy and the 2-core room cap (2026-12-03)

Owner said "push and deploy to the beta site". `main` went to origin through `fc8b4bd8` (Slice 8
plus three UI commits) and the beta VM (A1, 2 OCPU) runs it since 2026-12-03, deployed at 0
conferences. The rollback needs the old JVB conf as well as the old image, because the shipped
`custom-jvb.conf` is now the pooled one; the steps are in the runbook's "Running the beta".

**Smoke before the deploy:** run 1 failed, run 2 passed every phase.

- Run 1 stopped between the phase 3d PASS line and the `ROOM-FIT: clicking Close Share this room`
  line, with a bare `AssertionError` (SE3 prints only the error class). The assertions in that span
  are, in order: the invite flyout closed, More's hit test, the room-fit list at 375x812, Close
  Share this room on-screen, and Close's hit test. The exact one is not recorded.
- It is the same span as the known "panel invite leaves the viewport" flake (section 20). Count on
  Slice 8 code so far: 4 of 20 smoke runs failed there (2 of 5 plain, 1 of 13 instrumented, 1 of
  2 at this deploy), never twice in a row, so still `NON-BLOCKING_FLAKE`.
- Open: build the candidate fix (wait for the panel's animations before measuring), or have the
  smoke name the failing assertion by its label without printing its message, so the next
  occurrence is attributed instead of inferred.

**Room cap on 2 cores:** 60 qualified only on 8 cores; on a true 2-core SUT, 12 passed and 20
failed (sections 12-13). `LATCH_ROOM_CAP` (meet-signal env, read once at startup) lowers the
admission cap and nothing else: media slots, share slots and the offer shape stay as shipped. Only
2 to 60 is accepted; anything else stops the server at startup. The beta VM sets 12. Remove it
after a resize to 8 cores.
