# Latch front-end shell: design

Status: APPROVED by the user on 2026-09-20 (all sections and the three open questions), distilled from the Codex session `rollout-2026-09-20T19-47-31-01a0c137` (cwd `C:\Users\joshu\latch`). Nothing here has been implemented.

## Goal

Build the page-agnostic framework for the Latch site: routing, tier (consumer/enterprise) resolution, theming, PWA shell, and a lifecycle-controlled mount for the existing vanilla-JS call client. Page content is out of scope. Only the landing pages and the design-system assets exist.

Principles: consumer and enterprise are twin sisters with different styles (the "wardrobes"); "notice without noise"; everything sensitive to the user is ephemeral.

## 1. Approach (approved)

TypeScript React shell inside `client/`, built with Vite, React Router and a generated service worker, emitted as static files served by the existing Go service (`meet-signal`). Rejected: a microfrontend split (duplicate build/runtime plumbing) and a minimal wrapper around today's files (tier, offline and code-splitting logic would tangle).

## 2. Architecture (approved)

- One route tree. Known static routes are registered explicitly. `/:roomId` is the last fallback, so reserved future paths never become room IDs.
- Themes use the existing semantic tokens (`design-assets/latch/tokens.css`, generated from `tokens.json`). Components never branch on tier. Only genuine enterprise capabilities are lazy-loaded (`React.lazy()`) behind capability checks.
- The legacy call client is mounted by `LegacyCallRoute` through an adapter with `mount`, `update` and `unmount`. React owns the page shell. The adapter owns media and session behavior and must release every listener, worker, track, socket and timer it creates.
- Migration order: React shell first, legacy client encapsulated second, media-engine refactor into hooks only after the shell is stable.

## 3. Tier resolution and data flow (approved)

| Host | Behavior |
|---|---|
| `latch.app` | Consumer by default for `/`, static pages, errors. |
| `*.latch.app` | Server validates against the active-customer allowlist. Valid: enterprise wardrobe. Invalid or expired: redirect to `latch.app` or 404 (fail closed). |

Precedence: hostname is the baseline tier for routes without metadata (`/`, `/offline`, 404s). On `/:roomId` the API room metadata is the override: an enterprise invite on generic `latch.app` upgrades the session to the enterprise wardrobe. Metadata selects presentation only. It can never grant a capability the server-authorized host config did not authorize.

Components: `AppBootstrap` (fetches runtime config from a small same-origin endpoint; the browser hostname only selects what to request), `TierProvider` (`consumer | enterprise`, tokens, customer identity, capability flags), `AppRouter`, layouts (`SiteLayout`, `RoomLayout`, `OfflineLayout`), `LegacyCallRoute`.

## 4. Privacy and storage (approved, revised)

- `roomId` is an opaque locator, not a secret. Invite and auth secrets live only in the URL fragment, are consumed into memory immediately, then removed with `history.replaceState`.
- In memory only: keys, ratchet/media state, tokens, invite secrets, participants, room metadata, chat. No `sessionStorage` (it is written to disk for crash restore). Teardown and reference clearing on route exit, call end, page hide/unload, bfcache entry and fatal error.
- The only persistent browser storage is one allowlisted preferences module (theme, volume). No saved names, recent rooms, device IDs, safety numbers or "remember me". Camera and microphone defaults come from the browser's native `navigator.mediaDevices` handling, so the app holds no hardware identifiers. `COMPONENTS.md` must not contain stateful UI of that kind.
- Service worker caches only versioned app assets and approved generic landing content. It bypasses room routes, API, WebSockets, auth and invite URLs, and any request with sensitive headers or query data.
- Server: active room state in memory for the room lifetime only. No analytics, telemetry, access logs, identifiers, tokens, room names, participant data or sensitive error payloads in logs. Production infrastructure follows the same no-access-log rule for sensitive endpoints.
- Inputs for display/room name use `autocomplete="off"`. Privacy copy must not claim "nothing is stored on device".
- Enterprise SSO, compliance and audit features stay disabled until separately designed. None may introduce identity retention or durable event logs.

## 5. Offline (approved)

Cached shell and landing pages stay browsable offline. Room entry, metadata, signaling and media require the network and show a quiet branded reconnect state. Online status is advisory. Real requests decide availability.

## 6. Build, failure handling, verification (approved)

- Vite emits hashed assets and a PWA manifest into the directory the Go service serves. Dev uses a Vite proxy for `/api` and `/ws`. Production stays a single deployable service.
- Go adds SPA fallback for approved client routes while keeping real 404s for APIs, files, invalid customer hosts and malformed room locators.
- Generated tokens and SVG assets stay canonical. React CSS imports them and adds only component/layout semantics.
- Route and lazy-module failures show quiet recovery screens with retry/home actions. Invalid customer hosts fail closed. Offline room entry never shows stale room data.
- Tests: route precedence, hostname/tier resolution, metadata authorization boundaries, fragment-secret consumption, offline behavior, service-worker exclusions, adapter cleanup, both wardrobes.
- Playwright: responsive landing/room shells, keyboard behavior, reduced motion, post-call persistence allowlist (`localStorage`, `sessionStorage`, IndexedDB, cookies, `caches`), bfcache handling, no sensitive request in Cache Storage. A CI grep restricts storage APIs to the preferences module.

## Resolved decisions

1. **Metadata vs hostname:** both, as a hierarchy (section 3). Hostname is the baseline, room metadata overrides on `/:roomId`.
2. **Device IDs:** removed from the storage allowlist to avoid a fingerprinting surface. The app stays stateless about hardware identifiers.
3. **Safety numbers / IndexedDB:** no long-term device identity. The IndexedDB ban stays, matching the zero-footprint, ephemeral model.

## Out of scope

Page structure beyond the landing pages, media-engine refactor into hooks, enterprise SSO/compliance/audit, any design-system changes.
