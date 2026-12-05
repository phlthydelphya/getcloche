# TEST_READY: INV-01 E2E Test Suite Readiness

**Milestone:** M-TEST (Opaque-Box E2E Testing Suite)
**Author:** test_writer_1 (`teamwork_preview_test_writer`)
**Status:** **READY & VERIFIED** (100% of 90 tests pass against reference oracle; failing-first RED verified against live server)
**Date:** 2026-09-26

---

## 1. Test Runner Commands

### Primary Execution (Reference Oracle Server - Default)
```bash
node tests/e2e/runner.cjs
```
*Expected: 90 / 90 tests PASS in < 2 seconds.*

### Alternative Standard Execution (`node:test`)
```bash
node --test tests/e2e/specs/*.test.cjs
```

### Granular Tier Execution
```bash
# Tier 1: Feature Coverage (F1-F8)
node tests/e2e/runner.cjs --tier=1

# Tier 2: Boundary & Corner Cases (B1-B6)
node tests/e2e/runner.cjs --tier=2

# Tier 3: Cross-Feature Combinations (C1-C8)
node tests/e2e/runner.cjs --tier=3

# Tier 4: Real-World Scenarios (S1-S6)
node tests/e2e/runner.cjs --tier=4
```

### Live Server Regression Gate (Failing-First Pre-M1 / Passing Post-M4)
```bash
node tests/e2e/runner.cjs --live
# Or against specific URL:
LATCH_TEST_URL=http://127.0.0.1:18089 node tests/e2e/runner.cjs --live
```

---

## 2. Test Suite Tier Counts & Breakdown

| Tier | Focus Area | Test Count | Specification Requirement | Status |
|---|---|:---:|---|:---:|
| **Tier 1** | Feature Coverage (F1–F8) | **44** | $\ge 5$ tests per feature (min 40) | **PASS (44/44)** |
| **Tier 2** | Boundary & Corner Cases (B1–B6) | **32** | $\ge 5$ tests per domain (min 30) | **PASS (32/32)** |
| **Tier 3** | Cross-Feature Combinations (C1–C8) | **8** | Pairwise race/interaction coverage | **PASS (8/8)** |
| **Tier 4** | Real-World Application Scenarios (S1–S6) | **6** | End-to-end multi-actor workflows | **PASS (6/6)** |
| **Total** | **Full INV-01 E2E Suite** | **90** | **Comprehensive multi-tier coverage** | **PASS (90/90)** |

---

## 3. Feature Coverage Checklist

| Feature | Description | Tests | Test IDs | Spec Ref |
|---|---|:---:|---|---|
| **F1** | V1 Invite URL Format & Generation | 6 | `F1.1`–`F1.6` | Spec §4, §5 V1/V9 |
| **F2** | Knock Payload & Server Verification | 6 | `F2.1`–`F2.6` | Spec §3 Inv 4-5, §4 |
| **F3** | 7-Step Knock Pipeline & IP Decoupling | 5 | `F3.1`–`F3.5` | Spec §4, FU-9 |
| **F4** | Host Invite Management Protocol | 6 | `F4.1`–`F4.6` | Spec §4, §5 V3 |
| **F5** | Host Admission Synchronization (Rule A & B) | 6 | `F5.1`–`F5.6` | Spec §4 RR3 |
| **F6** | Invariant 8 Server Enforcement | 5 | `F6.1`–`F6.5` | Spec §3 Inv 8, §5 RR3 |
| **F7** | Host UI Controls (Rotate & Revoke All) | 5 | `F7.1`–`F7.5` | Spec §4, §5 RC1 |
| **F8** | Operational & Storage Hygiene | 5 | `F8.1`–`F8.5` | ORIGINAL_REQUEST, Spec §3 |
| **B1** | Malformed Knock Invite Tokens | 6 | `B1.1`–`B1.6` | Spec §3 Inv 5, §5 R2 |
| **B2** | Base64URL Character & Padding Boundaries | 5 | `B2.1`–`B2.5` | Spec §2.1, RFC 4648 §5 |
| **B3** | Credential Length Mismatches | 5 | `B3.1`–`B3.5` | Spec §2.1, §4 |
| **B4** | Empty and High-Entropy Secret Boundaries | 5 | `B4.1`–`B4.5` | Spec §2.1 |
| **B5** | Room Invite Capacity (64 Limit) & Bounds | 5 | `B5.1`–`B5.5` | Spec §5 V3 |
| **B6** | V7 Failure Budget Throttling & Shared Bucket | 6 | `B6.1`–`B6.6` | Spec §4, §5 R1/V7/RR5 |
| **C1–C8** | Pairwise Race & Invariant Interleaving | 8 | `C1`–`C8` | Spec §4, §5 |
| **S1–S6** | Realistic End-to-End User Scenarios | 6 | `Scenario 1`–`6` | Spec §1–§5, FU-9 |

---

## 4. Expected Pass Semantics Across Milestones

| Milestone | Target Environment | Expected Pass Result | Purpose |
|---|---|:---:|---|
| **M-TEST (Current)** | Embedded Reference Oracle | **90 / 90 PASS (100%)** | Validates test runner integrity, assertions, and test harness soundness |
| **M-TEST (Current)** | Live Docker Server (Port 18089) | **RED (Expected Refusal)** | Proves failing-first state: server rejects `invite-create` with `unknown message type` |
| **M1** | Live `meet-signal` (post M1) | **F2, F3, F4, F6, B1–B6, C1, C2, C7, S6 PASS** | Validates server signaling protocol, Invariant 8, and 7-step pipeline |
| **M2** | Live Client Admission (post M2) | **F1, F5, C4, C5, C6 PASS** | Validates client URL parser and Rule A/B commit hold |
| **M3** | Live UI Controls (post M3) | **F7, F8 PASS** | Validates host SharePanel controls and storage hygiene |
| **M4** | Complete Integrated Stack | **90 / 90 PASS (100%)** | Final automated qualification gate before release |

---

## 5. Test Execution Evidence

```
========================================================================
  INV-01 REVOCABLE PER-INVITE KNOCK CREDENTIALS E2E TEST SUITE
========================================================================
  Execution Mode: REFERENCE ORACLE SERVER (In-Process)
  Selected Tiers: 1, 2, 3, 4
  Files: tier1-features.test.cjs, tier2-boundaries.test.cjs, tier3-combinations.test.cjs, tier4-scenarios.test.cjs
========================================================================
ℹ tests 90
ℹ suites 0
ℹ pass 90
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1874.2622

✅ All tests passed successfully.
```
