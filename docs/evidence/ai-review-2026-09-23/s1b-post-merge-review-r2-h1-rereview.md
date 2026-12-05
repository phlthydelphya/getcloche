# R2-H1 round-2 re-review

**Verdict: NOT RESOLVED.**

**Reviewer:** ChatGPT 6 Astra Daybreak Blue  
**Target:** `2d2b626e19f76b8df3b0ef8d88cdfecb48d3f456`  
**Date:** 2026-09-23

The capability-mismatch example from H-1 is contained correctly, but the same
guest-controlled boundary still has a reachable fatal path. A KeyPackage whose
X25519 `init_key` is 32 zero bytes passes `verify_key_package_identity`, then
fails while OpenMLS builds the Welcome with
`CreateCommitError::LibraryError`. That variant is outside the allow-list, so
the error remains fatal and `hostKnock` ends the host session. The original
room-freeze impact therefore remains reachable under the same room-secret and
host-click preconditions.

## Questions from the directive

### 1. Is the original failure scenario closed?

**The specific missing-`0xFF01` scenario is closed; H-1 as a security property
is not.**

`add_member_inner` maps `InsufficientCapabilities` to a guest error before
`stage_commit` or `merge_pending_commit` (`mls-wasm/src/lib.rs:172-185,
858-883`). The host snapshots epoch and roster, catches only
`GuestKeyPackageError`, checks that both are unchanged, and emits one
`incompatible-client` decision (`client/src/admission/host.ts:198-217`). The
real-WASM test uses an identity-valid package without the required capability,
checks the unchanged epoch/roster, and admits a later valid guest
(`client/src/admission/host.realmls.test.ts:179-231`). I independently rebuilt
the Node package and verified the relevant suites at this SHA.

The byte mutation in question 2 reaches a different build error that is not
contained, so this does not close the broader finding.

### 2. Can guest-chosen bytes reach an error outside the allow-list?

**Yes.** The independently reproduced input is:

- start with a valid, identity-matching KeyPackage that advertises Latch's
  required capability;
- replace its 32-byte X25519 `init_key` with 32 zero bytes; and
- re-sign the KeyPackage TBS with that synthetic guest's signing key. The
  enclosed leaf and its signature remain unchanged.

OpenMLS 0.9.0 verifies the leaf and KeyPackage signatures and checks only that
the init and leaf encryption keys differ; it does not validate that the init
key is a usable X25519 public key
(`openmls-0.9.0/src/key_packages/key_package_in.rs:136-203`). The mutated
package therefore passes Latch's identical preflight
(`mls-wasm/src/lib.rs:462-470`). During Welcome construction, OpenMLS encrypts
group secrets to that init key
(`openmls-0.9.0/src/group/mls_group/commit_builder.rs:1055-1106` and
`openmls-0.9.0/src/treesync/treekem.rs:202-252`). The RustCrypto X25519 backend
rejects the resulting all-zero shared secret
(`hpke-rs-rust-crypto-0.7.0/src/lib.rs:86-109`). OpenMLS surfaces this as
`CreateCommitError::LibraryError`
(`openmls-0.9.0/src/group/errors.rs:402-405`). The mutation observed:

`Fatal("InternalLibraryError: ... Error while encrypting group secrets ...")`.

The production classifier accepts only selected nested
`ProposalValidationError` values (`mls-wasm/src/lib.rs:172-185`), so this error
has no guest prefix (`mls-wasm/src/lib.rs:164-168`), is not converted by the JS
adapter (`client/src/admission/host.ts:45-60`), escapes `letIn`, and reaches
`failSession` (`client/app.js:759-770, 925-931`). This is the original host-kill
shape.

For the other named stages:

- `propose_adds` is infallible and only appends the supplied Add
  (`openmls-0.9.0/src/group/mls_group/commit_builder.rs:294-300`).
- `load_psks` loads only PSK proposals; the guest input contributes an Add, not
  a PSK (`openmls-0.9.0/src/group/mls_group/commit_builder.rs:486-508`). A
  storage/PSK failure is independent local state and correctly stays fatal.
- `consume_proposal_store(false)` means the build validates this one locally
  created Add rather than stored proposals (`mls-wasm/src/lib.rs:858-864`;
  `openmls-0.9.0/src/group/mls_group/commit_builder.rs:709-740`).
- The reproduced invalid-init-key failure occurs inside `build`, before
  `stage_commit`. `stage_commit`'s fallible operations are pending-state
  persistence and framing (`openmls-0.9.0/src/group/mls_group/commit_builder.rs:1242-1283`);
  those remain fatal.

### 3. Is the allow-list too wide?

**No current allow-listed variant was found to misclassify a host fault.** With
the proposal store excluded and exactly one Add appended, the nested
`DuplicateSignatureKey`, `DuplicateEncryptionKey`,
`InitEncryptionKeyCollision`, `InsufficientCapabilities`,
`InvalidAddProposalCiphersuiteOrVersion`, and `LeafNodeValidation` checks all
read the guest's Add against the group
(`openmls-0.9.0/src/group/public_group/validation.rs:197-331, 338-405`).
`DuplicateInitKey` is unreachable with one Add, but classifying it has no
current host-fault path. Errors in the forced host self-update use the outer
`CreateCommitError::LeafNodeValidation` variant
(`openmls-0.9.0/src/group/mls_group/commit_builder.rs:903-930`), which is not
allow-listed.

The allow-list is instead too narrow because of the reachable `LibraryError`
above. Broadly adding `LibraryError` would be unsafe: it also represents local
crypto/serialization faults. The epoch/roster check would then be the only JS
barrier, and a pre-stage local fault leaves both values unchanged.

### 4. Is the epoch/roster check sound?

**Yes for errors correctly classified as guest-controlled.** Those proposal
validation errors occur during `build`, before OpenMLS installs a pending
commit or merges it (`mls-wasm/src/lib.rs:865-883`). The epoch detects every
normal MLS state transition, and the sorted NUL-delimited roster detects a
membership change; client IDs cannot contain NUL because the server restricts
them to `[A-Za-z0-9_-]{1,64}` (`meet-signal/internal/signal/ws.go:21`). A
concurrent successful admission therefore makes a later guest rejection fatal
rather than allowing the host to continue on an unchecked state. The integrity
test exercises that outcome (`client/src/admission/host.test.ts:168-182`).

This check does not help the invalid-init-key path because that error is never
converted to `GuestKeyPackageError` and never reaches the check.

### 5. Is decision code `0x04` sound?

**The implementation is sound, with two qualifications.** `0x04` is distinct
from `0x01`-`0x03`, and the decision byte is a fixed final field under
`LP("latch/decision/v1")` (`client/src/admission/decision.ts:25-50`). A tag for
one decision does not verify as another
(`client/src/admission/decision.test.ts:31-46`).

It is host-only by the honest server's routing authority, not cryptographically
host-only. Every holder of the room secret derives `K_admit`; the code itself
states that a valid tag proves possession of S, not current membership
(`client/src/admission/decision.ts:6-13`; `client/src/admission/keys.ts:21-49`).
The server accepts an outcome only from `room.Host`
(`meet-signal/internal/signal/waiting.go:148-161`). Under the stated honest-server
model, another guest cannot route its otherwise valid tag to the target guest.

On version skew, an older guest ignores the unknown decision before tag
verification (`eb138df:client/src/admission/guest.ts:267-335`). The server then
closes the waiting connection, so the old client treats it as a drop, performs
its one automatic re-knock, and ultimately returns to the gate rather than
accepting a false outcome (`client/app.js:622-651, 675-704`). This is safe but
loses the specific incompatible-browser message.

The canonical design amendment has a documentation defect: it adds the
`incompatible-client` row but section 1.2 still assigns bytes only through
`password = 0x03` (`b97320e:docs/superpowers/specs/2026-09-21-s1b-admission-design.md:73-78,525-529`).

### 6. Does `incompatible-client` preserve the password retry budget?

**Yes.** The server increments `passwordFails` only for `DecisionPassword`,
then deletes the waiting entry and KeyPackage for all three terminal host
decisions (`meet-signal/internal/signal/waiting.go:175-192`). The dedicated test
asserts zero failures plus closure and cleanup
(`meet-signal/internal/signal/waiting_test.go:363-388`). It ran inside the
independent `go test -race -count=1 ./...` pass.

### 7. Can a secret holder repeatedly re-knock with bad packages?

**Yes, sequentially.** `incompatible-client` spends no password retry budget,
and each terminal decision deletes the prior waiting entry. The caller/room
caps limit concurrent waiting entries to 2/8, not repeated sequential knocks
(`meet-signal/internal/signal/waiting.go:8-12, 95-144, 184-192`). For failures
that are correctly contained before staging, this does not move the epoch,
change the roster, or consume the password budget. It is a host-prompt and CPU
nuisance requiring possession of S and repeated host approval, so it is Low on
its own. The invalid-init-key path in R3-H1 is different: one approved knock is
enough to retain the High room-freeze impact.

## New findings

| ID | Severity | Status | Finding |
|---|---|---|---|
| R3-H1 | High | **OPEN** | A re-signed KeyPackage with a 32-byte all-zero X25519 init key passes identity preflight and fails Welcome encryption as `CreateCommitError::LibraryError`; the error escapes containment and ends the host session. |
| R3-L1 | Low | **OPEN** | Canonical amendment `b97320e` adds `incompatible-client` but leaves section 1.2's decision-byte registry at `0x01`-`0x03`; the implemented `0x04` wire value is not recorded there. |
| R3-L2 | Low | **OPEN** | The native Rust suite does not kill broadening `guest_controls_add_build_error` to accept every `CreateCommitError::LibraryError`; all 5 tests still pass, leaving the classifier boundary without a negative Rust test. |

### R3-H1 detail

The mutation is an executed exploit of the original trust boundary, not only a
source inference. It uses a self-signed package for a synthetic identity, so it
satisfies the same attacker capabilities as H-1. The package passes the
preflight, reaches OpenMLS Welcome encryption, and returns an unprefixed fatal
error. The JS host catches only prefixed guest rejections, so the Let-in promise
rejects and `failSession` tears down the host. Severity remains High for the
same whole-room impact as H-1; Medium remains defensible only if the room-secret
and host-click preconditions are weighted more heavily.

## What I did not check

- I did not run a browser smoke or any load test, as the directive forbids it.
  I inspected the existing smoke artifact only: its header names this SHA and
  an image digest, it contains 8 `PASS:` lines, and it contains zero private-LAN
  IPv4 matches. That is artifact inspection, not an independently rerun smoke.
- I did not build and execute an old browser client. Version-skew behavior is a
  source-level trace against `eb138df`.
- I did not enumerate every possible malformed HPKE public key after the
  all-zero X25519 init key established a reachable outside-allow-list variant.
- The test-only KeyPackage helper remains excluded from browser builds; the
  three browser build files contain zero `test-utils` matches.

Full command, mutation, and restore evidence is in
`artifacts/r2-h1-rereview-2d2b626-2026-09-23.log`.
