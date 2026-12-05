# Latch RC-1 — Independent Security & Correctness Review

**Date:** 2026-09-23
**Subject:** `latch-ds` codebase (post-RC-1 state) — E2EE video meeting stack: Rust/WASM OpenMLS keying, Go signaling/focus service, Jitsi Videobridge, browser client.
**Method:** Four parallel component reviews (crypto/MLS, Go signaling/DS, focus/site/infra, browser client + harness) followed by an independent verification pass adjudicating every High/Medium finding against the code. One finding was refuted, one downgraded; all others confirmed with quoted evidence.

---

## 1. Executive summary

The codebase is in good shape for a demo at RC-1: the fail-closed crypto posture holds, the test discipline is real, and a large portion of the reviewed surface verified clean. The confirmed issues cluster in **operational robustness of the Go signaling layer** rather than in the cryptography itself:

- **1 High:** the WebSocket layer has no liveness detection — a silently dead client permanently holds one of 8 room slots, and if it is the admin, the room's MLS administration is dead forever (in an idle room there is no recovery path at all).
- **6 Medium:** eager local merge of MLS commits before DS acceptance; admin transfer can promote a never-ready member; room-creation caps are bypassed by joining each created room; no HTTP body/read timeouts; stale Colibri2 conference cache after a JVB restart; no server-side SSRC ownership/collision check.
- A set of Low/Info items, the most notable being probabilistic nonce-prefix separation between senders (safe at the 8-participant scale, but not enforced by construction) and several correctness nits in the smoke harness.

No confidentiality break was found. Every attack path confirmed ends in dropped frames or a killed session (fail-closed), so the practical impact class is availability/DoS and robustness, plus one authenticity limitation (self-asserted identity) that is documented in the README but has an under-documented edge (identity reuse after disconnect).

---

## 2. Findings

### HIGH

**H1 — No WebSocket liveness detection: zombie connections wedge rooms and can permanently hold the admin role.**
`meet-signal/internal/signal/ws.go:62-99` — `readPump` is a bare `for { conn.ReadMessage() }` loop with no `SetReadDeadline`, no pong handler, and no ping ticker in `writePump`; the only deadline is a 10s *write* deadline. Admin transfer runs only in `unregister` (`hub.go:164-166`), and commits/Welcomes are rejected unless `room.Admin == m.ID` (`ws.go:143`). A client that vanishes silently (lid closed on Wi-Fi, network partition) never errors `ReadMessage`; TCP keepalive may take hours. Consequences: the zombie holds one of 8 slots; if it is the admin, MLS administration is permanently dead. Partial mitigation: `broadcastLocked` kicks members whose 64-deep send queue fills (`hub.go:207-210`), so a dead client is reaped only if enough messages flow — in a quiet room the deadlock is certain.
**Fix:** ping ticker (e.g. 30s) in `writePump`, `SetPongHandler` + `SetReadDeadline(~60s)` in `readPump`, refreshed on pong.

### MEDIUM

**M1 — Pending MLS commits are merged locally before the Delivery Service accepts/orders them.**
`mls-wasm/src/lib.rs:121-124`, `217-220`, `236-239` — `add_members` / `remove_members` / `commit_to_pending_proposals` each immediately call `group.merge_pending_commit(...)`. The admin's group advances to epoch N+1 the moment the commit is *created*, regardless of DS acceptance. If the commit is rejected or lost (admin demotion mid-operation, kick), the admin is forked from the group with no rollback; the `OwnPendingCommit` recovery arm (`lib.rs:161-164`) is dead code by construction, because `app.js:91` skips own commits (`if (msg.from === state.clientId) { state.lastSeq = msg.seq; return; }`). Mitigating: DS rejection produces an `error` message that funnels to `failSession` → full teardown, so this kills the admin's session rather than silently wedging the group — but the session loss is unrecoverable and indistinguishable from attack.
**Fix:** keep the pending commit unmerged until the DS-ordered commit echoes back, and merge it in the `OwnPendingCommit` arm (which exists for exactly this).

**M2 — Admin transfer can promote a never-ready member, permanently wedging the room.**
`hub.go:119` appends to `JoinOrder` at `register`, before key-package upload or `ready`; `hub.go:164-166` transfers with `room.Admin = room.JoinOrder[0]` — no readiness filter. If the promotee never becomes ready, all commits are rejected (`ws.go:143`); if it was never Welcomed and `lastSeq > 0`, the client-side promotion path dead-ends (`app.js:244-248` only creates a group when `lastSeq === 0`). Combined with H1 (no timeout), a non-ready zombie admin is unrecoverable. README "Limits" half-acknowledges this.
**Fix:** transfer to the first member in `JoinOrder` with `ready == true` (ideally one already in the MLS group); fall back to connection order only if none is ready.

**M3 — Room-creation caps are effectively bypassed: joining a room frees its creation slot.**
`internal/site/rooms.go:105-114` (`Joined` → `unpend`) + `hub.go:130-132` (`register` calls `registry.Joined`). The caps (`NewRooms(10*time.Minute, 10000)`, `MaxPerClient = 20`) count only *unjoined* rooms. An attacker (WS join is unauthenticated by design) loops: create 20 rooms → join each once → caps reset → repeat, growing `Hub.rooms` and, after `media-join`, Colibri2 conferences/endpoints on the JVB without bound. Rooms die only when empty, and H1 means one held-open socket keeps a room alive forever.
**Fix:** add a separate cap on *live* (joined) rooms, globally and per creator key, retaining attribution after join.

**M4 — No HTTP read/write/idle timeouts: slow-body DoS on unauthenticated POSTs.**
`cmd/meet-signal/main.go:40-44` sets only `ReadHeaderTimeout: 5s`. `http.MaxBytesReader` (`rooms.go:141`, `keypackages.go:51`) caps body size, not rate: an unauthenticated client drips 1 byte/second on `POST /api/rooms` forever, pinning a goroutine and fd per connection.
**Fix:** `http.TimeoutHandler` on the POST routes, or server-level `ReadTimeout`/`IdleTimeout` (WS upgrades hijack before write deadlines apply).

**M5 — Stale Colibri2 conference cache permanently breaks media-join for existing rooms after a JVB restart.**
`internal/focus/colibri.go:37-58` — `create := !c.conferences[meetingID]` is the only existence check; a 404 from the PATCH path becomes a generic error with no cache invalidation or retry, and the entry clears only via `ExpireConference`. JVB runs `restart: unless-stopped`; after any restart, every `joinMedia` for an existing room fails permanently (client treats the error as fatal) until the room empties and a new meeting ID is minted.
**Fix:** on a 404 from a PATCH, delete the cache entry and retry once with `Create: true`.

**M6 — Client-claimed SSRCs are re-signaled with no server-side ownership/collision check.**
`internal/focus/sdp.go:156-173` (`ParseAnswer` trusts any `a=ssrc:` in the answerer's own m-sections) → `colibri.go:74-86` (pushed to JVB as that endpoint's sources) → `media.go:71-88` (every member's claimed SSRCs re-signaled into all other offers). Any room member can answer with SSRCs colliding with another participant's, causing bridge-level forwarding confusion/decode failure for victims. Room membership is open to anyone who knows the name, so this is in-model griefing for an E2EE product.
**Fix:** track SSRC→endpoint ownership per room server-side and reject colliding answers in `answerMedia`.

**M7 (documented limitation) — Member authentication is self-asserted; identity reuse after disconnect is undetectable.**
`lib.rs:69-84` — a fresh per-tab Ed25519 key signs a `BasicCredential` holding an arbitrary string; nothing binds identity across sessions. README discloses self-asserted credentials, and "duplicate client IDs are rejected" covers only *concurrently connected* duplicates: after a victim disconnects, anyone can rejoin under their identity and no participant can tell. Confidentiality holds (MLS per-epoch secrecy among actual members); this is an authenticity gap.
**Fix (if beyond demo):** persistent signature keys + TOFU/fingerprint surface; at minimum, document the disconnected-identity-reuse gap explicitly.

### LOW

| # | Finding | Evidence | Fix sketch |
|---|---------|----------|------------|
| L1 | Welcome is stamped with ambient `room.MLSSeq`, not the seq of its corresponding Add commit. Latent design flaw: the shipped client always sends commit and Welcome adjacently on one ordered WS, so the skip-commit divergence is unreachable today, but the server cannot reconstruct which commit a Welcome belongs to — any future pipelined-join client hits it. | `ws.go:168`; client skip rule `app.js:124` | Admin includes the commit seq in the `mls-welcome`; DS stamps that. |
| L2 | `setKey` doesn't bump `generation`: a frame mid-`encrypt` under epoch N can be enqueued after epoch N+1's key install, contradicting README's "key changes disable old-epoch transmission". Join path keeps old keys (K1) so no secrecy break; on 16-epoch slot wrap it's a self-inflicted drop. Primarily a README overstatement. | `crypto-worker.js:34-43` (generation bumped only at `:80,:108`) | Re-check `keyRing[kid] === key` after the `await`, or soften the README. |
| L3 | Nonce-namespace separation between senders is a random 64-bit prefix. At 8 participants collision probability ≈1.5×10⁻¹⁸ — practically safe, but the safe envelope (~2³² workers) rests on an unenforced room-size assumption. All other reuse paths verified closed (counter monotonic across key changes, exhaustion drops, restart re-randomizes). | `crypto-worker.js:13` | Derive prefix deterministically: `export_secret("latch-nonce-v1", sender_leaf_index, 8)`. |
| L4 | Key-id/IV-length trailer bytes are unauthenticated: the JVB (infrastructure adversary) can flip a frame's kid to another populated slot, forcing tag failure — a stealthy selective per-sender media-cut. Fail-closed; availability only. | `crypto-worker.js:59-64` | Include `[IV_LENGTH, kid]` in the AAD. |
| L5 | `setEnabled(false)` bypasses the worker op queue; a queued `setKey` later re-enables transmission the caller believes is paused. | `crypto-worker.js:86-89` vs `:100-101` | Route all state changes through `keyUpdates`. |
| L6 | Own-message echo is a session-kill primitive: a malicious/buggy DS terminates any target by echoing their own app message (`OwnPrivateMessage` → error → session end). Trivial DoS, fail-closed. | `lib.rs:165-167` | Drop own echoes silently or classify as non-fatal. |
| L7 | Key-material hygiene: `delete_group` drops the `MlsGroup` from the map but epoch secrets remain in provider storage; `key_package()` accumulates private keys with no pruning. Undermines the K1/K2 wipe story at WASM-heap level. | `lib.rs:283-285`, `:88-93` | Delete group state from provider storage on removal/leave; prune consumed KeyPackage keys. |
| L8 | Member can overwrite its own key package unconditionally, even after the admin consumed the prior one (impact softened by OpenMLS retaining prior KeyPackage private keys). | `keypackages.go:66-67` | Reject POST while an unconsumed package exists, or once ready. |
| L9 | `"mls-proposal"` is silently accepted on the commit path and re-typed as a commit, consuming a sequence number clients can't distinguish. | `ws.go:138,152` | Give proposals their own type; document sequencing. |
| L10 | Error-reply enqueue failures silently dropped (elsewhere a failed enqueue kicks the member). | `ws.go:80` | `if !m.enqueue(...) { m.stop() }`. |
| L11 | `scripts/browser-smoke.cjs:90,93,94` pass `{timeout}` as Playwright's `arg` parameter (signature is `waitForFunction(fn, arg, options)`) — authored 20s timeouts silently ignored (30s default applies). No false-pass risk today. | compare correct calls at `:55,58,68` | Insert the `null` arg. |
| L12 | `scripts/advertise-ip.cjs` crashes on interfaces with no address list (holey `os.networkInterfaces()` values); IPv6 advertise always reported stale. | `advertise-ip.cjs:9-11` | `.filter(a => a && ...)`; include IPv6 if supported. |
| L13 | O(n) full-map sweep under the global registry lock on every capped create; an attacker at the 10k global cap adds latency to all `/ws` upgrades. | `rooms.go:77-87` | Sweep at most once per TTL window. |
| L14 | Writable host bind-mount of JVB config: container root chowns a file inside the dev repo; a JVB compromise can rewrite host repo content. | `docker-compose.yml:17-19` | Build a small derived image with the config `COPY`d in. |
| L15 | Images pinned by tag, not digest (`jitsi/jvb:stable-10741`, `rust:1.98.1`, `golang:1.26-alpine`, …). | compose + Dockerfile | Append `@sha256:` pins. |

### INFO (condensed)

- **Invite fragment:** consumed and dropped, stripped late and never on NotFound/Offline paths; the `#secret` URL shape implies access control that does not exist (`LegacyCallRoute.tsx:12`, `fragment.ts`).
- **`wipeKeys` posted immediately before `worker.terminate()`** — best-effort; termination is the real revocation (`app.js:300-301`).
- **Own-echo commits advance `lastSeq` and the pre-Welcome skip rule trusts DS seqs entirely** — fail-closed (gap check at `app.js:112` kills the session), DoS only (`app.js:91,124`).
- **Smoke harness gaps (not false-passes):** removal stage never asserts the *removed* browser fails to decode; no audio-path assertion in browser smoke; no shared-stack port guard; `JSON.parse` in the `framereceived` listener lacks try/catch.
- **`check-privacy.cjs` is a regex lint**, trivially bypassed by indirection — fine as a tripwire, not proof.
- **`adapter.ts:48` is the shell's one HTML sink** (`innerHTML` with a compile-time constant) — safe today; must never gain interpolation.
- **`ParseTrustedProxies` never `Unmap()`s CIDRs** — an IPv4-mapped CIDR silently matches nothing (fail-closed misconfig); `/healthz` has no compose healthcheck; JVB REST is unauthenticated on the compose network (fine while nothing else joins it); internal error details (incl. JVB URL + response snippet) are disclosed to WS clients; bearer tokens ride plain HTTP unless the documented HTTPS proxy is used.
- **Epoch mod 16 kid ambiguity is cryptographically safe** (GCM tag enforces key correctness; stale frames just drop). No media-layer anti-replay (documented).
- **Dead state field** `state.pending` in `app.js`; **no join timeout** if the server never sends `joined`.

### REFUTED during verification

- *"Disconnect-during-`joinMedia` race → nil-room panic + JVB endpoint leak"* (`media.go:19-27`): the interleaving is structurally impossible — `unregister` has a single call site in the member's own `readPump` defer, which is the same goroutine executing `joinMedia`; the room cannot be deleted while the member is in it, and `m.endpointID` is set before any later `unregister`. Not a bug.

---

## 3. Verified OK (highlights)

- **Fail-closed crypto core:** no plaintext path in `crypto-worker.js` (every failure path returns without enqueue); frame-length underflow impossible; kid bounds validated before decrypt; clear prefix authenticated as AAD; counter monotonic across key changes with exhaustion-stop; failed `setKey` wipes the keyring.
- **Key derivation:** media key from `export_secret("latch-media-v1", group_id, 32)` is group- and epoch-bound; removal commits include a path update, so removed members cannot derive later keys; HKDF step is sound; the 32-byte input is enforced.
- **OpenMLS usage:** KeyPackage signature validation (`ProtocolVersion::Mls10`), canonical proposal/staged-commit flow, ratchet-tree extension consistent on create/join.
- **Signaling authZ:** 122-bit per-WebSocket bearer, constant-time compare, re-verified under lock on every REST path; own-package-only upload; single-use individual fetch; admin-only commit/Welcome gating; total-order sequencing under one lock; duplicate client IDs rejected; slow consumers kicked not dropped; empty-room teardown cleans hub, registry, and JVB state.
- **HTTP/site layer:** XFF handling correct and fail-closed (right-to-left, joined multi-headers, garbage → TCP peer); IPv6 /64 grouping; create-room validation (content-type, 256-byte cap, unknown-field rejection, strict ID regex); SPA serving has no traversal; HostGate fail-closed; no CORS headers.
- **Client:** handler serialization sound; all teardown paths stop capture, close pc/ws, terminate worker, free WASM; DOM writes via `textContent` only (grep-verified no dangerous sinks); key material never logged; transfer of `key.buffer` neuters the main-thread copy; replay/gap detection kills the session as designed.
- **Deploy:** JVB private REST not published; test diagnostics loopback-only; `.env` excluded from build context and git; meet-signal runs as non-root uid 10001.

## 4. Recommended remediation order

1. **H1** — WS ping/pong liveness (unblocks M2's worst case as well).
2. **M2** — ready-aware admin transfer.
3. **M5** — Colibri 404 → recreate retry (single-function fix, removes a permanent-breakage mode).
4. **M3 + M4** — live-room caps + HTTP timeouts (DoS surface on unauthenticated endpoints).
5. **M1** — defer `merge_pending_commit` to the echo path (requires client+WASM change; also removes the dead-code arm).
6. **M6** — server-side SSRC uniqueness enforcement.
7. Lows as convenient: L11/L12 are one-line test-harness fixes worth taking immediately; L3 (deterministic nonce prefix) is the one crypto-hardening item worth doing before any scale-up beyond 8 participants.

---

*Review produced by a four-agent parallel audit with an independent verification pass. All findings quote the code as reviewed at the uploaded snapshot.*
