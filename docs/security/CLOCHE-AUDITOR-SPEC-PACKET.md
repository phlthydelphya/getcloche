# Cloche | Auditor specification packet

**Public beta · November 2026 · Independent verification**

This packet describes the reference room service and its optional beta access gate. It specifies expected observations for a test room. It makes no attestation about a particular running installation. The [security and privacy white paper](CLOCHE-WHITE-PAPER.md) describes the same boundaries for people deciding whether to open a room.

## Architecture and public exposure

**Control path**

`[Browser] <--> [Edge TLS reverse proxy] <--> [Ephemeral signaling relay]`

`[Ephemeral signaling relay] <--- private control ---> [Blind media SFU bridge]`

**Media path**

`[Browser] <========== DTLS-SRTP over UDP ==========> [Blind media SFU bridge]`

Each browser runs MLS in WebAssembly and uses an isolated crypto worker for encoded media frames. The edge terminates web TLS. The signaling relay handles admission, membership delivery, moderation and bridge control. The selective forwarding unit (SFU) terminates media transport encryption and forwards individually encrypted frames. The reference installation places the edge, relay and bridge on a private network on one host. The plain internal control links trust that host.

| Public socket | Expected service | Observation |
| --- | --- | --- |
| 80/tcp | Web edge | Ordinary page requests redirect to HTTPS. The port also supports certificate provisioning. |
| 443/tcp | Web edge | HTTPS for the site and secure WebSocket signaling. |
| 10000/udp | Media bridge | Default media port. Confirm the selected candidate pair in an active call. |
| Other sockets | No additional public room service in the reference profile | Relay, bridge control and administrative interfaces stay private. The reference edge does not publish HTTP/3 on UDP. Account separately for host management and any declared media-port override. |

The relay can read control types, room and seat identifiers, routing destinations and the credentials it checks. The bridge can see network addresses, timing and routing information. Neither holds the browsers’ conversation keys. The optional gate handles access credentials at the edge. In that profile the proxy strips the incoming Cookie header before forwarding to the relay and copies no authorization response headers from the gate into that request. The ungated proxy has no blanket cookie-stripping rule. Check the profile before scoring header behavior.

## Keys, membership and host authority

**Invitation and knock.** The creating browser draws a 128-bit secret locally. The invite carries it in the URL fragment. On room-page initialization the browser consumes the fragment and replaces the current history entry before the guest knocks. HKDF-SHA-256, salted with the public room identifier and separate purpose labels, derives an HMAC-SHA-256 admission key and an AES-256-GCM display-name key. The knock binds the room, seat, a fresh nonce and the digest of the guest’s MLS KeyPackage. The host browser verifies the proof and authorizes the Welcome for that knock. A credentialed guest link can also contain a relay-issued invite credential. The browser presents that credential to the relay over the secure connection. The browser-generated secret stays local.

**Room membership.** The browsers run Messaging Layer Security with a hybrid ML-KEM-768 and X25519 key exchange. A committed addition or removal advances the room epoch, including a confirmed voluntary departure or a host-directed removal. A transport interruption alone need not produce a commit. A new member receives the current group state. The remaining members derive new media keys on transition. An addition allows bounded retention of previous receive keys for frames already in flight. On a removal, senders pause while installing the new epoch and discard old media keys. Group chat travels as encrypted MLS application data within a routable signaling envelope. [MLS protocol, RFC 9420](https://www.rfc-editor.org/rfc/rfc9420.html)

**Private messages.** Two browsers form a separate two-member MLS group. Each checks its peer’s signing key against that peer’s identity in the room group. The recipient checks the pair membership. A display name alone confers no cryptographic identity. Another room member, including the host, lacks the pair keys. Changes involving a third seat do not by themselves change the pair epoch. The relay can observe the destination and timing. Previously displayed messages can remain readable to their recipients during the session.

**Frame protection.** Each sender seals encoded microphone, camera and share frames using AES-GCM under keys derived from the room epoch. An authenticated codec prefix, epoch, sender identifier, sender generation and counter can remain visible after SRTP termination. Together the epoch and sender context identify the key to use. Missing keys or failed authentication cause a drop. This implements the two-layer design commonly associated with SFrame. The shipped envelope is specific to Cloche. Auditors should use the fields above when identifying it. RFC 9605 wire compatibility and a standard SFrame key ID (KID) are outside this profile. [SFrame architecture, RFC 9605](https://www.rfc-editor.org/rfc/rfc9605.html)

**Signaling cryptography.** The reference signaling build requires the Go Cryptographic Module v1.0.0 and refuses startup if its required mode is disabled or the linked module version differs. FIPS 140-3 certificate 5247 covers the module in approved mode under the certificate’s conditions. Verify build identity, mode and the applicable operating environment for the installation under review. The certificate’s scope excludes the browser, frame format, SFU, edge TLS service and the product as a whole. [NIST module certificate and security policy](https://csrc.nist.gov/projects/cryptographic-module-validation-program/certificate/5247)

**Creator and teardown.** Creation returns the creator pass once in a non-cacheable response. The browser presents it in the first WebSocket message body. It stays out of HTTP request targets and the WebSocket handshake URL. A host who chooses to copy a private reclaim link places the pass in its fragment. The pass can be presented again during the room’s lifetime. A second active host is refused. If a fresh tab reclaims a room with a surviving group, it can end that room without receiving its conversation keys. A host connection loss has a 45-second grace period. A room created and never joined expires after ten minutes.

Ending for everyone immediately removes the room from the active registry, clears its waiting and membership state and refuses subsequent room messages. Terminal notifications, socket closure and bridge expiration can complete asynchronously. A departing browser stops its tracks, frees the live MLS state and terminates the media worker. A closed room has no successor epoch. A new room establishes independent keys. Browser observations can demonstrate loss of access. Physical memory erasure requires a different kind of evidence.

## Running the checks

Use three fresh browser profiles on a disposable room, with one host and two guests on devices you control. Label them A, B and C. Record the release identifier supplied by the operator, browser versions, enabled gate profile, time window and observation points. Use an artificial camera scene, tone and test slide. Give each chat step a distinct invented phrase. Keep invite secrets, host passes, key values, raw captures, real addresses and people’s names out of the public report.

| Test | Primary observation | Additional evidence for the stronger claim |
| --- | --- | --- |
| 1 · Wire | Client capture and browser WebSocket frames | Read-only sample beyond bridge transport termination |
| 2 · Storage and network | Fresh-profile storage, request destinations and media candidate pair | Gate and ungated results reported separately |
| 3 · Isolation | Three seats, private chat, membership and room closure | Controlled decrypt comparison with identical ciphertext |
| 4 · Client hardening | Literal text rendering, response policy, worker and remote picture | Worker event trace and observed loss of the blur mask |
| 5 · Surface and logs | External service inventory | Operator-witnessed, read-only host configuration and retention checks |

For each subclaim record **pass**, **fail** or **inconclusive**. A pass needs the specified observation and a working positive control where one is given. Record the first contrary observation as a failure. Missing visibility earns an inconclusive result. Identify operator evidence separately from independent measurements.

### Test 1 · Follow the content across the wire

1. Start Wireshark, tshark or tcpdump on the test client’s call interface before opening the room. Limit the capture to the test host and the declared web and media ports. In browser DevTools open Network, preserve the log and select the WebSocket Messages view. These two views observe different encryption boundaries.
2. Admit B. Have B hear the test tone, see the moving camera card and screen-share slide, and read A’s room-chat phrase. Mark each time window. Confirm packet flow during these intervals using the display filter `tcp.port == 443 || udp.port == 10000`, adjusting the media port for the declared profile.
3. At the network interface expect encrypted web traffic, media transport and visible connection setup. In the browser’s WebSocket view expect readable control envelopes and an opaque encrypted body for the chat. Inspect decoded transport encodings as appropriate. A can read the phrase in chat, yet it must be absent from the application envelope in plaintext. A capture of TLS records alone cannot establish this.
4. For media-layer evidence, request an operator-witnessed sample of the test streams immediately after bridge SRTP termination. Reassemble complete encoded frames. Compare them with the same codec and test scene in a known-decodable control sample. Expect the authenticated clear fields described above and an encrypted content body. The ordinary decoder can play the control but cannot recover the scene or tone from the protected body. Confirm B played those exact streams. Without this vantage point, score transport and chat separately and mark inner media encryption inconclusive.

### Test 2 · Inspect the address bar, storage and destinations

1. Start with an empty profile. Open DevTools before visiting a fresh guest invitation. Preserve navigation requests and note the moment Getting ready appears. Confirm that the initial HTTP request omits the fragment, the address bar has lost it before knocking, and revisiting the replaced entry does not restore it. Repeat with a disposable host reclaim link. Inspect request targets, referrers and WebSocket handshake URLs. Never paste the links into a shared report.
2. Inspect the creation response’s cache policy and the host’s first WebSocket message locally. Expect the one-time issuance and later body presentation described above. Compare the locally generated room secret against the observed requests and decoded signaling bodies. The relay-issued credentials are expected at their respective authentication steps.
3. Compare the browser Application or Storage panel before joining, during chat, after ending and after reopening. Inspect localStorage, sessionStorage, IndexedDB, cookies including HttpOnly cookies, and Cache Storage. Exercise device selection or theme as a positive control. Allow theme, volume, chosen device identifiers and static app assets. Fail on app-persisted room credentials, seat or room history, names or chat. On gated sites identify the separate Secure, HttpOnly, SameSite=Lax access cookie.
4. With cold caches, exercise knock, admission, chat, screen sharing, effects and step-out. Inspect Network with all resource types visible, including fonts, model files, beacons and WebSocket requests. Check WebRTC diagnostics for the selected media destination and any configured connection helpers. Expect first-party app resources and the declared self-hosted call endpoints. Investigate every extra destination by its initiator. Browser update traffic and extensions are outside the room app.

### Test 3 · Check who can read a message

1. Keep C waiting while A and B exchange a room phrase. C should have no incoming call media or room chat. Admit C and send a second phrase. All three should receive the new phrase. C should see no earlier chat. This establishes the working group control.
2. B selects C in private chat. Exchange two new phrases in opposite directions. Both should see the private thread. A, despite being host and able to receive room chat, should see neither phrase. Inspect application messages as in Test 1. Record whether A received an envelope at all. An absent envelope demonstrates routing isolation only.
3. Have A see C out. After the remaining room has settled, exchange another room phrase and fresh media between A and B. Check whether media has advanced to a new epoch using the Test 1 boundary sample. C should receive no new content. Repeat in a fresh room with C choosing **Step out**. Distinguish frames already in flight from content created after removal.
4. For a cryptographic verdict, request an independently witnessed offline comparison for the disposable session. Use a test reader compatible with the stated profile. Present the *same* private ciphertext to recipient and third-seat contexts, then the *same* post-removal ciphertext to current and departed contexts. The intended or current context must authenticate and recover its test marker. The other must fail authentication or lack the applicable key. Keep context material local. If this facility is unavailable, report the delivery results and leave the decryption claim inconclusive.
5. A chooses **End meeting for all**. Observe the terminal outcome, connection closure and refusal of the old guest and host links to resume it. Subsequent ordinary room actions must have no effect. Confirm a separately created room works with new credentials. Report any trailing terminal notice separately from acceptance of a new action. The ended room has no later traffic against which to test decryption.
6. In a separate room, let A copy the host link. With B and C still talking, check that a second active host is refused. Then let the original host step out and open the host link in a fresh tab. Check the available reclaim controls and verify that the tab cannot hear B and C or read their conversation. End the room with the reclaimed authority. The link must no longer work.

### Test 4 · Check browser hardening and camera effects

1. Use harmless markup-shaped text such as `<em>Evening</em>` as B’s display name and in both room and private chat. At A’s door and at each intended recipient inspect the rendered text and the DOM. Expect literal characters and no element created by that input. This probes the tested text surfaces for cross-site scripting (XSS) handling.
2. Inspect the final room document’s enforced Content-Security-Policy response header. Expect `connect-src` restricted to the same origin, blob and data schemes, with `object-src` and `base-uri` set to `'none'`. A request log alone cannot establish an enforced policy. These directives do not provide a general script execution guarantee.
3. Use the browser’s worker inspector and message-event instrumentation during a normal join, epoch change and step-out. Observe a dedicated media worker, a single initial MessageChannel port transfer, subsequent key-control traffic over that private port and termination on exit. Record event types and channel identities only. If tools show just a worker’s existence, report port isolation as inconclusive. The page and its worker share the trusted browser boundary.
4. Use a moving subject and a patterned background. First confirm the ordinary view at B. On a supported browser activate **Mirror my video** at A to attach the effects pipeline. With a cold segmentation model, use DevTools request blocking on its first-party model resource, then turn on blur. Verify that the mask is unavailable and that the processed track remains attached. B should receive whole-frame blur or no new frame if rendering fails. Restore the resource and verify normal background blur in a fresh call. Record the received view, not just A’s switch position. A mask that stayed cached leaves this case inconclusive.
5. Separately observe first activation with the effects engine unavailable. An already-live camera may keep sending ordinary pictures if attachment fails. Keep this result separate from a clear frame escaping an active blur pipeline, which is a failure. Inspect effect requests throughout for outside destinations.

### Test 5 · Verify exposure and what gets kept

1. Obtain the operator’s declared public listeners and authorized test host. From an external network inventory TCP listeners with Nmap, for example `nmap -sT -p- AUDIT_HOST`. Check the expected UDP media port with `nmap -sU -p 10000 AUDIT_HOST`. Record redirects, negotiated HTTPS and working UDP media. UDP “open or filtered” is inconclusive alone. Correlate with the actual call and host listener inventory. Check any additional advertised address family separately.
2. Ask the operator to show the effective container port publications, host firewall and private network attachments. Match them to the exposure table. No public binding should reach relay or bridge control directly. On a gated installation, inspect the effective proxy policy for Cookie removal and lack of copied gate response headers on the relay hop. Keep gate credentials out of the evidence.
3. Witness read-only container inspection for the web edge, signaling relay and bridge. Each must show logging `driver: none`. Verify edge access logging is off, runtime logs are discarded, bridge log handlers are off and crash/heap dumps are disabled. Inspect mounts, configured sinks and any forwarding agents. Confirm the running signaling image, approved module mode and version against the certificate separately. An encrypted call cannot establish module provenance.
4. After the controlled session, inspect the declared persistent sinks for the test time window. Check the synthetic chat marker, public test-room identifier and test client’s address, without exporting their values. Include container output, system journal, mounted data, crash locations, reverse-proxy logs and any configured collectors. Allow certificate material and declared beta pass records. A room history, conversation marker or address trail retained by a room service fails the check.
5. Record which sinks, services, time window and operator settings were examined. Distinguish hosting-provider flow logs or backups from application retention. Without host access, report the external exposure result alone. Silence on the network cannot establish that a host kept no logs.

**Report format.** For each finding give the test and subclaim, release and profile, observation point, positive control, expected result, actual result, verdict and one redacted evidence reference. Report stronger claims separately when the available evidence stops at the screen or outside the TLS connection.
