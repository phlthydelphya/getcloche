# UX-03 dynamic layout and UX-04 E2EE meeting chat: architecture design

> **Product scope:** engineering record. Where this document states product, design or scope direction, the product picture wins (`docs/product/cloche-product-picture.md`).

**Status:** PROPOSED for owner review, 2026-09-23 (revised same day after code-claim review: `targeted-messages-draft` feature flag named and build-checked for wasm32, §5.2; "vendored" corrected to crates.io/lockfile-pinned, §1.4; DM epoch-crossing rule added, §5.6; smoothing sampling-cadence rule, §3.2; hysteresis-hold and orphan wording corrected, §3.2/§3.3). Nothing here has been implemented.
**Scope:** architecture and design rulings for tracker rows UX-03 (speaker smoothing, dynamic grid, presentation modes) and UX-04 (E2EE meeting chat: group + direct messages) in `docs/superpowers/plans/2026-09-20-rc1.md:62-63`, per the directive `docs/superpowers/plans/2026-09-23-ux-03-04-architecture-directive.md`.
**House style:** follows `docs/superpowers/specs/2026-09-20-latch-frontend-shell-design.md`, `docs/superpowers/specs/2026-09-20-latch-frontend-framework-design.md`, and `docs/superpowers/specs/2026-09-23-ux-01-02-meeting-experience-design.md` (explicit `[ASSUMPTION]`/`[OPEN QUESTION]` tags, component boundaries, state ownership, rejected alternatives, `file:line` citations at the SHA checked out).

---

## 0. Non-goals

This document covers architecture only. It is not an implementation plan, not the 50P wire protocol (`pageSize`/`page` messages, P-2 — a separate RC-1 lane, NOT STARTED), and not a redesign of any seam UX-01 already named. It proposes no changes to S1b admission, host authority, `admitAuth`, `knockId`, `latch_host`, or the waiting-room protocol, and none to the MLS Delivery Service's ordering/serial-commit guarantees; apparent conflicts are surfaced as `[OPEN QUESTION]` instead (directive guardrails). It proposes no server-side storage, logging, or inspection of chat content, ever — the server relays ciphertext it cannot read.

## 1. Current state (verified this session)

### 1.1 Branches and SHAs the design targets

| Lane | Where it lives | SHA / ref | Relevance |
|---|---|---|---|
| Current shell | `main` | `db6e424` | No meeting-video layouts, no chat code anywhere. `client/src/` holds route-level layouts, `tier/`, `prefs`, `legacy/` only. (The UX-01/02 document cited `main` @ `64509a2`; main has since advanced to `db6e424`. Nothing in that delta affects this design.) |
| S1b admission | `feat/s1b-slice-d` | `3551410` | Knock/admit/waiting-room protocol, host seat, `admitAuth`. **Not yet on `main`.** The UX-01/02 document cited `5e7c134`; the branch was re-closed at `3551410` (Defect 12 follow-up, tracker commit history). This document cites `3551410`. |
| 50P framework | `design/50p-framework` | `318d0f4` | `pageSize` declared at join, clamped to `[1, MaxPageSize=25]`, default 7; `VideoSlots(pageSize) = clamp(pageSize)+1` — a page of tiles plus the stage (`docs/design/2026-09-21-50p-framework.md` on that branch; `meet-signal/internal/signal/page_fifty.go`, build-tagged `fiftyp` stub). P-2 (real paging) is NOT STARTED. |
| UX-03 prior art | commit `360c754` (2026-09-06) | reachable from tag `m3a-accepted` (`d3c504d`) | Verified this session: `git merge-base --is-ancestor 360c754 m3a-accepted` passes; `360c754` is **not** an ancestor of `v1.0.0-m2-complete` (`623a739`). Tree: `poc/meet-webrtc-core/src/layout/`. All `file:line` citations in §2–§3 are at `360c754`. |

`[ASSUMPTION]` S1b (`feat/s1b-slice-d` @ `3551410`) merges to `main` before UX-03/UX-04 implementation begins — the same standing assumption the UX-01/02 document made (its §1.1). This document is written against the merged state. The S1b detail (host seat, 45 s grace, `hostAuthority(id) bool { return Host=="" || Host==id }`, mandatory admission) is **not re-derived here**; see the UX-01/02 document §1.1–1.4.

### 1.2 What this document builds on, and does not re-litigate

The UX-01/02 document's classifications and decisions are settled facts this document extends:

- `client/src/meeting/layout/` component set (its §3.1): `types.ts`, `layoutStore.ts` (zustand), `MeetingLayoutBridge.ts`, `GalleryView`, `SpeakerView`, `ContentView`, `PipPresenter`, `LayoutControls`, `VideoTile`. UX-03 **adds to** these; nothing here replaces them.
- The bridge seam (its §3.3): the media engine produces tile snapshots plus `speaking` flags; the layout side consumes them read-only.
- The 50P seams (its §3.4): external page window `{tiles, page, pageSize, pageCount}` + `onPageChange`; the `alwaysInclude` set (pinned, spotlight, activeSpeaker); the never-paged stage slot.
- The `host-directive` protocol family (its §6), including `RoomPolicy.canChat` (its §5.6), carried inert until this document's UX-04 half reads it.
- The zustand dependency question is its `[OPEN QUESTION]` #5; this document assumes the same dependency for the chat store and does not re-ask it.

### 1.3 The E2EE constraint, applied to chat

`crypto-worker.js` encrypts media frames end-to-end; meet-signal and JVB relay ciphertext and cannot inspect or alter it. UX-04 extends the same invariant to text: every chat message is encrypted client-side before it reaches the server; the server never sees plaintext, stores nothing beyond the room's in-memory lifetime, and cannot reconstruct a message it relayed. Consequently this document contains no server-side chat storage, search, or moderation on plaintext — the server literally cannot have plaintext. It also means **the server cannot enforce chat policy on content**; `canChat` enforcement is client-side, same classification as the rest of the UX-02 `host-directive` surface.

### 1.4 What exists today that chat rides on

- **MLS receive side exists.** `process_message` already decodes application messages: `ProcessedMessageContent::ApplicationMessage` maps to `{kind:"app", data, epoch}` (`mls-wasm/src/lib.rs:168-173` @ `db6e424`). **There is no exported function to create or send an application message** — confirmed by reading the full export surface (`lib.rs:56-286`): `create_group` (:96), `add_member` (:115), `join_from_welcome` (:134), `process_message` (:153), `remove_member` (:215), `leave_group` (:226), `commit_pending` (:234), `export_media_key` (:254), `epoch` (:261), `has_group` (:265), `members` (:270), `delete_group` (:283).
- **The DS relays only host traffic today.** On `feat/s1b-slice-d` @ `3551410`, `mls-commit`/`mls-proposal` and `mls-welcome` are gated on `hostAuthority` (`meet-signal/internal/signal/ws.go:175-189` commits, :194-214 Welcomes; constants `TypeMLSCommit`/`TypeMLSWelcome` at `protocol.go:56-57`). Key-package fetches are likewise host-gated (`hub.go:167` comment; enforced in `keypackages.go`, tested at `host_test.go:191-194`: guest fetch = 403, host fetch = 200). **There is no path for relaying an arbitrary member's opaque MLS application message** — UX-04 designs exactly that (§4.3).
- **OpenMLS 0.9.0 comes from crates.io, lockfile-pinned** (`mls-wasm/Cargo.toml`: `openmls = { version = "0.9", features = ["js"] }`; there is no vendor directory — citations below are against the crates.io 0.9.0 source and reproduce anywhere via the lockfile). Verified against that source: `MlsGroup::create_message` exists (`openmls-0.9.0/src/group/mls_group/application.rs:48`) and is compiled unconditionally; `MlsGroup::create_targeted_message` / `process_targeted_message` exist (`openmls-0.9.0/src/group/mls_group/targeted_messages.rs:22,66`) but are **behind the `targeted-messages-draft` Cargo feature, which is off today** — the module is `#[cfg(feature = "targeted-messages-draft")]` (`openmls-0.9.0/src/lib.rs:188-190`, `group/mls_group/mod.rs:83-84`), the feature forwards to `openmls_traits` and `openmls_rust_crypto` (`openmls-0.9.0/Cargo.toml:86-89`), and `mls-wasm` enables only `["js"]`. `Member` exposes `encryption_key` (the member's leaf HPKE public key) and `signature_key` (`openmls-0.9.0/src/group/mls_group/mod.rs:100-111`), reachable via `group.members()` (`membership.rs:353`). §5 uses these facts.

## 2. UX-03 reuse assessment

Prior art read in full at `360c754`. The three files are new to UX-03 and previously unassessed; `types.ts` is quoted here only for the *additions* `360c754` made to it — its UX-01 classification (reuse with adaptation) is settled (UX-01/02 §2) and not re-litigated.

| File (at `360c754`) | Lines | Classification | Why |
|---|---|---|---|
| `src/layout/speakerSmoothing.ts` | 181 | **Reuse with adaptation** | Pure engine, zero imports — no LiveKit coupling anywhere in the file. The hysteresis machinery ports as-is: rolling-window energy averaging (`updateEnergy`, :59-107; sample prune :79-81), 600 ms qualification threshold (:92-103), 1500 ms hysteresis hold (`resolveActiveSpeaker`, :123-162; retention check :127-133), confidence scoring `C = 0.5·energy + 0.3·duration + 0.2·recency` (`getConfidence`, :109-120), and lifecycle (`removeSpeaker` :164, `reset` :171). Adaptations: (1) the input is raw energy 0..1 (:59) while the settled UX-01 seam supplies a `speaking: boolean` flag (UX-01/02 §1.3) — see §3.2; the POC itself fed a fixed 0.85 surrogate (`layoutAdapter.ts:133,183,196`), so a boolean-driven mode is a small, precedented change; (2) `Date.now()` defaults (:59, :109, :123) become an injected clock for testability; (3) the 150 ms evaluation ticker lives in the POC's LiveKit-coupled adapter (`layoutAdapter.ts:190-196`) — in Latch it moves into `MeetingLayoutBridge`, which is UX-01-owned shape, stated here as an addition. |
| `src/layout/gridOptimizer.ts` | 131 | **Reuse with adaptation** | Pure geometry math; imports only `GridGeometry` from `./types` (:9). The exhaustive column search maximizing 16:9 tile area (`calculateOptimalGrid`, :25-99) and the orphan rule (:86-88: a single tile alone on the last row is counted only when `bestCols > 2`) port unchanged. Adaptation: `MAX_PAGE_TILES = 9` (:11, "Last-N ceiling invariant") is a POC invariant that **conflicts with the 50P model** — `pageSize` is client-declared, clamped `[1,25]`, default 7 (`page_fifty.go` @ `318d0f4`; framework doc @ `318d0f4`). `maxPerPage` becomes an externally supplied parameter everywhere (it already is a parameter, :29; the constant's role as default is what dies). `paginateParticipants` (:104-131) is exactly the client-side slice UX-01 named as the seam 50P replaces (UX-01/02 §3.4): it is retained as the v1 internal pager *behind* the external-window interface, and is deleted when 50P paging lands. |
| `src/layout/layoutEngine.ts` | 117 | **Reuse with adaptation** | Pure scoring arbiter; imports only `LayoutMode`/`LayoutScores` from `./types` (:11). The deterministic scoring `S = w_share·P_share + w_spot·P_spot + w_spk·C_spk` with fallback hierarchy Presentation → Spotlight → Speaker → Gallery (`evaluate`, :48-97) and the user-locked-mode override (:50-61) port. Adaptations: (1) `resolveStageParticipant` (:100-113) orders **pin > spotlight > speaker**, which conflicts with the settled UX-01 SpeakerView precedence **spotlight > pinned > activeSpeaker > first remote** (UX-01/02 §2, SpeakerView row) — the engine is adapted to the UX-01 order, not vice versa (§3.5, ruling); (2) the module-level singleton `layoutEngine` (:117) is dropped in favor of a store-owned instance, matching how `layoutStore.ts` will own smoothing state; (3) `LayoutEngineInput.speakerConfidence` (:19) is fed by the smoothing engine (§3.2). |

Supporting facts:

- `types.ts` @ `360c754` adds three interfaces beyond the UX-01-assessed version: `PresentationMode` (:7 — see §3.4), `GridGeometry` (:26-34), `SpeakerScoringCandidate` (:36-42), `LayoutScores` (:44-50). All are transport-free and port unchanged as **additions** to the UX-01 `types.ts`.
- Consumers @ `360c754`: `GalleryView.tsx:5,58,86` uses `calculateOptimalGrid`/`paginateParticipants`; `SpeakerView.tsx:5,20-26` uses `layoutEngine.resolveStageParticipant`; `layoutStore.ts:3,82,101,121,146,165` calls `layoutEngine.evaluate` on every relevant state change; `layoutAdapter.ts:13,20,124-222` owns smoothing integration. This tells us where the UX-03 logic *attaches* in the already-classified component set: the store gains `evaluate` calls and a `speakerConfidence` field; the bridge gains the smoothing engine and ticker; the views gain nothing structural except §3.4's presentation-mode rendering.
- Tests @ `360c754`: `tests/m3a-speaker-smoothing.test.ts`, `tests/m3a-grid-optimizer.test.ts`, `tests/m3a-layout-engine.test.ts` are pure-logic suites over the three engines — they port with the engines (with the §3.2/§3.3 adaptations reflected), same pattern as the UX-01 store tests.

## 3. UX-03 architecture

### 3.1 Component boundaries

Additions to the UX-01 directory (the UX-01 shape is extended, not replaced):

```
client/src/meeting/layout/
  types.ts                  # UX-01 shape + PresentationMode, GridGeometry, LayoutScores (from 360c754 types.ts:7,26-34,44-50)
  layoutStore.ts            # UX-01 shape + speakerConfidence field, presentationMode field, evaluate() wiring (§3.3, §3.4)
  speakerSmoothing.ts       # from 360c754, adapted (§3.2)
  gridOptimizer.ts          # from 360c754, adapted (§3.3)
  layoutEngine.ts           # from 360c754, adapted (stage precedence ruling, §3.5)
  MeetingLayoutBridge.ts    # UX-01 shape + smoothing engine instance + evaluation ticker (§3.2)
  GalleryView.tsx           # UX-01 shape + grid geometry from gridOptimizer (§3.3)
  SpeakerView.tsx           # UX-01 shape (featured chain now backed by layoutEngine.resolveStageParticipant)
  ContentView.tsx           # UX-01 shape + presentation-mode rendering variants (§3.4)
  LayoutControls.tsx        # UX-01 shape + presentation-mode switch entry (§3.4)
  VideoTile.tsx             # UX-01 shape, unchanged
```

No new meet-signal message types for UX-03. The only external interface is the named seam into 50P (§3.6).

### 3.2 Speaker smoothing algorithm

**Purpose.** Feed `activeSpeakerId` without stage flapping on coughs or brief interjections. The algorithm itself is the prior art's, ported: rolling 300 ms energy window; a new speaker must sustain ≥ 600 ms of continuous audible speech to qualify; the current stage holder keeps the stage through ≥ 1500 ms of silence against a qualified challenger, and releases it after 3000 ms (`hysteresisHoldMs × 2`) when no challenger qualifies (`speakerSmoothing.ts:21-28, 59-107, 123-162`; retention at :127-133, release at :156 @ `360c754`); ties break by deterministic confidence.

**Input adaptation (the one real design decision).** The engine consumes energy 0..1 (`updateEnergy(id, energy, now)`, :59). The settled UX-01 seam has the media engine own detection and hand the layout side a `speaking` flag (UX-01/02 §1.3). Two mappings:

- **Boolean mode (proposed v1):** the bridge maps the `speaking` flag to energy samples — 0.85 while speaking, 0.00 while silent — the same surrogate the POC itself used for two of its three feed paths (`layoutAdapter.ts:183,196` @ `360c754`). **Sampling cadence rule (required for correctness):** on every evaluation tick the bridge samples *every known participant* — 0.85 if currently speaking, 0.00 if not — never only on transitions. Two failure modes force this: (i) `isQualified` is recomputed only inside `updateEnergy` (`speakerSmoothing.ts:85-98`), so a participant who talks without pausing but is sampled only at transition-in would never pass the 600 ms bar; (ii) the POC's own ticker has exactly this hole — it feeds 0.85 to current speakers but never feeds 0 to silent ones (`layoutAdapter.ts:196-203`), leaving a stale `isQualified = true` until another path happens to send a 0. The ported m3a smoothing tests must gain a stale-qualification case covering (ii). Thresholds then work on the square-wave average: a speaker who held `speaking` for the full 300 ms window averages 0.85 ≥ 0.15 and qualifies normally; flicker below the window averages down and fails qualification. No media-engine change required.
- **Energy mode (available, not required):** if the media engine later supplies real post-decryption levels (e.g. WebRTC `audioLevel` stats), the same engine accepts them unmodified — the adaptation is a union input type, not a rewrite. Who produces energy, if anyone, is `[OPEN QUESTION]` #3; v1 does not block on it.

**Placement.** The engine instance and its 150 ms evaluation ticker (prior art `layoutAdapter.ts:190-196`) live in `MeetingLayoutBridge`, which is the UX-01-owned translation layer — the ticker is timer ownership the bridge's `detach()` must release, matching the adapter cleanup contract (`2026-09-20-latch-frontend-framework-design.md:168-170`). On each tick the bridge writes `activeSpeakerId` + `speakerConfidence` to the layout store only when the value changed materially (prior art's 0.05 confidence delta, `layoutAdapter.ts:203-210`).

### 3.3 Dynamic grid algorithm

**Purpose.** Decide tile geometry within a page window: optimal columns/rows and tile dimensions for the visible set, maximizing 16:9 tile area in the actual container, and detecting a lone last-row tile (`gridOptimizer.ts:25-99` @ `360c754`). The algorithm *reports* the orphan (:86-88); it does not eliminate it — centering is CSS's job (see the design below).

**Design.** `calculateOptimalGrid` is pure and stays pure. The changes are all at the call site:

- `participantCount` becomes the **window's** tile count (the visible page), never the room count. The grid is page-local by construction.
- `maxPerPage` is supplied by the window provider (v1: the internal pager, `paginateParticipants`; 50P: the declared `pageSize`). `MAX_PAGE_TILES = 9` (:11) survives only as the v1 default pager size — an arbitrarily chosen constant already at odds with 50P's default of 7, which is why it must not remain an invariant.
- `GalleryView` consumes `{ tileWidth, tileHeight, rows, cols }` to size its external window's tiles; the orphan count drives last-row centering in CSS, not logic.

**Reflow triggers:** container resize, page change, tile add/remove within the window. All are already store/window events; no new subscriptions.

### 3.4 Presentation modes — determination and design

The directive asks whether "presentation modes" means new layout modes alongside gallery/speaker/pip. **Determination: it does not.** `types.ts:7` @ `360c754` defines `PresentationMode = 'side-by-side' | 'over-below' | 'pip' | 'content-only'` — a set of **compositional variants of the content (screen-share) layout**, orthogonal to `LayoutMode = 'gallery' | 'speaker' | 'content'` (:1). `layoutEngine.ts` corroborates: its fallback hierarchy tops out at "Presentation" as a single mode (:78-85) and never scores presentation sub-variants. Conclusion: presentation modes are how `ContentView` arranges the shared screen relative to participant tiles, not new entries in the mode switcher's primary list.

Design, as additions to settled components:

- `layoutStore` gains `presentationMode: PresentationMode` (default `'side-by-side'`), client-local, settable only while `mode === 'content'`.
- `LayoutControls.tsx` gains a secondary control visible in content mode only — a `LayoutControls`-level addition, per the directive's own framing.
- `ContentView.tsx` gains the four render variants: side-by-side (screen stage + side filmstrip), over-below (stage over a bottom filmstrip), pip (delegate to the settled `PipPresenter` semantics), content-only (stage alone).
- `[ASSUMPTION]` carried over from UX-01/02 §9: screen share does not yet exist in the current stack; content mode and therefore presentation modes wait on a screen-share seam from the media engine. The design is complete; the trigger is someone else's lane.

### 3.5 Stage-precedence ruling (conflict resolved, stated plainly)

The prior art's `resolveStageParticipant` orders **pin > spotlight > speaker** (`layoutEngine.ts:100-113` @ `360c754`). The settled UX-01 SpeakerView orders **spotlight > pinned > activeSpeaker > first remote** (UX-01/02 §2). These conflict. Ruling proposed: **the UX-01 order wins** — spotlight is host-signaled room state and must outrank a local viewing preference; the engine is adapted (two-line reorder) rather than the settled component. If the owner prefers the POC order, that is a one-line ruling reversing this paragraph; flagged as `[OPEN QUESTION]` #4 only because it touches a settled UX-01 semantic.

### 3.6 Interaction with 50P paging (required per algorithm)

50P context: client declares `pageSize` at join (clamped `[1,25]`, default 7); the server sizes that member's video receive slots as `clamp(pageSize)+1` — a page of tiles plus the never-paged stage (`design/50p-framework` @ `318d0f4`; `page_fifty.go` stub). P-2 is NOT STARTED; this section names seams only.

**Speaker smoothing.**
- Global (survives a page change): the entire per-speaker smoothing state — sample window, `speechStartTime`, `lastAudibleTime`, qualification flag, and the current `activeSpeakerId` with its promotion/hold timestamps (`SpeakerState`, `speakerSmoothing.ts:33-40`). A participant paged out of the visible window keeps their smoothing history; otherwise a page change would reset qualification and the stage would flap on every page turn. The engine must keep accepting samples for non-visible participants — under 50P audio is **not** paginated (`AudioSlots() = Admit`, framework doc @ `318d0f4`), so the speaking signal remains available for off-page participants.
- Page-local: nothing.
- Seam: the smoothed `activeSpeakerId` is a member of the UX-01 `alwaysInclude` set (UX-01/02 §3.4) so the window provider never pages out the featured speaker. Named, not designed.

**Dynamic grid.**
- Page-local: everything — geometry is recomputed per visible window from `{tiles, page, pageSize}` and the container size; no grid state survives a page change because none exists between evaluations.
- Global: nothing.
- Seam: `paginateParticipants` (:104-131) is the v1 window provider; the 50P `page`/`pageSize` integration replaces it behind the `{tiles, page, pageSize, pageCount}` + `onPageChange` interface UX-01 already named. This document does not design that protocol.

**Presentation modes.**
- Page-local: the filmstrip window within each variant.
- Global: `presentationMode` itself and `screenShareOwnerId` — a page change must not exit content mode or reshuffle the variant.

### 3.7 Rejected alternatives (UX-03)

- **Treat presentation modes as new `LayoutMode`s.** Rejected: the prior art types them orthogonally (`types.ts:1` vs :7), and folding them into the primary switcher would double the mode state machine and conflict with the settled `LayoutControls` shape.
- **Server-side active-speaker detection.** Rejected as physically unavailable under E2EE (UX-01/02 §1.3); detection is client-side post-decryption.
- **Recompute smoothing per page.** Rejected: resets qualification/hysteresis on every page change — the exact stage flapping the engine exists to prevent (§3.6).
- **Keep `MAX_PAGE_TILES = 9` as an invariant.** Rejected: contradicts the 50P slot model (`pageSize` clamp `[1,25]`, default 7); demoted to a v1 default.

## 4. UX-04 group chat — architecture

Greenfield; no chat code exists anywhere in the tree (tracker row UX-04, `2026-09-20-rc1.md:63`).

### 4.1 Overview

Group chat rides the room's existing MLS group as application messages. Receive side already exists (`lib.rs:168-173`). Three additions: one `mls-wasm` export (§4.2), one WS message type (§4.3), and a React presentation surface behind the adapter seam (§6).

### 4.2 New `mls-wasm` export surface (design-level; not implemented here)

```rust
/// Create an MLS application message for broadcast to the room group.
/// Returns TLS-serialized MlsMessageOut bytes for relay as `chat`.
pub fn create_app_message(&mut self, group_id: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, JsError>
```

A thin wrapper over `MlsGroup::create_message` (crates.io `openmls-0.9.0/src/group/mls_group/application.rs:48`, compiled unconditionally). Failure modes the caller must surface: `UseAfterEviction` (sender no longer in group — show "you left the room"), `PendingProposal` (process pending proposals first — the client already has this discipline from the commit path). The plaintext the caller passes is the serialized chat envelope (§4.3); MLS provides confidentiality, sender authentication, and epoch binding.

DM exports are specified in §5.4.

### 4.3 Protocol addition: `chat` (C→S, S→C relay)

One new type on the existing `Message` envelope (`protocol.go` @ `3551410`):

```go
TypeChat = "chat" // {data} — MLS application message, opaque ciphertext
```

| Question | Answer |
|---|---|
| Who can send | **Every admitted, ready member.** Deliberately *not* `hostAuthority`-gated, unlike commits/Welcomes (`ws.go:180,197` @ `3551410`) — gating chat on the host would make the host a chat bottleneck and single point of censorship, and application messages carry no group-administration weight. This is the one place this document deviates from the gating pattern of its neighbors; the deviation is stated, per directive. |
| What the server validates | Sender is an admitted, ready member of the room; `data` is non-empty base64 (the existing decode check, `ws.go:184-187`). **Nothing else.** Payload is opaque ciphertext, relayed verbatim — the `admitAuth` precedent (relay verbatim, validate client-side; UX-01/02 §6.2, `protocol.go:24-30` @ `3551410`). |
| Fan-out | Broadcast to admitted members, including the sender's seq for ordering display (same `MLSSeq` discipline as commits, `ws.go:188-189`). **Never to waiting guests** (§4.6). |
| Storage | None. In-memory relay only, dies with the room. |

Chat envelope inside the ciphertext (client-side schema, invisible to the server):

```json
{ "v": 1, "kind": "group", "id": "<uuid>", "ts": 1737523200000,
  "body": "…", "name": "display name" }
```

`name` is inside the ciphertext precisely because the server must not see it. `kind:"dm"` appears in §5.

**Late joiners / history.** A member who joins after a message was sent cannot decrypt it — they were not a group member at that epoch and hold no key for it; standard MLS, and it matches the room's ephemeral, in-memory privacy invariant. **UX-04 v1 has no chat history for late joiners; chat is live-only.** Flagged `[OPEN QUESTION]` #2 in case the owner wants to rule rather than accept the default; any "yes" would require a re-encryption fan-out design and would sit uneasily with the ephemeral model.

**Epoch race (stated, not over-engineered).** Application messages are epoch-scoped. A message sent at epoch N that arrives at a member after that member processed the epoch N+1 commit may fail decryption (MLS secret-tree retention is finite). Consequence at chat volumes: rare, self-healing on the next message. The client's behavior is drop-with-quiet-log; no retry protocol in v1.

### 4.4 Admission boundary (explicit)

A knocking/waiting guest (pre-admission, S1b) is **not** a group member and cannot send or receive group-chat application messages. The server enforces this structurally: `chat` relays only to admitted members, exactly as `host-directive` never reaches the waiting set (UX-01/02 §6.2). A guest who has been Welcomed but not yet readied is admitted for MLS purposes the moment the Welcome lands (`ws.go:214-224` @ `3551410`) and joins chat when their client readies.

### 4.5 Policy interaction

`RoomPolicy.canChat` (settled UX-02 schema, UX-01/02 §5.6/§6.1) is the seam this document reads: when `canChat=false`, unmodified non-host clients disable the composer. Classification **(b) client-enforced**, like every `host-directive` control except admission/eject/lock (UX-01/02 §5.9); a modified client can still send, and the backstop is MLS eject. No new mechanism.

## 5. UX-04 direct messages — the hard part, not papered over

### 5.1 The problem

Every member of the room's MLS group holds that group's epoch secrets. A "direct message" encrypted under the room group key is readable by every group member — not direct. The design must give two specific members a key the rest of the group does not have.

### 5.2 Options evaluated

**(a) A separate two-party MLS group per pair.** Created on first DM from each party's key package; own membership and epochs; survives room-group rejoins because it is a distinct group.
- *Blocking conflict:* creating the pair group requires fetching the peer's key package and relaying a Welcome — **both are `hostAuthority`-gated post-S1b** (`hub.go:167`, `keypackages.go`, test `host_test.go:191-194`; `ws.go:197`). Non-host members could not set up DMs without either routing setup through the host (the host learns who DMs whom, and becomes a DM availability bottleneck) or changing the closed S1b surface — which this document is forbidden to propose. Per the guardrail, the conflict is documented, not resolved: if the owner wants (a), the KP-fetch/Welcome gating question goes to the S1b lane as `[OPEN QUESTION]` #1 context.
- *Cost even if unblocked:* O(n²) groups worst case (a full mesh of DM groups in a 25-tile call is 300 MLS groups per client), each with its own epoch state; teardown semantics (when does a pair group die?) are genuinely hard — MLS has no group dissolution, only mutual removal.
- *Strength:* full MLS forward secrecy and post-compromise security per pair.

**(b) Pairwise key derived directly from key packages (X3DH-style).** HPKE primitives exist in the dependency graph (`hpke_seal`/`hpke_open`, `openmls_traits-0.6.0/src/crypto.rs:119-138`, implemented by `openmls_rust_crypto 0.6`) but are **not** exposed through `mls-wasm`'s exports today; a new export plus a hand-rolled authenticated key exchange would be needed. Same KP-fetch conflict as (a) (`host_test.go:191-194`). Hand-rolling an authenticated exchange on raw primitives, when the pinned library already ships a reviewed construction for exactly this (see (c)), is engineering risk with no payoff. Not recommended.

**(c) OpenMLS targeted messages (in the lockfile-pinned openmls 0.9.0, behind the `targeted-messages-draft` Cargo feature).** `MlsGroup::create_targeted_message(provider, signer, recipient_leaf_index, application_data)` (`targeted_messages.rs:22-63`) encrypts the payload **to the recipient's leaf encryption key** — a key the rest of the group does not hold — and authenticates the sender by signature. The keys come from the room group's own public state: `Member.encryption_key` per member (`mls_group/mod.rs:100-111`), reachable via the existing `members()` export (`lib.rs:270-280` — which today returns only index+identity and would be extended to carry the leaf index it already has). Receive side: `process_targeted_message` (`targeted_messages.rs:66`).

**The feature flag, stated precisely.** The targeted-messages module is compiled only under `#[cfg(feature = "targeted-messages-draft")]` (`openmls-0.9.0/src/lib.rs:188-190`, `group/mls_group/mod.rs:83-84`), and `mls-wasm` today enables only `["js"]` (`mls-wasm/Cargo.toml:12`). Enabling it is a dependency change. Verified this session (cargo 1.98.1): enabling `openmls/targeted-messages-draft` alone **fails to compile on any target** — openmls's forwarding uses the weak form `openmls_rust_crypto?/targeted-messages-draft` (`openmls-0.9.0/Cargo.toml:86-89`), which does not fire for `mls-wasm`'s direct `openmls_rust_crypto 0.6` dependency, so the trait gains `hpke_open_psk` / `hpke_seal_psk_resolved_aad` (`openmls_traits-0.6.0/src/crypto.rs:175,193`, feature-gated) without the provider's feature-gated impls (`openmls_rust_crypto-0.6.0/src/provider.rs:601-602, 624-627`) — E0046. Enabling the flag on **both** dependencies — `openmls/targeted-messages-draft` **and** `openmls_rust_crypto/targeted-messages-draft` — **passes `cargo check --target wasm32-unknown-unknown`** (run this session, 2026-09-23; existing lockfile pins unchanged). Enabling the flags also adds three new entries to `mls-wasm/Cargo.lock`, so `cargo check --locked` fails until the lockfile update is committed. The precondition for option (c) is therefore small and verified: two feature flags in `mls-wasm/Cargo.toml` plus that lockfile update, re-checked at any dependency bump.

- *No key-package fetch. No Welcome. No sub-groups. No S1b-surface change.* The pair key is the recipient's leaf HPKE key, which the room group already distributes to every member through the ratchet tree.
- *Honest tradeoffs, stated:* (i) targeted messages are a draft construction, not RFC 9420 core, and off by default behind the feature flag above — we would be depending on an OpenMLS draft feature the pinned version ships but does not compile in without the flag; (ii) forward secrecy is weaker than (a): an attacker who later compromises a member's current leaf private key can open DMs sealed to that key and still held on the wire — mitigated only by leaf rotation on commits, not per-message ratcheting; (iii) the targeted-message header names the recipient leaf index, so a server that parses headers could infer pairing — neutralized by the relay choice in §5.3; (iv) DMs are epoch-bound and fail across commits — see §5.6.

### 5.3 Recommendation and relay design

**Recommendation: (c), targeted messages, with broadcast relay.** It is the only option that needs nothing from the closed S1b surface and no O(n²) group state, and its one dependency change — the two feature flags above — is verified to build for wasm32 at the current lockfile pins. Option (a) is the stronger cryptographic construction and the right answer if the owner is willing to open the S1b KP-fetch/Welcome question; that ruling is `[OPEN QUESTION]` #1 with this recommendation attached.

**Relay:** DM ciphertexts ride the same `chat` message type as group chat, **broadcast to all admitted members** — not targeted relay. Rationale: the targeted-message header exposes the recipient leaf index, and a `To`-addressed relay would hand the server the social graph directly; broadcast costs a few small ciphertexts per room at chat volumes and every non-recipient discards undecryptable payloads after one failed open attempt. The chat envelope's `kind:"dm"` and recipient identity sit *inside* the ciphertext. (If traffic ever argues for targeted relay, that is a metadata-vs-bandwidth ruling for the owner, not a v1 blocker.)

### 5.4 Additional `mls-wasm` exports for DM (design-level)

```rust
/// Seal a direct message to one room-group member by leaf index.
pub fn create_targeted_message(&mut self, group_id: &[u8], recipient_leaf_index: u32, plaintext: &[u8]) -> Result<Vec<u8>, JsError>

/// Open a received targeted message; error means "not for me" or undecryptable.
pub fn process_targeted_message(&mut self, group_id: &[u8], message: &[u8]) -> Result<JsValue, JsError> // { sender_index, data }
```

Plus extending the existing `members()` return (`lib.rs:270-280`) to include each member's leaf index (it already computes it, :274). The client's DM-thread key is the pair of room-scoped member identities, not the leaf index (leaf indices change across epochs).

### 5.5 Lifecycle

Nothing to tear down — the decisive advantage over (a). A DM "channel" is a client-side thread view keyed by peer identity; the underlying key material is the peer's current leaf key, maintained by the room group's normal epoch machinery. A participant leaving and rejoining the room gets a new leaf; DMs sealed after their rejoin target the new leaf, and the thread view continues by identity. Messages sealed to a stale leaf fail to open and are dropped (same quiet-drop posture as §4.3's epoch race) — and the next subsection covers the sharper version of this problem.

### 5.6 DMs across epoch changes (rule, not a hand-wave)

A targeted message is bound to the epoch it was sealed at: both `create_targeted_message` and `process_targeted_message` build their context from the *current* epoch and the *current* exporter secret (`targeted_messages.rs:40-45` at send, :93-98 at receive; the PSK is derived from the exporter and keyed by group+epoch, `openmls-0.9.0/src/targeted_messages/mod.rs:325-331`). Unlike group application messages — which survive within MLS secret-tree retention — **a DM that crosses a commit cannot be opened at all**. Latch commits on every admission and every removal, so in real calls this will happen: a DM sealed while an admit commit is in flight arrives at a recipient who has already advanced an epoch and fails to decrypt.

Rules for v1:

- **Seal at send, against the current epoch, after processing.** The composer seals only at the moment of send, and the session processes all pending inbound MLS messages *before* sealing (the same `PendingProposal` discipline the commit path already requires, §4.2). This shrinks the window to commit-in-flight races, which are unavoidable.
- **Crossed DMs are dropped.** A recipient that cannot open a targeted message drops it quietly — indistinguishable from the not-for-me discard of §5.3, and deliberately so: surfacing "a DM failed to decrypt" to non-recipients would leak that a DM exists.
- **No automatic resend in v1.** The sender has no reliable signal that a specific DM crossed a commit (no receipts — §7), and blind resend-on-epoch-change would duplicate every DM whose send merely coincided with a commit. The composer shows the sender a quiet "sent before the latest room change" marker when an epoch boundary lands within a short window (order of seconds) after their send, so a human can choose to re-send. If the owner wants guaranteed delivery, that is a follow-on design (sender-tracked resend keyed on observed epoch transitions), flagged here and not designed.
- **Group chat is not affected the same way** — its §4.3 epoch race is bounded by secret-tree retention; targeted messages have no equivalent retention because the PSK is epoch-keyed. Stated so reviewers don't read §4.3's "rare, self-healing" as covering DMs.

## 6. UX-04 component boundaries

New directory, extending the UX-01 meeting structure:

```
client/src/meeting/chat/
  types.ts            # ChatEnvelope (group|dm), ChatMessage view type, thread ids
  chatStore.ts        # zustand, in-memory only: threads, messages, unread counts
  chatBridge.ts       # adapter-seam client: send/receive via the legacy session's MLS+WS surface
  ChatPanel.tsx       # docked panel; group thread + DM thread switcher
  MessageList.tsx     # thread rendering
  ChatComposer.tsx    # input; disabled when canChat=false (§4.5)
```

**Boundary ruling.** The chat UI is presentation and belongs in React. The MLS operations behind it — `create_app_message`, `process_message` for `kind:"app"`, the §5.4 targeted-message pair — are session behavior and belong behind the same adapter seam UX-01/UX-02 used, with `chatBridge.ts` as the narrow interface, exactly the `MeetingLayoutBridge` pattern (UX-01/02 §3.3). Moving MLS or signaling into React components is a **rejected alternative** (§7), per the standing shell ruling (`2026-09-20-latch-frontend-shell-design.md:19-20`). The producing side (surfacing inbound `chat` messages and the send path through `adapter.ts`/`app.js`) touches design-asset-owned files; same ownership question as UX-01's bridge, folded into `[OPEN QUESTION]` #5 rather than re-litigated.

**State ownership.**

| State | Owner | Scope | Source of truth |
|---|---|---|---|
| Threads, messages, unread counts | `chatStore` | client-local, memory-only | inbound MLS app/targeted messages + own sends |
| `canChat` policy | host control store (UX-02) | signaled | host, via `policy-update` |
| DM thread identity mapping (identity ↔ leaf index) | derived | client-local | MLS `members()` per epoch |
| Message ordering | display-only | client-local | envelope `ts` + server `seq` tiebreak; no global order is claimed |

Privacy posture: messages live in JavaScript memory only and die on route exit/call end, matching the sensitive-state model (`2026-09-20-latch-frontend-framework-design.md:100-113`) — chat is explicitly on that document's never-persist list (:106).

## 7. Rejected alternatives and non-goals (UX-04)

**Rejected:**
- **MLS operations in React.** Rejected by the standing shell ruling; chat MLS stays behind the adapter seam (§6).
- **DMs under the room group key.** Rejected: readable by every member — not direct (§5.1).
- **Targeted (addressed) DM relay.** Rejected for v1: hands the server the pairing metadata; broadcast costs little at chat volumes (§5.3).
- **Server-side anything on content.** Rejected by the E2EE invariant; the server validates membership and relays verbatim, full stop.

**Non-goals within UX-04 (stated per directive §3.3):**
- Not chat persistence or search beyond in-memory relay (violates the ephemeral model; also physically impossible server-side).
- Not moderation or reporting tooling.
- Not read receipts or typing indicators. Neither is trivially free: each would need its own relay message type and its own metadata exposure decision (a typing indicator is itself room traffic that reveals who is composing, and to whom for DMs). If ever wanted, they are a separate design riding the §4.3 relay pattern.

## 8. Open questions for the owner

1. **DM keying mechanism (required ruling):** (c) OpenMLS targeted messages — recommended, zero S1b-surface impact, weaker FS (leaf-rotation-bound), draft construction behind the `targeted-messages-draft` feature flag (precondition verified: builds for wasm32 at current pins with the flag enabled on both `openmls` and `openmls_rust_crypto`, §5.2), DMs dropped across epoch changes (rule in §5.6) — vs (a) pairwise MLS sub-groups — full FS/PCS, but requires routing key-package fetches and Welcomes past the `hostAuthority` gate, which is an S1b-lane decision this document deliberately does not propose. §5.2–5.3. Suggested default if planning must proceed: (c).
2. **Late-joiner chat history:** proposed none — live-only chat matching the ephemeral invariant (§4.3). Confirm, or rule that a re-encryption fan-out design is wanted (would be a follow-on document).
3. **Smoothing input:** boolean `speaking` flag mapped to 0.85/0.0 energy (v1, no media-engine change) vs real post-decryption audio levels (better confidence quality, needs the media engine to produce levels). §3.2. Suggested default: boolean.
4. **Stage precedence:** this document adapts the prior art's pin > spotlight to the settled UX-01 spotlight > pinned (§3.5). Flagged only because it touches a settled semantic; confirm.
5. **Bridge producing side crosses design-asset ownership:** the `chatBridge` send/receive surface on `adapter.ts`/`app.js`, same ownership shape as UX-01's `MeetingLayoutBridge` (UX-01/02 `[OPEN QUESTION]` #6). This document specifies interfaces only and proposes no changes to those files.

## 9. Assumptions

- `[ASSUMPTION]` S1b `feat/s1b-slice-d` @ `3551410` merges before implementation; the doc targets the merged state (§1.1).
- `[ASSUMPTION]` 50P shapes cited from `design/50p-framework` @ `318d0f4` are design-stage and may change; only seams are named (§3.6).
- `[ASSUMPTION]` Active-speaker detection is feasible client-side post-decryption and is owned by the media engine; UX-03 consumes a `speaking` flag (§3.2, echoing UX-01/02 §1.3).
- `[ASSUMPTION]` Screen share does not exist in the current stack; presentation modes (§3.4) are designed against the future screen-share seam (echoing UX-01/02 §9).
- `[ASSUMPTION]` OpenMLS draft targeted messages remain in the pinned `openmls 0.9.0` dependency behind `targeted-messages-draft`; the wasm32 build check of §5.2 is re-run at any dependency bump, and an upgrade that drops the feature would force the `[OPEN QUESTION]` #1 ruling to (a) or (b).
- `[ASSUMPTION]` zustand availability follows the UX-01/02 `[OPEN QUESTION]` #5 ruling; the chat store assumes the same dependency and does not re-ask it (§1.2).

## 10. Verification posture for the eventual implementation

Not a test plan — naming the bar so review can check the architecture supports it: the three m3a engine test suites port with their engines (§2), with new cases for boolean-mode smoothing (including the stale-qualification case of §3.2) and window-supplied `maxPerPage`; the §5.2 wasm32 build check with both `targeted-messages-draft` flags becomes a CI precondition for the DM path; the `chat` relay gets the same mutation treatment as `handleOutcome` (a non-admitted sender and a waiting-guest recipient must both fail; payload must relay byte-identical); MLS side, round-trip tests at the WASM boundary for `create_app_message`→`process_message` and `create_targeted_message`→`process_targeted_message` including the not-for-me drop and the epoch-crossing drop (§5.6); browser smoke gains a group-chat and DM phase over the real stack, including a late joiner observing no history and a waiting guest observing nothing. Gates are measured at one SHA per the repo working agreement.
