# Chromium bug report

**Filed:** [crbug 564022245](https://issues.chromium.org/issues/564022245) (2026-09-20)

**Component:** Blink>WebRTC
**Title:** RTCRtpScriptTransform on a receiver is bypassed when its transceiver was negotiated `inactive` and later activated

## Summary

When an `RTCRtpTransceiver` is negotiated `inactive` and later flipped to an active
direction by renegotiation, an `RTCRtpScriptTransform` attached to the resulting
`RTCRtpReceiver` never receives any frames — while `getStats()` on that same receiver
reports inbound RTP arriving and frames being decoded. The encoded-transform stage is
skipped, not starved.

The send-side transform on the identical transition works correctly, which localizes
the defect to receiver-side transform attachment.

## Environment

- Chrome 153.0.8010.48, Windows 11 26200
- Two loopback `RTCPeerConnection`s in one page, no server, no external dependency
- Fake capture device (`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`)

## Steps to reproduce

Open `repro.html` (attached, dependency-free). It:

1. Creates transceiver A `sendonly` with a track, and transceiver B `inactive` with a track.
2. Negotiates. Attaches an `RTCRtpScriptTransform` to each receiver in `ontrack`.
3. Sets `B.direction = "sendonly"` and renegotiates. B's `ontrack` fires; its transform is
   attached *after* activation, on a live receiver.
4. Waits 3s and reports transform frame counts alongside `inbound-rtp` stats.

## Actual result

```
transform counts      : ACTIVE 119            WAS_INACTIVE 0
inbound-rtp getStats  : ACTIVE       { packetsReceived: 366, framesReceived: 119, framesDecoded: 119 }
                        WAS_INACTIVE { packetsReceived: 160, framesReceived:  60, framesDecoded:  60 }
```

60 frames were received and decoded on the WAS_INACTIVE receiver. Its transform observed zero.

## Expected result

Every frame counted by `framesReceived` on a receiver with a `transform` should pass through
that transform before decode, as it does on the ACTIVE receiver.

## Additional data points

- **Send side is unaffected.** Same `inactive` -> `sendonly` transition, transform attached to
  `sender` before negotiation: transform saw 60 frames, `outbound-rtp.framesEncoded` 60,
  `packetsSent` 163. Exact 1:1.
- **Re-attaching does not recover it.** Constructing a second `RTCRtpScriptTransform` on the
  already-live receiver after activation still yields zero frames.
- **A transceiver that is never `inactive` is fine.** A slot negotiated `sendonly` from the
  first offer delivers frames to its transform normally, including a slot that carries an
  SSRC but sends zero RTP until media is started later via `replaceTrack()` with no
  renegotiation (transform then receives frames immediately). Only a slot that was once
  `inactive` is affected.

## Impact

Breaks end-to-end-encrypted conferencing clients that pre-allocate a fixed set of receive
slots as `inactive` and activate them as participants join — a common SFU pattern. The
receive-side transform is the decrypt stage, so affected slots render undecryptable video
with no error surfaced to the application.

## Attachment

`repro.html` — single file, no dependencies, prints PASS/BUG.
