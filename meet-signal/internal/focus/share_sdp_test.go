package focus

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// SCREEN-01 step 6: ParseAnswer reads SSRCs by mid, exactly, and rejects a
// hostile answer whole (design 2.4; T-G1, T-G1b cases (a) to (e), (g), (i)).

// mline is one media section of a test answer: its mid and the SSRCs it
// declares (each written twice, cname and msid, as a browser does).
type mline struct {
	mid   string
	ssrcs []uint32
}

func shareAnswer(lines ...mline) string {
	var b strings.Builder
	b.WriteString("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n")
	for i, l := range lines {
		kind := "audio"
		if strings.HasSuffix(l.mid, "v") || l.mid == "video" {
			kind = "video"
		}
		fmt.Fprintf(&b, "m=%s 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:%s\r\n", kind, l.mid)
		if i == 0 {
			b.WriteString("a=ice-ufrag:uf\r\na=ice-pwd:pwpwpwpwpwpwpwpwpwpwpwpw\r\na=fingerprint:sha-256 11:22\r\na=setup:active\r\n")
		}
		for _, s := range l.ssrcs {
			fmt.Fprintf(&b, "a=ssrc:%d cname:c\r\na=ssrc:%d msid:- t\r\n", s, s)
		}
	}
	return b.String()
}

// the full shape of a client answer to a ShareSlots = 1 offer, idle receive
// slots declaring nothing.
func fullAnswer(audio, video, sa, sv []uint32) string {
	return shareAnswer(mline{"audio", audio}, mline{"video", video}, mline{"sa", sa}, mline{"sv", sv},
		mline{"r0a", nil}, mline{"r0v", nil}, mline{"s0a", nil}, mline{"s0v", nil})
}

// T-G1: camera and share SSRCs never mix; share audio is kept.
func TestParseAnswerReadsShareSSRCsByMid(t *testing.T) {
	a, err := ParseAnswer(fullAnswer([]uint32{1}, []uint32{2}, []uint32{3}, []uint32{4}))
	if err != nil {
		t.Fatalf("ParseAnswer: %v", err)
	}
	if a.AudioSSRC != 1 || !slices.Equal(a.VideoSSRCs, []uint32{2}) || a.ShareAudioSSRC != 3 || !slices.Equal(a.ShareVideoSSRCs, []uint32{4}) {
		t.Fatalf("got audio %d video %v share audio %d share video %v; want 1 [2] 3 [4]",
			a.AudioSSRC, a.VideoSSRCs, a.ShareAudioSSRC, a.ShareVideoSSRCs)
	}
}

// T-G1: s0a is a receive slot and is never read as sa; nor is anything that
// merely starts with sa, sv, r or s.
func TestParseAnswerNeverReadsAReceiveSlotAsShare(t *testing.T) {
	for _, mid := range []string{"s0a", "s0v", "r0a", "r12v", "sa0", "sv1", "s0", "rx", "sax"} {
		_, err := ParseAnswer(shareAnswer(mline{"audio", []uint32{1}}, mline{"video", []uint32{2}}, mline{mid, []uint32{9}}))
		if err == nil {
			t.Errorf("an SSRC on mid %q was accepted", mid)
		}
	}
}

// T-G1b: hostile answers are rejected whole. Nv = 1 (kit A3, T-C1), so Nv+1
// = 2.
func TestParseAnswerRejectsHostileAnswersWhole(t *testing.T) {
	for _, tc := range []struct {
		name   string
		answer string
	}{
		{"(a) 2 SSRCs on sa", fullAnswer([]uint32{1}, []uint32{2}, []uint32{3, 5}, []uint32{4})},
		{"(a') 2 SSRCs on audio", fullAnswer([]uint32{1, 5}, []uint32{2}, nil, nil)},
		{"(b) Nv+1 on sv", fullAnswer([]uint32{1}, []uint32{2}, []uint32{3}, []uint32{4, 5})},
		{"(c) Nv+1 on video", fullAnswer([]uint32{1}, []uint32{2, 5}, nil, nil)},
		{"(d) an SSRC on r0v", shareAnswer(mline{"audio", []uint32{1}}, mline{"video", []uint32{2}}, mline{"r0v", []uint32{5}})},
		{"(d) an SSRC on s0a", shareAnswer(mline{"audio", []uint32{1}}, mline{"video", []uint32{2}}, mline{"s0a", []uint32{5}})},
		{"(e) one SSRC on video and sv", fullAnswer([]uint32{1}, []uint32{2}, nil, []uint32{2})},
		{"(e') one SSRC on audio and sa", fullAnswer([]uint32{1}, []uint32{2}, []uint32{1}, nil)},
	} {
		if a, err := ParseAnswer(tc.answer); err == nil {
			t.Errorf("%s: accepted as %+v", tc.name, a)
		}
	}
}

// T-G1b (g) a valid answer is accepted; (i) [rev 7.8, GM2] an idle sa (and a
// mic-off audio) with 0 SSRCs is accepted.
func TestParseAnswerAcceptsValidAndIdleAnswers(t *testing.T) {
	for _, tc := range []struct {
		name   string
		answer string
	}{
		{"(g) valid, sharing", fullAnswer([]uint32{1}, []uint32{2}, []uint32{3}, []uint32{4})},
		{"(i) idle sa and sv", fullAnswer([]uint32{1}, []uint32{2}, nil, nil)},
		{"(i) idle sa, share video only", fullAnswer([]uint32{1}, []uint32{2}, nil, []uint32{4})},
		{"(i) mic off", fullAnswer(nil, []uint32{2}, nil, nil)},
	} {
		if _, err := ParseAnswer(tc.answer); err != nil {
			t.Errorf("%s: rejected: %v", tc.name, err)
		}
	}
}
