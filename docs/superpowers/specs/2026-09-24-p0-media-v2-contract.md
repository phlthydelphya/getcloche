# P-0 media v2: exporter, ownership, framing and recovery contract

Status: concrete design for independent review, not approved implementation.
Baseline: `b85fad7119552cad32e4b3ff3ac69033681497a7`.
This resolves the four detailed design choices in the sender-nonce draft.
The owner adopted the Q3 security contract on 2026-09-24 at 13:47 EDT, recorded
on the board at local `main` commit `3100b4b`:

> Nonce uniqueness must be guaranteed by construction across normal operation, worker replacement, process restart, reconnect, crash recovery, and supported persistence mechanisms. Protection against restoration of historical live cryptographic state is out of scope unless an external anti-rollback authority is introduced.

Scope adoption does not approve this design or its implementation. The contract
at `a5031aa` goes to a Claude independent reviewer, then Gemini 3.1 Pro high,
arranged by the Co-PM. Hold P-0 implementation until the review rules. Lane A has
no stack slot until review is done. B1/F-3 remains independent.

## 1. Exporter and key format

All integers below are unsigned, fixed-width, big-endian unless marked otherwise.
All ASCII labels are exact bytes; only a displayed `\0` adds a zero byte.
An epoch is a Rust u64 / JavaScript BigInt, never a JavaScript Number.

The MLS cipher suite id is read from the group (its GroupContext), never a constant in the media code.
Latch's pinned suite is 0x004F, MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519
(`mls-wasm/src/lib.rs:17`; openmls_traits-0.6.0 `types.rs:463`); a group at any other suite is refused.
Frame suite 0x01 means AES-GCM-128, a 12-byte nonce and a 16-byte tag. These are
different identifier namespaces; do not interchange their encodings.

Let `GC` be the exact TLS serialization of the **committed** MLS GroupContext,
obtained inside WASM, not supplied by JavaScript or the server. Let `G` and `E`
be its group_id bytes and full epoch. Let `L` be a leaf in that epoch's roster.

```text
context_hash = SHA256(GC)
C = ASCII("LMC2") || u16(suite_id from the group) || u64(E) || u32(L)
    || u16(length(G)) || G || context_hash
R = MLS-Exporter("latch-media-sender-v2", C, 32)
worker_info = ASCII("LMW2") || u32(worker_serial) || u8(frame_suite)
K = HKDF-SHA256(IKM=R, salt=32 zero bytes, info=worker_info, length=16)
```

`C` has exactly `52 + length(G)` bytes. Reject an empty group_id or one larger
than 65535 bytes before serializing; no truncation. `context_hash` is exactly 32
bytes. The sender root `R` is **not** imported as the AES key. HKDF here includes
both Extract and Expand, unlike the internal Expand step of MLS-Exporter.

This refines the initial draft: each sender has an epoch root, and each allocated
worker serial has its own AES key. It makes one worker the sole usage-budget owner
for each AES key. The deterministic nonce still includes leaf and worker serial,
so worker separation does not depend solely on distinct HKDF output bits.

Proposed WASM API: `media_epoch_descriptor(group_id)` returns committed epoch,
context hash, self leaf, exact roster, and the 32-byte sender roots for that
roster. It checks v2 capabilities first and rejects a staged, removed or unknown
group. This is one coherent snapshot, not separate calls around an await. The
application imports no raw `exporter_secret` and cannot select the source epoch.
Serialize u64 as BigInt; return byte arrays for hashes, IDs and roots.

Use `MlsGroup::public_group().group_context().tls_serialize_detached()` for `GC`
(`export_group_context()` is compiled only with OpenMLS's `test-utils` feature in
0.9.0, `group/mls_group/mod.rs:1126-1127`; it returns the same `GroupContext`), and
OpenMLS `export_secret` for `R`; do not port the reference exporter into production.
The sender installer uses only the descriptor's self leaf. Receive roots belong
to the roster captured with that descriptor. Retained roots support old-epoch
receive without retaining/exporting old MLS internal exporter secrets.

The full local key identity is `(context_hash, E, L, worker_serial, frame_suite)`.
There is exactly one accepted context per `(group_id, E)` in a session; a different
hash at the same epoch is fatal, not another candidate to try during decrypt.
This design separates compliant senders; it does not prevent a malicious group
member from deriving another member's root or deliberately misusing group keys.

### Authenticated v2 selection

Assign local extension type 0xFF02 to `latch_media_profile`; its entire body is
`02 01` (frame version, frame suite). This is a private-use deployment value,
not an IANA registration. Existing 0xFF01 `latch_host` is preserved.

New v2 groups include 0xFF02 in GroupContext and RequiredCapabilities; every
admitted leaf advertises support in its signed MLS capabilities. Validate exact
body and required capability when creating/joining the group and before accepting
each staged commit. Preserve it through host handoff. Removal, modification,
duplicate extension, or unsupported values fail closed before media installation.
Host preflight refuses incompatible KeyPackages before Add/Welcome. An old group
without v2 is not silently upgraded; create a new v2 meeting. No wire sniffing,
server flag, UI switch, or decrypt failure may select a v1/plaintext fallback.
This is a selected rollout policy for review; no running meeting changes here.

## 2. Counter and worker ownership

Create one private `MediaAuthority` with each live `LatchClient`. Its lifetime
is independent of sockets, PeerConnections, tracks, and transform workers. The
MLS/exporter facade cannot be used to create a second authority for that instance.
Do not expose authority reconstruction from a descriptor or saved key bytes.

The authority owns `nextWorkerSerial`, initially zero, and a monotonic local
transition generation. `allocateWorker()` synchronously checks `< 2^32`, consumes
the serial, creates a new Worker plus MessageChannel, and transfers exactly one
port to that Worker. A failed creation or postMessage still burns the serial.
Only the factory supplies serials; callers cannot request/reuse one. The port is
never transferred to another encoder or rebound after worker death.

Worker states are `UNBOUND -> BOUND -> ACTIVE`, with `PAUSED`, `EXHAUSTED` and
terminal `DEAD`. Its initial global message handler accepts exactly one bootstrap
containing the transferred port and serial, then refuses all further global
control messages. All key/state commands use that port. A second bootstrap is
fatal even if byte-identical; a second Worker must be allocated through the
authority. The bootstrap contains no key. These are implementation obligations,
not claims that arbitrary code with access to process memory can be contained.

Each worker has `nextFrameCounter = 0`, never reset until the worker is destroyed.
All encode transforms/layers/audio tracks share it. The nonce is:

```text
u32(sender_leaf) || u32(worker_serial) || u32(frame_counter)
```

An install command binds a committed descriptor and current generation to the
already bound worker. The worker derives/imports a non-extractable AES key. It
acknowledges readiness only while that generation remains current. Encoding
requires ACTIVE, the current self leaf and a ready current-epoch key. Receive
keys never grant sending authority. Header fields come from this binding, not
frame metadata or incoming control labels.

Same epoch/hash reinstallation is an idempotent acknowledgement of the existing
binding, not another import/reset. A different hash at the same epoch or an
attempt to activate an older epoch fails closed. A repeated command cannot reset
frame counters or key-usage totals. Reject stale acknowledgements and commands.
Serialize transitions and invalidate in-flight send completions before pausing,
wiping or accepting an epoch change; advancing a local generation consumes no
wire nonce and cannot wrap (use BigInt). No install changes the worker serial.

Before the first await, validate size/type, check budgets, reserve the frame
counter, and debit key usage. Crypto failure, abort or stale completion burns all
reservations. Retry of the plaintext is a new reservation. RTP retransmission
reuses ciphertext bytes and does not call encryption again. Missing keys, unsafe
integer values or unavailable authority drop frames; no fallback path.

### Concrete resource limits for the proposed profile

Per AES key `(context_hash, E, L, worker_serial, frame_suite)`, refuse a reservation exceeding
either `2^20` encryption attempts or `2^28` GHASH blocks. For encrypted payload
length `p` and AAD length `a`, charge `ceil(a/16) + ceil(p/16) + 1` blocks, including
the GCM length block, even on failure. Counter/serial exhaustion at `2^32` also
fails closed. A new epoch creates a new key budget, but not a new frame counter;
reinstallation of the same key does not replenish it. Do not advertise these
chosen conservative limits as an independently reviewed security bound.

On any exhausted budget or allocator, stop sending and surface one explicit
failure whose user-visible text is the ending card wording ("We changed the locks, just to be safe. Come on back in, it’s getting interesting."; `client/src/meeting/room/RecoveryCard.tsx`, row `keyLimit`); the technical reason `media key usage limit reached; rejoin required` stays in logs and worker messages. Do not automatically
reset counters, refresh the same key, or generate a new random prefix. Same-key
budget replenishment is forbidden. A future seamless rollover is separate work;
RC-1 recovery follows the failed-session rules in section 4. Receive cleanup and
session termination follow the existing failure path.

## 3. Exact frame representation and parser

```text
wire = clear_prefix || encrypted_payload_and_tag || H || F
F = 00 18 4c 43 48 32                 # u16(24), ASCII("LCH2")
AAD = ASCII("latch-media-frame-v2\0") || u8(prefix_length)
      || clear_prefix || H || F
```

`H` is exactly 24 bytes:

| Offset | Width | Field |
|---|---|---|
| 0 | 1 | Version, exactly 2 |
| 1 | 1 | Frame suite, exactly 1 |
| 2 | 1 | Codec: 1 = Opus, 2 = VP8 |
| 3 | 1 | Prefix length: Opus 1; VP8 delta 3 or key 10 |
| 4 | 8 | Full epoch |
| 12 | 4 | Sender leaf |
| 16 | 4 | Worker serial |
| 20 | 4 | Frame counter |

The nonce is bytes 12–23 of `H`. The key is `K` from section 1. Encrypt only bytes
after the codec prefix; append the full 128-bit GCM tag. The authenticated codec
and prefix bytes replace the draft's reserved header bytes. Never infer codec
from an attacker-controlled trailer: it must match the negotiated VP8/Opus kind
and the transform's key/delta type. Unknown codec/type is a drop.

The original encoded frame, including its prefix, is at most `2^20` bytes. Wire
overhead is exactly 46 bytes. Reject oversize input before allocation/encryption.
The receiver rejects wire sizes outside `[47, 2^20 + 46]`, checks the exact footer,
reads the fixed header at `wire.length - 30`, validates version/suite/codec/prefix,
and requires room for that prefix plus a 16-byte tag before parsing payload.
There are no optional fields, extended header lengths or trailing padding.

Resolve `(local group, full epoch)` to one accepted descriptor and check the leaf
against its roster. Reject unknown epochs/leaves before KDF/decrypt. Derive the
worker key and authenticate once; failure drops the frame and updates only a
bounded diagnostic counter. Do not try another epoch, old format or plaintext.
Metadata is trusted for rendering/metrics only after authentication. Authentication
does not authorize an MLS transition or mutate the member roster.

Retain at most the current and 15 immediately preceding accepted descriptors on
non-removal commits; these are receive-only once superseded. Keep at most 256
derived worker keys in an LRU cache across the session. Insert a receive-derived
key only after successful authentication. Cache eviction does not reset send
budgets or send counters. Permit at most 32 outstanding receive-key derivations
per worker and coalesce duplicate key requests; saturated receive processing
drops frames instead of queuing without limit. Cache limits affect performance,
not nonce uniqueness or allowed serials.

Removal increments the transition generation and wipes **all** retained roots
and derived keys before installing the new committed descriptor. Stale decrypt
completion may not enqueue plaintext after that wipe. Leave, removal of self,
and failed authority validation wipe and terminate. No new replay filter is
introduced by v2; replay resistance must not be claimed from nonce allocation.

## 4. Recovery decisions

No secret, MLS state, key, serial, counter, quota or authority token is persisted
in localStorage, sessionStorage, IndexedDB, caches, service workers or URLs. No
cross-tab transfer of those values. Existing preferences remain unaffected.

| Event | Required behavior |
|---|---|
| Socket reconnect; MLS/authority/worker intact | Keep serial, frame counter and budgets; reinstall is idempotent; reconnect/PeerConnection work cannot recreate authority |
| PeerConnection rebuilt with same worker | New transforms use the same counter; track IDs/SSRCs have no nonce role |
| Worker dies; authority and MLS survive | Pause send, terminate old worker, burn a fresh serial through factory; install descriptor and attach all new transforms before resuming; if media setup cannot be completed, fail session |
| Worker bootstrap/install fails | Serial stays burned; fail session; never attach untransformed tracks as fallback |
| Authority missing but MLS object survives | Revoke sending, wipe keys, free MLS and end session; exporter bytes cannot restore authority |
| Tab/process reload or crash | Start an entirely new MLS client; no old Welcome/key restore; go through password/invite, preflight, knock and host admission again |
| Duplicate tab | Same fresh-admission path; room URL/secret alone grants no old sender state or host seat |
| Guest fresh admission | Require fresh KeyPackage-bound Welcome and locally verified committed descriptor before keyReady/media; a new clientId/socket alone is insufficient |
| Host loses all session state | Host seat is not recovered from a token; existing room follows current freeze/grace policy; start a new meeting or use an otherwise permitted fresh guest admission, never bypass freeze |
| Exhausted key budget or integer namespace | End session with explicit reason; user may start a fresh admission/meeting; no hidden reset or automatic MLS Update |
| Restoration of historical live cryptographic state | Outside the adopted acceptance boundary unless an external anti-rollback authority is introduced |

An authority must remain attached to the same live MLS object through host
reconnect. The current `restartMedia()` only recreates transport; preserve that
separation. Guest retry policy is not expanded. No new host-election, admission,
grace-period, or F-3 behavior is introduced by this design contract.

Supported ordinary crash recovery deliberately sacrifices same-key continuity:
the old sender cannot resume because its secrets and authority are gone. Fresh
admission supplies a new committed MLS key domain under the normal cryptographic
assumptions. The protocol does not identify new domains by random UI IDs or by
assuming a later wall-clock time. There is no durable same-key recovery mechanism
to exempt from the invariant. Adding one requires a new reviewed contract.

## 5. Evidence, integration and remaining gates

The reference files under `docs/evidence/p0-simulcast-spike/` are specification
fixtures, not imported client code: `media-v2-vectors.json`,
`media-v2-real-group.json`, `verify-media-v2.py`, `media-v2.reference.cjs`, and
`media-v2.reference.test.cjs`.
The Python verifier uses an independent RFC
exporter implementation and AES-GCM to check frozen synthetic vectors and the
real-group vectors; Node checks
the same vectors, parser rules, key separation and tampering. No fixture is an
actual MLS handshake, admission proof, transform invocation or browser run.
Its syntactic GroupContext fixture intentionally is not an admissible MLS group;
it only pins hashing and exporter serialization. Public synthetic secrets in
that fixture, and the real-group sender root R in `media-v2-real-group.json`,
must never be used by the application. The lifecycle model remains
`nonce-design.model.test.cjs` and now identifies keys by context, leaf and serial.

Implementation must replace symbolic admission assumptions with failing-first
WASM/app/worker tests, then kill the named mutations in the parent draft. In
particular, prove one authority per live MLS object, factory-only serial grants,
old-key recovery refusal and current-generation completion checks in real code.
The original production collision regression stays RED until that work lands.

Decisions selected here: exact exporter context/KDF, worker-key subdivision,
bootstrap/ownership rules, byte-level frame format and authenticated version
selection, limits/cache policy, and each supported recovery transition. Their
independent security review is still required. The anti-rollback scope ruling is
adopted; Claude then Gemini review, lane-B coordination, implementation and
regression gates remain outstanding. Implementation stays on hold until the
review rules; no lane A stack slot is available until review is done. Runtime
work then still requires an explicitly approved slot. These are not undecided
wire formats.
B1/F-3 retains its independent review, smoke and merge-readiness path.

## References

The MLS exporter is bound to its committed epoch and takes an application label
and context: [RFC 9420 §8.5](https://www.rfc-editor.org/rfc/rfc9420.html#section-8.5).
The second-stage worker derivation uses
[RFC 5869 §2](https://www.rfc-editor.org/rfc/rfc5869.html#section-2).
The current API exposes the group context through the public group:
[OpenMLS 0.9 MlsGroup::public_group](https://docs.rs/openmls/0.9.0/openmls/group/struct.MlsGroup.html#method.public_group)
and `PublicGroup::group_context` (`group/public_group/mod.rs:458` in the openmls-0.9.0 crate source).
0xFF02 lies within the MLS private-use extension range:
[IANA MLS Extension Types](https://www.iana.org/assignments/mls#mls-extension-types).
The limits in this document are local profile choices, not values assigned by
those references or a claim that security review has completed.
