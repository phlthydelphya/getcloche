# R2-M2 independent review: `01445fa`

**Verdict: accept with findings.** Two findings are Low: F1 is new and F2 was already there. Three are informational. None of them blocks the merge. F1 needs an owner decision.

- **Target:** `01445fafd6cdd9608eb7d19e0fbe09abfcfe343d` on `fix/r2-m2-kp-fetch`, compared with `d598b2f`. That is 6 files, +311/−14.
- **Spec:** `docs/superpowers/plans/2026-09-23-r2-m2-task-kit.md`, §5 to §7. D1 and D2 are taken as decided.
- **Reviewer:** the "independent reviewer" session. It did not write this code, and it is not the "Begin r2m2" session.
- **Log:** `artifacts/r2-m2-review-01445fa-2026-09-24.log`. It contains 0 IPv4 addresses, 0 JWTs, 0 URLs and 0 CRs.
- **Method:** I did all the work in a detached worktree at `01445fa`. I wrote every tracked file from its raw blob and verified each one with `git hash-object --no-filters`. Afterwards I removed the worktree. I didn't write to the main working tree apart from these two deliverables. I didn't commit, push, tag or run `test:browser`.

All `file:line` references below are at `01445fa`.

## Gates (re-run myself)

| Gate | Result |
|---|---|
| `npm test` | 101/101 |
| `npm run test:mls` | 12/12 |
| `npm run test:scripts` | 9/9 |
| `npm run test:shell` | 27 files, 199/199 |
| `npm run typecheck` | exit 0 |
| `go test -race -count=1 ./...` | 4/4 packages ok |
| `go vet ./...` | exit 0, no output |
| `gofmt -l` on the committed `.go` blobs | 0 files |
| CR bytes in the 6 changed blobs | 0 |

## Mutations (kit §6)

After each mutation I restored the file from its blob. Every restored file matched the `01445fa` hash and had 0 CRs.

| ID | Mutation | Killed by |
|---|---|---|
| M1 | `app.js:756` goes back to `throw new Error(\`key package fetch: ${status}\`)` | `app.test.cjs:1024` "every key-package fetch failure is classified per-guest" |
| M2 | `final.add(key)` in the retry branch at `host.ts:211` | `host.test.ts:177` (per-guest), `:195` (invariant 7), `:212` (invariant 6), and `host.realmls.test.ts:237` |
| M3 | The retry branch at `app.js:947` calls `done(); failSession(…)` | `app.test.cjs:1055` "a per-guest Let in failure keeps the prompt…" |
| M4 | After a retry, `pending` is set again (`queueMicrotask(() => pending.add(key))`) | `host.test.ts:177` (`present` after the failure), `:195`, and `host.realmls.test.ts:237` |

## Answers

### 1. Classification: **yes**

- **Fetch rejection.** At `app.js:752` it becomes `abort` or `network`.
- **Status not OK.** At `app.js:756` it becomes `status N`.
- **Bad body.** At `app.js:759-761`, a `res.json()` failure, a missing field or an `atob` failure becomes `malformed body`.
- **404.** It still returns `null` (`app.js:755`) and ends at `check-package-missing`.
- **`runChecks`.** The try block at `host.ts:154-160` wraps only `deps.fetchKeyPackage`, and `host.ts:157` rethrows any error that isn't a `KeyPackageFetchError`.
- **Nothing else can end up as a retry.** `sessionStillActive` inside `failed()` (`app.js:742-745`) throws a plain `Error('session ended')`, and that error is rethrown.
- **The `instanceof` check holds.** `LegacyCallRoute.tsx:3` passes a single `admission` namespace to the legacy adapter, so the class `app.js` constructs is the same one `host.ts` checks.

### 2. No side effects on retry: **yes**

`host.ts:211-215` returns before the `password` branch that sends a decision and adds the knock to `final`, and before `addMember`. The tests check what happens, not just the return value:

- **`host.test.ts:177`** covers 6 failure classes. For each one it checks:
  - no decision, add, removal or Welcome;
  - the `touched` spy on every MLS dependency stays `[]`;
  - `seen()` is false;
  - `present()` is not null.
- **`host.realmls.test.ts:281-284`** runs against real OpenMLS. After the 403 it checks that `host.epoch` and the member list are unchanged and that there are no decisions and no Welcome. Guest B's Add then moves the epoch forward by exactly one, and all three parties' media keys match.

### 3. Pending state and concurrency: **yes**

- **Every path clears `pending`.** `pending.delete` sits in `finally` (`host.ts:256`), which runs whether `letIn` returns early or throws.
- **Double click.** `answer` disables all three buttons synchronously before it calls `work` (`app.js:943`), so a second click can't fire. If `letIn` is called directly while the first call is in flight, it returns `ignored` (`host.ts:199-203`). If the knock is delivered again while the fetch is in flight, `present` returns `null` (`host.ts:143`), so no second prompt appears.
- **Invariant 6** is shown by `host.test.ts:212`. Guest 1's fetch is held on a gate, guest 2 is admitted, then guest 1 gets `retry`.
- **Invariant 7** is shown by `host.test.ts:195` and `host.realmls.test.ts:237`. It holds only when the failure happened before the server handed out the package; see **F1**.

### 4. Session lifecycle: **yes**

- **A fetch that settles after `leave()`.** `failed()` calls `sessionStillActive(generation)` first (`app.js:743`), so it throws `session ended` and never reaches `KeyPackageFetchError`. `host.ts:157` rethrows that, `app.js:953` calls `failSession`, and `leave()` runs a second time on a session that is already dead. That is safe since Defect 7. `app.test.cjs:1048` covers this.
- **Can a retry turn the buttons back on after the session ended?** Only if `leave()` runs in the few microtasks between the `KeyPackageFetchError` and the `.then` at `app.js:945`. Even then, `leave()` has already removed the prompt's `root` from `#grid` (`app.js:385`), so the re-enabled buttons are on a detached node nobody can click. A dead session can't get live controls back.

### 5. Abuse: **no guest-controlled path found**

- **Who picks the target.** The server sets `knock.clientId` from the sender's connection (`waiting.go:144`, `ClientID: m.ID`), so a guest can't choose which clientId the host fetches.
- **What the fetch can return.** Uploads have to be non-empty and valid base64 (`keypackages.go:59`). The GET sends back exactly that stored string (`keypackages.go:103`), so nothing a guest uploads can reach the `malformed body` branch.
- **Server-side failures.** A 403 depends only on the host's own authority and token (`keypackages.go:87`). The fetch is per target. A guest can't cause a 401, 403, 5xx or network failure on the host's fetch for itself or for another guest.
- **Retry loops.** Retrying needs the host to press Let in, so there is no automatic loop.

### 6. App wiring: **yes**

- **Retry.** On `retry` the handler sets `LET_IN_RETRY` (`app.js:948`), re-enables exactly `letIn`, `notNow` and `deny` (`app.js:949`), and returns without calling `done()`. `app.test.cjs:1055` covers this, including the second press that admits.
- **Other errors.** Every rejection still reaches `done(); failSession(error)` (`app.js:953`). `app.test.cjs:1082` covers this.

### 7. Scope: **yes**

- No file under `meet-signal/` changed.
- No spec or doc changed.
- No timeout, `AbortController` or retry counter was added, and no assertion was loosened.
- The only other change is the new `index.ts` exports (`KeyPackageFetchError` and `LET_IN_RETRY`).

## 8. Findings

### F1: a retry after the server has already handed out the package turns into a final `password` rejection (Low, new)

- **What happens.** The key-package GET is single-use: the server deletes the package when it serves it (`keypackages.go:95-97`). Some failures happen after the server has already served and deleted the package. When the host retries, the GET returns 404, `runChecks` returns `null`, and the knock gets a final `password` decision.
- **Which failures.** A body read that fails after a 200 is classified as `malformed body` (`app.js:759-761`). A 5xx or network failure from something in between can happen after the upstream already answered.
- **What the guest sees.** "That password didn't match" (`guest.ts:224`), and they go back to the gate.
- **Evidence.** Probe P1 in the log reproduced this against the real `createHostAdmission`: `retry`, then `rejected` with `['password']`.
- **Impact.**
  - The failure stays safe: no key operation runs and the session survives.
  - The guest gets misleading copy and has to knock again.
  - Invariant 7 holds only for failures that happen before the server hands out the package, which includes every 401, 403, 5xx and network failure produced by `meet-signal` itself.
- **What fixing it takes.** It needs a server change, such as deleting the package only after the Welcome or a sequence-tagged consume. That is out of scope for R2-M2, which allows no Go change.

### F2: `answer`'s rejection handler has no generation guard (Low, pre-existing)

- **Where.** `app.js:953` calls `failSession(error)` no matter which session the error came from. The same code was there at `d598b2f`.
- **What could happen.** D1 allows a fetch to hang, since there is no timeout. If it settles after `leave()` and after a new host session has started in the same page, its `session ended` error would reach `failSession`, and `leave()` would tear down the new session.
- **Status.** Plausible, not reproduced. R2-M2 doesn't make this more likely, and the socket-open handlers already guard this same pattern (`app.js:492` for the guest, `:832` for the host).
- **Suggested fix.** Check `generation === state.generation` in the handler, as a follow-up.

### I1: the retry line stays up during the next attempt (informational)

`retry.textContent` isn't cleared when Let in is pressed again. While the second attempt is in flight, the host still sees "Couldn't reach the server. Try Let in again." next to disabled buttons. This is cosmetic.

### I2: one test case passes for a reason that doesn't happen in production (informational)

- **The case.** `app.test.cjs:1024` "undecodable keyPackage" (`keyPackage: 42`) passes because the harness decoder calls `Buffer.from(42, 'base64')`, which throws.
- **Production.** `atob(42)` decodes to 1 byte, so the value would be treated as a package and fail the hash check. The same goes for `keyPackage: null`.
- **Why it doesn't matter now.** The server never sends a value that isn't a string (answer 5), so production isn't affected.
- **Suggested fix.** Use a non-base64 string, such as `"!!"`, in that case.

### I3: no browser coverage for the retry path (informational)

This is the gap the review request already notes. No smoke phase makes the KeyPackage fetch fail, so the retry path is covered only by the unit and real-MLS tests above.

## Owner decision needed

**F1.** Choose one:

- **(a)** Accept it as a known limit, record it under README "Limits", and open a follow-up item for server-side single-use semantics. This is my recommendation. It stays in scope and the failure stays safe.
- **(b)** Hold R2-M2 and fix it now. That needs a Go change, which kit §8 rules out.

F2 and I1–I3 can be follow-up items and don't block the merge.
