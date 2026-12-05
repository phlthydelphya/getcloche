# Cloche: what we claim, and what backs it

**4 December 2026 · public beta · source: <https://github.com/phlthydelphya/getcloche>**

Cloche has **not yet been audited by an outside security firm.** This page lists each claim the
website makes, what backs it today, and what has not been checked. It is written to be handed to
anyone deciding whether to trust Cloche, and it changes when the code changes. The code is public
under the AGPL-3.0, so every file named here can be read. To report a security problem, write to
phlthyphresh@getcloche.app (`SECURITY.md`, `/.well-known/security.txt`).

Each claim carries one status:

- **Tested**: an automated test proves it, and it runs on every change.
- **Load-tested**: shown in a load test with browsers on cloud machines, not yet in a real call.
- **By design**: the code does it, and the evidence is the code itself; no test pins it on its own.
- **Not yet**: not proven, and said so on the website.

## The claims

### 1. Every sound and picture frame is sealed in your browser before it leaves

**Tested.** The frame worker (`client/crypto-worker.js`) seals each frame with AES-GCM under a key
taken from the room's current MLS epoch. Its 75 tests (`client/crypto-worker.test.cjs`) prove that:
nothing is sent before keys are installed; changing any authenticated byte drops the frame; a
plaintext frame, an old-format frame or a downgrade attempt is dropped and never retried in
another format; malformed lengths, unknown epochs and unknown senders are dropped and counted. A
randomized test flips every single bit of a sealed frame, one at a time, then adds 1,500 random
truncations, extensions and random frames: all 2,100-odd are dropped, none passes through. The
browser smoke runs real calls between several browsers and records each browser's drop counters
at every phase: frames that arrive before a browser has its keys are dropped and counted
(`notEnabled`), never shown; on the sending side, the worker's tests prove nothing is forwarded
before its keys are installed.

*Limit:* the frame envelope is Cloche's own design, in the style of SFrame but not RFC 9605 (see
"Not yet checked").

### 2. The keys are made in the browsers in the room; our servers never hold them

**By design, with tests.** Group keys come from MLS (RFC 9420) through OpenMLS 0.9, compiled to
WebAssembly and run in the browser (`mls-wasm/`). The signalling server orders the group's
changes as MLS's delivery service but has no group keys. 54 Rust tests and 29 MLS integration
tests (`scripts/mls.test.cjs`) cover the key schedule, joins, leaves and refusals; every browser
smoke room reaches the *Encrypted* state, which the client sets only from a verified key epoch.

*Limit, and the most important one:* your browser runs the code our server sends. Someone who took
over the server could send a version that leaks keys. Today that means trusting us; there is not
yet a way for you to check the code you are sent. The Transparency page says so.

### 3. A post-quantum key exchange

**By design.** The one MLS suite Cloche uses is
`MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519` (`mls-wasm/src/lib.rs`): ML-KEM-768, NIST's
post-quantum standard (FIPS 203), combined with X25519 by the X-Wing combiner. A call recorded
today stays sealed against a future quantum computer.

*Limits:* X-Wing and the MLS post-quantum suites are still IETF drafts. Signatures are classical
Ed25519, which matters only to an attacker with a quantum computer during the call itself.

### 4. The keys change whenever someone joins or leaves

**Tested.** Each join or leave starts a new MLS epoch, and the frame keys follow it. The MLS tests
cover it, and the 60-person load test (claim 10) measured every browser agreeing on the new epoch
within 558-792 ms after people left and came back.

### 5. The host lets each person in; the server cannot let anyone in by itself

**Tested.** A guest proves it holds the room password to the host's browser, which checks the
proof; the server only checks that a knock has the right shape and relays it. Tests include
`TestAGuestThatSkipsTheKnockGetsNoSeat`, `TestARefusedGuestGetsNoRoomState` and
`TestAdversarialKnockFuzzing`. The shape check (`validKnock`) is now fuzzed (see "Security work").

### 6. No logs of you

**Tested.** The front door (Caddy) throws its logs away, the video bridge's logging is switched
off, and the signalling server prints nothing that identifies you. `scripts/check-privacy.cjs`
fails the build if a server log line could carry an identifier; the log audits
(`scripts/log-audit.cjs`, `scripts/ws-auth-log-audit.cjs`) check a running stack's output after a
real call, and are run by hand.

*Limit:* this is about the code and the shipped configuration. Whether the operator runs that
configuration is a matter of trust until deployments can be verified.

### 7. No database; a room is gone when everyone leaves

**By design.** Rooms live only in the signalling server's memory. The room is deleted when the last
person leaves (`meet-signal/internal/signal/hub.go`), when the host ends it for everyone
(`directive.go`), and when the host's 45-second grace runs out with nobody inside (`waiting.go`).
There is no database to write to.

### 8. The site loads nothing from anyone else

**Tested, and enforced by the browser.** The page's Content Security Policy now allows scripts,
styles, images, fonts, workers and connections from Cloche's own address only, and forbids other
sites from framing it (`meet-signal/internal/site/spa.go`, pinned by `spa_csp_test.go`). A browser
probe through every page, the walkthrough, a real room and all five camera effects recorded no
policy violations.

### 9. Your browser keeps only your preferences

**Tested.** `scripts/check-privacy.cjs` fails the build if any code outside
`client/src/prefs.ts` touches browser storage; `scripts/storage-audit.test.cjs` checks it.

### 10. Up to 60 people in a room

**Load-tested.** 60 is the server's admission limit (`meet-signal/internal/focus/limits.go`). In a
load test on the same kind of server as the beta (Oracle A1, 8 ARM cores, 48 GB), 60 browsers on
cloud machines joined, talked, shared screens, left and came back, and every bar passed three runs
in a row: packet loss at the bridge at most 0.0011 %, at least 10 frames a second on screen even
in the worst moment, every joiner seeing video, keys agreed within a second. Across the last three
test sessions the 60-person run passed 6 times out of 9. The full record is in
`docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md`, section 19.

*Limits:* no real 60-person call has happened yet. One rare fault at that size, a video tile that
stays blank ("Finding 7"), is still unexplained. The beta server has the test server's 8 cores but
24 GB of memory instead of 48; a 20-person run used about 1.1 GB.

### 11. FIPS-validated cryptography in the signalling server

**By design, with a startup check.** The server is built with the Go Cryptographic Module v1.0.0
(CMVP certificate #5247) and refuses to start in any other mode. This covers that module only: the
encryption in your browser is not FIPS-validated.

## Security work done

- **Automated tests on every change (CI):** 977 web client tests, 480 core tests (including the
  frame worker), 204 script tests, 29 MLS tests, the signalling server's Go suite with the race
  detector and again in FIPS-only mode, and the beta gate's Go suite; the 54 Rust tests run
  whenever the MLS module changes. Two end-to-end browser smokes, real calls between several
  browsers, are run by hand before a deploy.
- **Known-vulnerability scans** (`npm run security:scan`, and in CI on every change and every
  Monday): `govulncheck` over both Go services at the Go release the images ship, `cargo audit`
  over the MLS module, `npm audit` over the shipped web packages. The first run, on 4 December,
  led to: Go 1.26.8 to 1.26.11 (12 reachable standard-library issues fixed, the FIPS gate passed
  again), `ctutils` and `curve25519-dalek` 5 updated in the post-quantum path, and `react-router`
  updated. What remains is accepted with a written reason
  (`scripts/security-scan.cjs`, `mls-wasm/.cargo/audit.toml`): code that is not compiled into the
  shipped WebAssembly, a P-256 path Cloche's suite never uses, a CPU backend WebAssembly never
  selects, and gorilla/websocket's mask-key randomness on a private connection that has no
  intermediaries.
- **Fuzzing:** the parsers that read what strangers send (the SDP answer, the knock, the first
  frame of every connection) have Go fuzz targets that check properties, not just crashes: about
  8.3 million inputs locally with no failure, and 30 seconds each in CI on every run.
- **Security headers:** the strict Content Security Policy above, `frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **Published source and a way to report problems:** the code is public under the AGPL-3.0. A
  disclosure policy (`SECURITY.md`) and `/.well-known/security.txt` (RFC 9116) name the contact;
  the weekly scan turns red a month before `security.txt` would lapse.
- **AI-assisted code reviews,** September to October 2026, by models from several vendors
  (Gemini, ChatGPT, Antigravity, Claude). Their findings are recorded in `docs/evidence/ai-review-*`,
  and each record says which findings were confirmed in the code. These are useful, and they are
  not a human audit.

## Not yet checked

- **No outside human security audit.** The auditor's packet
  (`docs/security/CLOCHE-AUDITOR-SPEC-PACKET.md`) is ready for one.
- **The code you are sent cannot yet be verified** (claim 2's limit).
- **The frame envelope is Cloche's own.** Moving to standard SFrame (RFC 9605), keyed from the MLS
  exporter, would replace custom code with an analysed construction and shrink any review.
- **The MLS module's handling of incoming messages is not fuzzed** (the Rust side).
- **No real 60-person call yet,** and Finding 7 is open (claim 10).

## What comes next

1. An outside review of the crypto core: the MLS integration, the frame envelope and the knock
   proof, scoped by the auditor's packet.
2. Standard SFrame (RFC 9605) for the frame envelope: planned.
3. A way to check the code you are sent: published build hashes and reproducible builds.
4. Applying to free audit programmes for open-source security software, now that the code is
   public.
