# Evidence: Chromium bypasses receive-side RTCRtpScriptTransform on `inactive` -> active slots

Captured 2026-09-20 against HEAD `530d4af`. Chrome 153.0.8010.48, Windows 11 26200.
Synthetic capture devices only; no identities, SDP, tokens or real media in this directory.

| File | What it establishes |
|---|---|
| `repro.html` | Minimal, dependency-free reproduction. Open in Chrome; prints PASS/BUG. This is the file attached to the Chromium bug. |
| `REPORT.md` | The filed bug report text. |
| `harness-inactive-activate.cjs` | Original Playwright repro; also falsifies the "re-attach the transform" workaround. |
| `harness-zero-rtp-slot.cjs` | A slot `sendonly` from the first offer works even with zero RTP until `replaceTrack()`. Basis of the proposed fix. |
| `harness-send-side-bypass.cjs` | Send-side transform is NOT bypassed. Closes the E2EE-egress question. |
| `harness-never-inactive.cjs` | Decode-side transform on a slot pre-declared `inactive` then flipped active, against one active from turn one. |
| `harness-ontrack-silent.cjs` | Whether `ontrack` fires for a `sendonly` slot carrying no media yet, and whether its track arrives muted. |

Run the harnesses from the repo root: `node docs/evidence/chromium-inactive-slot/<file>`
(requires the repo's `node_modules`; they launch headless Chrome via Playwright).

## Measured results

```
repro.html / harness-inactive-activate
  transform counts     : ACTIVE 119            WAS_INACTIVE 0
  inbound-rtp getStats : ACTIVE       { packetsReceived 366, framesReceived 119, framesDecoded 119 }
                         WAS_INACTIVE { packetsReceived 160, framesReceived  60, framesDecoded  60 }
  re-attaching a second transform post-activation: still 0.

harness-zero-rtp-slot   (three slots, all `sendonly` from turn one, no direction flip ever)
  A sendonly+track       : 57  -> 117
  B sendonly, NO track   :  0  ->  57   (media started later via replaceTrack, no renegotiation)
  C sendonly+placeholder : 48  ->  93
  Transforms attached by sweeping getTransceivers() after setRemoteDescription --
  a silent slot never fires ontrack, so ontrack cannot remain the attach point.

harness-send-side-bypass
  SEND_ACTIVE       : transform 119 | framesEncoded 119 | packetsSent 363
  SEND_WAS_INACTIVE : transform  60 | framesEncoded  60 | packetsSent 163
  1:1 on both. No unencrypted egress. Security thread closed unless new evidence appears.
```

## Conclusions

1. The defect is receive-side only, and is a **bypass**, not starvation: frames decode while
   the attached transform observes none.
2. Only a slot that was once negotiated `inactive` is affected.
3. A slot that is `sendonly` from the first offer is unaffected even when it carries no media,
   so empty receive slots cost no bandwidth under the proposed fix.
