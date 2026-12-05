package focus

import (
	"strings"
	"testing"
)

func TestBuildOfferSDPAndParseAnswer(t *testing.T) {
	transport := &IceUdpTransport{
		UFrag: "26ant1ioqu7qnr",
		Pwd:   "9q8uj7tg6j4rc4i6ulc1pmsq9",
		Candidates: []Candidate{{
			Foundation: "1", Component: "1", Protocol: "udp", Priority: "2130706431",
			IP: "172.18.0.4", Port: "10000", Type: "host", Generation: "0", Network: "0",
			ID: "5bbb5d5e101f870f0ffffffffdf286239",
		}},
		Fingerprints: []Fingerprint{{
			Fingerprint: "F1:05:72:F8:F3:F4:B4:65:5B:9A:FC:81:24:11:23:78:D5:42:54:B1:F2:66:2F:82:CC:2B:01:1C:DB:98:BE:C0",
			Setup:       "actpass",
			Hash:        "sha-256",
		}},
	}
	sources := []MediaSource{
		{Type: "audio", ID: "jvb-a0", Sources: []Source{{SSRC: 411312308, Name: "jvb-a0"}}},
		{Type: "video", ID: "jvb-v0", Sources: []Source{{SSRC: 3929652146, Name: "jvb-v0"}}},
	}

	offer := BuildOfferSDP(transport, sources)
	for _, want := range []string{
		"a=ice-ufrag:26ant1ioqu7qnr",
		"a=ice-pwd:9q8uj7tg6j4rc4i6ulc1pmsq9",
		"a=fingerprint:sha-256 F1:05:72:F8",
		"a=candidate:1 1 udp 2130706431 172.18.0.4 10000 typ host generation 0",
		"m=audio 10000 UDP/TLS/RTP/SAVPF 111",
		"m=video 10000 UDP/TLS/RTP/SAVPF 100",
		"a=group:BUNDLE audio video",
		"a=ssrc:411312308 msid:mixedmslabel mixedlabelaudio0",
		"a=ssrc:3929652146 msid:mixedmslabel mixedlabelvideo0",
	} {
		if !strings.Contains(offer, want) {
			t.Errorf("offer missing %q", want)
		}
	}

	answer := "v=0\r\n" +
		"o=- 123 2 IN IP4 0.0.0.0\r\n" +
		"s=-\r\n" +
		"t=0 0\r\n" +
		"a=group:BUNDLE audio video\r\n" +
		"m=audio 52341 UDP/TLS/RTP/SAVPF 111\r\n" +
		"a=mid:audio\r\n" +
		"a=ice-ufrag:abcd\r\n" +
		"a=ice-pwd:clientpwdvalue\r\n" +
		"a=fingerprint:sha-256 BB:50:EE:83:47:4C\r\n" +
		"a=setup:active\r\n" +
		"a=candidate:1 1 udp 2122260223 192.168.1.50 52341 typ host generation 0 network-id 1\r\n" +
		"a=ssrc:1111111111 cname:clientcname\r\n" +
		"m=video 52341 UDP/TLS/RTP/SAVPF 100\r\n" +
		"a=mid:video\r\n" +
		"a=ice-ufrag:abcd\r\n" +
		"a=ssrc:2222222222 cname:clientcname\r\n"

	info, err := ParseAnswer(answer)
	if err != nil {
		t.Fatalf("ParseAnswer: %v", err)
	}
	if info.UFrag != "abcd" || info.Pwd != "clientpwdvalue" {
		t.Errorf("ice creds: %+v", info)
	}
	if info.Fingerprint.Fingerprint != "BB:50:EE:83:47:4C" || info.Fingerprint.Setup != "active" {
		t.Errorf("fingerprint: %+v", info.Fingerprint)
	}
	if len(info.Candidates) != 1 || info.Candidates[0].IP != "192.168.1.50" || info.Candidates[0].Network != "1" {
		t.Errorf("candidates: %+v", info.Candidates)
	}
	if info.AudioSSRC != 1111111111 {
		t.Errorf("audio ssrc: %d", info.AudioSSRC)
	}
	if len(info.VideoSSRCs) != 1 || info.VideoSSRCs[0] != 2222222222 {
		t.Errorf("video ssrcs: %v", info.VideoSSRCs)
	}
}

func TestOfferUsesParticipantSourcesAndStableReceiveSlots(t *testing.T) {
	transport := &IceUdpTransport{UFrag: "ufrag", Pwd: "password", Fingerprints: []Fingerprint{{Hash: "sha-256", Fingerprint: "AA:BB"}}}
	l := mediaSlotLimits()
	peers := make([]RemoteMedia, l.AudioSlots())
	peers[2] = RemoteMedia{ID: "bob", AudioSSRC: 123, VideoSSRC: 456}
	sdp := BuildParticipantOffer(transport, peers, nil, 3, l)
	for _, expected := range []string{"a=mid:r2a", "a=mid:r2v", "a=ssrc:123 msid:bob bob-audio", "a=ssrc:456 msid:bob bob-video", "o=- 7002621380458226650 3"} {
		if !strings.Contains(sdp, expected) {
			t.Errorf("missing %q", expected)
		}
	}
	if strings.Contains(sdp, "a=ice-lite") {
		t.Fatal("JVB uses full ICE, not ICE-lite")
	}
	if count := strings.Count(sdp, "m="); count != 4+l.AudioSlots()+l.VideoSlots(DefaultPageSize)+2*l.ShareSlots {
		t.Fatalf("got %d media sections", count)
	}
}
