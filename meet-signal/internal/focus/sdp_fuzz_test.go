package focus

import "testing"

// FuzzParseAnswer feeds the SDP parser what any room member can send as its answer. Whatever it
// is given, ParseAnswer must not panic, and an answer it accepts must keep its contract: at most
// VideoSSRCsPerMid SSRCs on each video mid, and no SSRC claimed by two send slots.
// CI fuzzes it for 30 s (.github/workflows/security.yml); plain `go test` runs the seeds.
func FuzzParseAnswer(f *testing.F) {
	f.Add("v=0\r\na=group:BUNDLE audio video\r\nm=audio 52341 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\n" +
		"a=ice-ufrag:abcd\r\na=ice-pwd:clientpwdvalue\r\na=fingerprint:sha-256 BB:50:EE:83:47:4C\r\n" +
		"a=setup:active\r\na=candidate:1 1 udp 2122260223 192.168.1.50 52341 typ host generation 0\r\n" +
		"a=ssrc:1111111111 cname:c\r\nm=video 52341 UDP/TLS/RTP/SAVPF 100\r\na=mid:video\r\na=ssrc:2222222222 cname:c\r\n")
	f.Add("m=audio 1 x 1\na=mid:audio\na=ssrc:5 cname:a\nm=video 1 x 1\na=mid:video\na=ssrc:5 cname:a\n")
	f.Add("a=ssrc:4294967296\na=candidate:\na=fingerprint:\nm=\na=mid:sv\na=ssrc:-1\n")
	f.Fuzz(func(t *testing.T, sdp string) {
		info, err := ParseAnswer(sdp)
		if err != nil {
			return
		}
		if info == nil {
			t.Fatal("nil info with nil error")
		}
		if len(info.VideoSSRCs) > VideoSSRCsPerMid || len(info.ShareVideoSSRCs) > VideoSSRCsPerMid {
			t.Fatalf("too many video SSRCs accepted: %v %v", info.VideoSSRCs, info.ShareVideoSSRCs)
		}
		seen := map[uint32]string{}
		claim := func(slot string, ssrc uint32) {
			if ssrc == 0 {
				return
			}
			if prev, ok := seen[ssrc]; ok && prev != slot {
				t.Fatalf("SSRC %d accepted on both %s and %s", ssrc, prev, slot)
			}
			seen[ssrc] = slot
		}
		claim("audio", info.AudioSSRC)
		claim("share audio", info.ShareAudioSSRC)
		for _, s := range info.VideoSSRCs {
			claim("video", s)
		}
		for _, s := range info.ShareVideoSSRCs {
			claim("share video", s)
		}
	})
}
