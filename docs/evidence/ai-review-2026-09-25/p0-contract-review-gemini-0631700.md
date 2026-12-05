# P-0 media v2 contract: independent second review (Gemini)

**Verdict: APPROVE WITH FINDINGS.** Nonce uniqueness is guaranteed by construction across normal operation, worker replacement, process restart, and tab duplication under the adopted scope (no rollback of live memory state). No failure or recovery path fails open, and no plaintext bypass exists.

- **Reviewed:** `docs/superpowers/specs/2026-09-24-p0-media-v2-contract.md` at `lane-a/p0-simulcast-spike` @ `0631700cd5637c58b373bee96efb6e3f7980cfa1`.
- **Reviewer:** Gemini (cross-vendor independent review; drafted to task kit `2026-09-25-p0-contract-second-review-kit.md`).
- **Scope:** The contract (`2026-09-24-p0-media-v2-contract.md`), the sender nonce design (`2026-09-24-p0-sender-nonce-design.md`), `mls-wasm/` current exporter APIs, and test fixtures in `docs/evidence/p0-simulcast-spike/`.

---

## What I re-ran (at `0631700`, detached worktree `latch-p0-review`)

All commands were executed directly in `C:\Users\joshu\latch-p0-review` at commit `0631700cd5637c58b373bee96efb6e3f7980cfa1`:

1. **Python Vector Verifier:**
   - **Command:** `C:\Users\joshu\latch-p0-review\.venv\Scripts\python docs/evidence/p0-simulcast-spike/verify-media-v2.py`
   - **Exit code:** `0`
   - **Summary line:** `Verified four frozen vectors: exporter, HKDF, AES-GCM, framing; RFC 5869 A.1 passes.`
   - *(Environment: Python 3.12 venv with `cryptography` 50.0.1).*

2. **Reference & Nonce-Model Tests:**
   - **Command:** `node --test docs/evidence/p0-simulcast-spike/media-v2.reference.test.cjs docs/evidence/p0-simulcast-spike/nonce-design.model.test.cjs`
   - **Exit code:** `0`
   - **Summary line:** `ℹ tests 27`, `ℹ pass 27`, `ℹ fail 0` (27/27 passed).

3. **Production Q3 Collision Reproducer:**
   - **Command:** `node --test client/crypto-worker.p0.test.cjs`
   - **Exit code:** `1`
   - **Summary line:** `✖ P-0 concurrent workers must not reuse an epoch-key nonce when prefixes collide (25.7623ms)`, `ℹ tests 1`, `ℹ pass 0`, `ℹ fail 1`.
   - *(Confirmed RED: fails as expected until media v2 implementation lands).*

4. **OpenMLS 0.9.0 / `mls-wasm` API Verification:**
   - `export_media_key` in `mls-wasm/src/lib.rs:848-853` uses `group.export_secret(self.provider.crypto(), MEDIA_LABEL, group_id, 32)`.
   - OpenMLS 0.9 `MlsGroup::export_group_context()` exists and provides the committed `GroupContext` with detached TLS serialization support.

---

## Owner's Six Focus Areas

### 1. Key lifecycle
- **Derivation (`contract.md:31-37`):** Group context hash `context_hash = SHA256(GC)`, sender context `C = ASCII("LMC2") || u16(0x0001) || u64(E) || u32(L) || u16(length(G)) || G || context_hash`, exporter root `R = MLS-Exporter("latch-media-sender-v2", C, 32)`, worker info `worker_info = ASCII("LMW2") || u32(worker_serial)`, and AES key `K = HKDF-SHA256(IKM=R, salt=32 zero bytes, info=worker_info, length=16)`.
- **Key Identity Discrepancy (Finding G1):** `contract.md:62` defines the full key identity as `(context_hash, E, L, worker_serial, frame_suite)`. However, `frame_suite` is omitted from both `C` and `worker_info`. While `frame_suite` is present in frame header `H` and capability `0xFF02`, binding it into `worker_info` or clarifying line 62 is recommended.
- **Retention & Wipe (`contract.md:193-206`):** On non-removal commits, up to 15 superseded descriptors are retained for receive-only operation. On removal commits, the transition generation increments and wipes **all** retained roots and derived keys before installing the new descriptor. Stale decrypt completions cannot enqueue plaintext post-wipe.

### 2. Worker lifecycle
- **States:** `UNBOUND -> BOUND -> ACTIVE`, with `PAUSED`, `EXHAUSTED`, and `DEAD` (`contract.md:98`).
- **Serial Allocation & Encapsulation (Finding F2):** `contract.md:91-96` assigns serial allocation to `MediaAuthority.allocateWorker()`. However, `contract.md:49-54` exports sender roots `R` for the entire roster (including self) to JavaScript. Moving `nextWorkerSerial` and sender key allocation into WASM enforces serial monotonicity by construction.
- **Crash/Restart (`contract.md:218, 221`):** Worker death burns a serial and allocates a new worker; process/tab restart creates an entirely fresh MLS client requiring full admission. No old serial or key survives.

### 3. Counter semantics
- **Nonce Structure (`contract.md:109-111`):** `u32(sender_leaf) || u32(worker_serial) || u32(frame_counter)` (12 bytes).
- **Synchronous Reservation (`contract.md:128-132`):** Frame counter and key-usage debit are reserved synchronously before the first `await`. Aborted frames burn reservations.
- **Nonce Uniqueness:** Guaranteed by construction. Within an epoch, distinct workers have distinct `worker_serial` (giving distinct keys `K` and distinct nonces). Across epochs, differing `E` and `context_hash` produce distinct `R` and `K`. Even with identical frame counters, `(K, nonce)` pairs never repeat.

### 4. Recovery semantics
- **Fail-Closed Guarantee (`contract.md:214-227`):** Every failure path (budget exhaustion, authority loss, bootstrap failure, integer exhaustion) drops media or ends the session with an explicit error.
- **No-Plaintext Path:** Explicitly forbidden at `contract.md:80-81` ("No wire sniffing, server flag, UI switch, or decrypt failure may select a v1/plaintext fallback") and `contract.md:188-189` ("Do not try another epoch, old format or plaintext").

### 5. Cipher-suite assumptions
- **MLS Suite 0x0001 (`contract.md:22, 32`):** `C` hardcodes `u16(0x0001)`. If the group negotiated an alternate ciphersuite (e.g. post-quantum hybrid under D5), `C` would mislabel the suite despite `GC` containing the actual suite (Finding F6). Version 2 must be documented as strictly 0x0001-only or derive the suite field dynamically from `GC`.

### 6. Long-session behaviour
- **Per-Key Budgets (`contract.md:136-148`):** Each key `K` is capped at `2^20` encryption attempts or `2^28` GHASH blocks.
- **Assumed Topology & Frame Rates:** One worker per tab handling 1 audio track (Opus @ 50 fps) + 3 video simulcast layers.
- **Measured Duration (`820737c` / Board Row 595):** Measured at commit `820737c` (measurement scripts `8e258e8`) for 1 audio + 3 default simulcast encodings (Chrome loopback): measured rate is 109.8 frames/s, giving **2.65 hours** before hitting the $2^{20}$ frame attempt limit (GHASH block limit lasts 7.09 hours). Measurement 1 on `main` (1 audio + 1 video) gave 4.16 hours. (Arithmetic sensitivity at constant 30 fps per layer = 140 frames/s yields ~2.08 hours; with screen share at 170 frames/s yields ~1.71 hours; unmeasured sensitivity arithmetic is **UNVERIFIED**).
- **Budget Failure Behavior:** Fails closed as specified in `contract.md:144-149`. Rejoining is required; automatic same-key replenishment or counter reset is forbidden.

---

## Findings Table

| ID | Severity | Focus Area | Path:Line @ `0631700` | Summary of Issue | Verification / Check |
|---|---|---|---|---|---|
| **F1** | High (avail) | 6 | `contract.md:136-148` | Per-key budget of `2^20` attempts with 1 worker per tab encoding audio + 3 simulcast layers reaches limit in 2.65 hours (measured at `820737c`, board row 595). Fails closed by ending session. | Inspect budget calculation and recovery table line 225. Owner ruling 19:56 documents this limit for RC-1. |
| **F2** | Medium | 2 | `contract.md:49-54, 86-96` | Serial allocator `MediaAuthority` is in JS; descriptor exports self sender root `R` to JS, so serial non-reuse relies on JS discipline rather than WASM boundary enforcement. | Trace `media_epoch_descriptor()` return values and check whether self root `R` is accessible to JS callers. |
| **F3** | Medium | 1 | `contract.md:190` | "Metadata is trusted for rendering/metrics only after authentication" may invite treating `sender_leaf` in `H` as authenticated identity, though all members hold keys to forge `H`. | Review UI attribution paths; ensure speaker attribution binds to signaling SSRC mapping, not header `L`. |
| **F4** | Low | 1 | `contract.md:193-195` | Superseded-epoch keys retained up to 15 epochs without a time-based TTL. | Review keyring eviction rules; old epoch keys persist indefinitely in zero-churn calls. |
| **F5** | Info | 1, 3 | `contract.md:168-171` | Header `H` exposes full epoch, sender leaf, worker serial, and frame counter in cleartext (marginal traffic volume leak). | Compare wire overhead against v1's `epoch mod 16`. |
| **F6** | Info | 5 | `contract.md:32` | `C` hardcodes `u16(0x0001)`. Incompatible if non-0x0001 suites (e.g. PQ hybrid) are introduced. | Check exporter context construction in `contract.md:32`. |
| **F7** | Info | 1 | `contract.md:70-79` | Host handoff code must assert extension `0xFF02` alongside `0xFF01`. | Check `with_latch_host` extension filtering in `meet-signal/internal/focus`. |
| **G1** | Medium | 1 | `contract.md:35-37, 62` | Full key identity includes `frame_suite`, but `frame_suite` is missing from `worker_info` and `C` during derivation. | Compare tuple definition at line 62 with derivation inputs at lines 32 and 35. |

---

## Phase 2: Comparison with Cloud PM Review (`020ce51`)

| Finding | Cloud PM Verdict | Gemini Verdict | Comparison & Evidence |
|---|---|---|---|
| **F1** (session limit) | High (availability) | **AGREE** | Limit is 2.65 hours for audio + 3 layers derived from measured rates at `820737c` (109.8 frames/s; board row 595). Fails closed cleanly. Owner ruling 2026-09-25 19:56 adopted Option B (document limit in README). |
| **F2** (WASM encapsulation) | Medium | **AGREE** | Retaining `nextWorkerSerial` in WASM and excluding self root `R` from JS descriptor prevents serial reuse by construction. |
| **F3** (Leaf is not identity) | Medium | **AGREE** | Tag verification proves group membership, not sender authenticity. UI attribution must rely on signaling SSRC mapping. |
| **F4** (Key retention TTL) | Low | **AGREE** | Key retention should incorporate a time TTL (e.g. 10–30s) and wipe on MLS Update commits. |
| **F5** (Cleartext metadata) | Info | **AGREE** | Cleartext fields in `H` leak epoch, leaf, and counter; should be documented in threat model. |
| **F6** (Hardcoded 0x0001) | Info | **AGREE** | `C` hardcodes `u16(0x0001)`. Dynamic binding to `GC.cipher_suite` or explicit 0x0001 scope restriction is required. |
| **F7** (0xFF02 handoff check) | Info | **AGREE** | Extension `0xFF02` must be validated during group creation, commitment, and host handoff alongside `0xFF01`. |

---

## What I did not check

- No implementation exists yet on `lane-a/p0-simulcast-spike` or `main`; this review evaluates the specification and test fixtures at `0631700`.
- I did not test JVB forwarding behavior or real browser transforms with simulcast encodings (requires implementation).
- B1/F-3 signaling and host-handoff paths remain independent.
