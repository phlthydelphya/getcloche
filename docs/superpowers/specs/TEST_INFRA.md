# INV-01 Opaque-Box E2E Test Infrastructure & Test Suite Specification

## 1. Overview & Purpose

This document specifies the opaque-box End-to-End (E2E) test infrastructure and multi-tier test suite for **INV-01: Revocable Per-Invite Knock Credentials** (Milestone M-TEST).

INV-01 hardens Latch admission control by decoupling caller identity and admission rate-limiting from network IP addresses (FU-9) through revocable room-wide invite credentials (`inviteId`, `inviteSecret`) combined with the client-only room secret ($S$).

The test suite operates strictly as an **opaque-box tester**: it exercises the system solely through external HTTP REST endpoints, WebSocket signaling wire protocol messages, and URL fragment parsing. It verifies cryptographic secrecy invariants, timing side-channel defenses, strict Invariant 8 synchronization, and multi-client shared NAT isolation.

---

## 2. Opaque-Box Interface Contracts & Wire Protocols

### 2.1 Uniform V1 Invite URL
```
/{roomId}#v1.{inviteId}.{inviteSecret}.{S}
```
- `v1`: Strict version identifier (bare `#S` and non-v1 formats fail closed without fallback).
- `inviteId`: 16 raw random bytes encoded as unpadded base64url (`RawURLEncoding`, 22 ASCII chars).
- `inviteSecret`: 32 raw random bytes encoded as unpadded base64url (`RawURLEncoding`, 43 ASCII chars).
- `S`: 16 raw bytes formatted as 27 Crockford base32 characters (26 value symbols + 1 check symbol).
- **Secrecy Invariant:** $S$ resides strictly in the browser fragment and volatile memory; it is never transmitted over HTTP or WebSocket.

### 2.2 Wire Protocols

#### Guest Knock Payload (`Guest` $\to$ `Server` over `/ws`)
```json
{
  "type": "knock",
  "knock": {
    "knockId": "<base64-16B>",
    "kpHash": "<base64-32B>",
    "proof": "<base64-32B>",
    "nameCt": "<base64>",
    "invite": {
      "inviteId": "<base64url-16B>",
      "inviteSecret": "<base64url-32B>"
    }
  }
}
```
Refusal response (unified public failure code):
```json
{
  "type": "outcome",
  "outcome": {
    "decision": "invite-invalid"
  }
}
```

#### Host Invite Management Protocol (`Host` $\leftrightarrow$ `Server` over `/ws`)
- **Create**:
  - Request: `{ "type": "invite-create" }`
  - Response: `{ "type": "invite-created", "invite": { "inviteId": "...", "inviteSecret": "..." } }`
- **Revoke**:
  - Request: `{ "type": "invite-revoke", "inviteId": "..." }` or `{ "type": "invite-revoke", "all": true }`
  - Preceding server withdrawals to host: `{ "type": "knock-withdrawn", "clientId": "...", "knock": { "knockId": "..." } }`
  - Ack: `{ "type": "invite-revoked", "inviteId": "..." }`
- **List**:
  - Request: `{ "type": "invite-list" }`
  - Response: `{ "type": "invite-list-resp", "invites": [{ "inviteId": "...", "createdAt": 123456789, "uses": 0, "maxUses": 0, "status": "active" }] }`
  - **Hygiene Invariant:** Server never returns `inviteSecret` or `secretHash` in `invite-list-resp`.

### 2.3 Server Secret Hash Construction
$$\text{hash} = \text{SHA-256}("latch/invite/v1" \parallel \text{LP}(roomId) \parallel \text{LP}(inviteId) \parallel \text{LP}(inviteSecret))$$
where $\text{LP}(x)$ is length-prefix framing: $\text{uint32be}(\text{byteLength}(x)) \parallel x$.

---

## 3. Test Suite Architecture: 4-Tier Methodology

The test suite is structured into 4 comprehensive tiers comprising **90 test cases**:

```
tests/e2e/
├── harness/
│   ├── crypto.cjs          # Cryptographic primitives, Crockford base32, LP framing, hash oracle
│   ├── oracle-server.cjs   # Zero-dependency reference signaling server implementing INV-01
│   └── client.cjs          # High-level test client (LatchHostClient, LatchGuestClient, LatchHarness)
├── specs/
│   ├── tier1-features.test.cjs      # Tier 1: Feature Coverage (F1–F8) [44 tests]
│   ├── tier2-boundaries.test.cjs    # Tier 2: Boundary & Corner Cases (B1–B6) [32 tests]
│   ├── tier3-combinations.test.cjs  # Tier 3: Cross-Feature Combinations (C1–C8) [8 tests]
│   └── tier4-scenarios.test.cjs     # Tier 4: Real-World Scenarios (S1–S6) [6 tests]
└── runner.cjs              # Unified CLI test runner
```

### 3.1 Tier 1: Feature Coverage (F1–F8) [44 Tests]
Covers >=5 test cases per feature across all features defined in `PROJECT.md`:
- **F1: V1 Invite URL Format & Generation (6 tests)**: Canonical parsing, bare-$S$ fail-closed rejection, unsupported version rejection, missing field rejection, extra field rejection, canonical generation.
- **F2: Knock Payload & Server Verification (6 tests)**: Valid knock relay, invalid secret rejection (`invite-invalid`), unknown ID rejection (`invite-invalid`), SHA-256 LP hash construction verification, dummy hash execution, $S$ exclusion assertion.
- **F3: 7-Step Knock Pipeline & IP Decoupling (5 tests)**: Step 3 failure budget check before Step 4 invite check, Step 4 failure recording, 0 join-tokens / 0 waiting seats spent on refused knock, over-budget re-knock leaves orphan in place, NAT IP decoupling for independent clients.
- **F4: Host Invite Management Protocol (6 tests)**: `invite-create` credential shape, `invite-list` secrecy, `invite-revoke` single invite, `invite-revoke` all invites (`all: true`), non-host rejection, old host socket after reclaim cannot manage invites.
- **F5: Host Admission Synchronization (Rule A & B) (6 tests)**: Rule A queueing during commit-to-Welcome window (`inWindow > 0`), Rule A release on window drain, Rule B gating of admissions during pending invite op, Rule B abort on withdrawn knock without `mls-commit`, KeyPackage fetch decoupling, state machine invariant (`op === 'sent'` never holds while `inWindow > 0`).
- **F6: Invariant 8 Server Enforcement (5 tests)**: All `knock-withdrawn` enqueued before `invite-revoked` ack, FIFO transport delivery order, waiting guest closed with `invite-invalid` outcome, full send buffer terminates host connection fail-closed without ack, socket drop leaves op `unknown` and triggers Rotate on reclaim.
- **F7: Host UI Controls (Rotate & Revoke All) (5 tests)**: Active link availability, discrete non-atomic rotate sequence, intermediate zero-invite window, Revoke All link invalidation, active call media continuity without epoch bump.
- **F8: Operational & Storage Hygiene (5 tests)**: Zero secret leaks in HTTP paths/headers/query params, zero web storage persistence, URL fragment scrubbing on load, log output redaction, working tree LF line ending compliance.

### 3.2 Tier 2: Boundary & Corner Cases (B1–B6) [32 Tests]
Covers >=5 test cases per domain across critical protocol boundaries:
- **B1: Malformed Invite Tokens (6 tests)**: Missing invite object, null invite, non-object invite (array/boolean/number), missing/non-string inviteId, missing/non-string inviteSecret, extraneous fields rejected with unified `invite-invalid`.
- **B2: Base64URL Padding and Character Set (5 tests)**: Standard base64 `+` rejected, `/` rejected, `=` padding rejected, secret padding rejected, canonical `-` and `_` valid characters accepted.
- **B3: Length Mismatches (5 tests)**: inviteId < 16 bytes rejected, inviteId > 16 bytes rejected, inviteSecret < 32 bytes rejected, inviteSecret > 32 bytes rejected, 0-byte strings rejected.
- **B4: Empty and Boundary Secrets (5 tests)**: Empty string `""` rejected, all-zero byte 32-byte secret validated correctly against expected hash, high-entropy 32-byte secret validated, whitespace-only secret rejected, non-ASCII/unicode secret rejected.
- **B5: Room Invite Capacity & Bounds (5 tests)**: Room accepts up to 64 active invites, 65th invite creation rejected with capacity limit error, revoking invite frees capacity, room-wide invite has unlimited uses (`maxUses = 0`), past-timestamped invite dynamically evaluates as expired.
- **B6: Failure Budget Limits & Throttling (6 tests)**: Exactly 5 failures in 60s window allowed, 6th knock rejected with `password` outcome before Step 4 invite check, 60s sliding window expiry resets budget, shared budget between invite failures and host proof rejections (3 + 2 = 5 lockout), proof failure before invite failure symmetry, over-budget re-knock leaves orphan in place.

### 3.3 Tier 3: Cross-Feature Combinations (C1–C8) [8 Tests]
Pairwise interaction tests exercising race conditions and multi-actor edge cases:
- **C1**: Rotate during active waiting knock (waiting knocker receives `invite-invalid` and withdrawal before new invite is active).
- **C2**: Revoke All with multiple pending knocks across different invite tokens (all waiting knocks withdrawn before revoke ack, subsequent knocks with old tokens rejected).
- **C3**: Shared NAT IP coexistence with mixed valid and invalid invites (Client A valid, Client B invalid from same IP; Client B fails, Client A admitted without IP lockout).
- **C4**: Host admission Rule A race (Host sends `mls-commit` $\to$ Rotate held while `inWindow = 1` $\to$ `mls-welcome` sent $\to$ `inWindow = 0` $\to$ Rotate dispatched).
- **C5**: Host admission Rule B race (Host calls Rotate $\to$ `letIn` waits at gate $\to$ Rotate ack arrives withdrawing knock $\to$ `letIn` aborts without `mls-commit`).
- **C6**: Host socket drop during in-flight invite op (RR4) $\to$ Host reclaims with `sessionToken` $\to$ detects `op === 'unknown'` $\to$ automatically issues Rotate.
- **C7**: Invariant 8 fail-closed buffer exhaustion (server unable to enqueue `knock-withdrawn` to host drops host connection fail-closed without ack).
- **C8**: Immediate re-knock after Rotate (guest with old token gets `invite-invalid`, guest with fresh rotated token admitted).

### 3.4 Tier 4: Real-World Application Scenarios (S1–S6) [6 Tests]
End-to-end multi-actor realistic workflows:
- **Scenario 1**: Full End-to-End Guest Lifecycle (Create room $\to$ mint invite $\to$ format V1 URL $\to$ parse URL $\to$ upload KeyPackage $\to$ knock $\to$ host admit $\to$ receive Welcome $\to$ join call).
- **Scenario 2**: Active Call Member Continuity During Link Rotation (Host + Guest 1 in call $\to$ Host rotates invite $\to$ Guest 1 stays connected with uninterrupted tracks and no epoch bump $\to$ Guest 2 with old link rejected $\to$ Guest 3 with rotated link admitted).
- **Scenario 3**: Emergency Host Revoke All (Host with 2 waiting guests triggers Revoke All $\to$ both ejected immediately with `invite-invalid` $\to$ subsequent knocks fail closed).
- **Scenario 4**: Multi-Client Shared NAT Coexistence (FU-9) (4 clients from same simulated IP: Host, Guest A, Guest B, Guest C; Guest C bad invite fails; Guest A and B admitted without door-lockout or budget exhaustion).
- **Scenario 5**: Temporary Network Disconnect & Re-Knock Recovery (Guest knocks $\to$ socket drops $\to$ reconnects with new clientId $\to$ orphan replaced by callerKey $\to$ host admits).
- **Scenario 6**: Malicious Probing Attempt Throttling & Timing Defense (Attacker brute-forces 5 random secrets $\to$ server computes constant-time dummy hash $\to$ 6th attempt locked out by V7 budget $\to$ legitimate knocker unaffected).

---

## 4. Execution Engine & Dual Modes

The test suite provides two distinct execution modes:

### Mode 1: Reference Oracle Server (Self-Contained Verification)
- Default mode (`node tests/e2e/runner.cjs`).
- Spawns an in-process, zero-dependency Node.js reference signaling server (`OracleServer`) implementing the exact INV-01 specification.
- Provides 100% deterministic test execution, clock manipulation (`advanceClock`), and buffer exhaustion injection.
- Used to verify test runner correctness, assert validity, and ensure 0 false positives/negatives in Milestone M-TEST.

### Mode 2: Live Server Mode (Integration & Regression Gate)
- Activated via `--live` or `LATCH_TEST_URL=http://127.0.0.1:18089 node tests/e2e/runner.cjs --live`.
- Runs the exact same test suite directly against the running `meet-signal` / Docker stack.
- Serves as the failing-first regression gate for M1, M2, M3, and final M4 qualification.

---

## 5. Test Runner & CLI Reference

### Run all tiers against Reference Oracle (Default):
```bash
node tests/e2e/runner.cjs
```

### Run specific tier(s):
```bash
node tests/e2e/runner.cjs --tier=1
node tests/e2e/runner.cjs --tier=2,3
node tests/e2e/runner.cjs --tier=4
```

### Run with test name filter:
```bash
node tests/e2e/runner.cjs --filter="F2"
node tests/e2e/runner.cjs --filter="Scenario"
```

### Run against live server:
```bash
node tests/e2e/runner.cjs --live
# Or custom URL:
LATCH_TEST_URL=http://localhost:8080 node tests/e2e/runner.cjs --live
```

### Standard `node:test` execution:
```bash
node --test tests/e2e/specs/*.test.cjs
```

---

## 6. Expected Pass Semantics Across Milestones

| Milestone | Target | Expected Pass Result | Notes |
|---|---|---|---|
| **M-TEST (Current)** | Reference Oracle Server | **90 / 90 PASS (100%)** | Test suite, runner, and assertions verified clean |
| **M-TEST (Current)** | Live Server (Port 18089) | **RED (Expected Failures)** | Fails on invite messages (`unknown message type: invite-create`), verifying failing-first gate |
| **M1** | Live `meet-signal` | **F2, F3, F4, F6, B1-B6 PASS** | Server protocol, 7-step pipeline, Invariant 8 implemented |
| **M2** | Live Client Stack | **F1, F5, C4, C5 PASS** | Client parser and Rule A/B hold implemented |
| **M3** | Live Host UI Stack | **F7, F8 PASS** | Share panel controls and storage hygiene implemented |
| **M4** | Live Complete Stack | **90 / 90 PASS (100%)** | Full stack integration and Phase 2 Challenger hardening |
