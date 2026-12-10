# Cloche

A room on the internet where the conversations you have are between you and your people.

Cloche is end-to-end encrypted video calls in the browser, for up to 60 people in a room.
Nothing to install, and no account. The host makes a room, sends the link, and lets each guest
in. When everyone steps out, the room is gone. The public beta is at <https://getcloche.app>.

**Where we stand on security:** no outside security firm has audited Cloche yet. What we claim,
what backs each claim today, and what nobody has checked yet are all written down in
[`docs/security/CLAIMS-AND-EVIDENCE.md`](docs/security/CLAIMS-AND-EVIDENCE.md). Found a security
problem? Tell us the way [`SECURITY.md`](SECURITY.md) describes.

## How the room works

```text
browser ── HTTPS + WebSocket ── Caddy ── meet-signal ── private Colibri2 REST ── Jitsi Videobridge
   └────────────────────── SRTP carrying encrypted frames ─────────────────────────┘
```

| Path | What it does |
|---|---|
| `client/` | The web app (React, TypeScript, Vite, installable as a PWA), the call client (`app.js`) and the frame encryption worker (`crypto-worker.js`). |
| `mls-wasm/` | Group keys: MLS (RFC 9420) through OpenMLS 0.9, compiled to WebAssembly and run in the browser. One cipher suite: `MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519`. |
| `meet-signal/` | Go server: serves the web app, relays knocks, orders MLS messages as the delivery service, and sets up the bridge. Holds rooms in memory only; it has no database. |
| `jvb/` | Jitsi Videobridge configuration. The bridge forwards encrypted frames it cannot read. |
| `deploy/` | The beta's Caddy front door, the beta gate (`deploy/beta-gate/`, Telegram invitations) and the Compose overlays. |

The host's browser makes the room password and tucks it into the link, after the `#`. That part
of a link never reaches a server. A guest knocks with proof that they hold the password. The
host's browser checks the proof, and the host decides who comes in.

Before a frame of sound or picture leaves your device, your browser seals it with AES-GCM, under
keys taken from the room's current MLS epoch. The keys change whenever someone comes in or steps
out. A frame with no key, a bad tag or the wrong format is dropped. It is never shown, and never
sent in the clear. The frame format is written up at the top of `client/crypto-worker.js`.

Here's what we can't promise yet. The server that relays your call also serves the code that
holds the keys. A compromised server could serve code that leaks them, and there isn't yet a way
for you to check the code you're sent. That gap, and the others we know about, are in the claims
document.

## Run your own room

Install Docker. Copy `.env.example` to `.env` and set `JVB_ADVERTISE_IPS` to your machine's LAN
address, even for a call on one machine. Then:

```sh
docker compose up --build
```

Open <http://localhost:8080> in two or three browser windows, join the same room, and wave at
yourself. The Docker build compiles the Rust crate and the WebAssembly, so you don't need Rust,
Go or wasm-pack on your machine.

- The defaults are HTTP **8080** and media UDP **10000**; set `HTTP_PORT` and `JVB_PORT` in
  `.env` to move them. The HTTP port is published on every interface, for LAN use.
- Cameras need a secure context. `localhost` counts; anything else needs HTTPS. Behind a
  reverse proxy, set `TRUSTED_PROXIES` to its address so the room-creation limit sees real
  callers. meet-signal can also serve TLS 1.3 itself with `TLS_CERT_FILE` and `TLS_KEY_FILE`.
- There is no TURN server, so very restrictive networks may not connect.
- Keep the access log off on anything you put in front of meet-signal. The WebSocket address
  carries the room id, and no log should keep that.

## Check our work

```sh
npm ci
npm run typecheck
npm run test:shell        # the web app (Vitest)
npm test                  # the call client and the frame worker
npm run test:scripts      # the checks and tools
npm run check:privacy     # no identifying log lines; nothing but preferences in browser storage
npm run security:scan     # known vulnerabilities in what ships (needs govulncheck and cargo-audit)
(cd meet-signal && go vet ./... && go test -race ./...)
(cd mls-wasm && cargo test --features test-utils)
```

`npm run test:mls` runs the MLS integration tests against the Node build of the WebAssembly
(`scripts/build-wasm.sh`). The two workflows in `.github/workflows/` run all of this on every
pull request, and the Rust tests whenever `mls-wasm/` changes. `security.yml` also fuzzes the
parsers that read what strangers send, and runs every Monday.

## License

Cloche is free software under the GNU Affero General Public License v3.0 ([`LICENSE`](LICENSE)).
If you run a changed version for other people, the AGPL asks you to offer them its source too.
Third-party components and their licences are listed in
[`client/public/THIRD-PARTY-NOTICES.txt`](client/public/THIRD-PARTY-NOTICES.txt).
