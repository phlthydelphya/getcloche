package focus

import (
	"fmt"
	"strings"
)

// Pooled receive slots (Slice 7 kit, step 4), the shipped offer since Slice 8.
// BuildParticipantOffer remains for a hub without the bridge (unit tests).
//
// With ssrc-rewriting on, JVB forwards each receiver's media on SSRCs it picks
// for that receiver from a bounded pool (kit, step 1 findings 2 and 4). The
// receiver's offer lists those rewritten SSRCs, one per receive mid, and the
// counts are fixed: they never grow with the number of people in the room.

// PooledAudioSlots is the number of audio receive mids in a pooled offer
// (r0a..r5a): the loudest-only audio pool, with room past JVB's audio
// ssrc-limit for the one extra SSRC step 1 saw (finding 5).
const PooledAudioSlots = 6

// PooledSlots is one receiver's slot table as the offer carries it: the
// rewritten SSRC on each receive mid, 0 for an empty slot. Audio[i] is mid
// r<i>a, Video[i] is r<i>v, and Share[i] is the s<i>a / s<i>v pair.
type PooledSlots struct {
	Audio []uint32
	Video []uint32
	Share []RemoteMedia // ID unused: the page-map labels pooled slots
}

// BuildPooledOffer builds a receiver's offer from its pooled slot table. The
// send sections (audio, video, sa, sv) are BuildParticipantOffer's; then come
// the audio mids, the share pairs and, last, the video mids. Every
// receive mid is sendonly, never inactive (participants.go, writeReceivePair),
// and an occupied one carries its SSRC under a stream ID named after the mid,
// because the owner behind a pooled SSRC changes without renegotiation.
func BuildPooledOffer(transport *IceUdpTransport, s PooledSlots, version uint64) string {
	base := BuildOfferSDP(transport, nil)
	parts := strings.Split(base, "m=")
	header := strings.Replace(parts[0], "7002621380458226650 2", fmt.Sprintf("7002621380458226650 %d", version), 1)
	header = strings.Replace(header, "a=msid-semantic: WMS mixedmslabel", "a=msid-semantic: WMS *", 1)
	// The video mids come last: their count follows the receiver's page size,
	// and an offer may only add m-lines after the ones already negotiated, so a
	// larger page appends r<n>v and moves no other mid.
	mids := "audio video sa sv"
	for i := range s.Audio {
		mids += fmt.Sprintf(" r%da", i)
	}
	for i := range s.Share {
		mids += fmt.Sprintf(" s%da s%dv", i, i)
	}
	for i := range s.Video {
		mids += fmt.Sprintf(" r%dv", i)
	}
	header = strings.Replace(header, "a=group:BUNDLE audio video", "a=group:BUNDLE "+mids, 1)
	var out strings.Builder
	out.WriteString(header)
	for _, section := range parts[1:] {
		out.WriteString("m=" + strings.Replace(section, "a=sendrecv", "a=recvonly", 1))
	}
	for kindIndex, kind := range []string{"audio", "video"} {
		section := strings.Replace(parts[kindIndex+1], "a=mid:"+kind, "a=mid:s"+kind[:1], 1)
		out.WriteString("m=" + strings.Replace(section, "a=sendrecv", "a=recvonly", 1))
	}
	for i, ssrc := range s.Audio {
		writePooledSection(&out, parts[1], "audio", fmt.Sprintf("r%da", i), ssrc)
	}
	for i, share := range s.Share {
		writePooledSection(&out, parts[1], "audio", fmt.Sprintf("s%da", i), share.AudioSSRC)
		writePooledSection(&out, parts[2], "video", fmt.Sprintf("s%dv", i), share.VideoSSRC)
	}
	for i, ssrc := range s.Video {
		writePooledSection(&out, parts[2], "video", fmt.Sprintf("r%dv", i), ssrc)
	}
	return out.String()
}

// writePooledSection writes one sendonly receive section with mid mid,
// carrying ssrc when it is not 0.
func writePooledSection(out *strings.Builder, section, kind, mid string, ssrc uint32) {
	section = strings.Replace(section, "a=mid:"+kind, "a=mid:"+mid, 1)
	section = strings.Replace(section, "a=sendrecv", "a=sendonly", 1)
	out.WriteString("m=" + section)
	if ssrc != 0 {
		fmt.Fprintf(out, "a=msid:%s %s\r\na=ssrc:%d cname:%s\r\na=ssrc:%d msid:%s %s\r\n", mid, mid, ssrc, mid, ssrc, mid, mid)
	}
}
