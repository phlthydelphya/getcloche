# P-0: stopped at Q3 (IR-L3)

**Verdict: production no-go for cross-worker nonce uniqueness by construction; P-1 remains blocked. The proposed contract goes to security review.**

Production baseline: `09bb5830104a8089093b0299b6378ddbf82d127d`.
Reproducer and verification SHA: `c4a970c212e5219b9eb836f9ca494b271b437c84`.
Date: 2026-09-24. Branch: `lane-a/p0-simulcast-spike`.
Evidence: `artifacts/p0-spike-c4a970c-2026-09-24.log`.

**Owner decision after this run:** probabilistic separation is rejected as the
RC-1 closure criterion. Sender-specific domains and restart-safe counter design
are authorized. The historical measurements below remain unchanged. Follow-on
draft: `docs/superpowers/specs/2026-09-24-p0-sender-nonce-design.md`.
Production Q3 remains NO-GO pending implementation and independent review.
The owner-adopted acceptance boundary covers normal operation, worker
replacement, process restart, reconnect, crash recovery and supported persistence.
It excludes restoration of historical live cryptographic state unless an
external anti-rollback authority is introduced. Adoption is recorded on the board
at local `main` commit `3100b4b`, 2026-09-24 13:47 EDT. Q3 remains BLOCKED:
the contract at `a5031aa` goes to a Claude independent reviewer, then Gemini 3.1
Pro high. Hold P-0 implementation until the review rules; no lane A stack slot
until review is done. B1/F-3 can independently proceed through
its reviews, Machine 1 smoke and merge readiness under its existing gates.

**Detailed design available:**
`docs/superpowers/specs/2026-09-24-p0-media-v2-contract.md` selects the exact
exporter/worker KDF, control ownership, frame bytes, capability and recovery
rules. Frozen synthetic vectors and Python/Node reference checks live alongside
this README. These are design evidence; no production or JVB fix is claimed.
Verified at `548eec3c9427428bb582032d3c1a7c685d53f502` (P-0a M1): 31/31 Node reference and
lifecycle tests, plus independent Python verification of all four synthetic vectors and the four
real-group vectors (`media-v2-real-group.json`, emitted by the mls-wasm test-utils test).
(The earlier 27/27 and synthetic-only result was at `47798491b77cce608f67e559f81c26bac3d2c782`.)
Commands, limitations and decisions as recorded before scope adoption:
[`p0-contract-report-4779849-2026-09-24.md`](../../../artifacts/p0-contract-report-4779849-2026-09-24.md).

Local `main` was fast-forwarded into the existing branch before work. The kit and
lanes plan were read from that merged tree. The owner's explicit worktree selection
was followed: `/mnt/c/Users/joshu/latch-lane-a`. No Git branch was created.

## Result and limits

The worker's shared counter does not race between concurrent layers: allocation is
synchronous and precedes the first encryption await. However, separate workers
derive the same AES-GCM key from the same epoch exporter and independently choose
only a random 64-bit nonce prefix. They have no enforced namespace separation.

The deterministic test injects the same prefix into two VM worker contexts using
real WebCrypto AES-GCM and the same synthetic epoch exporter. Each context encrypts
90 concurrent frames across three synthetic SSRCs, alternating key and delta
frames. Each worker emits 90 encrypted frames with 90 distinct nonces. Across the
two workers, the 180 encrypted frames contain only 90 distinct nonces. The desired
uniqueness assertion fails: **90 != 180**.

This is a controlled collision counterexample, not an observed random-number
generator failure, a demonstrated Chrome attack, or a browser simulcast result.
With independent uniform prefixes, the probability of a collision among 50 worker
prefixes is approximately `50 * 49 / (2 * 2^64) = 6.64e-17`. Worker restarts sharing
the same epoch key increase the number of prefix draws. No operational risk
threshold is inferred from that number. The no-go concerns the by-construction
hardening requested by IR-L3, not a newly discovered concurrency defect.

The kit explicitly says to stop and report if Q3 is no-go, and not to build a
workaround without an owner decision. No crypto change, offer change, Compose
operation, browser run, or mutation of production code followed this finding.

## Q1–Q6

1. **JVB forwarding and layer switching:** unmeasured. No shared-stack slot was
   requested or taken. The payload-descriptor hypothesis is not claimed as proven.
2. **Transform calls and worker topology:** statically, `client/app.js:292` installs
   every endpoint transform with `state.worker`. `client/crypto-worker.js:117`
   routes each transform to the shared encode/decode functions. Actual Chrome
   per-layer invocation and worker behavior remain unmeasured.
3. **A6, nonce uniqueness:** no-go for unconditional cross-worker uniqueness.
   `client/crypto-worker.js:13` draws the prefix; `:16` derives the common epoch
   key; `:24` allocates the shared counter synchronously and refuses wrap at
   `2^32`. The counter is sufficient within one worker until exhaustion. Prefix
   collisions defeat separation across workers under the same epoch key. The
   failing assertion is `client/crypto-worker.p0.test.cjs:39`.
4. **Clear prefixes on every layer:** existing unit tests for VP8 key/delta and
   Opus pass. Those are synthetic-frame tests, not measurements of Chrome's three
   simulcast encoders. Per-layer browser confirmation remains open.
5. **Three senders × three layers, settled decrypt failures and receiver stats:**
   unmeasured. No `framesDecoded`, `packetsReceived`, decrypt-failure count, or
   forced-switch result is fabricated. The reproducer uses two worker contexts
   and three synthetic streams each, not the required browser topology.
6. **P-1 offer/SDP work:** not validated. Current `handleOffer` uses `addTrack`
   without three encoding parameters. `BuildParticipantOffer` offers fixed active
   receive slots. `AcceptAnswer` sends multiple video SSRCs as a flat source list;
   `MediaSource` has no source-group field. A resumed spike must test three
   negotiated encodings, the bridge's required layer/source grouping, and receiver
   constraints and mapping during switching before declaring the required offer
   changes. The golden-offer baseline on `feat/50p-golden-offer` at `28e7050` was
   inspected. It was not imported because no offer was changed. No raw SDP is
   recorded here.

## Recommendation and owner decision

**No-go on starting P-1 from this result.** The owner has authorized nonce design
work before resuming the spike. The approved direction is sender-specific epoch
keys derived using an authenticated MLS sender identity, plus a counter namespace
that cannot restart under the same key. Worker replacement must either preserve
that namespace or require a fresh key before sending. The receiver must bind the
sender discriminator to authenticated membership, not trust an SSRC or relay label.

This is a proposal, not an implemented or proven strategy. MLS leaf reuse, worker
restart, key reinstall, counter exhaustion and rejoin must be included in its
proof and failing-first tests. Simply adding a per-layer counter without binding
the layer into the namespace would introduce reuse within a worker. Increasing
the random prefix alone would still provide probabilistic separation.

The owner rejected accepting a quantified probabilistic namespace for closure.
That is no longer an open alternative. The follow-on draft makes the ownership,
state-loss and complete-snapshot boundaries explicit; implementation is pending.

## Verification

Commands use the installed Windows Node v24.19.0 through WSL, with RTK output.
Linux `rtk npm test` cannot invoke the Windows npm shim; Linux Go is absent.
The owner confirms WSL Cargo 1.98.1 at `/usr/bin/cargo`; `wasm-pack` is absent.
The MLS blocker is the missing generated Node-target WASM package, not Cargo.
The exact successful invocation method and outcomes are in the evidence log.

| Command | Outcome at `c4a970c` |
|---|---|
| `node --test client/crypto-worker.p0.test.cjs` | Expected RED: one failure, 90 distinct nonces where 180 required |
| `npm test` | PASS: 101 tests, zero failures/skips |
| `npm run test:mls` | Cannot start: missing `client/pkg-node/latch_mls.js` |
| `npm run typecheck` | Cannot start: `tsc` not installed in this checkout |
| Browser regression smoke and P-0 load run | Not run; no slot |

The P-0 regression is intentionally separate from the existing `npm test` list;
101/101 does not mean A6 passes. No fix or mutation-kill claim is made. The
failing-first test exists, but GREEN and the nonce-reuse mutation check remain
pending implementation of a reviewed design. Full kit acceptance is incomplete. The smoke
harness currently has eight phases, not eight admitted participants; its 8/8
baseline is also unmeasured on this branch.

Production worker blob remains `fe67b85cf2d9df2e855f0bdc763c5faed9b5904e`.
No production file was mutated. Evidence and the new regression use LF.
Q3 remains NO-GO and probabilistic closure is rejected. The earlier lane A commit
included a P-0 board-row hunk. Per the Co-PM's latest instruction, lane A will not
edit `2026-09-20-rc1.md`; the Co-PM will drop that hunk at merge. The adopted ruling
is read from `3100b4b`, not from this branch's older board row.

Housekeeping: tree clean except none; temp files removed; worktrees/branches removed: none; slot released: n/a; stack on image unknown (not accessed).
