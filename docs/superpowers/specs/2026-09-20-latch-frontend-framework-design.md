# Latch frontend framework design

**Status:** Proposed for implementation  
**Date:** 2026-09-20  
**Scope:** Page-agnostic React/PWA framework, runtime edition selection, legacy call-client integration, and privacy enforcement

## Purpose

Latch needs a frontend foundation before its final page structure is known. The foundation must support consumer and enterprise editions as “twin sisters with different style”: one component and interaction system, two semantic visual wardrobes. It must embody “notice without noise,” making important state visible without persistent banners, decorative alarms, or unnecessary motion.

The first implementation establishes routing, layouts, runtime configuration, theming, offline behavior, build integration, and a safe boundary around the existing call client. It does not redesign the media engine or invent future product pages.

## Goals

- Create one React and TypeScript application built by Vite and served by the existing Go service.
- Preserve universal room links at `latch.app/<room-id>`.
- Select consumer or enterprise presentation from trusted runtime configuration and active room metadata.
- Support approved enterprise customer subdomains without introducing consumer/enterprise path prefixes.
- Reuse the existing generated design tokens, artwork, component contracts, and accessibility requirements.
- Cache the public application shell and approved static landing content for offline browsing.
- Keep all sensitive user and room state ephemeral in browser and server memory.
- Encapsulate the current vanilla JavaScript call client behind a lifecycle-controlled React adapter.
- Provide enforceable privacy and cleanup checks in automated tests.

## Non-goals

- Finalizing the complete page map or product information architecture.
- Rewriting WebRTC, MLS, signaling, or media encryption as React hooks.
- Adding accounts, saved identities, recent rooms, remembered names, chat history, safety numbers, analytics, telemetry, audit trails, or durable room history.
- Implementing enterprise SSO, compliance, recording, retention, or data-sovereignty features. These require separate designs and may not weaken this specification’s privacy invariants.
- Claiming certification, verified identity, absence of recording, or broader privacy properties than the implementation can prove.

## Design principles

### Twin sisters, different style

Consumer and enterprise use the same route tree, layouts, components, geometry, interaction semantics, accessibility behavior, and security language. Components consume semantic CSS variables and never contain edition-specific color values. Edition-specific copy and artwork are supplied as configuration at composition boundaries. A theme changes presentation, never authorization.

Enterprise-only behavior is guarded by server-authorized capabilities and loaded through explicit lazy boundaries. A visual tier value alone cannot activate a capability.

### Notice without noise

The interface prioritizes changes that require a decision or explain a blocked action. Background success remains quiet. Recoverable failures appear beside the action that failed; session-ending failures receive a dedicated recovery state. Motion follows the approved design system, honors reduced-motion preferences, and never competes with people during a call.

### Ephemeral by default

Sensitive state exists only for the active operation or session. Persistence is an allowlisted exception for non-sensitive global preferences and public static assets. Adding any new persistent state requires an explicit privacy review and an update to the automated persistence allowlist.

## Application architecture

The Vite application remains under `client/`. Its production output is copied into the Go service image and served as static content. The application has six primary boundaries:

1. **Bootstrap:** loads trusted same-origin runtime configuration and establishes the current host context.
2. **Tier and capability context:** exposes presentation tier, customer presentation data, and independently authorized capabilities.
3. **Router:** matches explicit static routes before the final room route.
4. **Layouts and primitives:** provide shared geometry, accessibility, status presentation, and token-driven styling without fixing future page content.
5. **PWA boundary:** installs the manifest and service worker, manages public offline content, and excludes all sensitive traffic.
6. **Legacy call adapter:** lets React own routing and layout while the existing call implementation temporarily owns call-session behavior.

Pages remain thin compositions. Domain behavior belongs in services or adapters with typed interfaces so future pages can use it without depending on another page’s implementation.

## Route model

Known static routes are declared explicitly in a central route registry. The first release needs only the approved landing routes, framework-owned error/offline states, and the room route. New static routes can be registered later without changing the application boundaries.

The room route is the final match and uses `/:roomId`. Reserved static route names take precedence over room identifiers. Room identifiers must satisfy a narrow server-shared format and length constraint; malformed identifiers receive a real not-found response rather than mounting the call client.

Consumer and enterprise path prefixes are prohibited. Edition selection does not alter the public room URL.

The Go server must provide SPA fallback only for approved client-route shapes. It must continue returning real API errors and file-not-found responses for `/api`, `/ws`, asset paths, malformed room locators, and invalid customer hosts.

## Runtime configuration and edition resolution

The browser may inspect `window.location.hostname` to choose the bootstrap request, but it does not validate customer status itself. A same-origin runtime-configuration endpoint validates the request host against the active customer allowlist and returns the minimum non-user configuration required by the shell.

- `latch.app` and its approved canonical aliases default to consumer presentation.
- A valid `*.latch.app` customer hostname defaults to enterprise presentation and may provide approved customer presentation configuration.
- An unknown, expired, or malformed customer hostname fails closed. Deployment policy may issue a redirect to canonical `latch.app` or a not-found response, but the client must not guess or render enterprise content before validation.
- On `latch.app`, active room metadata may select enterprise presentation for that room.
- Room metadata cannot grant a capability absent from the server-authorized runtime configuration or active room authorization.

Effective state is resolved in this order:

1. Server-authorized host configuration establishes the maximum capabilities and host default presentation.
2. Active room metadata selects allowed room presentation and room-scoped capabilities.
3. Consumer presentation is the fallback when neither layer selects an edition.

Runtime customer configuration is tenant configuration, not user identity. Responses contain no participant, invite, token, or session data.

## Theming and assets

`design-assets/latch/tokens.json` remains the canonical token source. Generated `tokens.css`, artwork, token documentation, and component contracts remain build inputs rather than being copied into a parallel theme system.

React components use semantic variables for canvas, surface, ink, controls, focus, status, elevation, motion, and artwork. The application boundary places the resolved edition on the root element. Edition-specific copy and artwork are selected through typed presentation configuration; component structure and behavior remain shared.

The framework follows the approved sans-serif typography, spacing, radii, focus treatment, motion, responsive targets, and WCAG 2.2 AA design targets. It does not hard-code optimistic security badges. Security status must remain driven by verified application state, including the existing worker acknowledgment boundary for encryption readiness.

## Sensitive-state model

### Memory-only data

The following data must never be written to persistent browser storage or durable server storage:

- Cryptographic keys, exporter output, ratchet state, nonces, and media-encryption state.
- Authentication tokens, bearer capabilities, invite secrets, and SSO assertions.
- Participant identifiers, display names, membership lists, presence, and chat.
- Room metadata, room history, call history, and recent-room lists.
- Media-derived data and device fingerprints.
- Any value that can identify, correlate, or track a user or session.

The prohibition includes `localStorage`, `sessionStorage`, IndexedDB, cookies, Cache Storage, service-worker queues, crash-recovery state, server databases, durable queues, analytics products, telemetry systems, access logs, and application logs. Sensitive errors must be normalized before logging; production reverse proxies and infrastructure must apply the same restriction.

Active server room state remains in process memory only and is removed when its room lifetime ends. Active client state remains in JavaScript memory only and is cleared on route exit, call termination, fatal failure, bfcache entry, and document teardown. Cleanup stops media tracks, terminates workers, closes sockets, cancels timers and pending work, removes listeners, and clears sensitive references.

### Allowed browser persistence

One dedicated preferences module is the only application module permitted to call persistent browser-storage APIs. It may store only an explicit allowlist of non-sensitive global UI preferences, initially:

- Edition-independent UI preference such as user-selected light/dark behavior, when supported.
- Volume.
- Preferred input/output device IDs, with copy that does not imply anonymity or zero device persistence.

Static public shell assets and approved generic landing content may be stored in Cache Storage by the service worker. The storage module must reject unknown keys. Stateful UI such as saved names, recent rooms, remembered sessions, and saved invite links is prohibited.

Device IDs can contribute to local device recognition. They are allowed only as an explicit convenience preference, never sent as telemetry, never used as an account identifier, and removable through a clear preferences reset.

### URL and history handling

The path `roomId` is an opaque locator, not an authorization secret. Invite and authorization secrets use the URL fragment so they are not sent in HTTP requests. The room bootstrap consumes the fragment into memory immediately and calls `history.replaceState` to remove it from the visible URL and browser history before network session setup.

Sensitive values must not appear in query strings, document titles, referrers, error messages, analytics, logs, or clipboard history created by the application. Inputs for room and display names use appropriate labels and `autocomplete="off"`; this is a mitigation, not a claim that browsers cannot retain user-entered values.

Because consumed invite secrets are memory-only, refreshing or restoring a consumed page may require using the original invite again. The product must prefer this explicit limitation over silently persisting the secret.

## PWA and offline behavior

The PWA uses one unified build. The manifest and runtime theme reflect the resolved presentation where platform capabilities allow, but installation must not create a second application or divergent route tree.

The service worker may precache hashed build assets, the public shell, approved artwork, and approved generic landing content. It must use an explicit allowlist. It must bypass:

- `/:roomId` navigations once identified as room routes.
- `/api`, `/ws`, runtime room metadata, and authentication endpoints.
- Requests containing authorization, invite, or other sensitive headers.
- Requests containing room/session data in query parameters or bodies.
- Non-GET requests.

Room pages, personalized responses, and runtime customer or room authorization responses must never be placed in Cache Storage. Offline navigation to cached static content remains available. Offline room entry renders a generic, tier-appropriate connection-required state and never reconstructs stale room or participant data.

Cache names contain only application version and public tier-independent asset categories, not host, customer, room, user, or session identifiers. Customer branding that is not approved as public static content is fetched without persistent caching.

## Legacy call-client adapter

The media implementation is not rewritten in this phase. Its current implicit document ownership must be refactored only enough to expose a lifecycle interface:

```ts
interface LegacyCallSession {
  update(input: LegacyCallInput): void;
  destroy(): Promise<void>;
}

interface LegacyCallAdapter {
  mount(container: HTMLElement, input: LegacyCallInput): Promise<LegacyCallSession>;
}
```

`LegacyCallInput` contains only active in-memory values needed to enter the room. React passes the room locator, consumed invite capability, resolved presentation status, and callback interfaces without persisting them.

The React route owns the page and container. The adapter owns DOM nodes inside that container and every call-specific listener, worker, media track, socket, timer, and request it creates. Mounting is idempotent under React development checks, and cleanup is safe after partial initialization. Route exit awaits `destroy()` before releasing the container.

The adapter communicates through narrow callbacks for verified security state, connection state, participant presentation, and terminal errors. It must not write to storage, navigation history, logs, or global document nodes. Later migration can replace adapter internals with hooks without changing the route or layout contracts.

## Loading and failure behavior

Bootstrap renders a neutral shell until host validation completes; it must not flash an unvalidated customer theme. Room entry renders a quiet securing/connecting state while metadata and the call adapter initialize.

- Invalid customer host: fail closed using the configured redirect or not-found policy.
- Runtime configuration unavailable: show a generic retry state without exposing request details.
- Static lazy module failure: offer retry and return-home actions.
- Offline static route: serve approved cached content.
- Offline room route: show a generic connection-required state with retry; do not show cached room data.
- Room metadata or authorization failure: show a normalized not-found/access state without confirming sensitive room existence.
- Fatal security or connection failure: destroy the session before showing the terminal recovery state.

Recoverable failures remain beside the relevant action. Notifications are reserved for brief confirmations. Blocking and security failures remain visible until resolved. No error path writes sensitive payloads to the console or server logs.

## Build and serving model

The client uses React, TypeScript, Vite, and a declarative router. Enterprise-only modules use dynamic imports through capability boundaries. The build emits hashed production assets and a generated service worker/manifest into a clean output directory.

Development runs Vite with same-origin-style proxies for `/api` and `/ws`. Production copies the built client and WASM package into the existing Go image. The Go service remains the single public application origin and serves the SPA fallback rules described above.

Token/artwork generation runs before the client build or as an explicit freshness check. Generated design artifacts must remain reproducible. Build failures, stale generated tokens, invalid route configuration, or privacy-policy violations fail CI.

## Testing and enforcement

### Unit and integration coverage

- Static-route precedence over `/:roomId` and rejection of malformed locators.
- Host validation states and effective edition/capability precedence.
- Room metadata cannot elevate unauthorized capabilities.
- Fragment secret consumption and immediate history replacement.
- Preference-module allowlist and rejection of sensitive or unknown keys.
- Service-worker request classification and cache exclusions.
- Legacy adapter idempotent mount, partial-failure cleanup, and complete destroy behavior.
- bfcache/page-lifecycle teardown and re-entry behavior.
- Error normalization and absence of sensitive console/log values.

### Browser verification

Playwright exercises both wardrobes at desktop, tablet, 320 CSS-pixel reflow, and 200% text zoom. It checks keyboard access, focus visibility, reduced motion, offline static navigation, offline room behavior, invalid customer hosts, route transitions, and call teardown.

After call exit and after simulated bfcache transitions, verification enumerates `localStorage`, `sessionStorage`, IndexedDB databases, cookies, and Cache Storage. Only explicitly allowlisted preference keys and public versioned caches may remain. Tests inspect cached request URLs and response classes to confirm that no room, auth, customer-private, participant, or session data was cached.

A repository check restricts direct use of storage APIs to the preferences and PWA infrastructure modules. A separate check rejects analytics/telemetry dependencies and obvious logging of tokens, room identifiers, participant data, WebSocket URLs, or authorization headers. These checks supplement review; they are not treated as proof that arbitrary future code cannot leak data.

Existing JavaScript, Go, Rust/WASM, design-asset, and real-browser call checks remain in the verification matrix. The routing migration is not complete if it weakens media encryption, call cleanup, or current signaling behavior.

## Implementation boundaries

Implementation should proceed in independently reviewable slices:

1. Establish Vite/React/TypeScript build and production serving without changing call behavior.
2. Add tokens, shared primitives, layouts, and the two presentation configurations.
3. Add runtime host configuration and typed tier/capability resolution.
4. Add route registry, landing composition, room bootstrap, and normalized failures.
5. Add the legacy call lifecycle adapter and verify full teardown.
6. Add the PWA manifest, public-only caching, offline states, and update behavior.
7. Add persistence/privacy enforcement and the complete browser verification matrix.

Claude Code will implement these slices in the current worktree from a separate implementation plan. Codex will review the changes against this specification and run the combined verification before completion is claimed.

## Acceptance criteria

The framework is accepted when:

1. One production build serves consumer `latch.app`, validated enterprise customer hosts, cached public landing content, and universal room URLs.
2. Consumer and enterprise screens share structure and behavior while using the approved semantic wardrobes.
3. Invalid customer hosts and unauthorized capability combinations fail closed.
4. The legacy call client works through the React room route and releases all session resources on every exit path.
5. Public static content works offline, while room and sensitive responses are never cached.
6. Automated post-call inspection finds no persisted sensitive state and no storage keys outside the allowlist.
7. No application analytics, telemetry, identifying logs, durable user/session records, or sensitive server persistence are present.
8. Existing media, MLS, signaling, design-system, accessibility-target, and browser checks pass at the level required by their current test suites.
9. User-facing privacy language describes the verified behavior without absolute claims.

