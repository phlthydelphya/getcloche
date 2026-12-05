# Latch S1b post-merge independent security review

**Subject:** `main` @ `97c326b` (S1a/S2/S1b merge, knock deadline `28492aa`).
**Reviewer:** fresh read-only subagent with no session history; produced Parts A-G as requested. Prior baseline: `latch-review.md` (reviewed `2a8f61a`, pre-S1b).
**Source state:** working tree differed from HEAD only in docs. Reviewer ran `go test -count=1 ./...` (4 packages ok) and `npm test` (90/90) at HEAD. Not run: `go test -race`, `test:mls`, `test:shell`, browser smoke, Docker. Real-browser WebSocket event ordering was not reproduced.
**Verification status:** findings are the reviewer's. The F-1 server-side validation gap (`waiting.go:55-57`), the fatal `error` case (`app.js:869`), the unguarded knock decode (`app.js:877-880`) and the double `hostDropped` binding (`app.js:811-812`) were re-confirmed in the tree by the requester at `97c326b`. Everything else is unconfirmed by us.

## Audit outcome (explicit)

- **No confidentiality break.**
- **No admission-crypto break.**
- **No knock/admit bypass.**
- **No `admitAuth` bypass.**
- The confirmed problems are availability and robustness: two independent ways to kill the host session (which freezes the room permanently), host-reconnect and revocation gaps, and unresolved seat/door exhaustion.
- **S1b is not exposure-ready** until F-1 and F-2 are fixed and re-reviewed.

## Part A - prior findings

| ID | Verdict | Basis |
|---|---|---|
| M1 | NOT RESOLVED | `mls-wasm/src/lib.rs:487,530,686,715,753` still `merge_pending_commit` right after staging, before the DS orders the commit. Staged-commit gate covers receivers only (`lib.rs:620-656`, `app.js:243-261`). `OwnPendingCommit` arm (`lib.rs:571-574`) is dead: own commits are skipped by bytes (`app.js:218`). Host reconnect now keeps MLS state (`app.js:928-931`), so a commit lost in transit is a durable host fork. |
| M2 | PARTIAL | Authority wedge gone: commit/Welcome/key-package authority is `Room.hostAuthority` (`hub.go:172`, `ws.go:180,197`, `keypackages.go:87`); hint skips waiting/knockless connections (`hub.go:363-375`, 418ce7f/3551410). Gap: the qualifier is `admitted`, set at Welcome send (`ws.go:219-221`), not `ready`; admitted-not-ready or zombie members can hold the hint. Tests only cover admitted+ready (`admin_transfer_test.go:34-38`). |
| M7 | PARTIAL | Silent takeover closed: needs room secret, valid knock proof, KeyPackage identity == clientId, host click (`host.ts:103-142`); departed leaf removed before re-admission (`host.ts:127-140`). Still open: `K_admit` shared by every secret holder, so any holder can assert an unused clientId/display name; credentials self-asserted (README:131); no fingerprint surface. |
| L11 | RESOLVED | All 17 `waitForFunction` calls in `scripts/browser-smoke.cjs` pass `(fn, arg, {timeout})`; failures rethrow (`:300-303`) and set `exitCode = 1`. Not re-run (no Docker). |
| H1 (context) | NOT RESOLVED | `ws.go:67-104` has no read deadline, pong handler or ping ticker. |

## Part B - findings

### F-1 High - unauthenticated one-message kill of the host session
- Server validates only `Knock.ID != ""` (`waiting.go:55-57`) and relays the knock verbatim (`:112`). Reviewer sent `knockId:"$$$"`, `kpHash:""`, `proof:"!"`, 900 KB `nameCt`; all reached the host queue unchanged.
- Host decodes with `b64decode` (`app.js:877-880`, `mls.js:12-17` `atob`), which throws. Throw goes to `failSession`, then `leave()` (`app.js:369`). Server treats it as a deliberate host leave (`hub.go:335-337,383-386`); seat ends, `hostDepartedLocked` (`waiting.go:246-269`) tells waiting guests no-host; room is frozen permanently (creator token spent).
- Wrong-length variant: valid base64 but wrong-length `kpHash`/`knockId` makes `letIn`/`notNow`/`deny` throw `RangeError` (`proof.ts:53-56`, `decision.ts:36-39`); `app.js:897-900` then calls `failSession`.
- Attacker needs only the room ID (URL path), not the secret.
- Controls that fail: server never checks knock fields; `present()` (`host.ts:96-101`) validates nothing; no try/catch per knock; no malformed-knock tests (`app.test.cjs` uses a lenient Buffer `b64decode` that hides this).

### F-2 High - any server `error` to the host is fatal; a full room deterministically kills the host
- `app.js:869` (`case 'error': throw`) sends any server `error` to `failSession`.
- Trigger 1: server refuses a Welcome at the 8-admitted cap (`ws.go:205-211`); host client has no capacity check before `add_member` (`host.ts:168`, `app.js:759-764`); host has already merged locally and sent `mls-commit`, leaving a phantom 9th leaf.
- Trigger 2: Welcome target gone (`ws.go:226`); an admitted secret holder can time this from a second socket.
- `waiting_test.go:1131` tests only the server half.

### F-3 Medium-High - host reconnect defeated by error+close double handling
`app.js:811-812` binds both `onclose` and `onerror` to `hostDropped` without the guard the guest got (`app.js:506-508`). Second call hits `failSession('host reconnect refused')` (`:924`). Reproduced in harness; not verified in a real browser.

### F-4 Medium - host misses departures during reconnect grace
Reclaim replays only knocks (`hub.go:289-297`); reconnect branch (`app.js:837-843`) never diffs MLS tree vs roster; `reconcileGroup` (`app.js:89-96`) has no callers. A member who leaves during the outage is never removed and keeps group epoch secrets.

### F-5 Medium - Add commit and Welcome no longer adjacent
`letIn` is click-driven with awaits between commit send and Welcome (`app.js:760-763`, `host.ts:169-172`); server stamps `Seq: room.MLSSeq` at Welcome time (`ws.go:214`). A second admit/removal in the window strands the guest at an older epoch (fail-closed).

### F-6 Medium - seat and door exhaustion (P-S / T3 / H1) not addressed
`register` (`hub.go:253`) caps 16 connections per room, nothing per caller; `callerKey` used only for knock caps (`waiting.go:93-101`); no upgrade or message rate limit. An attacker with only the room ID holds ~15 sockets (recycled every 30 s) and locks guests out via `refuseTaken`. T3 per-key member cap not implemented. Independent of caps: room creation uncapped once joined (M3), host socket has no idle handling (H1).

### F-7 Low - knock-deadline gaps
clientId-reuse bypass (`waiting.go:235` keyed by clientId; reproduced), no deadline for admitted-not-ready connections, untested `room == nil` guard.

### F-8 Low - frozen-room REST exposure
`hostAuthority` true for any member when `Host == ""` (`hub.go:172`), so `keypackages.go:87` lets a token-holder list all `{clientId, keyPackage}` and consume single-use key packages (reproduced, 200). Window: socket connected before the host left.

### F-9 Low - guest robustness
`guestDropped` (`app.js:675-698`) does not bump `state.generation`; an in-flight `joined` handler can throw and `failSession` kills the re-knock. Guest `failSession` never calls `onState`, leaving a dead session with no gate.

### F-10 Low - unbounded knock field sizes
Capped only by the 1 MiB read limit (`ws.go:73`); ~1 MB per waiting entry (up to 8), re-relayed at each host reconnect (`hub.go:291-296`).

### F-11 Low - frozen-room removal unconstrained (owner-accepted residual)
With the host leaf gone, any ready member can remove any leaves (`app.js:189-214`); OpenMLS 0.9.0 has no identity-preservation check on an UpdatePath leaf, and `commitVerdict` passes proposal-less commits (`app.js:200`).

### Info
- `README.md:131` stale ("Anyone who knows a room name can join", "no reconnect").
- `latch/admit/v1` reused as HKDF info and MAC label (different primitives/keys; harmless).
- `nameCt` not covered by the knock proof (AEAD-bound to room and client only).
- Roster, `Seq`, `from` are server-supplied and unauthenticated (`app.js:538-542`).
- Unverified `denied` still shows "The host didn't let you in" under the "Server said" label.
- Comment `guest.ts:274-276` contradicts `app.js:651`.
- Uniform host `password` rejection also fires for missing package / already-in-tree, burning honest guests' 5/min budget (`host.ts:159-166`).

## Per-question answers

- **B1 No.** `admitAuth` binds roomId, clientId, kpHash, knockId, welcomeHash (`proof.ts:58-97`); knockId check drops stale pairs (`guest.ts:205`); duplicate Welcome claimed synchronously (`guest.ts:206-210`); duplicate knockId handled at `host.ts:121-126`.
- **B2 Holds.** Tag recomputed from the guest's own fields (`guest.ts:296-301,324`); valid-tag label set only at `:326`; missing/invalid/server-said all yield "server-said" (`:322,335`); decision byte bound (`decision.ts:48`).
- **B3 Separated.** Distinct labels, length-prefixed variable fields, fixed-width tails; `K_admit` and `K_name` HKDF-separated.
- **C1 No.** Server "admitted" needs a knock plus host-authority Welcome (`ws.go:215-223`); knockless `ready` refused (`ws.go:125-128`); client `inGroup` set only in `guestAdmitted` after verification (`guest.ts:142-173`).
- **C2 Yes.** Verified `not-now` never sets `hostSettled` (`guest.ts:325-331`); server re-shows after 60 s (`waiting.go:144-151,288-293`); host `notNow` never adds to seen-set (`host.ts:183-189`).
- **C3 Partly no.** Guest handles `close` only (`app.js:508`); host does not (F-3); re-knock race and no-gate failure (F-9); a guest whose client rejects the Welcome waits forever (no deadline for admitted-not-ready).
- **D1 No** (caveat: with `Host==""` any ready member may commit/Welcome, but the waiting set is empty, `waiting.go:255-261`). Clients reject Add/GCE from non-hosts (`app.js:150-158,192-194`).
- **D2 No smuggling found.** OpenMLS 0.9.0 `process_message` never stores proposals; `lib.rs:585-613` never calls `store_pending_proposal`; builders use `consume_proposal_store(false)`.
- **D3 Yes, with residuals** (M2 gap, zombie admin per H1, F-4).
- **E1 Yes in normal operation** (`hub.go:280-285,380,426`, `ws.go:160`); exception F-8 in a frozen room.
- **E2 Yes, one gap.** Welcome carries `rosterLocked` (`ws.go:214`, `hub.go:306-314`); roster is unauthenticated; `guestRemoveDeparted` can wrongly evict an admitted-not-ready peer at host departure (narrow race).
- **F1 No.** Reject drops the commit (`lib.rs:662-667`); no await between stage and accept (`app.js:225-261`).
- **F2** M1 remains (Part A, F-5). **F3** M7 PARTIAL (Part A).
- **G1 Fix correct, gaps remain.** No timing race (callback takes `h.mu` and re-checks, `waiting.go:231-239`); clientId bypass reproduced. Mutants via overlay: reverting the arm call FAILS the idle test; dropping the Waiting clause or the knockless clause FAILS the sparing test; dropping the `room == nil` guard SURVIVES. Tests assert the delay symbolically, never 30 s.
- **G2 Yes, still exhaustible** (F-6; H1 unresolved; every reconnect is a fresh `Member` with a 64-slot channel and a 30 s timer).

## Decisions (owner, 2026-09-23)

1. Record this review here.
2. Fix F-1 first, then F-2.
3. Re-review, then assess F-3/F-4.
4. F-5 and F-9 before the 50P scale-up. F-6 stays under P-S / T3 / H1. F-7..F-11 later.

## Remediation status

Branch `fix/s1b-review-f1-f2` (from `97c326b`), uncommitted; every change test-first (RED observed before each fix).

- **F-1 fixed, three layers.** Server `validKnock` (`waiting.go`) refuses a knock whose `knockId`/`kpHash`/`proof` are not strict base64 of exactly 16/32/32 bytes or whose `nameCt` is not strict base64 of at most 1024 bytes; it never reaches the host. Host `present()` (`host.ts`) drops wrong-width fields. Host `hostKnock` (`app.js`) catches an undecodable knock and drops it. Tests: `knock_validation_test.go` (15 malformed cases plus boundary controls), `host.test.ts` width test, `app.test.cjs` end-to-end with the production `atob`-based decoder (the old Buffer decoder had hidden this). Legacy Go tests that used fake knock values now use well-formed ones.
- **F-2 fixed.** The two operational Welcome refusals (`room-full`, `welcome-target-gone`) are coded server errors carrying the target `clientId` (`ws.go`); the host survives them and removes the leaf its Add commit created (`app.js` `hostWelcomeRefused`). Any uncoded error stays fatal. Tests: `welcome_refusal_test.go`, three host tests in `app.test.cjs` including an uncoded-still-fatal control.
- **Known residual (not fixed).** After a `room-full` refusal the guest stays waiting on the server while the host has marked the knock final, so the guest is never re-prompted and ends in `expired` after 10 minutes. No host-side capacity pre-check was added because the 8-cap is a server constant that 50P-01 will change.
- **Gates at this tree:** `go test -race -count=1 ./...` ok, `go vet ./...` clean, `npm test` 95/95, `npm run test:mls` 12/12, `npm run test:scripts` 9/9, `npm run test:shell` 187/187 (27 files), `npm run typecheck` clean. Real-MLS shell tests needed `client/pkg` and `client/pkg-node` rebuilt (both were stale, gitignored build output). Not run: browser smoke, Docker.
- **Not re-reviewed.** F-3 to F-11 are untouched.
- **Re-review of F-1/F-2 (2026-09-23): both RESOLVED**, with new findings H-1 (High), M-1, M-2 (Medium), L-1, L-2 (Low) open. See `s1b-post-merge-review-r2.md`. The post-merge review is not complete.

### F-1 direction
Validate knock fields server-side and drop malformed knocks before relay. The host treats a malformed knock as an invalid request, not a fatal session failure.

### F-2 direction
Split server errors: MLS integrity error is fatal; admission failure and operational failure (room full, guest disappeared, Welcome target dropped) are non-fatal and must not destroy the host session.
