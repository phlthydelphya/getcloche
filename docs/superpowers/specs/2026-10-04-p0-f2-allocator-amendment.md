# P-0 media v2, amendment F2: serial issuance moves into the MLS client

Status: **RULED, option A**, 2026-10-04, by the Co-PM with the owner's endorsement, relayed by
JPM. The ruling's terms: choose A; bind `frame_suite` into the key derivation and regenerate the
four test vectors once (closes G1); keep the contract and the implementation aligned; P1 is a
wording fix (section 6); P3 accepted (one worker per serial stays a JavaScript-enforced
invariant, section 2); P4 and P5 recorded as low-severity follow-ups, not merge blockers. The
board entry is latch pm's to write. Not implemented.
Second review: `b12cc6a:docs/evidence/ai-review-2026-09-25/p0-contract-review-gemini-0631700.md`
(APPROVE WITH FINDINGS; G1 at `:42,:81`; VETTED by JPM on machine-1, 2026-10-04 02:2x EDT).
Amends: `docs/superpowers/specs/2026-09-24-p0-media-v2-contract.md` at `0631700` (the contract)
and `docs/superpowers/specs/2026-09-24-p0-sender-nonce-design.md` at `0631700` (the nonce design),
both on `origin/lane-a/p0-simulcast-spike`.
Origin: finding F2 (Medium) of the independent review at
`a7b1e32:docs/evidence/ai-review-2026-09-25/p0-contract-review-claude-0631700.md:29-33`.
Board state at the time of writing: F2 unruled; "its lane ownership waits for its own review
package" (`docs/superpowers/plans/2026-09-20-rc1.md:595`, owner, 2026-09-25 23:52 EDT).
Superseded by the ruling above.
Lane: red (encryption core). Touches `mls-wasm/` (lane B) and the client worker path (lane A).

## 1. The decision asked for

Rule one of:

- **A, adopt (recommended).** The worker-serial counter and the sender root for self move
  into the WASM `LatchClient`. JavaScript can obtain a serial only by asking WASM to issue one,
  and can obtain a sender key only for a serial WASM issued, at the committed epoch.
- **B, keep.** The counter stays in the JavaScript `MediaAuthority` as the contract has it.
  The guarantee stays a set of implementation obligations (contract lines 100-104).

The rest of this package specifies A so the review sees the exact change.

## 2. What A guarantees, and what it does not

Guaranteed by construction under A:

- A serial number is issued at most once per live MLS client. The counter has no existence
  apart from the MLS state and dies with it.
- No sender key for self can be derived outside WASM, because the self root is never exported.
- The recovery state "authority missing but MLS object survives" (contract line 220) cannot
  occur. The authority is the MLS client.

Still JavaScript's duty under A, unchanged from the contract:

- One serial's key goes to exactly one worker. WASM cannot see which worker a key is posted
  to. The bootstrap rule at contract lines 100-103 (one bootstrap per worker, a second is
  fatal, a new worker gets a new serial) remains the control, and remains an obligation.
- The receive roots of every other member still reach JavaScript, because the worker must
  derive their keys to decrypt. Only the self root is withheld.

Not claimed: containment of hostile same-origin script. WASM linear memory is reachable from
page JavaScript. That statement is **UNVERIFIED** in this repository and nothing in A rests on
it; A defends against bugs, not attackers who already run code in the page.

## 3. Amendment text

### 3.1 Contract §1, the descriptor (lines 49-54)

Before: `media_epoch_descriptor(group_id)` returns "committed epoch, context hash, self leaf,
exact roster, and the 32-byte sender roots for that roster".

After: it returns committed epoch, context hash, self leaf, exact roster, and the 32-byte
sender roots **for every leaf except self**. The self root `R` is computed inside WASM and never
serialized.

### 3.2 Contract §1, new WASM exports

```text
allocate_sender_key(group_id) -> { serial: u32, key: bytes[16] }
sender_key(group_id, serial: u32) -> bytes[16]
retire_sender_serial(group_id, serial: u32)
```

- `allocate_sender_key` checks v2 capabilities and the committed state exactly as the
  descriptor does, then consumes `next_serial` (initially 0, `< 2^32` or fails closed), derives
  `K` for `(committed context, E, self leaf, serial, frame_suite)` per §1 as amended in 3.8,
  records the serial as live, and
  returns both. The increment happens before any value is returned; a failure after the
  increment still burns the serial.
- `sender_key` returns `K` for the **current committed epoch** only, and only for a serial that
  is live (issued by this client and not retired). Any other input fails closed: unissued,
  retired, or a request naming an older epoch (there is no epoch argument; the epoch is always
  the committed one). This is how a surviving worker re-keys on an epoch change while keeping
  its serial and counter (contract lines 112-114, 140-141).
- `retire_sender_serial` marks a serial dead. It is called when a worker is terminated or its
  bootstrap fails. A retired serial is never live again. Retirement is idempotent.
- There is no export that returns `R`, sets `next_serial`, or accepts a caller-chosen serial.

### 3.3 Contract §2, ownership (lines 86-91)

Before: "Create one private `MediaAuthority` with each live `LatchClient`... The authority
owns `nextWorkerSerial`..."

After: the serial counter and the live-serial set are fields of the WASM `LatchClient`.
`MediaAuthority` remains as the JavaScript owner of workers, ports and the transition
generation, but holds no serial state and cannot mint a serial. `allocateWorker()` calls
`allocate_sender_key`, creates the Worker and MessageChannel, transfers the port, and posts the
bootstrap (serial, no key) and then the install (key) on that port. On any failure after
`allocate_sender_key` returned, it calls `retire_sender_serial`.

### 3.4 Contract §2, install (lines 112-114)

Before: "The worker derives/imports a non-extractable AES key."

After: the main thread obtains `K` from `allocate_sender_key` or `sender_key` and posts it on
the worker's port. The worker imports it non-extractable. The worker never receives a root and
never derives a send key. Receive-key derivation in the worker is unchanged.

### 3.5 Contract §4, recovery table (lines 216-222)

- Row "Worker dies; authority and MLS survive": add "retire the dead worker's serial" before
  "burn a fresh serial", which now means `allocate_sender_key`.
- Row "Worker bootstrap/install fails": add "retire the serial".
- Row "Authority missing but MLS object survives": **delete**. The state is unreachable.
- Row "Socket reconnect; MLS/authority/worker intact": unchanged.

### 3.6 Nonce design, proof premise (line 196)

Before: "This proof depends on the single-authority binding, correct bootstrap/install gates..."

After: "This proof depends on serial issuance living inside the MLS client (so a serial is
issued at most once per live client), correct bootstrap/install gates (so one serial's key
reaches one worker)..." The rest of the sentence is unchanged.

### 3.7 What does not change

The nonce `leaf || worker_serial || frame_counter`, the header `H`, the footer, the AAD, the key
identity `(context_hash, E, L, worker_serial, frame_suite)`, the budget's "new epoch, new
budget, same counter" rule, the receive-side caches, the 0xFF02 capability, and every
persistence rule. A worker keeps its serial for its whole life, as today. The one derivation
change is 3.8, which applies to send and receive keys alike.

### 3.8 Contract §1, bind the frame suite (G1, ruled with A)

Before (line 35): `worker_info = ASCII("LMW2") || u32(worker_serial)`.

After: `worker_info = ASCII("LMW2") || u32(worker_serial) || u8(frame_suite)`, with
`frame_suite` the value the header carries at offset 1 (exactly 1 today). The budget key on
line 136 becomes `(context_hash, E, L, worker_serial, frame_suite)`, matching the identity on
line 62. `C` and `R` are unchanged; the suite binds at the worker-key step so one sender root
still serves every suite and serial.

This changes every derived `K`, so the four frozen vectors in
`docs/evidence/p0-simulcast-spike/media-v2-vectors.json`, the Node reference
(`media-v2.reference.cjs`, `media-v2.reference.test.cjs`) and the Python verifier
(`verify-media-v2.py`) are regenerated and re-run **once**, together with the F2
implementation, and their new SHA is recorded on the board. Receivers derive the same `K` from
the suite byte in the authenticated header, so a frame whose suite byte is altered fails
authentication under the correct key rather than decrypting under a wrong one.

What this does not do: it does not enable a second suite. The capability body `02 01` (line 71)
and the header check "exactly 1" (line 165) still reject anything but suite 1. The binding is a
guard for a future suite and a consistency fix for lines 62 and 136, rated Low by the vetting
(JPM), Medium by the second review.

## 4. Why A over the alternative resolution of the epoch gap

The review's one-call shape (`allocate_sender_key` only) cannot re-key a surviving worker at a
new epoch once the self root is withheld. Two resolutions were considered:

- **A fresh serial per epoch.** Rejected here. It breaks "no install changes the worker serial"
  (contract §2), changes what the header's `worker_serial` means, burns serials at commit rate,
  and splits the "worker dies" row into two reasons for burning a serial.
- **A key lookup for an issued serial at the committed epoch** (`sender_key`). Chosen. It adds
  one key-reissue path, constrained to live serials and the committed epoch, and leaves §3, the
  budget and the receive side untouched.

## 5. Tests the implementation must bring (failing first)

1. Rust: `allocate_sender_key` twice on one client returns distinct serials; the second
   serial is the first plus one; the counter cannot be set from outside the crate.
2. Rust: `sender_key` for an unissued serial fails; for a retired serial fails; for a live
   serial at the committed epoch returns the same bytes as the regenerated reference vectors
   (`docs/evidence/p0-simulcast-spike/media-v2-vectors.json` at the SHA recorded per 3.8)
   for that serial.
3. Rust: after a commit, `sender_key(serial)` returns a different key than before the commit,
   and no export returns the pre-commit key.
4. Rust: the descriptor carries no root for the self leaf; roots for other leaves still match
   the vectors.
5. Rust: `allocate_sender_key` at `next_serial = 2^32 - 1` succeeds, the next call fails closed,
   and `next_serial` does not wrap.
6. Rust: dropping the `LatchClient` drops the counter; a new client starts at 0 under a
   different group context (different key domain, so no collision).
7. App: worker termination calls `retire_sender_serial`; a later `sender_key` for that serial
   fails; the replacement worker's serial differs.
8. App: the existing collision reproducer `c4a970c:client/crypto-worker.p0.test.cjs` goes
   green under the new install path.
9. Rust and Python: with everything else equal, `frame_suite` 1 and a test-only value 2 derive
   different `K`; the Python verifier recomputes the regenerated vectors from the RFC exporter
   and HKDF independently of the Node reference (3.8).
10. Worker (R1, worded as a header-check drop): a frame whose header suite byte is altered after
    encryption (any value other than 1) is dropped by the header check before any key is derived
    (contract: the receiver validates version/suite/codec/prefix first); it is never tried under
    another key. No test-only suite 2 is accepted on the wire; suite 2 appears only in test 9, as a
    key-derivation input.

Named mutations, each to be killed by one of the above: return a serial without incrementing;
increment after returning; answer `sender_key` for an unissued serial; answer for a retired
serial; include the self root in the descriptor; accept a caller-supplied serial; wrap at
`2^32`; skip retirement on worker death; omit `frame_suite` from `worker_info`; charge the
budget by a key that omits `frame_suite`.

## 6. Review questions

- Is `retire_sender_serial` worth its surface, or is "never live again" acceptable as a
  JavaScript-side rule with the WASM set tracking only issuance? Retirement is what lets WASM
  refuse a dead worker's key being handed to a new one; without it that stays JavaScript's duty.
- Should `sender_key` be rate-limited or counted, given it is a reissue path? The budget is per
  key, not per call, so repeated lookups do not change nonce safety.
- F3 interaction: none. `L` in the header remains a key selector, not a sender proof.
- Lane B: the three exports and the descriptor change are the whole `mls-wasm/` footprint.
  OpenMLS `export_secret` is already called (`mls-wasm/src/lib.rs:851` at `01a0419`).
  `MlsGroup::export_group_context()` exists in OpenMLS 0.9.0 (`src/group/mls_group/mod.rs:1127`,
  per the first review) but is **not yet called** anywhere in `mls-wasm/src/`; it is one new
  call. (P1 of the ruling corrected the earlier wording "already used".)

Disposition of the ruling's other points: P3, one worker per serial stays a JavaScript-enforced
invariant, accepted as section 2 states it. P4 and P5 are recorded by the Co-PM as low-severity
follow-ups and are not merge blockers; their text is in the Co-PM's directive of 2026-10-04 and
is not reproduced here.

## 7. Evidence

| Fact | Where |
|---|---|
| Counter and `MediaAuthority` live in JavaScript; guarantee is an implementation obligation | contract `:86-104` |
| Descriptor hands JavaScript the self root; worker derives the key | contract `:49-54`, `:112-114` |
| Serial persists across epochs; new epoch gets a new budget, same counter | contract `:140-141` |
| Recovery row that becomes unreachable | contract `:220` |
| "By construction" rule and the single-authority premise | nonce design `:30`, `:196` |
| F2 text and recommendation | review `a7b1e32:...p0-contract-review-claude-0631700.md:29-33` |
| F2 unruled, its own review package | board `:595` |
| OpenMLS calls already in use | `mls-wasm/src/lib.rs:851` (`export_secret`) at `01a0419` |

Housekeeping: docs only; no production file changed; LF line endings.
