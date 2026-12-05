# Latch S1b post-merge review, round 2 (re-review of F-1 and F-2)

**Subject:** `fix/s1b-review-f1-f2` @ `eb138df` (F-1 `f16f5c0`, F-2 `eb138df`, on top of `97c326b`). Baseline: `s1b-post-merge-review.md` (round 1).
**Source of this record:** the owner's decision message (2026-09-23, 15:02 EDT) and the re-review text pasted at 15:06 EDT. The pasted review arrived with overlapping and truncated lines from terminal rendering, so this file is a structured record of what was legible, not a verbatim copy. Where a passage was cut off, that is said. Ask the reviewer to re-send clean text if a verbatim copy is wanted.
**Verification status:** findings and gate results are the reviewer's. Our own checks are listed at the end and marked where a claim below was re-read in the tree by us.

## Outcome

- **Overall: FAIL against the composite bar** (no new High finding). One new High survives outside F-1/F-2.
- **F-1: PASS, approved for closure. F-2: PASS, approved for closure.** Both fixes are real, enforced by tests that assert consequences, and red-verified by mutation. The new High is a sibling defect in the same class (untrusted input reaches `failSession`, the room freezes), reached through the key package instead of the knock. It does not reopen F-1 or F-2.
- Owner decision (2026-09-23): F-1 and F-2 RESOLVED; H-1 opened as the next active High item; the post-merge S1b review is **not** complete.
- Reviewer's gates, all green: `go vet ./...`, `go test -race -count=1 ./...`, `npm test` 95/95, `npm run test:mls` 12/12, `npm run test:shell` 187/187 (27 files), `npm run typecheck`. We did not re-run these.

## F-1 (PASS)

- **Server:** `validKnock` (`waiting.go:49-73`) checks all four fields for strict base64 (`base64.StdEncoding`, so unpadded and non-canonical input is refused) and exact decoded lengths (`knockId` 16, `kpHash` 32, `proof` 32, `nameCt` at most 1024 B), before any state change. It fires before the waiting-entry write and the host relay.
- **Host, two independent layers:** `hostKnock` (`app.js:888-902`) wraps the whole decode in a try/catch, so an undecodable field or an absent `msg.knock` returns early; `present()` (`host.ts:99-106`) drops wrong-width fields before `keyOf()` and before any prompt is built.
- **Attack-path trace:** no path left that puts guest-controlled bytes in front of the host decoder: the relay, the re-show after a not-now hide (replays only a validated entry), `knock-withdrawn` (validated ID only), and the decoder asymmetry (Go strict is tighter than the browser `atob`, so nothing the server accepts can fail `atob`). `nameCt` is capped, and `decryptDisplayName` is total (`name.ts:71-85`), so garbage yields the placeholder name, not a throw. `mls-commit` and `mls-welcome` to the host are sender-gated by `hostAuthority`.
- **Mutations (each red-verified):** delete the `validKnock` guard fails 15/15 subcases; remove the `hostKnock` try/catch fails 1 (`app.test.cjs:925`, `state.inGroup === false`); neuter the `present()` width check fails 1. Tests assert the consequence: no waiting entry, `state.inGroup` still true, no leave sent, no prompt created.
- **Test-quality notes:** the malformed-knock test uses a strict `atob`-equivalent decoder (`app.test.cjs:789-795`), not Node's lenient `Buffer`, which had hidden the bug. Non-vacuity control: a well-formed knock at the `nameCt` cap (28 B and 1024 B) relays verbatim. The pre-existing test churn (`waiting_test.go` +44/-44, `notnow_r_test.go`, `welcome_admit_test.go`) is mechanical fixture updates; no assertion was weakened.

## F-2 (PASS)

- **Wire contract:** an optional `code` string plus `clientId` on the server error (`protocol.go:45`, `ws.go:113-130`). `readPump` sends every error through one funnel (`ws.go:86`), so an uncoded error is indistinguishable from the old shape.
- **Survivable (coded):** `room-full` (`ws.go:229-233`; only when the target is waiting and the admitted count is at the cap) and `welcome-target-gone` (`ws.go:246-249`; the target connection is gone). The waiting entry and `admitted` flag are left untouched.
- **Still fatal (uncoded), confirmed on the fatal side:** "only the ready host may send Welcome" (`ws.go:201,218`), "invalid Welcome data" / "invalid MLS data" (`ws.go:207,224`), "only the host may decide", "malformed knock payload", "invalid decision".
- **Reachability:** both coded sites sit behind `!m.ready || !room.hostAuthority(m.ID)`, so only the ready host can receive one; the server is the sole author of the code.
- **Rollback:** `hostWelcomeRefused` (`app.js:882-885`) calls `removeMember(msg.clientId)`, which resolves by identity and no-ops on a non-member; then `refreshMediaKey({ wipe: true })` rotates the epoch. The Add commit is sent before the Welcome (`app.js:760`, `host.ts:185`), so at refusal the leaf really is in the tree and dead weight.
- **Mutations:** `codedError` swapped to `errText` at both call sites fails 2; reverting `case 'error'` to the bare throw fails 3; dropping the `removeMember` call fails the leaf-count assertion only (isolates cleanup from survivability). Non-vacuity pair: `TestIntegrityAndAuthorityErrorsStayFatal` (Go) and "an uncoded server error is still fatal" (`app.test.cjs:955-963`). The Go test asserts the JSON wire form directly, so the contract cannot hide behind `omitempty`.
- **Trust surface:** a hostile server could force a leaf removal with a fake `welcome-target-gone`, but it can already do that via `member-left` (`app.js:862`). No new authority.

## New findings

| ID | Severity | Status | Finding |
|---|---|---|---|
| H-1 | High | **OPEN** | `deps.addMember` is an unguarded MLS boundary. A guest-supplied key package that passes the upstream checks but fails group-level Add validation ends the host session and freezes the room. Detail below. |
| M-1 | Medium | OPEN | `room-full` becomes a silent ten-minute wait. `final.add(key)` at `host.ts:184` runs before `sendWelcome`; `present()` returns null for a final key (`host.ts:108`); the server keeps the guest waiting (`ws.go:230-231`) and re-relays a knock only when a not-now hide expires (`waiting.go:320-324`), which never happens here. The guest sits until `waitingExpiry` (10 min) closes it with `DecisionExpired`. Not a blocker for F-2 closure. |
| M-2 | Medium | OPEN | `fetchKeyPackage` turns a transient server response into a fatal session end. `app.js:745` throws on any non-ok, non-404 status. A 403 from `keypackages.go:87-90` (reachable if host authority shifts mid-flight), a 401 or a 5xx propagates through `runChecks` to `failSession`. Same "operational failure treated as fatal" shape F-2 fixed on the WebSocket path, left open on the REST path. The 404 case is already handled (returns null), which shows the intended pattern. |
| L-1 | Low | OPEN | `hostWithdrawn` decodes without a guard (`app.js:933`), unlike the hardened `hostKnock`. Not currently reachable (the server emits `knock-withdrawn` only with an already-validated ID, `waiting.go:107`); a defence-in-depth asymmetry. |
| L-2 | Low | OPEN | The guest decodes server-supplied fields without containment: `app.js:536` (`msg.admit.knockId`, `msg.admit.admitAuth`), `app.js:543` (`msg.data`), `app.js:632-634` (`outcome.knockId`, `outcome.tag`). Only the host or the server can author these, and the impact is the guest's own session, not the room, so well below F-1. `waiting.go:157-158` validates only that `Outcome.KnockID` is non-empty; not validated the way knocks now are. |

### H-1 detail

- **The path:** `host.ts:178` `await deps.addMember(...)` has no error containment; `app.js:759` calls `state.mls.add_member` bare; `app.js:920` sends any rejection out of `letIn` to `failSession(error)`, then `leave()`, then a frozen room.
- **The codebase already knows this call needs a guard.** The legacy path guards exactly it, with the reason in a comment (`app.js:70-73`): "The key package comes from the joiner, so a bad one skips that member rather than ending the admin's session for everyone." The hardening was not carried into `host.ts`.
- **Why the upstream checks do not close it:** `verify_key_package_identity` (`lib.rs:412-421`) is total and rejects garbage at `host.ts:127`, but `KeyPackageIn::validate` checks only protocol version, ciphersuite support, signature and leaf self-consistency. It does not check the key package against the group's `RequiredCapabilities` (`0xFF01`, set at `lib.rs:430-436`). That check happens later inside `add_member`'s commit build (`lib.rs:515-525`, `.map_err(js_err)` throws a `JsError`).
- **Reachable set:** bytes that pass `verify_key_package_identity` but fail group-level Add validation: a leaf whose capabilities omit `0xFF01`, and any other `propose_adds` / build / `stage_commit` / PSK-load failure. The attacker chooses both the bytes and `kpHash`, so the earlier hash check is satisfied.
- **Preconditions:** the attacker holds the room secret (the knock proof is verified first, `host.ts:114`) and the host clicks Let in. **Impact:** the whole room freezes for every participant, the same as the original F-1.
- **Severity:** rated High for impact and reachability. If the owner weights the room-password precondition more heavily, Medium is defensible.
- **Evidence limit, stated by the reviewer:** no working key package was built to demonstrate it (the client API emits only conforming ones). The finding rests on reading the two validation layers, not on an executed exploit.
- **Direction (from the comparison with the legacy path; not yet designed):** contain an `add_member` failure so a bad joiner key package is refused instead of ending the host session.

## Info

- **I-1:** the smoke log carries no image digest or commit stamp, so the reviewer could not independently confirm which image it ran against. The binding is recorded under "Our checks" below. Stamping the digest into the log header would close it for future runs.
- **I-2:** `hostAuthority` opens up when the host seat is empty (`hub.go:172` returns true for any member when `r.Host == ""`). It looks deliberate (a guest-admin must be able to commit the departed host's removal, `app.js:551`, and the frozen-room removal-only rule lives in the clients, per the comment at `hub.go:168-171`). The reviewer did not verify that backstop end to end; it predates F-1/F-2 and is outside this review's scope.
- **I-3:** an empty `nameCt` is accepted (decodes to 0 B, lands on the placeholder name; `waiting.go:71-72`), covered by a test case.

## Coverage gaps (reviewer)

- No test covers `msg.knock` absent entirely on the knock path. It is handled (the access is inside the try) but by construction, not by an asserted contract.
- No test covers `hostWithdrawn` with a malformed or absent knock (L-1).
- `hostApp()` still defaults to the lenient `Buffer` decoder (`app.test.cjs:845`); only the F-1 test opts into strict mode, so every other host test runs against a decoder more forgiving than production.
- No test exercises the `letIn` to `addMember`-failure path (the bullet is cut off in the paste after "letIn → ad"; read as `addMember`, which is H-1).

## Prior findings (unchanged from round 1, Part A)

| Finding | Status |
|---|---|
| M1 | NOT RESOLVED |
| M2 | PARTIAL (qualifier is `admitted`, not `ready`) |
| M7 | PARTIAL |
| L11 | RESOLVED |

## Next priority

1. H-1
2. M-1
3. M-2
4. F-3 / F-4
5. F-5 / F-9 (before the 50P scale-up)

F-6 stays under P-S / T3 / H1; F-7..F-11 later (round 1, decision 4, unchanged). L-1 and L-2 fit with H-1 or M-2 as the same "contain untrusted decode" work; not scheduled here.

**ID namespace.** Hyphenated IDs (F-n, H-1, M-1, M-2, L-1, L-2) are review findings. Unhyphenated M1, M2, M7, L11, H1 in Part A of round 1 are the earlier audit findings (`IR-*` on the board). H-1 is not IR-H1, M-1 is not IR-M1, M-2 is not IR-M2. On the board the new ones carry an `R2-` prefix.

## Exposure-ready

Round 1 said S1b was "not exposure-ready until F-1 and F-2 are fixed and re-reviewed." Both conditions are now met, but the review's composite bar fails on H-1, which is in F-1's impact class. This file makes no exposure-ready call; that stays with the owner.

## Our checks

- **Rebuilt-stack browser smoke at `eb138df`: 8/8 PASS, exit 0**, 2026-09-23 18:38:25Z to 18:39:54Z. The reviewer read the log in full and agrees it shows no runtime regression of admission, deny, rejoin, removal, freeze or storage, and that it is non-regression evidence, not proof that refusals behave.
  - `meet-signal` built with `docker compose build --no-cache` from a tree with no uncommitted changes in the build paths. Image `sha256:e7e6781532aab53292ceaf6910ab913de36b4f241fe5357b36698a7acd9ba39b` (created 18:37:56Z). JVB was the pinned `jitsi/jvb:stable-10741`.
  - **Image-to-log binding (I-1):** before the run, `docker inspect` of the running `latch-meet-signal-1` showed that image ID, started 18:38:10Z; the smoke started 18:38:25Z and the log's last write is 18:39:53Z. The image is still present locally by that digest.
  - Advertise IP matched the host's LAN IPv4 (matched, not printed). The log had 0 private-IPv4 matches. `meet-signal` logged no panic or fatal lines. The stack was torn down afterward.
  - Log: `artifacts/browser-smoke-eb138df-2026-09-23.log` (gitignored).
- **Re-read in the tree at `eb138df`:** the H-1 chain (`app.js:391,758-764,920-922`, `host.ts:178,188-190`); the legacy guard (`app.js:70-73`); M-2 (`app.js:745`, `keypackages.go:87-90`); L-1 (`app.js:933`); `hostAuthority` (`hub.go:172`); `RequiredCapabilities` set at group creation and `add_member`'s throwing build and stage steps (`lib.rs:417-420,515-525`).
- **Not reproduced by us:** any input that makes `add_member` throw for a real knock; the openmls behaviour that `KeyPackageIn::validate` skips `RequiredCapabilities` (the reviewer's reading); the reviewer's gate results and mutations.

This is a local, uncommitted record (IR audit commit hold). No push, merge or tag.
