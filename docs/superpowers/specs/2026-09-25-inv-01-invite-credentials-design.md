# INV-01: Revocable per-invite knock credentials (design, rulings recorded)

**Owner:** the project owner. **Author:** Co-PM (Claude). **Reviewer:** Gemini, cross-vendor. **Status: DRAFT → RULED →
REVIEWED → SECURITY-CORRECTED → READY FOR RC1 TASK KIT** (owner, 2026-09-25 07:26 EDT).
- V1 to V10 **RULED** (owner, 2026-09-25 06:22 EDT).
- **RC1 scope RULED** (owner, 2026-09-25 06:29 EDT, §5 "RC1 scope"): the room-wide invite, Rotate and Revoke All
  only. Single-use invites, use reservation and spending, and the V6 reservation transfer move to UX-02.
- **Review 1** (Gemini, run on the superseded `368f272` prompt) is incomplete. Its findings and the Co-PM's check of
  them are ruled R1 to R5 (owner, 2026-09-25 06:47 EDT, §5 "Review 1 rulings").
- **Review 2** (Gemini, `b609d9a`): ACCEPT WITH FINDINGS on both parts. The Co-PM's check and the owner's rulings
  RR1 to RR6 (owner, 2026-09-25 07:16 EDT) are in §5 "Review 2 rulings". There is no review 3 (RR6): the kit gets
  its own review cycle.
- **Security correction** (owner, 2026-09-25 07:26 EDT, §5 "Review 2 follow-up"): invariant 8 (a revoke is
  acknowledged only after every withdrawal it causes), the RR4 refresh and crash precision, and the caller-key claim
  held back until measured.
- **Ruled RC1 rules:** the narrowed Rotate hold (§4 "Host client", RR3) and Rotate when the host doesn't hold a secret
  it knows is live (§4 "Host secret", RR4).
- **Still unruled, UX-02 only:** the V6 reservation token (§4). It is ruled when UX-02 is planned.
- **Next:** the RC1 task kit, when the roadmap reaches INV-01 (after P-S, 50P-03b and the RC1 blockers).
- Owner go to draft: 2026-09-25 06:17 EDT.

- **Framing (owner, 2026-09-25):** this is admission-control hardening, not an MLS secrecy project.
- **Schedule (owner, 2026-09-25):** implementation comes after P-S, 50P-03b and the current RC1 blockers.
- **Owner's summary (verbatim):** "The invite credential becomes revocable. The admission secret S does not. A
  leaked invite can be revoked. A leaked S still only permits knocking and never grants MLS membership or media
  access without host approval."
- **Security-relevant:** yes. It adds an admission gate and changes the link format. It must not touch MLS, the
  media keys, `admitAuth`, the knock proof or `K_name`.
- **Facts are at `main` @ `622f8ce`.** No file under `client/` or `meet-signal/` changed between `622f8ce` and
  `dbdae55`, so the code citations hold at `dbdae55`.

## 1. What exists today

- **The link is `/{roomId}#{S}`.** S is the room's admission secret. The creating tab generates it on the client,
  and only the `roomId` is posted to the server (`client/src/routes/createRoom.ts:38-52`).
- **What S is used for.** S derives exactly two keys: `K_admit`, for the knock proof, `admitAuth` and the decision
  tags, and `K_name`, for display names. Both use HKDF salted with the `roomId` (`client/src/admission/keys.ts:31-48`).
  S never touches MLS or the media keys, and the server never sees it (S1b spec §1.1, §3.0).
- **S is static for the life of the room.** Every member holds it. A leaked S lets anyone knock until the room ends
  (S1b spec §1.11).
- **Controls a leaked S still meets today:**
  - the host's decision;
  - the password retry budget of 5 failures a minute per caller key (`meet-signal/internal/signal/waiting.go:26-30`);
  - the waiting caps of 8 per room and 2 per caller (`waiting.go:11-12`);
  - the P-S caps and rate limits, once P-S lands.
- **The knock path.** The guest uploads its KeyPackage over REST with its bearer token, then sends `knock`
  `{knockId, kpHash, proof, nameCt}` (`client/app.js:540-550`). The server checks it in `handleKnock`
  (`waiting.go:77`) and relays it to the host.
- **Server-side host identity already exists:** the host token, `room.HostSession` and reclaim
  (`meet-signal/internal/signal/hub.go:217-307`), plus a `creatorToken` shown once to the creating tab
  (`meet-signal/internal/site/rooms.go:167-195`).

## 2. Goal and non-goals

**Goal.** A host can give out knock credentials that are separate from each other, bounded, and revocable. Once an
invite is revoked, expired or used up, an honest server refuses knocks that present it, even from a caller who
holds S.

**Non-goals:**
- **Confidentiality.** Nothing here changes who can read media, names or MLS state.
- **Retiring S.** Revoking an invite does not rotate S. Anyone who holds S and any other valid invite can still
  knock. Only a new room retires S.
- **Protection against a malicious server.** Under S1b §3.0, the invite check is an **[honest-server]**
  availability control. A malicious server can ignore it. It still cannot forge a knock proof or an `admitAuth`,
  because it has no S. That boundary does not change.

## 3. Invariants (not open to a ruling)

1. **S stays in the fragment, and the server never receives it.** No field of any request, message or log carries
   S or anything derived from it.
2. **The invite credential is independent of S.** It is random, never derived from S, and S is never derived from
   it.
3. **The invite check adds a refusal and nothing else.**
   - Passing it does not skip the knock proof, the host's decision, the P-S limits or the password budget.
   - It does not trigger an MLS Add.
   - It gives no host authority.
4. **The server stores only a hash of the invite secret:**
   `SHA-256("latch/invite/v1" ‖ LP(roomId) ‖ LP(inviteId) ‖ LP(inviteSecret))`, compared in constant time.
   - There is no pepper. The secret is 256 random bits, so offline guessing isn't a threat.
   - The store is in memory and dies with the room.
5. **One public failure.** Every invite failure (malformed, unknown, wrong, expired, revoked or used up) closes the
   knock with the same outcome code, `invite-invalid`, and spends one unit of the V7 failure budget (R2).
   - "Malformed" means a missing `invite`, or a field that is missing, not a string, not base64url or the wrong
     length. It never takes the `malformed knock payload` path (`waiting.go:87-88`).
   - For an unknown `inviteId`, the server still computes the hash, so the timing doesn't give the difference away.
   - The over-budget refusal (R1) is not an invite failure. It comes before the invite is read, so it depends only on
     the caller's own failures and says nothing about the invite.
6. **The invite credential is handled like S in the browser.** It lives in memory only and never goes to
   `localStorage`, IndexedDB, logs, analytics, errors or telemetry. The fragment is removed at load
   (`client/src/legacy/fragment.ts`).
7. **No V0 fallback.** A link without a valid `v1` invite part is refused. It is never parsed as a bare-S link.
8. **A revoke is acknowledged only after every withdrawal it causes** (owner, 2026-09-25 07:26 EDT). The host must
   never see a revoke succeed without having been sent every `knock-withdrawn` it caused. If one of those sends
   can't be queued, the server stops the host and sends no acknowledgement: fail closed (§4 "Host client", Lock
   order).

## 4. Proposed design

- **Link:** `/{roomId}#v1.{inviteId}.{inviteSecret}.{S}`.
  - `inviteId` is 16 random bytes and `inviteSecret` 32 random bytes, both base64url.
  - S keeps its current text encoding.
- **Knock.** The `knock` message gains `invite: {inviteId, inviteSecret}`. `handleKnock` holds `h.mu` for the
  whole call (`waiting.go:78-79`) and runs these steps in order (R1, R2):
  1. The payload format checks on every field except `invite` (`waiting.go:84-89`). The `invite` is decoded so that
     a bad value inside it cannot fail the message decode. A malformed invite is an invite failure at step 4, not a
     format error.
  2. Today's sweep, no-host and live-clientId checks, unchanged (`waiting.go:90-99`).
  3. **The V7 failure budget.** A caller key with 5 failures in the last minute gets the password outcome
     (`DecisionPassword`) before the invite is read. On `main` this check runs after the orphan replacement
     (`waiting.go:112-124`). R1 moves it here.
  4. **The invite check.** Any failure gets `invite-invalid` and records one failure against the caller key
     (invariant 5).
  5. The orphan replacement by caller key (`waiting.go:104-109`).
  6. The P-S caps and rates, which spend P-S tokens.
  7. Today's waiting caps (`waiting.go:125-134`), then enqueue and relay.

  Consequences:
  - A refused invite spends no P-S token and holds no seat, which matches the T9 rule that "a refused join spends
    nothing".
  - V7 now both counts and throttles invite failures. With the invite check ahead of the budget check (the order
    review 1 saw), invite failures were counted but never throttled.
  - An over-budget re-knock is refused before step 5, so it no longer replaces its own orphan; the orphan stays until
    it is swept. This changes behavior from `main`. The owner accepted it (R1), and a test pins it.
  - "Rate limit" in the owner's R1 wording means the V7 failure budget. The P-S join-rate spend stays at step 6,
    after the invite check, so a refused invite still spends nothing.
- **Management.** The host manages invites over its existing WebSocket: `invite-create`, `invite-list` and
  `invite-revoke`. The server accepts these only from the connection that is currently `room.Host`.
  - This reuses the host identity the server already has (host token, `HostSession`, reclaim), so there is no new
    token type.
  - It needs no REST auth header and no CSRF surface.
  - `invite-list` never returns secrets or hashes.
  - Rotate is `invite-revoke` of every live invite followed by `invite-create`: two messages, not atomic. Between
    them the room has no live invite, so every knock gets `invite-invalid`. No state between them admits anyone.
  - When an `invite-revoke` withdraws knocks (V5 b), the server sends every `knock-withdrawn` to the host before it
    acknowledges the revoke. Both go over the same socket, so the host has seen every withdrawal by the time it sees
    the acknowledgement.
- **Host client: an invite operation never lands inside an admission (R3; narrowed hold ruled RR3, official RC1
  rule).**
  - **The window.** The MLS-critical part of an admission runs from sending `mls-commit` (`client/app.js:806`) to
    `sendWelcome` (`client/src/admission/host.ts:258`). The awaits inside it are all local, with no network:
    `refreshMediaKey()` (`app.js:808`), then the Welcome hash and `admitAuth` (`host.ts:252-255`).
  - **The failure it prevents.** A revoke that lands in the window withdraws the knock (V5 b). The server then
    refuses the Welcome and the member is removed: a commit with no Welcome, then a removal, which is two needless
    epoch changes. The V5 carve-out ("a Welcome the server has already accepted continues") starts only at the Welcome
    relay, so it doesn't cover the window.
  - **Rule A.** While any admission is inside the window, Rotate and Revoke All are queued, not sent. The queued
    operation is sent when the last admission leaves the window: its Welcome is sent, or `letIn` exits early (a
    throw from `addMember` or `refreshMediaKey`).
  - **Rule B.** An admission doesn't enter the window while an invite operation is queued or unacknowledged. Just
    before `addMember` (`host.ts:237`) it waits for the acknowledgement, then checks that its knock is still listed.
    A knock the operation withdrew gets no Add, and `letIn` exits with no decision, because the server has already
    told the guest `invite-invalid`.
  - **No starvation or deadlock.** Once an operation is queued, no new admission enters the window, so the operation
    goes out when the admissions already inside leave. The operation never waits on an admission that is waiting at
    the entry.
  - **Not held.** The KeyPackage checks before the window are not held. The fetch has no time bound on `main`
    (`app.js:771`), and holding it would let a hung fetch block a Rotate.
  - **State machine (RR3).** The host client keeps two pieces of state: `inWindow`, the number of admissions inside
    the window, and `op`, the state of the invite operation.
    - Admission: `checks` (not held) → `gate` (Rule B: wait while `op` is `queued` or `sent`, then re-check the knock
      is listed; not listed → `exit`) → `window` (entered by sending `mls-commit`; `inWindow` + 1) → `done` (Welcome
      sent) or `exit` (a throw). `inWindow` − 1 on leaving `window` either way.
    - Invite operation: `idle` → `queued` (asked for while `inWindow` > 0) → `sent` (sent once `inWindow` = 0) →
      `idle` (acknowledged). Asked for while `inWindow` = 0 goes straight to `sent`. Rotate is one operation: it
      stays `sent` until both of its messages are acknowledged. On socket loss, `sent` becomes `unknown`, and
      `queued` stays `queued`; both are handled by §4 "Host secret" after the reclaim. That includes a revoke whose
      withdrawal the server could not queue: the server stops the host (Lock order, invariant 8), so the revoke
      ends `unknown`, never acknowledged, and the reclaim Rotates.
    - **Invariant:** `op` = `sent` never holds while `inWindow` > 0. The kit asserts it at every transition.
  - **Lock order: operations are queued, not dropped (RR3).**
    - Client: a queued operation is kept, in order, until it is sent. Nothing drops or merges it: not a new
      admission, not an exit, not a socket loss.
    - Server: `invite-revoke` (and Revoke All) is handled in one `h.mu` critical section. It removes the affected
      waiting entries, queues a `knock-withdrawn` to the host for each one, and then queues the acknowledgement.
      Each member has one FIFO send channel with one writer (`hub.go:167-175`, buffer 64 at `hub.go:277`). So the
      host reads every withdrawal before the acknowledgement.
    - **A dropped send.** `enqueue` returns false when the buffer is full (`hub.go:173-179`), and today's
      `knock-withdrawn` ignores the result (`waiting.go:107`). If a withdrawal were dropped and the acknowledgement
      then got through, Rule B's re-check would pass for a withdrawn knock. **Rule:** if any `enqueue` to the host
      fails in that section, the server stops the host connection (as `hub.go:466` and `:478` already do for other
      sends) and sends no acknowledgement. The host then takes the socket-loss path. The acknowledgement is queued
      only after every withdrawal was queued; this is invariant 8 (owner 07:26 EDT: a security invariant, not
      robustness).
  - **Kit obligations:** confirm the awaits inside the window are bounded; re-check this rule against Codex's F-5
    fix (commit-then-Welcome adjacency) when it lands.
- **Host secret: Rotate when the host doesn't hold a secret it knows is live (ruled RR4, RC1).**
  - If the host socket drops with an invite operation sent and not acknowledged, the host client can't tell whether
    the server applied it. If the lost reply was to an `invite-create`, the server holds a live invite whose secret no
    one has. So a host can lack the secret in RC1. This corrects the §8 claim made at `8ebe0e8`.
  - Review 2 found a second case: the host drops before it creates the invite at all.
  - **Rule:** after an in-page reclaim, a host that doesn't hold a secret it knows is live does a Rotate. That covers
    an operation left `unknown`, a create that never ran, and any other loss of the secret. One Rotate may revoke
    nothing; the owner accepts that. After the Rotate, operations still `queued` are sent in order.
  - This follows R5 ("lost invite secret → Rotate"), stores nothing on the server, and leaves an unknown secret
    revoked instead of live.
  - **Refresh and crash (precision).** On `main` the host session token lives only in page memory (`app.js:837-870`;
    `app.js` uses no web storage). A refreshed or crashed tab can't reclaim, so there is no host left to Rotate. The
    room freezes when `hostGrace` (45 s, `waiting.go:47`) lapses (`hub.go:385`). After that every knock gets
    `no-host` (`waiting.go:91-93`), so a leftover invite is inert, and the room has to be recreated. The ruling's
    "refresh and crash" case is therefore covered by the freeze, not by a Rotate.
  - An admission interrupted by the drop ends as it does on `main`.
- **Generation.** The server generates both values and returns the secret once, to the host socket only.
  - Server generation costs nothing under C1: the server sees the secret at every knock anyway.
  - The host client adds S to build the link. The server never sees the full link.
- **State per invite:** `inviteId`, the hash, `maxUses` (unset means unlimited), `uses`, `expiresAt` and
  `revoked`. Status is computed as `revoked | expired | spent | active`.
- **Two kinds of invite (V3):**
  - The room-wide invite has unlimited uses and lasts as long as the room. It holds no reservations. Its only
    controls are revocation, the host's decision and the P-S limits.
  - A single-use invite has `maxUses` 1 and lasts 24 h. Reservations (V4) and reservation transfer (V6) apply only
    to invites with a finite `maxUses`.
- **Reservation token (V6 mechanism; Co-PM proposal, not ruled, Gemini reviews it).** Today a guest has no
  server-side reconnect credential. The orphan replacement is keyed only by caller key (`waiting.go:101-107`,
  `oldestOrphan` at `:215`), and only the host has a `sessionToken` (`client/app.js:848,870`). To meet V6:
  - When the server accepts a knock that reserves a use, it generates a random 32-byte `reservationToken`. It
    returns the token once, to that knocking socket only, and stores only a hash of it on the reservation.
  - The guest keeps the token in memory, with the same handling as S and the invite (invariant 6). It carries the
    token across `guestDropped` to the re-knock.
  - A re-knock takes over the reservation only if all of these hold:
    - it presents the same `inviteId`, a valid `inviteSecret` and a `reservationToken` that matches (constant time);
    - the reservation's knock is orphaned, meaning its socket is gone;
    - the invite is not revoked or expired.
  - On takeover, the reservation moves to the new knockId, and the old token is invalidated. A fresh token goes to
    the new socket.
  - A knock with no matching token is a fresh knock. On a single-use invite whose use is reserved, it fails the
    invite check with the one public failure (invariant 5). Because the invite check runs before the orphan
    replacement, a fresh knock cannot evict the orphan and take the use that the eviction frees.
- **When a use is reserved (review 1 F2, folded in under R4) [UX-02].** The invite check (step 4) only tests that a
  use is free, or that the token matches an orphaned reservation. The reservation, or the takeover, happens at step
  7, when the knock is enqueued, under the same `h.mu` hold. A knock that passes the invite check and is then refused
  by the P-S or waiting caps has reserved nothing and taken nothing over. Nothing needs releasing, so nothing can
  leak.
- **Finding the old entry (review 1 F3, folded in under R4) [UX-02].** A token re-knock finds its old waiting entry
  through the reservation, which records that entry's knockId and clientId. It does not use the caller key: the
  lookup on `main`, `oldestOrphan` (`waiting.go:215`), goes by caller key and would miss a guest that moved from Wi-Fi
  to cellular. At step 7 the takeover removes the old entry and sends the host `knock-withdrawn` for it, as the
  caller-key replacement does today (`waiting.go:104-109`). A token re-knock skips the caller-key replacement at
  step 5.

## 5. Owner decisions (ruled 2026-09-25 06:22 EDT)

The options and trade-offs are kept as the record. Each **Ruled** line is the owner's decision.

### V1: Link shape
- **(a)** Keep the path `/{roomId}` and put `v1.{inviteId}.{inviteSecret}.{S}` in the fragment.
- **(b)** Use the memo's `/r/{roomId}` path.
  - Trade-off: new route, service-worker denylist and SPA handling. FU-4's trailing-slash worker URL issue gets a
    second route to cover.
- **Ruled: (a).** The `roomId` stays the server-visible route, `inviteId` and `inviteSecret` are the revocable
  material, and S stays client-only.

### V2: The first invite
- **(a)** `POST /api/rooms` returns a room-wide invite with the `creatorToken`, so the creator's first link works
  at once.
- **(b)** There are no invites until the host joins and mints one. The creator's own join presents no invite, as the
  host.
- **Ruled: (b).** Host authority exists only once the room is established, and this adds no state before the room
  exists. The Share panel may wait one round trip.

### V3: Defaults and bounds
- Default `maxUses` and `expiresAt` for the room-wide invite.
- The largest `maxUses` a host may set.
- The most live invites per room.
- *Co-PM recommendation was:* a room-wide `maxUses` of 50.
- **Ruled (modified):**
  - Room-wide invite: unlimited uses, for the life of the room.
  - Single-use invite: 1 use, 24 h.
  - At most 64 live invites per room.
  - Why the owner ruled this way: the room-wide link is for convenience and normal sharing. Capacity is controlled by
    admission, the room limits and P-S.

### V4: When a use is spent [UX-02]
- **(a)** At the knock the server accepts. This is simple, but a declined or dropped knock burns a use.
- **(b)** Reserve at the knock and spend at the Welcome relay that carries a matching `admit.knockId`. Release the
  reservation on decline, withdrawal or knock expiry.
  - The server does see the host's admit (`ws.go:252`), so it can tell. It cannot tell whether the guest accepted.
- **Ruled: (b).** The sequence is: knock, reservation, waiting room, host admits, final admission commit point, then
  the use is spent. A decline, a disconnect or an expiry releases the reservation.
  - The commit point is the server accepting the Welcome relay with a matching `admit.knockId`.
  - Trade-off: reservation state, and the server has to link a knockId to its invite.

### V5: What revocation does to knocks already relayed
- **(a)** Revocation affects only future knocks. A knock already relayed to the host stays the host's decision.
- **(b)** Revocation also withdraws waiting knocks that came through that invite: a `knock-withdrawn` to the host,
  and an `invite-invalid` outcome to the guest.
- **(c)** Revocation also refuses the Welcome relay for such a knock. **Not recommended.** The host has already
  merged and sent its Add commit by then, so refusing the Welcome leaves a commit with no Welcome, and a removal
  follows. That is the two-epoch churn P-S D4 (b) warns about, and it cuts across F-5's commit-then-Welcome
  adjacency.
- **Ruled: (b).** Waiting knocks are withdrawn and future knocks are refused. A Welcome the server has already
  accepted continues, to avoid needless epoch churn.
  - R3 closes the window before that point, between the host's `mls-commit` and its Welcome, on the host client
    (§4 "Host client").

### V6: Reconnects [UX-02]
A dropped guest re-knocks with a new clientId, and the server replaces the orphaned entry by caller key
(`waiting.go:99-107`, `oldestOrphan` at `:215`).
- **(a)** A re-knock that replaces an orphan and presents the same `inviteId` takes over the orphan's reservation.
  It spends nothing new.
- **(b)** Every re-knock needs a free use.
- **Ruled: (a), with a binding requirement.** A reconnect keeps the reserved use only with the same guest identity,
  the same invite, the same reservation and a reconnect the server has authorized. A fresh, arbitrary knock must not
  inherit it. The reservation-transfer rules need explicit tests.
  - Today nothing meets "server-authorized", because guests have no reconnect credential. The mechanism proposed in
    §4 (the reservation token) is the Co-PM's proposal, and Gemini reviews it.
  - The draft's trade-off (a same-caller-key holder of the invite taking over the reservation) is closed by the
    token.

### V7: A budget for invite failures
- **(a)** Invite failures count toward the existing password retry budget, per caller key.
- **(b)** A separate budget.
- **(c)** No budget. Guessing is infeasible at 256 bits, and P-S's per-key rate limit bounds the load.
- **Ruled: (a).** Invite failures share the admission-secret failure bucket (`passwordFails`, 5 a minute per
  caller key, `waiting.go:26-30`): one policy, one implementation path.
  - Trade-off: a guest with a stale link spends the budget it would need for a real password retry.

### V8: Host UI scope
- **(a)** Minimal: the Share panel mints and shows one room-wide link, with Rotate (revoke and mint) and Revoke all.
- **(b)** A full invite manager: a list, use counts, single-use links.
- **Ruled: (a)** in RC1 scope: Share Room Link, Rotate Link and Revoke All Links. Full invite management belongs
  in UX-02. RC1 does not wait for invite administration.
  - Trade-off: the UI cannot mint single-use links at first, although the protocol supports them.

### V9: Cut-over
Rooms live in memory and die on restart or when they empty (`CLAUDE.md` "Room lifecycle"). A deploy that restarts
meet-signal leaves no room with a bare-S link.
- **(a)** Hard cut-over at deploy. Bare-S links are refused, and no V0 path ships.
- **(b)** A dual-parse window.
- **Ruled: (a).** Deploy V1. There is no V0 generation, no V0 parsing and no fallback. A malformed V1 link fails
  closed.

### V10: Admission secret rotation (added by the owner)
- **Ruled:** S rotation is not required for RC1.
  - S stays the same for the life of the room.
  - Invite credentials can be revoked. S cannot.
  - Revoking or rotating an invite never rotates S, and it changes no key derived from S.
- **What each leak allows once INV-01 ships (honest server):**
  - **S with no live invite:** no knock. The invite check refuses it.
  - **A live invite with no S:** the knock is relayed, and it fails the knock proof at the host. That failure counts
    against the V7 bucket.
  - **S with a live invite:** a knock only. MLS membership and media still need the host's approval.
  - The only way to retire S is a new room.
- **Wording note.** The owner's summary of 06:29 says a leaked invite alone "cannot knock". More precisely, the server
  accepts and relays the knock, because it never sees S. The host's client then rejects the knock proof. On the way
  it takes a waiting slot (8 per room, 2 per caller) until the rejection, and it spends the V7 bucket. It cannot
  reach the host's decision, MLS or media.

### RC1 scope (the §8 owner question, ruled 2026-09-25 06:29 EDT)
- **Ruled: move the single-use mechanics to UX-02.**
- **RC1 builds:**
  - the room-wide invite credential;
  - Rotate;
  - Revoke All;
  - a knock needs a live invite and S;
  - no legacy support (V9).
- **RC1 does not build:**
  - issuing single-use invites;
  - use reservation and accounting (V4);
  - spending uses;
  - the reconnect transfer of a held use (V6), with its reservation token.
- **UX-02 builds:** single-use invites, the invite manager UI, spending uses, reservation transfer and the reconnect
  token.
- **Why (owner):** in RC1 the goal is to turn a static admission secret into a revocable admission credential. The
  use-spending machinery can only be reached once limited-use invites exist. Building it now adds state machines,
  races, reconnect complexity and review surface with no path that uses it.
- **What this means for RC1:**
  - A room-wide invite has no uses to hold, so a dropped guest re-knocks with the same invite and S. The orphan is
    replaced by caller key, as today (`waiting.go:99-107`). V6 is only needed in UX-02.
  - V5 still applies: Rotate and Revoke All withdraw waiting knocks that came through the old invite.
  - V7 still applies.
  - V3's 64-invite limit can't be reached in RC1, because Rotate revokes the old invite before it mints the new one.
    The limit becomes relevant in UX-02.
  - The V4 and V6 rules, the §4 token and their tests in §6 and §7 stay in this design as the UX-02 record. They are
    marked **[UX-02]** below.

### Review 1 rulings (owner, 2026-09-25 06:47 EDT)

Review 1 was Gemini's, in `artifacts/INV-01-verdict-gemini-368f272-2026-09-25.md`: REJECT, with 5 findings. It ran
the superseded `368f272` prompt, so it gave one verdict instead of two parts. It did not answer the owner's three
token questions, check the RC1 subset on its own, or take the host-link question. The Co-PM checked every finding
against the code (board row INV-01 at `dbdae55`). Gemini's answers 6 and 7 are wrong:
- Answer 6 says the host role passes to a new host on handoff. `main` has no handoff: the host token works once
  (`meet-signal/internal/site/rooms.go:127`), and `room.Host` is set only at `hub.go:281` and `:291`.
- Answer 7 says a revoke can't land between the host's commit and its Welcome. It can (R3).

The rulings:
- **R1 (F1): the failure budget is checked before the invite. Approved.**
  - Order: rate limit (the V7 failure budget), then invite validation, then knock processing (§4 steps 3 to 7).
  - Why (owner): it makes V7 actually true, stops invite validation from bypassing the throttle, and keeps one
    abuse-control path.
  - Accepted cost: an over-budget re-knock no longer replaces its own orphan.
  - Severity (the owner agrees with the Co-PM): mainly correctness. A valid invite already shows itself when its knock
    goes through, and 48 random bytes can't be guessed.
- **R2 (F4): a malformed invite is an ordinary invite failure. Option (a) approved.**
  - Malformed, invalid, expired, revoked and spent all give `invite-invalid`, and all count against the same budget.
  - Invariant 5 stays as written. The alternative, narrowing the invariant, is rejected.
- **R3: Rotate and Revoke All never land inside an admission. Approved.**
  - The client-side hold in §4 "Host client", with a dedicated test, a dedicated mutation and the state-machine
    note.
  - Owner: "I do not want INV‑01 introducing needless MLS churn."
  - **Security-relevant:** MLS epochs. The finding is the Co-PM's own, so it needs independent review (review 2).
  - **Refinement after the ruling (Co-PM; owner to confirm).** The owner's rule holds Rotate for the whole
    "admission in progress". §4 holds it only inside the commit-to-Welcome window (Rule A). Before the window, the
    admission waits for the invite operation instead (Rule B).
    - Why: the KeyPackage fetch before the commit has no time bound, and a whole-admission hold lets a hung fetch
      block a Rotate indefinitely.
    - The property the owner asked for, no commit without its Welcome because of an invite operation, holds either
      way.
- **R4: review 2 is required before any kit.**
  - A fresh Gemini session, the new SHA, the two-part prompt.
  - Why review 1 is not enough (owner): it skipped the token questions, the RC1-only evaluation and host-link
    recovery; it missed the Rotate race; and some of its conclusions assumed a host handoff that doesn't exist.
  - The Co-PM's other fold-ins, approved with this ruling:
    - F2 and F3 go into the UX-02 design (§4);
    - F5 becomes a README "Limits" entry that the kit writes (§8).
- **R5: host reconnect. Lost invite secret → Rotate.**
  - The server stores no recoverable invite secret, unless review 2 finds a compelling RC1 usability failure.
  - Owner's security property: "server compromise ≠ recovery of live invite secrets".
  - **Co-PM precision.** The property holds for the server's stored state: a dump of the invite store yields only
    hashes (invariant 4). It does not hold for a server that is compromised while it runs. That server generates
    every secret and sees each one at every knock (§4 "Generation", C1). That case is already outside this design
    (§2 non-goals).

### Review 2 rulings (owner, 2026-09-25 07:16 EDT)

Review 2: Gemini, `b609d9a`, `artifacts/INV-01-verdict-gemini-b609d9a-2026-09-25.md`. It gave ACCEPT WITH FINDINGS on
Part A and on Part B. The Co-PM checked it against the code at `b609d9a`, and no High finding survived. The owner
numbered these R1 to R6; they are recorded here as RR1 to RR6 so they don't collide with the review 1 rulings.

- **RR1: Gemini F1 ("R1 lets an attacker fill the waiting room with orphans") is an input to P-S / F-6, not an INV-01
  blocker.**
  - Wrong as framed. An attacker never has to re-knock, so R1 changes nothing for it. `maxWaitingPerCaller` is 2
    (`waiting.go:12`). Knocks that burn the budget are removed by the host's `password` decision (`host.ts:225-227`,
    `waiting.go:186`).
  - The real, pre-existing issue: S plus a live invite, then a disconnect, leaves a waiting slot until the sweep (10
    minutes). Four caller keys fill the 8 waiting seats. INV-01 does not create this. Rotate withdraws those knocks.
  - It is recorded as an admission-capacity / seat-hoarding input to F-6 (board P-S row).
- **RR2: invariant 5 stays true with no special cases.** This restates R1 and R2: failure budget → invite parsing →
  invite validation. A malformed invite gets `invite-invalid` and uses the same budget bucket.
- **RR3: the narrowed Rotate hold is the official RC1 rule.**
  - Only "Add commit sent → Welcome sent" is held, and nothing before it. The KeyPackage fetch is not held, because
    it has no time bound.
  - Required, all in this spec: the state machine and the lock-order note (§4 "Host client"), a dedicated test and
    a dedicated mutation (§7).
  - Gemini independently confirmed that the race is real and that the narrowed hold is better than holding the
    whole admission.
- **RR4: after a reclaim, a host that doesn't hold a secret it knows is live does a Rotate (§4 "Host secret").**
  One needless revoke is acceptable.
- **RR5: the other review 2 fixes are approved.**
  - F2 (`TRUSTED_PROXIES`) → a README "Limits" entry, written by the kit after the caller-key measurement and
    stating only what was measured (§8, "Review 2 follow-up"). Gemini's own proposal, trusting the
    Docker gateway automatically, is **rejected**. It would make the server believe `X-Forwarded-For` from that
    address, so a caller could forge fresh caller keys and get past the V7 budget and the waiting caps.
  - F3 (UX-02 partition lockout) → a UX-02 row in §6. A reservation token only takes over an orphan, never a live
    socket.
  - Q13 → the Low test in §7: proof failures and invite failures share one V7 bucket.
  - Refuted and not folded: Gemini's claim that the window starts earlier (Q6; `app.js:801-805` runs synchronously up
    to the commit send), and its claim that the V10 table is missing a row (Q7; V10 already has "a live invite with
    no S").
- **RR6: no review 3.** The remaining edits fold in rulings, and the kit gets its own review cycle.

### Review 2 follow-up (owner, 2026-09-25 07:26 EDT)

- **Dropped withdrawal during a revoke: approved as a security invariant** (invariant 8). Covered by the state
  machine and lock-order notes in §4 "Host client", the §7 test (full send buffer → host stopped, no
  acknowledgement) and the §7 mutation (acknowledge after a failed enqueue).
- **RR4 precision approved.** Both cases stay documented: an active host that loses its secret Rotates; a host
  session that is gone for good (refresh, crash) leaves the room frozen, and the freeze makes the invite inert.
- **Caller key under Docker Desktop: unmeasured, not documented.** Review 2's claim that every browser shares one
  caller key is not written into the README, not assumed by P-S, and not an accepted limit. It is measured
  as a P-S validation gate (owner, 07:29 EDT; §8).

## 6. Failure outcomes (as ruled)

RC1 rows cover the room-wide invite only. Rows marked **[UX-02]** apply to single-use invites.

| Event | Invite | KeyPackage |
|---|---|---|
| Invite refused at the knock (malformed, unknown, wrong, expired, revoked or spent), RC1 (R2) | `invite-invalid`; one failure recorded against the V7 budget; nothing reserved | stays uploaded under today's rules; no knock relayed |
| Caller already over the V7 budget, RC1 (R1) | not read; password outcome | stays uploaded under today's rules; no knock relayed; the caller's orphan, if any, stays until swept |
| Room-wide invite (unlimited), RC1 | no reservation and no use counting | today's rules |
| Guest drops, then re-knocks with the same live room-wide invite, RC1 | none; orphan replaced by caller key, as today | new upload, as today |
| Rotate or Revoke All while a knock waits (V5 b), RC1 | knock withdrawn | today's withdrawal rule |
| Rotate or Revoke All while the host is inside an admission's commit-to-Welcome window, RC1 (R3) | operation queued on the host client, sent after the Welcome | today's rules; the Welcome is relayed |
| Host clicks Let in while an invite operation is queued or unacknowledged, RC1 (R3) | admission waits; a knock the operation withdrew gets no Add | today's withdrawal rule |
| Host doesn't hold a secret it knows is live after an in-page reclaim (operation left `unknown`, create never ran), RC1 (RR4) | host Rotates; operations still `queued` go out after it, in order | today's rules |
| Host tab refreshed or crashed, RC1 (RR4 precision) | no reclaim; the room freezes after `hostGrace`; every knock gets `no-host`, so the invite is inert | today's rules |
| Server can't queue a `knock-withdrawn` to the host during a revoke (send buffer full), RC1 (RR3) | host connection stopped; no acknowledgement sent; the host takes the socket-loss path | today's rules |
| **[UX-02]** Guest's old socket is partitioned, not closed; re-knock with the token from a new network (RR5, review 2 F3) | refused with the one public failure until ping liveness drops the old socket (about 30 s, `hub.go:147`); the token never takes over a live socket | stays uploaded under today's rules; no knock relayed |
| **[UX-02]** Host declines | reservation released | today's rule (`delete(room.KeyPackages, id)`, `waiting.go:189`) |
| **[UX-02]** Knock expires or is withdrawn | reservation released | today's rule |
| **[UX-02]** Guest drops, then re-knocks with a matching `reservationToken` (V6) | reservation moves to the new knockId, and a new token is issued | new upload, as today |
| **[UX-02]** Fresh knock with no matching token while the single use is reserved | refused with the one public failure; the orphan is kept | stays uploaded under today's rules; no knock relayed |
| **[UX-02]** Guest drops, no re-knock | released when the orphan entry is swept | today's rule |
| **[UX-02]** Host sends Welcome and admit | reservation becomes a use | fetched once, as today |
| **[UX-02]** Guest refuses the Welcome (`hostWelcomeRefused`) | use stays spent | consumed; never reused |
| **[UX-02]** Revoked while waiting (V5 b) | reservation released, knock withdrawn | today's withdrawal rule |
| **[UX-02]** Knock passes the invite check, then is refused by the P-S or waiting caps (F2) | nothing reserved or taken over; the reservation happens only at enqueue | today's rules |
| **[UX-02]** Token re-knock from a different caller key, such as Wi-Fi to cellular (F3) | takeover as for any matching token; the old entry is found through the reservation | new upload, as today |

## 7. Tests the kit will require (failing first)

- **Server:**
  - Each invalid invite state gives the same outcome code, `invite-invalid`, and records one failure against the V7
    budget (R2). Each malformed case is its own sub-test: `invite` missing, a field missing, a field not a string,
    not base64url, the wrong length. None closes with `malformed knock payload`.
  - A caller over the V7 budget gets the password outcome whether its invite is valid or not, and the invite check is
    never reached (R1).
  - Invite failures are throttled: after 5 in a minute, the next knock from that caller key gets the password outcome
    even with a valid invite (R1).
  - An over-budget re-knock leaves its orphan in place, and the host gets no `knock-withdrawn` for it. This pins the
    R1 behavior change.
  - An `invite-revoke` that withdraws knocks sends every `knock-withdrawn` before its acknowledgement (R3).
  - With the host's send buffer full, a revoke that withdraws a knock stops the host connection and sends no
    acknowledgement (RR3, lock order).
  - Proof failures and invite failures share one V7 bucket: 3 invite failures and then 2 host `password` decisions
    (a live invite with no S) from one caller key put the next knock over budget, in either order (RR5, review 2
    Q13, Low).
  - An unknown `inviteId` still computes the hash; a mutation removing that computation must be caught.
  - Revoke and rotate withdraw waiting knocks.
  - After Rotate, a knock with the old invite gets the one public failure. After Revoke All, every knock does, until
    the host mints again.
  - A dropped guest re-knocking with the same live room-wide invite is accepted, and nothing is reserved.
  - **[UX-02]** Concurrent knocks never exceed `maxUses`, under `-race`.
  - **[UX-02]** V6 reservation transfer. Each of these is its own test:
    - an orphaned reservation with a matching token transfers, and spends nothing;
    - a wrong or missing token is refused;
    - a different `inviteId` with a valid token is refused;
    - a reservation whose socket is still live cannot be taken over;
    - a token works once, and the old token fails after a transfer;
    - a transfer after revocation or expiry is refused;
    - a fresh knock cannot evict the orphan and take the freed use.
  - **[UX-02]** A declined knock releases its reservation.
  - **[UX-02]** A knock that passes the invite check and is then refused by the P-S or waiting caps holds no
    reservation (F2).
  - **[UX-02]** A token re-knock from a different caller key takes over, removes the old entry and sends the host
    `knock-withdrawn` for it (F3).
  - The room-wide invite never refuses because of a use count.
  - V10: revoke and rotate send no `mls-commit` and leave the host's `K_admit` and `K_name` unchanged. This one is a
    client test.
  - A non-host socket can't mint, list or revoke.
  - After a host reclaim, the old host socket can't manage invites. (`main` has no handoff to another member.)
  - A refused invite spends no P-S token.
  - No secret or hash appears in any log line.
- **Client:**
  - The V1 parser refuses bare-S and malformed links, with no fallback.
  - S is never in any outbound message. A test asserts over every `send` and `fetch` body.
  - The invite is memory-only; the storage audit (`npm run test:scripts`) covers it.
  - **The R3 hold.** Each of these is its own test:
    - Rotate clicked while an admission is inside the window (after `mls-commit`, before the Welcome): no
      `invite-revoke` goes out until `mls-welcome` has gone out;
    - the same for Revoke All;
    - Let in clicked while an invite operation is unacknowledged: no `mls-commit` goes out before the
      acknowledgement;
    - a knock the operation withdrew gets no `mls-commit`;
    - an admission that exits early (`addMember` or `refreshMediaKey` throws) releases the queued operation;
    - a queued operation goes out once the admissions already inside leave, while a later Let in waits (no
      starvation);
    - a KeyPackage fetch that never resolves, before the window, does not hold a Rotate;
    - **the dedicated state-machine test (RR3):** over seeded random interleavings of Let in, Rotate, Revoke All,
      acknowledgements, `addMember`/`refreshMediaKey` throws and socket loss, `op` = `sent` never holds while
      `inWindow` > 0, and every requested operation is sent exactly once, in the order requested (queued, not
      dropped).
  - **Host secret after a reclaim (RR4).** Each of these is its own test:
    - an operation left `unknown` by the drop → the host sends a Rotate;
    - a host that never created an invite before the drop → the host sends a Rotate;
    - a host holding a secret it knows is live, with nothing `unknown` → no Rotate;
    - operations still `queued` go out after the Rotate, in order.
- **Unchanged and re-run:** the knock proof, `admitAuth` and `K_name` tests, and the S1b gates.
- **Mutations:**
  - skip the invite check;
  - check the invite after the P-S spend;
  - leak which state failed;
  - let a non-host manage invites;
  - put S in the knock;
  - let a knock with the old invite through after Rotate;
  - check the invite before the V7 budget (R1);
  - send a malformed invite down the `malformed knock payload` path, or leave it out of the budget (R2);
  - send Rotate or Revoke All without waiting for the window to empty (R3);
  - let an admission enter the window while an invite operation is unacknowledged (R3);
  - acknowledge the revoke before its `knock-withdrawn` messages (R3);
  - acknowledge the revoke after a failed `knock-withdrawn` enqueue instead of stopping the host (RR3);
  - drop or merge a queued operation (RR3, the dedicated mutation for the state machine);
  - skip the Rotate after a reclaim without a secret known to be live (RR4);
  - give host `password` decisions a budget bucket separate from invite failures (RR5);
  - **[UX-02]** reserve at the invite check instead of at enqueue (F2);
  - **[UX-02]** find a token re-knock's old entry by caller key (F3);
  - **[UX-02]** accept a transfer without checking the token;
  - **[UX-02]** keep the old token valid after a transfer.

## 8. Open for the reviewer

- **The V6 reservation token (§4), [UX-02].** This is the Co-PM's proposal and has not been ruled. Review 2 answered
  the questions below (verdict file, Q10 and Q11), and its partition finding is a §6 row (RR5). The token is ruled
  when UX-02 is planned.
  - The owner supports keeping it in the design, and endorses these properties (06:29): no binding to source IP;
    Wi-Fi to cellular stays valid; the token lives only in browser memory; a transfer needs the same invite, the
    token and an abandoned prior connection. The security property is that a held use cannot move to a different
    guest.
  - **The owner's three focus questions:**
    - Can an attacker who steals the reservation token from browser memory hijack the held use?
    - What happens if the original socket is partitioned rather than truly disconnected?
    - Does the reservation token need its own expiry, separate from the invite's?
  - Is the token enough to count as "same guest identity" and "server-authorized"?
  - Should a transfer also require the same caller key? The owner's endorsement above says no.
- **Owner question: ruled** at 06:29. The V4 and V6 machinery moves to UX-02 (§5 "RC1 scope").
- **[UX-02]** Whether the V6 transfer rule weakens the per-key cap from P-S D3.
- **RC1, host link after reconnect (Co-PM check at `eea5bb7`; the earlier framing was wrong).** Host reclaim is a
  socket reconnect inside the same page (`client/app.js:1028-1031`): page memory survives, so an invite secret held
  in page state survives with it. A reload is not a reconnect: the host role is lost and the room freezes
  (`app.js:1020-1023`, `hub.go:385`), so there is no host left to show the link or to Rotate. `main` has no
  handoff to another member (`room.Host` is set only at `hub.go:281` and `:291`, and cleared at `hub.go:385` and
  `waiting.go:280`). The kit keeps the secret in page state for the room's life and wipes it on leave.
  - **Correction after `8ebe0e8`:** the claim that no reachable RC1 state leaves a host without the secret was wrong.
    A socket drop that loses the reply to an `invite-create` leaves the server with a live invite whose secret no one
    holds. Ruled RR4: §4 "Host secret".
  - **Ruled (R5):** lost invite secret → Rotate, with no server escrow or recovery, unless review 2 finds a
    compelling RC1 usability failure. Cost of that Rotate: every guest still holding the old link needs the new one,
    and waiting knocks are withdrawn (V5).
- **Ordering: ruled (R1).** Failure budget, then invite check, then orphan replacement (§4 steps 3 to 5). A bad
  invite still cannot evict an orphan.
- **R3 hold: ruled RR3.** Review 2 independently confirmed the race and the narrowing. The lock-order check that
  review 2 did not do (Co-PM, `b609d9a`) found the dropped-send case, now a rule in §4 "Host client".
- **Socket loss: ruled RR4** (§4 "Host secret").
- **`TRUSTED_PROXIES` (review 1 F5).** With a wrong setting, callers share one key, and 5 bogus invites exhaust the
  shared V7 budget for all of them, without the host seeing any knock. The shared budget exists on `main` today;
  INV-01 makes it cheaper to exhaust. The budget is per room per caller key (`waiting.go:112`), not stack-wide.
  **Unmeasured (owner, 07:26 EDT):** whether the default Docker Desktop stack gives every browser the same caller
  key. Review 2 asserted that it does, without running anything. If it does, `maxWaitingPerCaller` (2) also caps
  each room at 2 waiting guests today. Until it is measured, it is not in the README, P-S does not assume it, and it
  is not an accepted limit. **Measurement (owner, 07:29 EDT: a P-S validation gate before the P-S merge and 50P-03b signoff; the INV-01 kit uses its result):** record whether two browsers get the same caller key, for
  each of: a browser against a locally run `meet-signal` (no Docker), the Docker Desktop stack, the
  stack behind a reverse proxy, with `TRUSTED_PROXIES` set, and with it unset. Record matches by comparison only,
  never the addresses. The README "Limits" entry (R4, RR5) comes after, and states only what was measured. P-S D7
  is ruled without it (owner 07:29 EDT); its operational assumptions are finalized after it.
