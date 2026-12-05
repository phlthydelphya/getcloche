package focus

import (
	"fmt"
	"strconv"
	"strings"
)

// BuildOfferSDP turns JVB's Colibri2 transport reply into a complete SDP offer
// (JVB is the offerer, mirroring how Jicofo drives clients). Bundle-only,
// rtcp-mux, opus 111 + VP8 100 as declared in defaultMedias().
func BuildOfferSDP(t *IceUdpTransport, jvbSources []MediaSource) string {
	connIP, connPort := "0.0.0.0", "9"
	if len(t.Candidates) > 0 {
		connIP, connPort = t.Candidates[0].IP, t.Candidates[0].Port
	}
	fp := Fingerprint{Hash: "sha-256"}
	if len(t.Fingerprints) > 0 {
		fp = t.Fingerprints[0]
	}
	var audioSSRC, videoSSRC uint32
	for _, s := range jvbSources {
		if len(s.Sources) == 0 {
			continue
		}
		switch s.Type {
		case "audio":
			audioSSRC = s.Sources[0].SSRC
		case "video":
			videoSSRC = s.Sources[0].SSRC
		}
	}

	var b strings.Builder
	b.WriteString("v=0\r\n")
	b.WriteString("o=- 7002621380458226650 2 IN IP4 0.0.0.0\r\n")
	b.WriteString("s=-\r\n")
	b.WriteString("t=0 0\r\n")
	b.WriteString("a=group:BUNDLE audio video\r\n")
	b.WriteString("a=msid-semantic: WMS mixedmslabel\r\n")

	writeCommon := func() {
		b.WriteString("c=IN IP4 " + connIP + "\r\n")
		b.WriteString("a=rtcp:9 IN IP4 0.0.0.0\r\n")
		for _, c := range t.Candidates {
			b.WriteString(candidateLine(c) + "\r\n")
		}
		b.WriteString("a=ice-ufrag:" + t.UFrag + "\r\n")
		b.WriteString("a=ice-pwd:" + t.Pwd + "\r\n")
		b.WriteString("a=ice-options:trickle\r\n")
		b.WriteString("a=fingerprint:" + fp.Hash + " " + fp.Fingerprint + "\r\n")
		b.WriteString("a=setup:actpass\r\n")
		b.WriteString("a=rtcp-mux\r\n")
		b.WriteString("a=extmap-allow-mixed\r\n")
	}

	b.WriteString("m=audio " + connPort + " UDP/TLS/RTP/SAVPF 111\r\n")
	writeCommon()
	b.WriteString("a=mid:audio\r\n")
	b.WriteString("a=sendrecv\r\n")
	b.WriteString("a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\r\n")
	b.WriteString("a=extmap:5 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n")
	b.WriteString("a=rtpmap:111 opus/48000/2\r\n")
	b.WriteString("a=fmtp:111 minptime=10;useinbandfec=1\r\n")
	b.WriteString("a=rtcp-fb:111 transport-cc\r\n")
	if audioSSRC != 0 {
		fmt.Fprintf(&b, "a=ssrc:%d cname:mixedmslabel\r\n", audioSSRC)
		fmt.Fprintf(&b, "a=ssrc:%d msid:mixedmslabel mixedlabelaudio0\r\n", audioSSRC)
	}

	b.WriteString("m=video " + connPort + " UDP/TLS/RTP/SAVPF 100\r\n")
	writeCommon()
	b.WriteString("a=mid:video\r\n")
	b.WriteString("a=sendrecv\r\n")
	b.WriteString("a=extmap:3 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time\r\n")
	b.WriteString("a=extmap:5 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n")
	b.WriteString("a=rtpmap:100 VP8/90000\r\n")
	b.WriteString("a=fmtp:100 x-google-start-bitrate=800\r\n")
	b.WriteString("a=rtcp-fb:100 ccm fir\r\n")
	b.WriteString("a=rtcp-fb:100 nack\r\n")
	b.WriteString("a=rtcp-fb:100 nack pli\r\n")
	b.WriteString("a=rtcp-fb:100 transport-cc\r\n")
	if videoSSRC != 0 {
		fmt.Fprintf(&b, "a=ssrc:%d cname:mixedmslabel\r\n", videoSSRC)
		fmt.Fprintf(&b, "a=ssrc:%d msid:mixedmslabel mixedlabelvideo0\r\n", videoSSRC)
	}

	return b.String()
}

func candidateLine(c Candidate) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "a=candidate:%s %s %s %s %s %s typ %s",
		c.Foundation, c.Component, c.Protocol, c.Priority, c.IP, c.Port, c.Type)
	if c.RelAddr != "" {
		sb.WriteString(" raddr " + c.RelAddr + " rport " + c.RelPort)
	}
	if c.Generation != "" {
		sb.WriteString(" generation " + c.Generation)
	}
	return sb.String()
}

// AnswerInfo is everything meet-signal needs out of the browser's SDP answer.
type AnswerInfo struct {
	UFrag       string
	Pwd         string
	Fingerprint Fingerprint
	Candidates  []Candidate
	AudioSSRC   uint32
	VideoSSRCs  []uint32
	// The share send pair, read by mid sa/sv (SCREEN-01 2.4).
	ShareAudioSSRC  uint32
	ShareVideoSSRCs []uint32
}

// ParseAnswer extracts ICE credentials, the DTLS fingerprint, candidates and
// SSRCs from an SDP answer. Deliberately a line parser: the answer shape from
// a browser answering our offer is predictable.
//
// SSRCs are read by mid, never by m-line kind (SCREEN-01 2.4). Only the send
// mids audio, video, sa and sv, matched exactly, may declare SSRCs: audio mids
// at most one, video mids at most VideoSSRCsPerMid. An SSRC on any other mid
// (the r<i>/s<i> receive slots, or a section whose mid is not yet known), or
// one SSRC on two mids, rejects the answer whole.
func ParseAnswer(sdp string) (*AnswerInfo, error) {
	a := &AnswerInfo{}
	mid := ""
	byMid := map[string][]uint32{}
	midOf := map[uint32]string{}

	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimRight(line, "\r")
		switch {
		case strings.HasPrefix(line, "m="):
			mid = ""
		case strings.HasPrefix(line, "a=mid:"):
			mid = strings.TrimPrefix(line, "a=mid:")
		case strings.HasPrefix(line, "a=ice-ufrag:"):
			if a.UFrag == "" {
				a.UFrag = strings.TrimPrefix(line, "a=ice-ufrag:")
			}
		case strings.HasPrefix(line, "a=ice-pwd:"):
			if a.Pwd == "" {
				a.Pwd = strings.TrimPrefix(line, "a=ice-pwd:")
			}
		case strings.HasPrefix(line, "a=fingerprint:"):
			if a.Fingerprint.Fingerprint == "" {
				parts := strings.SplitN(strings.TrimPrefix(line, "a=fingerprint:"), " ", 2)
				if len(parts) == 2 {
					a.Fingerprint = Fingerprint{Hash: parts[0], Fingerprint: parts[1]}
				}
			}
		case strings.HasPrefix(line, "a=setup:"):
			if a.Fingerprint.Setup == "" {
				a.Fingerprint.Setup = strings.TrimPrefix(line, "a=setup:")
			}
		case strings.HasPrefix(line, "a=candidate:"):
			if c, ok := parseCandidate(strings.TrimPrefix(line, "a=candidate:")); ok {
				a.Candidates = append(a.Candidates, c)
			}
		case strings.HasPrefix(line, "a=ssrc:"):
			rest := strings.TrimPrefix(line, "a=ssrc:")
			num, _, _ := strings.Cut(rest, " ")
			n, err := strconv.ParseUint(num, 10, 32)
			if err != nil {
				continue
			}
			ssrc := uint32(n)
			if other, seen := midOf[ssrc]; seen {
				if other != mid {
					return nil, fmt.Errorf("answer declares SSRC %d on mids %q and %q", ssrc, other, mid)
				}
				continue
			}
			midOf[ssrc] = mid
			byMid[mid] = append(byMid[mid], ssrc)
		}
	}

	if a.UFrag == "" || a.Pwd == "" || a.Fingerprint.Fingerprint == "" {
		return nil, fmt.Errorf("incomplete answer: ufrag=%q pwd-len=%d fingerprint=%q",
			a.UFrag, len(a.Pwd), a.Fingerprint.Fingerprint)
	}
	for m, ssrcs := range byMid {
		switch m {
		case "audio", "sa":
			if len(ssrcs) > 1 {
				return nil, fmt.Errorf("answer declares %d SSRCs on audio mid %q", len(ssrcs), m)
			}
		case "video", "sv":
			if len(ssrcs) > VideoSSRCsPerMid {
				return nil, fmt.Errorf("answer declares %d SSRCs on video mid %q", len(ssrcs), m)
			}
		default:
			return nil, fmt.Errorf("answer declares an SSRC on mid %q", m)
		}
	}
	if s := byMid["audio"]; len(s) > 0 {
		a.AudioSSRC = s[0]
	}
	a.VideoSSRCs = byMid["video"]
	if s := byMid["sa"]; len(s) > 0 {
		a.ShareAudioSSRC = s[0]
	}
	a.ShareVideoSSRCs = byMid["sv"]
	return a, nil
}

// parseCandidate parses "foundation component protocol priority ip port typ type ...".
func parseCandidate(s string) (Candidate, bool) {
	f := strings.Fields(s)
	if len(f) < 8 {
		return Candidate{}, false
	}
	c := Candidate{
		Foundation: f[0], Component: f[1], Protocol: f[2],
		Priority: f[3], IP: f[4], Port: f[5],
	}
	if f[6] != "typ" {
		return Candidate{}, false
	}
	c.Type = f[7]
	for i := 8; i+1 < len(f); i += 2 {
		switch f[i] {
		case "raddr":
			c.RelAddr = f[i+1]
		case "rport":
			c.RelPort = f[i+1]
		case "generation":
			c.Generation = f[i+1]
		case "network-id":
			c.Network = f[i+1]
		}
	}
	return c, true
}
