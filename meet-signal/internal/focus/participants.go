package focus

import (
	"fmt"
	"strings"
)

// Fixed receive slots keep Unified Plan m-line order stable across joins/leaves.
//
// Deprecated: read Limits instead (framework §3.5). Retained for the S1b lane,
// which still references it in waiting_test.go, until the lanes merge.
const MaxParticipants = 8

type RemoteMedia struct {
	ID        string
	AudioSSRC uint32
	VideoSSRC uint32
}

// JVB's conference-level sources are RTCP feedback sources, not participants.
// Signal actual remote SSRCs, one transceiver per source, without SSRC rewriting.
func BuildParticipantOffer(transport *IceUdpTransport, peers, shares []RemoteMedia, version uint64, l Limits) string {
	// P-L scaffold: audio and video receive slots are paired 1:1 while
	// AudioSlots() == VideoSlots(DefaultPageSize) (both 8). P-2 splits the
	// enumeration when a client-declared pageSize makes them diverge.
	slots := l.AudioSlots()
	base := BuildOfferSDP(transport, nil)
	parts := strings.Split(base, "m=")
	header := strings.Replace(parts[0], "7002621380458226650 2", fmt.Sprintf("7002621380458226650 %d", version), 1)
	header = strings.Replace(header, "a=msid-semantic: WMS mixedmslabel", "a=msid-semantic: WMS *", 1)
	mids := "audio video sa sv"
	for i := 0; i < slots; i++ {
		mids += fmt.Sprintf(" r%da r%dv", i, i)
	}
	for i := 0; i < l.ShareSlots; i++ {
		mids += fmt.Sprintf(" s%da s%dv", i, i)
	}
	header = strings.Replace(header, "a=group:BUNDLE audio video", "a=group:BUNDLE "+mids, 1)
	var out strings.Builder
	out.WriteString(header)
	// JVB receives the browser's two local tracks on these transceivers, and
	// a share on the sa/sv pair right after them (SCREEN-01 2.2).
	for _, section := range parts[1:] {
		out.WriteString("m=" + strings.Replace(section, "a=sendrecv", "a=recvonly", 1))
	}
	for kindIndex, kind := range []string{"audio", "video"} {
		section := strings.Replace(parts[kindIndex+1], "a=mid:"+kind, "a=mid:s"+kind[:1], 1)
		out.WriteString("m=" + strings.Replace(section, "a=sendrecv", "a=recvonly", 1))
	}
	for i := 0; i < slots; i++ {
		peer := RemoteMedia{}
		if i < len(peers) {
			peer = peers[i]
		}
		writeReceivePair(&out, parts, fmt.Sprintf("r%d", i), peer.ID, peer)
	}
	// A share slot's stream ID is <member ID>.share, so a person's camera and
	// share never share a tile key (SCREEN-01 2.2, tile identity).
	for i := 0; i < l.ShareSlots; i++ {
		peer := RemoteMedia{}
		if i < len(shares) {
			peer = shares[i]
		}
		writeReceivePair(&out, parts, fmt.Sprintf("s%d", i), peer.ID+".share", peer)
	}
	return out.String()
}

// writeReceivePair writes one receive slot's audio and video sections, mids
// <slot>a and <slot>v, carrying peer's sources under the msid stream ID
// streamID when the slot is occupied.
func writeReceivePair(out *strings.Builder, parts []string, slot, streamID string, peer RemoteMedia) {
	for kindIndex, kind := range []string{"audio", "video"} {
		ssrc := peer.AudioSSRC
		if kind == "video" {
			ssrc = peer.VideoSSRC
		}
		section := strings.Replace(parts[kindIndex+1], "a=mid:"+kind, "a=mid:"+slot+kind[:1], 1)
		// A receive slot never negotiates inactive. Chromium bypasses the
		// receive-side script transform on a transceiver that was inactive when
		// first negotiated, and re-attaching after activation does not recover
		// it (docs/evidence/chromium-inactive-slot). An unoccupied slot stays
		// sendonly and simply carries no a=ssrc; a sendonly slot with zero RTP
		// costs nothing. See docs/design/2026-09-20-receive-slots-no-inactive.md
		section = strings.Replace(section, "a=sendrecv", "a=sendonly", 1)
		out.WriteString("m=" + section)
		if ssrc != 0 {
			fmt.Fprintf(out, "a=msid:%s %s-%s\r\na=ssrc:%d cname:%s\r\na=ssrc:%d msid:%s %s-%s\r\n", streamID, streamID, kind, ssrc, streamID, ssrc, streamID, streamID, kind)
		}
	}
}
