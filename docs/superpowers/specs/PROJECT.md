# Project: INV-01 Revocable Per-Invite Knock Credentials

## Architecture
INV-01 decouples caller identity and admission rate-limiting from network peer IP addresses (FU-9) by introducing room-wide revocable invite credentials (`inviteId`, `inviteSecret`) alongside the end-to-end room secret ($S$).

### Cryptographic & Layer Isolation Model
- **URL Fragment**: `/{roomId}#v1.{inviteId}.{inviteSecret}.{S}`
  - `inviteId`: 16 bytes base64url (identifier)
  - `inviteSecret`: 32 bytes base64url (credential secret)
  - `$S$`: 16 bytes room secret formatted in base-32 groups
- **Secrecy Invariant**: $S$ remains strictly in the client URL fragment and memory; it is NEVER sent to the signaling server.
- **Server Knowledge**: Signaling server receives `inviteId` and `inviteSecret` in knock requests, but stores only `SHA-256("latch/invite/v1" ‖ LP(roomId) ‖ LP(inviteId) ‖ LP(inviteSecret))`. Hash comparison is constant-time with dummy hash execution for unknown IDs to eliminate timing side-channels.
- **MLS & Media Invariant (V10)**: Invite rotation and revocation operate strictly at the admission/signaling layer. They do NOT rotate MLS epochs, trigger no `mls-commit`, do not alter $S$, $K_{admit}$, or $K_{name}$, and leave active WebRTC PeerConnections and audio/video tracks uninterrupted.

### Invariant 8 & Admission Synchronization
- **Server Invariant 8**: When the host revokes an invite (`invite-revoke`), the server iterates through pending knocks in `room.Waiting`, sends `knock-withdrawn` for each matching knock, and only then sends `invite-revoked` ack to the host. If any message fails to enqueue (send channel buffer 64 full), the server terminates the host connection fail-closed with NO acknowledgment.
- **Client Commit-to-Welcome Hold (RR3)**:
  - Critical window: from sending `mls-commit` (`app.js:912`) to `sendWelcome` (`host.ts:258`).
  - Rule A: While `inWindow > 0`, Rotate and Revoke All are queued locally.
  - Rule B: While an invite op is queued or sent, `letIn()` pauses before `addMember` / `mls-commit`. Upon receiving the op acknowledgment, it re-verifies if the knock is still listed in waiting prompts. If withdrawn by Invariant 8, it exits cleanly without committing.

---

## Feature Inventory
| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F1 | V1 Invite URL Format & Generation | `/{roomId}#v1.{inviteId}.{inviteSecret}.{S}` format; strictly fail closed on invalid or bare-$S$ links (no V0 fallback) | M2 | Spec §4, §5 V1/V9 |
| F2 | Knock Payload & Server Verification | Client includes `invite` in `knock` payload; server validates hash in constant time, returns unified `invite-invalid` code | M1, M2 | Spec §3 Inv 4-5, §4 |
| F3 | 7-Step Knock Pipeline & IP Decoupling | Server orders budget check (Step 3) before invite check (Step 4) and orphan replacement (Step 5); decoupling NAT IPs (FU-9) | M1 | Spec §4 |
| F4 | Host Invite Management Protocol | WebSocket messages `invite-create`, `invite-created`, `invite-revoke`, `invite-revoked`, `invite-list` | M1 | Spec §4, §5 V3 |
| F5 | Host Admission Synchronization (Rule A & B) | Narrowed commit-to-Welcome hold preventing epoch churn on revocation races | M2 | Spec §4 RR3 |
| F6 | Invariant 8 Server Enforcement | Server enqueues all knock withdrawals before revoke ack; terminates host fail-closed on buffer exhaustion | M1 | Spec §3 Inv 8 |
| F7 | Host UI Controls (Rotate & Revoke All) | Host `SharePanel.tsx` controls to rotate active link or revoke all links | M3 | Spec §4, §5 RC1 |
| F8 | Operational & Storage Hygiene | Zero leaks of $S$ or unredacted tokens in logs or web storage; LF line endings | M3 | ORIGINAL_REQUEST |

---

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M-TEST | E2E Testing Suite (Tiers 1-4) | Opaque-box test harness, runner, and test cases covering F1-F8 | none | DONE |
| M1 | Signal Server Invite Credentials | `meet-signal/` protocol, room state, 7-step pipeline, Invariant 8 | none | DONE |
| M2 | Client Admission & Synchronization | Client URL parser, knock payload, outcome gate, Rule A/B hold | M1 | DONE |
| M3 | Host UI Controls & Integration | `SharePanel.tsx`, adapter wiring, unit tests, storage audit | M1, M2 | DONE |
| M4 | Final E2E Pass & Adversarial Hardening | 100% E2E tests pass (Phase 1) + Tier 5 Challenger hardening (Phase 2) | M-TEST, M1, M2, M3 | IN_PROGRESS |

---

## Interface Contracts

### 1. Wire Protocol: Knock Payload (`Guest` → `Server`)
```json
{
  "type": "knock",
  "knock": {
    "knockId": "<base64>",
    "kpHash": "<base64>",
    "proof": "<base64>",
    "nameCt": "<base64>",
    "invite": {
      "inviteId": "<base64url-16B>",
      "inviteSecret": "<base64url-32B>"
    }
  }
}
```
Refusal response (if invalid/expired/revoked/malformed):
```json
{
  "type": "outcome",
  "outcome": {
    "decision": "invite-invalid"
  }
}
```

### 2. Wire Protocol: Host Management (`Host` ↔ `Server`)
- **Create**:
  - Request: `{ "type": "invite-create" }`
  - Response: `{ "type": "invite-created", "invite": { "inviteId": "...", "inviteSecret": "..." } }`
- **Revoke**:
  - Request: `{ "type": "invite-revoke", "inviteId": "..." }` (or `inviteId: "*"` for Revoke All)
  - Preceding server sends to host: `{ "type": "knock-withdrawn", "knockId": "..." }` for every affected pending knock.
  - Response: `{ "type": "invite-revoked", "inviteId": "..." }`
- **List**:
  - Request: `{ "type": "invite-list" }`
  - Response: `{ "type": "invite-list-resp", "invites": [{ "inviteId": "...", "createdAt": 123456789 }] }`

### 3. Server Hash Function
```
SHA-256("latch/invite/v1" ‖ LP(roomId) ‖ LP(inviteId) ‖ LP(inviteSecret))
where LP(x) = len(x) as 4-byte big-endian integer ‖ x
```

### 4. Client URL Fragment
```
/{roomId}#v1.{inviteId}.{inviteSecret}.{S}
```

---

## Code Layout & Exclusive File Boundaries
- `M1 (Signal Server)`:
  - `meet-signal/internal/signal/protocol.go`
  - `meet-signal/internal/signal/hub.go`
  - `meet-signal/internal/signal/waiting.go`
  - `meet-signal/internal/signal/ws.go`
  - `meet-signal/internal/signal/invite.go` (new)
  - `meet-signal/internal/signal/*_test.go` (all unit/concurrency tests in signal package)
- `M2 (Client Core Admission)`:
  - `client/src/admission/secret.ts`
  - `client/src/admission/guest.ts`
  - `client/src/admission/host.ts`
  - `client/src/admission/invite.ts` (new)
  - `client/src/legacy/fragment.ts`
  - `client/src/routes/createRoom.ts`
  - `client/app.js`
  - `client/src/admission/invite.test.ts` (new)
  - `client/src/admission/host.test.ts`
  - `client/app.test.cjs`
- `M3 (Host UI Controls)`:
  - `client/src/legacy/SharePanel.tsx`
  - `client/src/legacy/SharePanel.test.tsx`
  - `client/src/legacy/adapter.ts`
  - `scripts/browser-smoke.cjs` (assertions sync)
- `M-TEST (E2E Test Suite Track)`:
  - `tests/e2e/` (or `test/e2e-inv/`)
  - `TEST_INFRA.md`
  - `TEST_READY.md`
