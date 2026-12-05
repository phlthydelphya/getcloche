# Independent Security Re-Review: R2-H1

**Reviewer:** Antigravity (Independent Audit)
**Target SHA:** `2d2b626`
**Date:** 2026-09-23
**Evidence File:** `artifacts/r2-h1-test-evidence-2d2b626.log`

## Executive Summary
- **Overall Verdict:** PASS
- **Recommendation:** READY FOR RE-REVIEW

## R2-H1 Verification

The redesigned error path correctly contains guest-controlled KeyPackage rejection errors. 

1. **Escape Containment**: Malformed or structurally invalid KeyPackages raise `AddMemberError::guest` within `mls-wasm/src/lib.rs:868-872` (intercepted via `guest_controls_add_build_error`). This propagates to JS as `GuestKeyPackageError`. The adapter (`client/src/admission/host.ts:206-218`) catches it rather than letting it surface to `failSession()`, entirely preventing the host room from freezing.
2. **Epoch and Roster Integrity**: A `GuestKeyPackageError` originates *before* `merge_pending_commit` (`mls-wasm/src/lib.rs:882`), ensuring the tree remains in its pre-build state. As an additional layer of active defense, the JS adapter asserts `deps.groupEpoch() === beforeAdd.epoch` and identical tree members (`host.ts:207-210`).
3. **Outcome Handling**: `DecisionIncompatibleClient` correctly drops the guest from `room.Waiting` and `room.KeyPackages` without taxing `passwordFails` (`meet-signal/internal/signal/waiting.go:184-192`). 
4. **Real MLS Tests**: The real WASM implementation `addMember` is properly exercised (`host.realmls.test.ts:191-231`), verifying that failing the `RequiredCapabilities` check does not mutate state and still permits subsequent valid joins.

## Independent Mutation Review

To independently verify the constraints, two new mutations were evaluated:

**Mutation C (Decision Classification):**
- **Action:** Mutated `host.ts:215` to return `'denied'` instead of `'incompatible-client'` for caught KeyPackage errors.
- **Result:** `host.realmls.test.ts` fails, expecting `incompatible-client` but receiving `denied`. `host.test.ts` also fails similarly.
- **Conclusion:** Sufficient. Proves the UI classification correctly adheres to the design rule.

**Mutation D (Epoch Integrity Guard):**
- **Action:** Removed the explicit JS-layer check `deps.groupEpoch() !== beforeAdd.epoch` in `host.ts:207-211`.
- **Result:** `host.test.ts` (test: *let in: a coded rejection that changed the MLS tree is an integrity failure*) fails. The test expects an integrity failure but receives a normal rejection.
- **Conclusion:** Sufficient. Proves the JS host module actively defends against unexpected tree mutation during a "recoverable" error path.

## Test Review

- **cargo test:** 5/5
- **go tests:** 134/134
- **npm test:** 97/97
- **npm run test:mls:** 12/12
- **npm run test:shell:** 192/192
- **npm run test:scripts:** 9/9
- **npm run typecheck:** pass
- **Smoke test (`artifacts/browser-smoke-2d2b626-2026-09-23.log`):** PASS 8/8 with 0 fatal matches at `2d2b626`.

*(Full execution counts and timings are recorded in `artifacts/r2-h1-test-evidence-2d2b626.log`)*

## Closure Recommendation

The implementation successfully addresses R2-H1. The fix accurately maps controlled MLS failures to an `incompatible-client` decision without advancing the group epoch or poisoning the host state.

Status is recommended to be updated to: **READY FOR RE-REVIEW**
