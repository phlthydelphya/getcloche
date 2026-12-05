# P-0 sender domains and restart-safe frame nonces

Status: DESIGN DRAFT. Design work authorized by the owner on 2026-09-24.
Implementation and security review are pending. Q3 remains NO-GO on production.
The Q3 security contract is adopted at local `main` commit `3100b4b`.
Q3 remains BLOCKED; implementation is on hold until security review rules.
Baseline inspected: `a5abf9aa0f1b65efb4fa09bc5745e04d91a7c7b9`.

The four detailed design choices are now specified in
[`2026-09-24-p0-media-v2-contract.md`](2026-09-24-p0-media-v2-contract.md).
That contract fixes byte encodings, per-worker subkeys, control ownership,
key-usage limits, receive policy and recovery transitions for review. It refines
this initial draft; production implementation remains pending.

## Recorded owner decision

Probabilistic separation is not an RC-1 closure criterion. Do not use larger
random prefixes, extra entropy, timing, worker-count caps, or retry-until-unique
allocation to close IR-L3. Advance sender-specific domains and explicitly owned,
restart-safe counters. Preserve the collision reproducer as an acceptance target.

This document proposes a deterministic namespace for permitted client operations.
It does not claim implementation, a browser result, or independent approval.

## Scope and an unavoidable boundary

Owner-adopted design acceptance criterion (2026-09-24, 13:47 EDT), recorded on
the board at `3100b4b`. Scope adoption does not lift the Q3 implementation block:

> Nonce uniqueness must be guaranteed by construction across normal operation, worker replacement, process restart, reconnect, crash recovery, and supported persistence mechanisms. Protection against restoration of historical live cryptographic state is out of scope unless an external anti-rollback authority is introduced.

Within that adopted boundary, the invariant is:

> No two distinct encryption invocations under the same key use the same nonce,
> regardless of worker count, scheduling, reconnects, ordinary process crashes,
> worker recreation, or ordinary browser tab duplication.

Retransmitting already encrypted bytes is not another encryption invocation.
An encryption attempt consumes its counter even if encryption or transmission
fails. Decrypting the same ciphertext twice is a separate replay concern.

**The adopted exclusion covers restoration of historical live
cryptographic state, not supported crash recovery or persistence.**
If two isolated processes receive identical keys, counters, ownership state and
inputs, a deterministic local algorithm cannot distinguish them. Both can choose
the same next nonce. Signing that copied state or deriving a sender key from it
does not fix the problem. This is a state-machine counterexample, not a browser
quirk or a collision probability argument.

Meeting the invariant even after a live-memory/VM snapshot restore
requires a non-clonable authority outside that restored state, or encryption/key
custody that cannot be rolled back. An ordinary IndexedDB counter, a Web Lock, an
untrusted signaling-server lease, or a copied hardware handle is not a proof of
that property. This draft does not silently assume such an authority exists.

The supported lifecycle below never persists or transfers an MLS sender state
between tabs or processes. Recovery loses send authority and requires admission
into a fresh authenticated key domain. Any persistence mechanism added as a
supported feature must preserve the invariant across its supported recovery paths;
it cannot be exempted by calling ordinary recovery a snapshot restore.
Historical live-state restoration would require a reviewed external anti-rollback
authority before becoming supported. The owner has adopted this boundary; Q3
stays blocked pending review and implementation. Probabilistic allocation
remains rejected.

The cryptographic model also assumes MLS/exporter/HKDF security and compliant
encryptors. No finite-key design proves that arbitrary distinct KDF inputs can
never have identical output bits. Sender-key domain separation uses the usual
cryptographic assumption; nonce allocation itself uses no randomness. A malicious
group member already holding group secrets can deliberately repeat an encryption;
preventing that is not achievable by a counter API on another member's device.

## Current integration points

- `mls-wasm/src/lib.rs:848` exports a common media secret; `:879` exposes the
  authenticated local leaf index. `members()` provides the epoch roster.
- `client/app.js:34` installs keys using only the epoch modulo 16 as the selector.
- `client/app.js:292` installs all transforms in `state.worker`.
- `client/crypto-worker.js:13` selects the random prefix. Its counter allocation
  at `:24` is already synchronous before encryption awaits.
- `scripts/lib/storage-audit.cjs:10` rejects IndexedDB databases. Adding durable
  browser state would change the privacy contract and must not be slipped in.

## Proposed key domain

Define `D` as the canonical MLS group context for a committed epoch, the cipher
suite, the frame-protocol version, and the sender's leaf index in that context.
The group context includes the full epoch and transcript/tree commitments; a
room string, display name, SSRC, client-chosen identity or epoch modulo 16 alone
is not a domain identifier. Leaf indices may be reused only in different domains.

Derive a 32-byte sender root through MLS-Exporter under `latch-media-sender-v2`.
The exact `LMC2` context in the detailed contract binds suite, full epoch, leaf,
group ID and committed GroupContext hash. Derive a separate 16-byte AES key per
worker serial using HKDF-SHA256, zero salt and `LMW2 || u32(serial)` info. Do not
reuse the v1 label/context. Separate worker keys give each key one usage owner.

Proposed WASM entry point: `media_epoch_descriptor(group_id)` returns one coherent
committed context, self leaf, roster and sender-root snapshot after v2 checks.
The send path selects only that self leaf; receive uses that epoch's roster.
JavaScript cannot supply the source GroupContext or trust a server label as its
sender identity. The detailed contract and frozen synthetic fixtures select the
serialization; real OpenMLS cross-checks remain an implementation gate.

These are sender-separated encryption domains, **not exclusive sender secrets**:
all group members can derive them. An authenticated trailer and roster lookup do
not prove origin against a malicious group member. Do not claim signatures or
stronger sender authentication than MLS exporter-based group encryption provides.

## Deterministic 96-bit nonce

Use the injective encoding:

```text
nonce = uint32be(sender_leaf) || uint32be(worker_serial) || uint32be(frame_counter)
```

All three fields are exact unsigned integers. Use BigInt or checked integer
operations; never coerce an out-of-range value with a wrapping JavaScript bitwise
operation. No random prefix, SSRC, timestamp, layer ID or wall clock enters it.

One sender authority owns the next worker serial for an in-memory MLS client
lifetime. Each worker owns one counter shared across all Opus/VP8 tracks and all
simulcast layers. A new worker gets a new serial before it can import a send key.
Counters and serials never reset while the authority survives, including across
epochs, pauses, key reinstalls, signaling reconnects and removal-key wipes.

At `2^32`, the respective allocator is exhausted and refuses further allocation.
There is no wrap or automatic reset/retry. This is finite-space exhaustion, not
a worker-count cap used as a substitute for uniqueness. The detailed contract
also stops at `2^20` encryption attempts or `2^28` GHASH blocks per worker/epoch
AES key, whichever binds first. Security review must assess those profile limits;
the nonce space is not a claim that all `2^32` frames are safe under one AES key.

## Ownership and persistence model

The main session owns the authority separately from any transform worker. It is
created exactly once with the live MLS instance and cannot be reconstructed from
an exporter key, sender leaf, `requestId`, WebSocket token or received message.
The exporter/send installer is private to that authority; no standalone
`setKey(rawKey, callerChosenSerial)` entry point may create sending authority.

Allocate worker serials synchronously, before posting bootstrap messages. Every
new Worker gets a separate bootstrap channel and a new serial. A channel is never
rebound to a replacement Worker, even if startup fails. Duplicate key messages
within the same worker may be idempotent but cannot clear its counter. Duplicate
initialization of a worker fails closed; a copied configuration is not authority
to start another encoder. A new worker must use the authority's factory.

For each frame, reserve and increment the counter before the first await. Burn
that value on abort, crypto failure, or stale completion. Resubmission allocates
a fresh value; RTP retransmission reuses ciphertext bytes without encrypting.
No blocks of preallocated counters or serials may be copied between workers.

**Persistence: none for secrets or allocator state.** This preserves the current
storage contract. Restart safety means either a surviving authority issues a new
worker serial, or the old key becomes unavailable for sending. It does not mean
continuing a destroyed process's counter from zero. Durable same-key resumption
is intentionally unsupported, not implemented with a best-effort browser write.

| Event | Permitted action |
|---|---|
| Concurrent layers/streams | Share worker counter; reserve before await |
| Additional or replacement worker | Surviving authority burns a fresh serial |
| Worker dies after reservation | Lose frames; replacement uses a different serial |
| Repeated key install or enable | Preserve worker serial and counter |
| Signaling reconnect, MLS and authority intact | Continue existing counters |
| MLS intact but authority lost or uncertain | No send-key reinstall; destroy the old sending session |
| Full reload/process crash | Fresh MLS client and admission; no cached exporter or Welcome restoration |
| Ordinary duplicate tab | Separate MLS client/admission; no session/secret-state copy |
| Fresh admission | Must establish a new authenticated key domain, not merely a new socket or client ID |
| Inability to prove fresh domain | Remain silent; no plaintext or random-prefix fallback |
| Counter/serial exhaustion | Disable affected sending path; no wrap |
| Complete secret snapshot restore | Unsupported by this local design; external anti-rollback authority required |

Fresh admission must use the existing KeyPackage-bound admission and committed
MLS state, with tests rejecting stale Welcome/key installation. A host whose whole
session state is lost cannot reclaim the old sender domain using only its server
token. UX/recovery consequences require coordination with lane B. Do not bypass
admission or introduce unauthorized MLS Update commits for nonce recovery.

## Proof obligations

Within one committed sender domain, equal nonces imply equal leaf, worker serial
and frame counter, because fixed-width concatenation is injective. Equal worker
serials refer to one worker allocated by one surviving authority. That worker
consumes each counter at most once before an encryption invocation. Consequently
two distinct permitted invocations in that domain cannot have equal nonces.

Two different leaves also have disjoint nonce encodings, independent of key
derivation. Worker recreation receives a different serial, so a reset local
counter does not overlap. Authority destruction prevents further *new* workers
from sending under the old domain. Fresh admission changes the cryptographic
domain; old workers, if still alive, do not share the new key domain.

This proof depends on the single-authority binding, correct bootstrap/install
gates, no resurrection of old secret state, authenticated domain transitions and
cryptographic domain separation. The model tests these abstract transitions; it
does not prove that the current application enforces them. Complete-state cloning
violates an explicit premise and is retained as a negative-control test.

## Proposed frame v2 and receive behavior

The detailed contract selects this representation for review; no wire change is
implemented or deployed by this document.

```text
[clear codec prefix][ciphertext + 16-byte tag][24-byte header][6-byte footer]
header: version:u8=2, suite:u8=1, codec:u8, prefix_length:u8, epoch:u64,
        sender_leaf:u32, worker_serial:u32, frame_counter:u32
footer: header_length:u16=24, magic:4 bytes="LCH2"
AAD: ASCII("latch-media-frame-v2\0") || prefix_length:u8 || clear_prefix || header || footer
```

All integers use network order. Preserve VP8 key/delta prefixes of 10/3 bytes and
Opus prefix of 1 byte. Reconstruct the nonce from the final three header fields.
The overhead excluding the codec prefix is 46 bytes, versus v1's 30. The original
frame limit is 1 MiB; exact parser checks are in the detailed contract. Browser
MTU/packetization and clear-prefix behavior still need runtime evidence.

Receive keys are indexed by authenticated local group context, full epoch and
leaf, not a 4-bit key ID. Bound retained epochs/leaves and reject unknown values
before expensive derivation; arbitrary trailers must not allocate unbounded
caches. Existing join retention and removal wiping remain security requirements.
Authenticate metadata as AAD before exposing plaintext or updating replay state.
If replay protection is added, it must support reordering and spatial/temporal
layer switching; replay rejection does not repair nonce reuse at encryption.

The detailed contract chooses private-use extension 0xFF02 with exact body
`02 01`, preserved in GroupContext and RequiredCapabilities. Reject incompatible
peers before media; never retry v1 or plaintext on a v2 decrypt error. Rollout uses
new v2 meetings, with no in-place v1 upgrade. Lane-B/security review is still
required before implementation; the byte encoding and policy are now explicit.

## Acceptance gates and mutations

The executable design model is
`docs/evidence/p0-simulcast-spike/nonce-design.model.test.cjs`. It checks allocation
and lifecycle assumptions using symbolic key domains. It performs no AES, MLS,
browser, disk durability or JVB verification. It is evidence for the design, not
an implementation gate and not a replacement for the existing RED reproducer.

Required failing-first implementation tests:

1. Real exporter/KDF vectors: different authenticated leaves, full epochs, group
   contexts and versions; reject invented leaves and stale/uncommitted contexts.
2. Real transforms: three senders × three layers plus audio, concurrent schedules,
   repeated timestamps/SSRCs and forced identical RNG output. Inspect every actual
   `(key domain, nonce)` and authenticate round trips and clear prefixes.
3. Two worker creations, duplicate bootstrap and repeated key messages: distinct
   serials for new workers; no counter reset for an existing worker.
4. Crash before/after reservation, encryption, enqueue and keyReady: burnt values
   never reused. Old in-flight completion cannot reactivate a revoked session.
5. Reload, fresh tab, tab duplication, worker replacement, reconnect and stale
   Welcome replay: preserve counters or refuse the old domain; no random fallback.
6. Full-epoch selector rollover at 16, leaf reuse across epochs, same epoch number
   on different group contexts, old-epoch receive and removal wiping.
7. Both allocator boundaries and the reviewed GCM usage budget: last permitted
   allocation succeeds, next fails closed without wrapping or key reset.
8. v2 metadata tampering, malformed lengths, unknown leaf/epoch/version, reordered
   frames, and attempted downgrade: authenticated rejection and bounded caches.
9. Storage audit remains clean. Every supported persistence mechanism must be
   tested through its supported crash/restart recovery paths without nonce reuse.
   If durable same-key recovery is later proposed, stop for a separate storage
   and recovery design before changing that audit. The historical-state
   exclusion must not be used to exempt supported recovery behavior.

Named mutations: reuse a worker serial; reset counter on key reinstall; allocate
after await; reset on reconnect; reinstall a lost authority's old key; use epoch
modulo 16; omit sender context/AAD; accept caller-supplied bootstrap serial; wrap
either counter; forward plaintext without send authority. Each must be killed by
the implementation tests. Restore production blobs and check LF after mutation.

Then resume the original P-0 browser questions and 8/8 regression smoke under an
explicit stack slot. Preserve golden-offer tests before changing offers. Passing
this model cannot open P-1 or close IR-L3.

## Review and remaining decisions

Owner decision already made: no probabilistic closure; sender/counter design work
authorized. Do not ask for that authorization again.

The anti-rollback boundary above is adopted. Open: review of the single-authority
and admission transition proof and the concrete exporter/frame vectors, usage
limits, capability and recovery choices in the detailed contract. These choices
are specified for review, not yet implemented.
The draft covers ordinary fail-stop restarts and duplicate tabs. It does not claim
protection against restoration of historical live cryptographic state. Q3 remains
a separate blocked security track pending review and implementation; neither this
wording change nor the model test results constitute implementation or release approval.

Implementer work will touch the lane-A worker/media path. WASM and admission
changes require lane-B/Co-PM coordination before editing their territory. Required
independent reviewers are a Claude independent reviewer, then Gemini 3.1 Pro high,
arranged by the Co-PM for the contract at `a5031aa`. Hold P-0 implementation until
the review rules. Lane A has no stack slot until review is done. No review result
or implementation approval is claimed by this draft.

## Relationship to B1/F-3

The Q3 design block does not block B1/F-3's reconnect fix. F-3 can continue through
independent review, Gemini security review, Machine 1 smoke and merge readiness
under its existing gates. Its smoke still requires an explicitly granted shared
stack slot, and its eventual merge still requires the owner's per-item approval.
This document grants no slot, asserts no F-3 review result and changes no F-3 code.
Future integration of nonce recovery with reconnect behavior must be reviewed on
its own merits; it is not a new prerequisite for the current F-3 fix.

## Sources

MLS exports secrets in a group/epoch context; the sender-ratchet discussion also
explicitly addresses nonce reuse after lost state. MLS uses a randomized reuse
guard for that case, which is not the owner's accepted closure mechanism here.
See [RFC 9420 §8.5](https://www.rfc-editor.org/rfc/rfc9420.html#section-8.5) and
[§6.3.1](https://www.rfc-editor.org/rfc/rfc9420.html#section-6.3.1).

IndexedDB distinguishes transaction durability modes. That specification does
not supply an external anti-rollback authority for copied browser state. The
inference here is that persistence alone cannot prove this stronger invariant.
See [IndexedDB durability](https://www.w3.org/TR/IndexedDB/#transaction-durability-hint).
