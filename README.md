# Cloche

End-to-end encrypted video calls in the browser, for rooms of up to 60 people. Nothing to
install and no account: the host makes a room, sends the link, and lets each guest in. Public
beta at <https://getcloche.app>.

**Security status:** Cloche has not been audited by an outside security firm. What it claims,
what backs each claim today, and what has not been checked yet is in
[`docs/security/CLAIMS-AND-EVIDENCE.md`](docs/security/CLAIMS-AND-EVIDENCE.md). To report a
security problem, see [`SECURITY.md`](SECURITY.md).

## How it works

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

The host's browser makes the room password and keeps it in the link after the `#`, which never
reaches a server. A guest knocks with a proof that it holds the password; the host's browser
checks it and the host decides. Each browser seals every audio and video frame with AES-GCM
under keys taken from the room's current MLS epoch before the frame leaves it; the keys change
whenever someone joins or leaves. A frame with no key, a bad tag or the wrong format is dropped,
never shown or sent in the clear. The frame format is documented at the top of
`client/crypto-worker.js`.

The server that relays the call also serves the code that holds the keys. A compromised server
could serve code that leaks them; there is not yet a way for you to check the code you are sent.
That and the other known gaps are listed in the claims document.

## Run it

Install Docker. Copy `.env.example` to `.env` and set `JVB_ADVERTISE_IPS` to your machine's LAN
address, even for a call on one machine. Then:

```sh
docker compose up --build
```

Open <http://localhost:8080> in two or three browser windows and join the same room. The Docker
build compiles the Rust crate and the WebAssembly; no local Rust, Go or wasm-pack is needed.

- The defaults are HTTP **8080** and media UDP **10000**; set `HTTP_PORT` and `JVB_PORT` in
  `.env` to move them. The HTTP port is published on every interface, for LAN use.
- Cameras need a secure context. `localhost` counts; anything else needs HTTPS. Behind a
  reverse proxy, set `TRUSTED_PROXIES` to its address so the room-creation limit sees real
  callers. meet-signal can also serve TLS 1.3 itself with `TLS_CERT_FILE` and `TLS_KEY_FILE`.
- There is no TURN server, so very restrictive networks may not connect.
- Anything you put in front of meet-signal must keep its access log off: the WebSocket address
  carries the room id.

## Check it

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
pull request, the Rust tests whenever `mls-wasm/` changes; `security.yml` also fuzzes the parsers that read what strangers send and runs
every Monday.

## License

Cloche is free software under the GNU Affero General Public License v3.0 ([`LICENSE`](LICENSE)).
If you run a modified version for other people, the AGPL asks you to offer them its source.
Third-party components and their licences are listed in
[`client/public/THIRD-PARTY-NOTICES.txt`](client/public/THIRD-PARTY-NOTICES.txt).
