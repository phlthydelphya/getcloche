# UX-01 adaptive layouts and UX-02 host controls: architecture design

> **Product scope:** engineering record. Where this document states product, design or scope direction, the product picture wins (`docs/product/cloche-product-picture.md`).

**Status:** APPROVED by the owner, 2026-09-24 14:10 EDT, whole document (UX-01 and UX-02). Rulings on §8: Q5, zustand approved; Q6, lane A builds the bridge's producing side in its `app.js` media area and `adapter.ts`; Q7, spotlight is host-signaled through `host-directive`. The owner has not ruled Q1–Q4 and Q8 separately, so they take this document's proposals. For Q1 that is Option A. Proposed 2026-09-23. Nothing here has been implemented yet.
**Scope:** architecture and design rulings for tracker rows UX-01 (adaptive layouts) and UX-02 (host controls) in `docs/superpowers/plans/2026-09-20-rc1.md:60-61`, per the directive `docs/superpowers/plans/2026-09-23-ux-01-02-architecture-directive.md`.
**House style:** follows `docs/superpowers/specs/2026-09-20-latch-frontend-shell-design.md` and `docs/superpowers/specs/2026-09-20-latch-frontend-framework-design.md` (explicit `[ASSUMPTION]` tags, component boundaries, state ownership, rejected alternatives).

---

## 0. Non-goals

This document covers architecture only. It is not an implementation plan, not UX-03 (speaker smoothing, dynamic grid, presentation modes), and not the 50P paging protocol. Where a UX-01 seam exists that UX-03 or 50P paging will need, the seam is named and the other side is deliberately left undesigned. No changes to S1b admission, host authority, `admitAuth`, `knockId`, `latch_host`, or the waiting-room protocol as closed are proposed anywhere in this document; apparent conflicts are surfaced as `[OPEN QUESTION]` instead (directive guardrail).

## 1. Current state (verified this session)

### 1.1 Branches and SHAs the design targets

| Lane | Where it lives | SHA / ref | Relevance |
|---|---|---|---|
| Current shell | `main` | `64509a2` | `client/src/` has route-level layouts only (`OfflineLayout.tsx`, `RoomLayout.tsx`, `SiteLayout.tsx`). No meeting-video layouts, no `client/src/host/`. Client dependencies are react, react-dom, react-router-dom only (`package.json` @ `64509a2`) — no state library. |
| S1b admission | `feat/s1b-slice-d` | `5e7c134` | Knock/admit/waiting-room protocol, host seat, `admitAuth`. **Not yet on `main`.** The tracker's Slice D closure README cites `f5717b1`; the branch was re-closed at `5e7c134` (Defect 12, tracker commit `da733c8`). This document cites `5e7c134`. |
| Live-room UI (design-asset) | `feat/live-room-ui` | `4c91fb0` | Owns `app.js` tiles, `LegacyCallRoute.tsx`, `adapter.ts`, `shell.css`, `browser-smoke.cjs`, `check-sw.cjs` (owner ruling 2026-09-21). On this branch the adapter no longer injects markup; app.js binds React-rendered controls by id (`adapter.ts:38-40` @ `4c91fb0`). Tile creation entry point is `addRemoteTile(event)` in `app.js`. |
| 50P framework | `design/50p-framework` | branch | `pageSize` is declared by the client at join, clamped to `[1, MaxPageSize=25]`, default 7; `VideoSlots(pageSize) = clamp(pageSize)+1` (a page of tiles plus the stage) — `docs/design/2026-09-21-50p-framework.md`, `meet-signal/internal/signal/page_fifty.go` (build-tagged `fiftyp` stub). P-2 (real paging) is NOT STARTED. |
| Prior art | tag `v1.0.0-m2-complete` | `d74eb32` (layouts), `1d2cacc` (host controls) | LiveKit-based POC. All `file:line` citations in §2 and §4 are at this tag. |

`[ASSUMPTION]` S1b (`feat/s1b-slice-d` @ `5e7c134`) merges to `main` before UX-01/UX-02 implementation begins. This document is written against the merged state; where main-today and post-S1b differ, the post-S1b state is authoritative.

### 1.2 Authority model the design maps onto

The directive's §1 summary ("first connected member is the room admin; adminship transfers in connection order") describes **main today** (`meet-signal/internal/signal/hub.go` @ `64509a2`: `Admin` set on first join, reassigned from `JoinOrder` on leave). **S1b replaces this.** On `feat/s1b-slice-d` @ `5e7c134`:

- The host seat is crowned by a one-time creator token (`ClaimHost`, hub.go; spec 3.1). It never rotates. A disconnect starts a 45 s grace (`hostGrace`, `waiting.go:36`); only its lapse ends the seat, broadcast as `host-departed` (`waiting.go:220-243`, ruling k).
- `hostAuthority(id)` in hub.go returns `room.Host == "" || room.Host == id`: while a host is present, only the host may send MLS commits, Welcomes, and key-package fetches. `Admin` is kept as a routing hint for the legacy client's committer selection and carries no authority (hub.go comment @ `5e7c134`).
- The server already gates host-only decisions: `handleOutcome` refuses outcome messages from anyone but `room.Host` with "only the host may decide" (`waiting.go:120-122`).

All UX-02 authority in this document derives from the **S1b host seat**, not the legacy admin rotation. This discrepancy with directive §1 is noted, not resolved; it does not change the design (the host seat is strictly the stronger primitive).

### 1.3 The E2EE constraint (load-bearing)

`crypto-worker.js` encrypts media frames end-to-end (AES-GCM-128 keyed from the MLS epoch exporter secret). JVB and meet-signal relay ciphertext and can neither inspect nor alter media content. Consequences:

- No control that acts on media *content* can be enforced server-side. Remote mute is the affected UX-02 item; §7 presents two enforcement points with the required (a)/(b)/(c) classification.
- Active-speaker detection cannot be server-side either. It is feasible client-side *after* decryption (inbound audio levels via WebRTC stats on the receiving client). `[ASSUMPTION]` the media engine (app.js) owns detection; UX-01 consumes a `speaking` flag per tile and does not design detection.

### 1.4 Admission system the design must reuse, not reinvent

S1b (closed through Slice D) provides, on `feat/s1b-slice-d` @ `5e7c134`:

- Wire messages (`protocol.go`): `Knock{knockId, kpHash, proof, nameCt}` (8-13), `Outcome{knockId, decision, tag}` (18-22), `Admit{knockId, admitAuth}` (27-30), all carried on the single `Message` envelope (34-49). Server→client types include `knock`, `outcome`, `knock-withdrawn`, `host-departed` (69-72). Decisions: `not-now`, `denied`, `password` from the host; `expired`, `no-host`, `full` server-said (77-84).
- Server behavior (`waiting.go`): knock relayed to the host verbatim, proof never checked server-side (40-106); host decisions relayed, tag never interpreted (110-157); caps of 8 waiting per room / 2 per caller (7-10); admitted cap 8 (18) pinned until 50P-01 relaxes it; 60 s not-now hide (21); 10 min knock expiry (31); password retry budget 5/min (25-28).
- `admitAuth` travels beside the MLS Welcome on `mls-welcome`, relayed verbatim, never validated server-side; it is an HMAC under `K_admit` that only a room-secret holder can produce (`protocol.go:24-30`).
- Client API (`client/src/admission/`): `createHostAdmission(deps)` exposing `letIn`, `notNow`, `deny` over `HostKnock` views (`host.ts`; exports at `index.ts:63-64`); guest side `createGuestReceive`, `createKnock`, `createOutcomeGate` (`index.ts:38-44`).

**Admission is mandatory post-S1b: direct join is removed** (Slice D closure README, "The guest flow is on and admission is mandatory"). Every non-host entry already passes the knock → host decision → Welcome+`admitAuth` path. This fact drives several UX-02 rulings in §5.

## 2. UX-01 reuse assessment

Prior art read in full at tag `v1.0.0-m2-complete` (commit `d74eb32`). Tree: `poc/meet-webrtc-core/src/layout/`, `poc/meet-webrtc-core/src/components/layout/`. Classification per file:

| File (at `v1.0.0-m2-complete`) | Lines | Classification | Why |
|---|---|---|---|
| `src/layout/types.ts` | 22 | **Reuse with adaptation** | `LayoutMode` (1), `PipPosition` (3), `FilmstripPosition` (5), `LayoutParticipantTile` (7-16) are transport-free and match what a Latch tile needs. Drop `SpotlightDataChannelMessage` (18-22) — Latch has no DataChannel path; spotlight rides the WS protocol (§6). |
| `src/layout/layoutStore.ts` | 103 | **Reuse unchanged** | zustand store (1); state (4-14) and actions (16-25) have no LiveKit coupling. `galleryPage` (11) and `setGalleryPage` (82-85) become the 50P seam (§3.4). Requires adopting zustand — `[OPEN QUESTION]` #5. |
| `src/layout/layoutAdapter.ts` | 164 | **Rewrite required** | LiveKit-coupled by definition: `livekit-client` import (9), `RoomEvent` subscriptions (120-124), screen-share detection via `Track.Source.ScreenShare` (39, 58, 78), spotlight via DataChannel topic (14, 90-118), active speaker via a POC `presenceStore` (11, 142-150). The *pattern* — a translation layer between transport events and the layout store — is retained as the `MeetingLayoutBridge` (§3.3), but no line of this file ports. |
| `src/components/layout/GalleryView.tsx` | 144 | **Reuse with adaptation** | No LiveKit imports. Local paging with `PAGE_SIZE = 9` (12) and client-side slicing (22-25) is exactly the seam 50P replaces with an external page window (§3.4). Depends on `../VideoTile` (4), which exists in the POC tree but was outside the directive's reuse scope and was not assessed `[ASSUMPTION]`; the current tree has no React tile (§3.3). Inline styles must move to design tokens; pagination chrome (89-141) is reusable. |
| `src/components/layout/SpeakerView.tsx` | 147 | **Reuse with adaptation** | No LiveKit imports. Featured-selection precedence spotlight > pinned > activeSpeaker > first remote (25-36) is the correct semantic and ports directly. Same `VideoTile` dependency (4) and token adaptation. |
| `src/components/layout/ContentView.tsx` | 150 | **Reuse with adaptation** | No LiveKit imports. Screen stage renders a raw `<video>` with `srcObject` (69-84) — presentation only, no media orchestration, so it stays on the React side of the shell ruling. Same `VideoTile`/token adaptation. |
| `src/components/layout/PipPresenter.tsx` | 142 | **Reuse with adaptation** | No LiveKit imports. Corner-cycle state machine (19-31) and minimized restore button (39-61) port directly. Emoji glyphs (59, 121, 136) must come from design-system assets. |
| `src/components/layout/LayoutControls.tsx` | 174 | **Reuse with adaptation** | Imports the POC `presenceStore` (2) for host detection and names (17-27); that store does not exist in the current tree. Host status must come from the S1b host seat via the bridge (§3.3); names come from tiles. Mode-switcher and pin/spotlight badges otherwise port. |

Test files `tests/m2-layout-store.test.ts` and `tests/m2-layout-adapter.test.ts` at the same tag: store tests port with the store unchanged; adapter tests die with the adapter, but their event→state assertion style is the model for bridge tests.

## 3. UX-01 architecture

### 3.1 Component boundaries

New directory `client/src/meeting/layout/` (does not collide with `client/src/layouts/`, which holds route-level layouts):

```
client/src/meeting/layout/
  types.ts                  # from prior art, SpotlightDataChannelMessage dropped
  layoutStore.ts            # from prior art, unchanged (zustand)
  MeetingLayoutBridge.ts    # NEW: transport events -> layout store (replaces layoutAdapter.ts)
  GalleryView.tsx           # from prior art, adapted (tokens, VideoTile, external page window)
  SpeakerView.tsx           # from prior art, adapted
  ContentView.tsx           # from prior art, adapted
  PipPresenter.tsx          # from prior art, adapted
  LayoutControls.tsx        # from prior art, adapted
  VideoTile.tsx             # NEW: thin React tile (video srcObject + name/status chrome)
```

`VideoTile.tsx` is new code in the React tree. It is presentation only (a `<video>` bound to a `MediaStream` plus name/mute/speaking chrome) — it does not move MLS, signaling, or media orchestration into React, so it complies with the shell ruling (`2026-09-20-latch-frontend-shell-design.md:19-20`). It does not modify or replace the app.js tile renderer; coexistence with the legacy `#grid` during transition is a design-asset coordination point (`[OPEN QUESTION]` #6).

No new meet-signal message types are required for UX-01 except the shared `host-directive` family (§6), which carries spotlight.

### 3.2 State ownership

| State | Owner | Scope | Source of truth |
|---|---|---|---|
| `mode`, `previousMode` | layout store | client-local | local user |
| `pinnedParticipantId` | layout store | client-local | local user (pin is a personal view preference) |
| `spotlightParticipantId` | layout store | **signaled** | host, via `host-directive` `spotlight` (§6); authority check mirrors prior art `layoutAdapter.ts:108-113` but against the S1b host seat |
| `activeSpeakerId` | layout store | derived, client-local | media engine via bridge (§1.3) |
| `screenShareOwnerId` | layout store | derived, room-consistent | media engine via bridge (track add/remove events) |
| `galleryPage` | layout store | client-local, page-local | local user; becomes externally driven under 50P (§3.4) |
| `isPipEnabled`, `pipPosition`, `filmstripPosition` | layout store | client-local | local user; eligible for the allowlisted preferences module if persistence is ever wanted — not proposed |

### 3.3 The bridge (seam to the design-asset surface)

`MeetingLayoutBridge` is the UX-01 half of the shell-design promise that the adapter "communicates through narrow callbacks for … participant presentation" (`2026-09-20-latch-frontend-framework-design.md:170`). Proposed interface:

```ts
interface MeetingTile {
  id: string; name: string; isLocal: boolean; isScreen: boolean;
  videoEnabled: boolean; audioEnabled: boolean; speaking: boolean;
  stream: MediaStream | null;
}

interface MeetingLayoutBridge {
  attach(source: MeetingTileSource): void;   // source pushes tile snapshots + speaking/screen events
  detach(): void;                             // releases every subscription (adapter cleanup contract)
}
```

The **consuming** side (this bridge, the store, the components) is UX-01 scope. The **producing** side — the callback surface on `adapter.ts`/`app.js` that supplies tiles, speaking flags, and screen-share track events — sits on design-asset-owned files. This document specifies the interface only; who implements the producing side is `[OPEN QUESTION]` #6. Per the directive, if an implementation of UX-01 were instead to move MLS/signaling/media orchestration into React, that is a **rejected alternative** (§3.5).

### 3.4 Interaction with 50P paging (required per component)

50P context: the client declares `pageSize` at join (clamped `[1,25]`, default 7) and the server sizes that member's video receive slots as `clamp(pageSize)+1` — a page of tiles plus the stage (`design/50p-framework`). P-2 (`pageSize`/`page` messages) is NOT STARTED. Below, "page-local" means meaningful only for the currently visible set; "global" means it survives a page change.

**GalleryView.**
- Page-local: `galleryPage`, the visible tile slice, total page count.
- Global: `pinnedParticipantId`, `spotlightParticipantId`, `activeSpeakerId`, `screenShareOwnerId` — none may be cleared by a page change.
- Seam: replace the internal `PAGE_SIZE`/slice (`GalleryView.tsx:12,22-25` at the tag) with an externally supplied window `{ tiles, page, pageSize, pageCount }` and an `onPageChange(page)` callback. A future `pageSize`/`page` integration plugs in as the window provider; the component does not know paging exists.

**SpeakerView.**
- Page-local: the filmstrip's visible window.
- Global: the featured-selection chain (spotlight > pinned > activeSpeaker) — the stage must show the globally featured participant even when that participant is outside the current page.
- Seam: the filmstrip consumes the same external window as GalleryView; the stage consumes the global featured id directly. This is where 50P's "+1 stage slot" lands — the stage is never paged.

**ContentView.**
- Page-local: the audience filmstrip window.
- Global: `screenShareOwnerId` and the screen stream itself — content mode is entered/exited on share start/stop regardless of page (`layoutStore.ts:66-80` at the tag).
- Seam: identical filmstrip window; the screen stage is the second consumer of the 50P stage slot.

**PipPresenter.**
- Page-local: nothing. `isPipEnabled`/`pipPosition` are client-local UI state; the presenter identity follows `screenShareOwnerId` (global).
- Seam: none beyond the presenter id. Requirement stated for 50P: PiP must not unmount on page change.

**Pin/spotlight (cross-cutting).**
- Page-local: nothing. Pin is client-local but global across pages; spotlight is signaled and global.
- Seam: the future windowing/ordering function must accept an **always-include set** (pinned, spotlight, activeSpeaker) so a pinned or spotlighted participant is never paged out of the visible window. This document names the seam (`alwaysInclude: string[]` on the window provider) and does not design the paging side.

### 3.5 Rejected alternatives (UX-01)

- **Move media/session logic into React to feed the layouts.** Rejected by the standing shell ruling; layouts consume a read-only bridge.
- **Port `layoutAdapter.ts` behind a LiveKit-shaped shim.** Rejected: the shim would re-implement `RoomEvent` semantics over the WS protocol — more code and more risk than a purpose-built bridge, for zero reuse (the file is LiveKit-coupled on nearly every line, §2).
- **Spotlight over a DataChannel.** Rejected: the current stack has no SCTP DataChannel path; the WS `host-directive` relay is the equivalent and matches the S1b relay-verbatim precedent.

## 4. UX-02 reuse assessment

Prior art read in full at tag `v1.0.0-m2-complete` (commit `1d2cacc`). Tree: `poc/meet-webrtc-core/src/host/`, `poc/meet-webrtc-core/src/components/host/`.

| File (at `v1.0.0-m2-complete`) | Lines | Classification | Why |
|---|---|---|---|
| `src/host/types.ts` | 43 | **Reuse with adaptation** | `MeetingPermissions` (1-6) and `DEFAULT_PERMISSIONS` (38-43) port as-is. `HostDirectiveAction` (14-23) must be cut down: `waiting-room-knock/-admit/-reject` duplicate S1b's server-mediated flow, `remove-participant` duplicates MLS removal, `transfer-host` conflicts with the S1b host seat (§5.7). Survivors: `mute-participant` (as `mute-request`), `lock-room` (as `lock-state`), `update-permissions` (as `policy-update`). `HOST_CONTROL_TOPIC` (36) and the DataChannel envelope (25-34) are replaced by the WS message (§6). |
| `src/host/hostControlStore.ts` | 85 | **Reuse with adaptation** | zustand, no LiveKit imports. `isRoomLocked`, `permissions`, modal state, `isKicked` port. `waitingQueue` (7) changes shape to S1b `HostKnockView`; `setWaitingRoomEnabled` clearing the queue on disable (40-44) loses its meaning — admission is mandatory post-S1b (§5.2). Same zustand dependency question. |
| `src/host/hostControlManager.ts` | 327 | **Rewrite required** | `livekit-client` import (1); transport is `publishData`/`DataReceived` (27-33, 211, 237-251). More importantly its semantics must not port: the knock/admit/reject handlers (48-71, 154-183, 292-306, 316-326) are a second admission mechanism that would bypass S1b's proof/`admitAuth` flow; `remove-participant` (99-113, 260-266) is an advisory "please leave" where Latch has real MLS removal; `transfer-host` (115-133, 268-274) conflicts with the single-use host seat. What survives as a pattern: the host-authority gate before applying directives (74-77) and the dispatch table (79-205), re-expressed as a WS `host-directive` handler. The self-mute application (80-97) and the canShareScreen=false self-stop (189-201) are the client-enforcement logic §5.5/§5.6 reuse. |
| `src/components/host/HostControlsModal.tsx` | 604 | **Reuse with adaptation** | No LiveKit imports. Two-tab structure (security 159-193 / permissions 194-214), lock section (221-274), waiting queue UI (331-442), four permission toggles (445-571) all port. Rewiring: queue rows act through S1b `createHostAdmission` (`letIn`/`notNow`/`deny`), not `HostControlManager` (43-70); the waiting-room enable/disable section (276-329) is removed (§5.2); tokens replace inline styles. |
| `src/components/host/RoomLockBadge.tsx` | 54 | **Reuse with adaptation** | No LiveKit imports; renders null when unlocked (20), opens the modal's security tab for the host (23-28). Host detection moves from POC `presenceStore` (15-18) to the S1b host seat. |
| `src/components/host/WaitingRoomBanner.tsx` | 130 | **Reuse with adaptation** | No LiveKit imports; host-only, hidden when the queue is empty (22). Admit-first/admit-all handlers (24-35) rewire to S1b `letIn`; "Review" opens the modal. Note S1b already has a third action, `notNow`, with no banner affordance in the prior art — the adaptation adds it. |
| `src/components/collaboration/HostAnnouncementBanner.tsx` | 70 | **Excluded** | Host announcements are not in the UX-02 tracker row (room lock, waiting room, remote mute, eject, permissions). Listed for completeness; no reuse proposed. |

Test files `tests/m2-host-store.test.ts`, `tests/m2-host-manager.test.ts`: store tests port with adaptation; manager tests die with the manager.

## 5. UX-02 architecture

### 5.1 Component boundaries

New directory `client/src/meeting/host/`:

```
client/src/meeting/host/
  types.ts                  # MeetingPermissions, RoomPolicy, directive action enum (adapted)
  hostControlStore.ts       # zustand; waitingQueue holds S1b HostKnockView
  hostDirectiveHandler.ts   # NEW: WS host-directive receive path (the portable half of hostControlManager)
  HostControlsModal.tsx     # from prior art, adapted
  RoomLockBadge.tsx         # from prior art, adapted
  WaitingRoomBanner.tsx     # from prior art, adapted (+ Not now)
```

Server side: one new message family on the existing envelope in `meet-signal/internal/signal/` (§6). No changes to `waiting.go`, `protocol.go`'s S1b payloads, or the admission flow.

### 5.2 Waiting room — UI over S1b, not a mechanism

The S1b knock/admit flow **is** the waiting room, and it is always on (§1.4). UX-02 adds only the host-facing surface:

- `WaitingRoomBanner` and the modal's queue render the host client's existing `HostKnockView` stream from `createHostAdmission` (`client/src/admission/host.ts` @ `5e7c134`).
- Row actions call the existing `letIn` / `notNow` / `deny`. `letIn` produces the Welcome+`admitAuth` exactly as Slice D shipped it; nothing in UX-02 touches that path.
- **The prior art's waiting-room enable/disable toggle is dropped.** Admission is mandatory post-S1b; there is no "gate off" state to expose. `[OPEN QUESTION]` #3 (confirm removal).

### 5.3 Eject — UI over existing MLS removal

Removal authority already exists: the host commits MLS removes, and the server gates commit/Welcome relay on `hostAuthority` (§1.2). UX-02 adds:

- A confirm dialog and per-member "Remove" action in the host modal (member list source: bridge tiles).
- A courtesy `eject-notice` directive (§6) sent to the target immediately before the removal commit, so an unmodified target shows "You were removed by the host" and leaves cleanly. If the notice is lost, the MLS removal still lands and the existing removal path handles it — the notice is UX, never enforcement.
- `isKicked` in the store drives the post-eject screen (prior art `hostControlStore.ts:11,77`).

### 5.4 Room lock — new design

No existing Latch equivalent. Proposed v1, requiring **zero server and zero S1b-surface change**:

- **State:** `isRoomLocked` in the host control store; the host is source of truth.
- **Signaling:** `lock-state` directive (§6) relayed to the room so members show `RoomLockBadge`. Late joiners get the current state when the host re-sends directives on `member-joined` (§6.4).
- **Enforcement:** while locked, the host client automatically answers every new knock with the existing `denied` decision (existing tag). This is **strongly enforced by the admission cryptography**: without the host's Welcome+`admitAuth` no one enters, and the server cannot mint `admitAuth` (`protocol.go:24-30` @ `5e7c134`). A modified *knocker* gains nothing. The lock fails open only in the sense that a modified *host* could choose to admit — which is host authority by definition.
- **Honest limitation:** enforcement runs in the host's client, so it operates only while the host is connected. During host grace the room already refuses new guests per S1b (`no-host` path), so there is no unenforced window.
- **Knocker-facing copy:** a locked-room auto-deny is indistinguishable from a manual deny ("denied"). A distinct "locked" signal to knockers would require a new decision or tag on the closed S1b surface — **not proposed**; `[OPEN QUESTION]` #2 and #8.

### 5.5 Remote mute — new design, ruling required

Full analysis with the required (a)/(b)/(c) classification is in §7. The protocol piece (`mute-request` directive, self-reported `mute-state`) is in §6. Per owner direction on 2026-09-23, both enforcement options are presented without a recommendation; the ruling is `[OPEN QUESTION]` #1.

### 5.6 Permissions — new design

- **Model:** `RoomPolicy { canShareScreen, canUnmuteSelf, canChat, canReact }`, host-owned, carried by `policy-update` (§6), defaults all-true (prior art `types.ts:38-43`).
- **Enforcement:** client-side (classification **(b)** throughout). On `canShareScreen=false`, a non-host client stops an active share and disables the control — the self-stop logic at `hostControlManager.ts:189-201` (tag) ports directly. On `canUnmuteSelf=false`, a muted attendee's client keeps its unmute control disabled; a modified client can ignore this, which is why §7 offers a transport-enforced mute option.
- **canChat / canReact:** carried in the schema now, inert until UX-04 (chat) and a reactions lane exist; the flags are the seam those lanes will read. Stated plainly so no one builds a second policy message later.
- **Source of truth / sync:** the host's store; host re-sends on `member-joined` (§6.4). Server holds nothing.

### 5.7 Excluded from UX-02

- **Transfer-host** (prior art `hostControlManager.ts:115-133,268-274`): conflicts with S1b's single-use, never-rotating host seat (§1.2). A transfer feature would be an S1b protocol change; not proposed. `[OPEN QUESTION]` #4 (confirm exclusion).
- **Host announcements:** not in the tracker row (§4).
- **A second presence/authority channel** (LiveKit-style `isHost` flags in a client store): rejected; authority derives from the server-validated host seat.

### 5.8 Rejected alternatives (UX-02)

- **Port the prior art's waiting-room actions.** Rejected: a second, client-to-client admission mechanism alongside S1b — bypasses the knock proof and `admitAuth`, and violates the directive's reconcile-don't-duplicate requirement.
- **Advisory `remove-participant` as the eject mechanism.** Rejected: strictly weaker than the MLS removal Latch already has, and redundant with it.
- **Server-side media inspection for mute.** Rejected by the E2EE constraint (§1.3); not physically available.

### 5.9 Permissions and enforcement, consolidated

Enforcement classification for every UX-02 control, gathered from §5.2–§5.7 and §7 for reference:

| Control | Mechanism | Enforcement |
|---|---|---|
| Admit waiting guest | S1b `letIn` / `notNow` / `deny` (existing, §5.2) | Cryptographic — `admitAuth` is an HMAC only a room-secret holder can produce (§1.4) |
| Eject | MLS removal (existing, §5.3) | Cryptographic — a removed member loses the epoch key |
| Room lock | Host auto-deny on knock (§5.4) | Cryptographic in effect — no `admitAuth` is minted without host action |
| Spotlight | `host-directive` `spotlight` (§3.2, §6) | Client-enforced — server only sender-gates; unmodified clients honor the directive |
| Remote mute | `host-directive` `mute-request` (§7) | (b) client-enforced [Option A] or transport-enforced-at-SFU [Option B] — ruling open, §8 #1 |
| Screen-share / unmute-self policy | `host-directive` `policy-update` (§5.6) | Client-enforced |

Only admission, ejection, and room lock are cryptographically enforced today. Everything else routed through `host-directive` is client-enforced pending an owner ruling on whether remote mute needs a stronger guarantee (§7, §8 #1).

## 6. Protocol additions

One new message family on the existing `Message` envelope (`protocol.go:34-49` @ `5e7c134`). No S1b payload changes; no REST endpoints.

### 6.1 `host-directive` (C→S, S→C relay)

```go
type HostDirective struct {
    Action   string      `json:"action"`             // mute-request | eject-notice | policy-update | lock-state | spotlight
    Target   string      `json:"target,omitempty"`   // clientId for mute-request, eject-notice, spotlight
    Locked   *bool       `json:"locked,omitempty"`   // lock-state
    Policy   *RoomPolicy `json:"policy,omitempty"`   // policy-update
    Revision uint64      `json:"revision"`           // monotonic per host client instance; see 6.2 ordering
}

type RoomPolicy struct {
    CanShareScreen bool `json:"canShareScreen"`
    CanUnmuteSelf  bool `json:"canUnmuteSelf"`
    CanChat        bool `json:"canChat"`
    CanReact       bool `json:"canReact"`
}
```

`Message` gains `Directive *HostDirective json:"directive,omitempty"`. Relayed messages carry `From` = the host's clientId (field already exists on the envelope).

### 6.2 What the server validates vs relays

Following the two S1b precedents deliberately:

- **Sender check (outcome precedent, `waiting.go:120-122`):** the server accepts `host-directive` only from `room.Host`; anything else is an error. This is the entire authority model — no capability bits, no roles table.
- **Action enum check (outcome precedent, `waiting.go:153-155`):** unknown actions are rejected, so a typo doesn't fan out to the room.
- **Payload verbatim (admitAuth precedent, `protocol.go:24-30`):** the server never interprets `Policy`, `Locked`, or `Target` beyond existence. It stores nothing.
- **Fan-out:** `Target` set → relay to that member only; unset → broadcast to admitted members. Relay to waiting guests never happens (they are not admitted; S1b keeps them apart).
- **Ordering:** `Revision` is set by the sending host client and increases monotonically for the life of that client instance; the server does not enforce or store it (stateless, §6.4) — it relays verbatim like `Policy`/`Locked`/`Target`. Receiving clients apply latest-wins per `Action`: a directive whose `Revision` is not greater than the last applied revision for that action is discarded. This resolves the race where a host reconnects (new client instance, e.g. after the 45 s grace) and its `member-joined` resync (§6.4) arrives interleaved with a stale in-flight directive from the previous connection — without it, a late spotlight/policy/lock update from a dying connection could clobber a fresher one.

### 6.3 `mute-state` (C→S, S→C relay)

Self-reported mic state `{type:"mute-state", data:{muted:bool}}`, sent on change and in response to `mute-request`; relayed verbatim to admitted members. No validation beyond membership. Classification **(c) advisory** — it is information for UI (host compliance view, tile mute icons), never proof (§7).

### 6.4 Late-joiner sync

The server holds no directive state. When the host client observes `member-joined`, it re-sends its current `policy-update`, `lock-state`, and `spotlight` directives targeted to the joiner. Rationale: keeps the server stateless (privacy invariant: room state in memory for the room lifetime only), survives nothing it needs to survive (a disconnected host means a frozen room under S1b anyway).

## 7. Remote-mute enforcement: two options, classified

Constraint recap: the server and SFU relay ciphertext and cannot inspect or alter media (§1.3). The directive requires each proposed mechanism to be classified as **(a) cryptographically enforceable** (a modified client cannot bypass), **(b) client-enforced** (unmodified target honors it; modified target can ignore), or **(c) advisory/social only**.

### Option A — signaled `mute-request`, enforced by the target's client

- **Flow:** host UI → `host-directive{action:"mute-request", target}` → server validates sender-is-host, relays → target's unmodified client disables its microphone **at the source** (track disabled/stopped at the media engine's discretion), shows "The host muted your microphone," and replies `mute-state{muted:true}`. Self-mute application logic ports from `hostControlManager.ts:80-97` (tag).
- **Classification: (b) client-enforced.** A modified client ignores the request and keeps sending encrypted audio; the host cannot detect this from media (E2EE) and `mute-state` is self-reported ((c)-class information).
- **Backstop:** a participant who ignores a mute request can be ejected via MLS removal — the one genuinely (a)-class control already in the tree.
- **Cost:** small. No media-plane changes, no focus-client changes, no interaction with the 50P slot model.

### Option B — transport-enforced audio drop at the SFU

- **Flow:** host UI → `host-directive{action:"mute-request", target}` → meet-signal's Colibri2 focus client sets the target endpoint's audio to not-forwarded (direction/expiry) at JVB → JVB stops forwarding the target's audio to everyone. The target still encrypts and sends; its frames go nowhere. Un-mute reverses the Colibri2 change.
- **Classification: (a)-class in effect** — a modified client cannot get audio forwarded — **achieved at the transport layer, not cryptographically.** Stated plainly: nothing here weakens E2EE (the SFU still never sees plaintext), but the mechanism is SFU forwarding control, so it inherits SFU trust.
- **Cost and risk:** new focus-client capability against the pinned JVB image `[ASSUMPTION]` — Colibri2 per-endpoint audio direction/expiry support is unverified in this tree; a re-enable path needs source re-add and keyframe recovery, and the repo's own `docs/evidence/chromium-inactive-slot/` evidence shows slot transitions are a fragile area; interacts with the in-flight 50P `AudioSlots()`/`VideoSlots(pageSize)` model on `design/50p-framework`, which is another RC-1 lane.

**Ruling requested.** Per owner direction (2026-09-23) both options are presented without a recommendation from this document. If a working default is useful while the ruling is pending, Option A is the lower-cost, lower-risk choice — no JVB/Colibri2 changes, compatible with the current architecture, and MLS eject remains the enforceable fallback — but that is a suggested default, not a ruling, and does not close the question. This is `[OPEN QUESTION]` #1 and blocks UX-02 implementation until the owner rules.

## 8. Open questions for the owner

1. **Remote-mute enforcement (required):** Option A ((b), small, with MLS eject backstop) vs Option B ((a)-class via SFU, heavier, unverified Colibri2 assumption). §7. Suggested default if planning needs to proceed before the ruling lands: Option A — a recommendation, not a ruling; the question stays open.
2. **Room lock:** host-side auto-deny as proposed (§5.4), or a server-side `locked` room flag — which would touch the closed S1b server surface and is therefore not proposed here. If a server flag is ever wanted, that is an S1b-lane decision, not a UX-02 one.
3. **Waiting-room toggle removal:** S1b made admission mandatory; the prior art's enable/disable gate has no Latch meaning (§5.2). Confirm.
4. **Transfer-host exclusion:** conflicts with the single-use host seat (§5.7). Confirm.
5. **zustand as a new client dependency:** enables near-unchanged reuse of both stores and their test patterns (§2, §4). In-memory only, compliant with the ephemeral-state rules. Approve or the stores rewrite to context+reducer.
6. **Bridge producing side crosses design-asset ownership:** the participant-presentation callbacks and screen/speaking events specified in §3.3 must be produced on `adapter.ts`/`app.js`, and a React `VideoTile` will coexist with the legacy `#grid` during transition. Ownership/coordination ruling needed; this document specifies interfaces only and proposes no changes to those files.
7. **Spotlight signaled vs local-only:** proposed signaled via `host-directive` with host authority (matches prior art `layoutAdapter.ts:108-113`). A local-only variant needs no protocol but loses the "host spotlights for everyone" behavior.
8. **Knocker-facing lock signal:** locked rooms currently answer knockers with the generic `denied` (§5.4). A distinct "locked" response would require a new S1b decision/tag — not proposed; owner may rule it unnecessary or route it to the S1b lane.

## 9. Assumptions

- `[ASSUMPTION]` S1b `feat/s1b-slice-d` @ `5e7c134` merges before implementation; the doc targets the merged state (§1.1).
- `[ASSUMPTION]` 50P `pageSize`/paging shapes cited from `design/50p-framework` are design-stage and may change; only seams are named (§3.4).
- `[ASSUMPTION]` Active-speaker detection is feasible client-side post-decryption and is owned by the media engine; UX-01 consumes a flag (§1.3).
- `[ASSUMPTION]` Colibri2 per-endpoint audio direction/expiry is supported by the pinned JVB image; unverified (§7 Option B only).
- `[ASSUMPTION]` Screen share does not exist in the current stack; `ContentView` and content mode wait on a screen-share seam from the media engine.
- `[ASSUMPTION]` The POC `VideoTile.tsx` and `presence/` tree were outside the directive's reuse scope and were not assessed; only their import sites were cited.
- `[ASSUMPTION]` The S1b spec referenced is `docs/superpowers/specs/2026-09-21-s1b-admission-design.md` on `design/s1b-admission`; section numbers cited here (3.1-3.5) follow the S1b code comments at `5e7c134`.

## 10. Verification posture for the eventual implementation

Not a test plan — naming the bar so review can check the architecture supports it: store unit tests port from the prior-art suites; bridge and directive-handler tests follow the prior art's event→state assertion style; server side, `host-directive` sender-gating gets the same mutation treatment as `handleOutcome` (a non-host sender must fail); browser smoke gains a phase for mute-request/eject/lock over the real stack. Gates are measured at one SHA per the repo working agreement.
