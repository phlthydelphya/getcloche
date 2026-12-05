# S1b post-merge review: R3-H1

- Reviewer: Codex independent review
- Date: 2026-09-23
- Reviewed SHA: `a61c9b49bd5db5e8eb4e98cafb50afdbb7febe9e`
- Branch at review: `fix/s1b-review-f1-f2`
- Evidence log: `artifacts/r3-h1-review-a61c9b4-2026-09-23.log`

## Verdict

**R3-H1 is RESOLVED at the reviewed SHA. R3-L2 closes.** No new R4 findings were found.

R3-L1 remains open and outside this review's scope. The supplied browser-smoke artifact was inspected, but the browser smoke was not rerun because the directive prohibited browser/load runs.

## Findings

| ID | Severity | Status | Finding |
|---|---:|---|---|
| R3-H1 | High | Resolved | Both guest-controlled X25519 public keys are trial-sealed before an Add proposal can enter the commit builder. Rejected keys are guest-coded, and the group remains usable. |
| R3-L2 | Low | Closed | A dedicated negative test prevents classifying arbitrary `CreateCommitError::LibraryError` values as guest faults. |
| R3-L1 | Low | Open | Not reviewed; the specification-registry issue remains separate. |

## Review questions

### 1. Does the fix reject the exploit as found?

Yes. `add_member_inner` parses, validates, and checks identity first, then trial-seals to both the KeyPackage init key and leaf encryption key before calling `commit_builder` or `propose_adds` (`mls-wasm/src/lib.rs:906-944`). A failed trial maps to `AddMemberError::Guest`, whose JS conversion uses the stable guest-error prefix (`mls-wasm/src/lib.rs:19`, `mls-wasm/src/lib.rs:164-168`).

The zero-init regression test first proves the re-signed KeyPackage passes identity preflight, then requires a guest-coded rejection, unchanged epoch and roster, and a successful subsequent valid join with matching media keys (`mls-wasm/src/lib.rs:1084`). The real-MLS admission test independently requires the `incompatible-client` decision, unchanged state, and successful next admission (`client/src/admission/host.realmls.test.ts:238`). The targeted real-MLS file passed 6/6.

Mutation M1 removed the init-key trial. The Rust feature suite then failed specifically at the zero-init regression test, with the original fatal Welcome-encryption path. Restoring the trial restored the suite.

### 2. Is the new leaf-encryption-key case faithful and necessary?

Yes. The test helper mutates the leaf encryption key and calls the OpenMLS Frankenstein `resign` operation (`mls-wasm/src/lib.rs:503-507`), which re-signs both the leaf and the enclosing KeyPackage in OpenMLS 0.9.0 (`openmls-0.9.0/src/test_utils/frankenstein/key_package.rs:29-40`). It therefore models an authenticated malicious package rather than a signature-corruption case.

An independent pre-fix probe temporarily removed the leaf trial: the re-signed zero-leaf package passed identity checking and its first Add succeeded, poisoning the tree; the next valid Add failed fatally. The permanent Rust and real-MLS tests require rejection before insertion, unchanged group state, and a successful following join (`mls-wasm/src/lib.rs:1126`, `client/src/admission/host.realmls.test.ts:301`). Mutation M2 killed both expectations. This case is necessary and is not redundant with the init-key case.

### 3. Is trial sealing equivalent to the real failing paths for malformed X25519 keys?

Yes for the key-validity class under review. `trial_hpke_seal` uses `CIPHERSUITE.hpke_config()` and the provider's `hpke_seal` (`mls-wasm/src/lib.rs:189-204`). OpenMLS Welcome encryption and tree-path encryption call the same provider primitive through `encrypt_with_label` (`openmls-0.9.0/src/ciphersuite/hpke.rs:123-161`, `openmls-0.9.0/src/treesync/treekem.rs:206-252`, `openmls-0.9.0/src/treesync/node/encryption_keys.rs:33-65`).

The pinned provider is `openmls_rust_crypto 0.6.0` with `hpke-rs 0.7.0` and `hpke-rs-rust-crypto 0.7.0` (`mls-wasm/Cargo.lock:762-827`, `mls-wasm/Cargo.lock:1385-1408`). Its seal path is provider `hpke_seal` -> HPKE sender setup -> DHKEM encapsulation -> X25519 DH (`openmls_rust_crypto-0.6.0/src/provider.rs:506-523`, `hpke-rs-0.7.0/src/lib.rs:524-544`, `hpke-rs-0.7.0/src/dh_kem.rs:113-128`). The Rust crypto provider rejects a wrong-length public key or an all-zero shared secret (`hpke-rs-rust-crypto-0.7.0/src/lib.rs:86-110`). Those checks occur before the differing label or plaintext can matter.

The independent probe covered 14 encodings: all canonical low-order X25519 u-coordinates, their relevant noncanonical aliases, and high-bit variants. Every unusable encoding was guest-rejected. A noncanonical encoding equivalent to basepoint 9 was accepted, as required by [RFC 7748](https://www.rfc-editor.org/rfc/inline-errata/rfc7748.html); it is usable in both the trial and actual paths. A full re-signed package using nonzero low-order `u = 1` also passed identity preflight, was guest-rejected, and left epoch and roster unchanged. The fixture set was checked against the [BoringSSL/Wycheproof X25519 vectors](https://boringssl.googlesource.com/boringssl/%2B/6e678eeb/third_party/wycheproof/x25519_test.txt?autodive=0%2F%2F).

### 4. Is the check placed before mutation, and is it side-effect free?

Yes. Both trials occur before `commit_builder`, `propose_adds`, staging, merging, or serialization of updated group state (`mls-wasm/src/lib.rs:916-953`). Between the trials is only extraction and TLS serialization of the already parsed leaf encryption key (`mls-wasm/src/lib.rs:209-213`, `mls-wasm/src/lib.rs:932-937`).

The HPKE object seeds an independent temporary RNG from `SysRng`; it does not consume the Latch provider's group RNG or write provider storage (`hpke-rs-rust-crypto-0.7.0/src/lib.rs:292-306`). The ciphertext is discarded. The unchanged-epoch/roster assertions and subsequent successful joins exercise the required state-safety property.

### 5. Can another guest-controlled HPKE public key reach an accepted commit path?

No such route exists in the current architecture. The WASM commit-producing exports are host setup, Add, join-from-Welcome, process-message, and member removal; there is no guest self-update API (`mls-wasm/src/lib.rs:577-775`). Standalone proposals received by `process_message` are not stored, and staged commits are policy-checked before merge (`mls-wasm/src/lib.rs:665-717`).

The client rejects every Update proposal/commit and rejects non-host Adds; after the host leaves it accepts removal-only commits (`client/app.js:126-145`, `client/app.js:189-214`). The signal service permits only the ready host authority to send MLS commits/proposals and Welcomes, and only host authority can fetch KeyPackages (`meet-signal/internal/signal/ws.go:197-221`, `meet-signal/internal/signal/keypackages.go:79-103`). Rejoins therefore return through the host's checked `add_member` path. No additional accepted guest-controlled HPKE-key entry point was found.

### 6. Is guest/fatal classification still narrow?

Yes. The existing commit-build classifier remains an explicit allow-list and still excludes `CreateCommitError::LibraryError` (`mls-wasm/src/lib.rs:172-185`). Only a failure of one of the two key-specific trial seals is directly mapped to Guest. The R3-L2 test constructs a genuine library error and asserts that the classifier rejects it (`mls-wasm/src/lib.rs:1168`). Mutation M4 widened the classifier to all library errors; that test failed. Mutation M3 changed trial failures to Fatal; both malformed-key tests failed.

At the JS boundary, only errors bearing the stable prefix are converted into `GuestKeyPackageError`; uncoded failures remain fatal (`client/src/admission/host.ts:45-60`, `client/src/admission/host.test.ts:161-166`, `client/app.test.cjs:959-966`).

### 7. Are test-only helpers excluded from production WASM?

Yes. `test-utils` is an explicit Cargo feature that enables OpenMLS test utilities (`mls-wasm/Cargo.toml:11-21`). All malicious-package constructors are feature-gated. The production shell scripts and signal-service Dockerfile invoke featureless WASM builds (`scripts/build-wasm.sh:4`, `scripts/build-wasm.ps1:4`, `meet-signal/Dockerfile:1-7`).

Independent featureless web-WASM inspection found 33 exports and no test/frankenstein/zero-key exports. The test-utils Node build had 55 exports and exactly the three intended package helpers. Its feature-only dependency additions traced through `openmls/test-utils`; no runtime dependency version change was found.

### 8. Do independent tests and mutations substantiate the result?

Yes. At the pinned SHA, independent runs passed: locked Cargo check; Rust suites with and without `test-utils` (8 and 5 tests); Node and featureless web WASM builds; 97 client tests; 12 MLS tests; 9 script tests; 194 shell tests; TypeScript checking; the 6-test real-MLS admission file; Go race tests (134 across four packages); and Go vet. Each of four mutations was killed by the intended regression test. Detailed commands and counts are in the evidence log.

The supplied browser-smoke artifact was pinned to the reviewed SHA and image digest, contained eight PASS stages, contained no panic/fatal marker, recorded teardown completion, and contained no private-LAN IPv4 address. This is artifact inspection, not an independently rerun smoke.

## What was not checked

- No browser smoke, soak, or capacity run was started; the review directive prohibited browser/load runs.
- No exhaustive fuzzing of every malformed KeyPackage field was performed; the independent enumeration targeted the X25519 low-order/noncanonical class relevant to R3-H1.
- OS entropy failure and unrelated internal HPKE/configuration faults were not fault-injected.
- R3-L1 was not adjudicated.

## Recommendation

Accept the fix at `a61c9b49bd5db5e8eb4e98cafb50afdbb7febe9e`. The Co-PM can mark R3-H1 resolved and R3-L2 closed; this also removes the R3-H1 blocker inherited by R2-H1. No R4 follow-up is required from this review.
