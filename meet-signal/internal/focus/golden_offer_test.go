package focus

import (
	"fmt"
	"strings"
	"testing"
)

// goldenTransport is a fixed, fully synthetic transport (RFC 5737 address) so
// the golden offer is byte-stable across runs and machines.
func goldenTransport() *IceUdpTransport {
	return &IceUdpTransport{
		UFrag: "testufrag",
		Pwd:   "testpwd",
		Candidates: []Candidate{{
			Foundation: "1", Component: "1", Protocol: "udp", Priority: "2130706431",
			IP: "192.0.2.1", Port: "10000", Type: "host", Generation: "0",
		}},
		Fingerprints: []Fingerprint{{Hash: "sha-256", Fingerprint: "AA:BB:CC"}},
	}
}

func crlf(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }

// mediaSlotLimits are the limits the media-slot offer (BuildParticipantOffer)
// is pinned at: 8 media slots, so 8 audio + 8 video receive pairs at the
// default page size. Shipped members take the pooled offer instead
// (BuildPooledOffer); DefaultLimits seats 60, which this offer would turn into
// 60 receive pairs. A hub without the bridge (unit tests) still builds this one.
func mediaSlotLimits() Limits {
	l := DefaultLimits
	l.Admit, l.MediaSlots = 50, 8
	return l
}

// noShareLimits is mediaSlotLimits with sharing off (ShareSlots = 0), the shape
// the empty-room golden pins.
func noShareLimits() Limits {
	l := mediaSlotLimits()
	l.ShareSlots = 0
	return l
}

// TestGoldenParticipantOfferEmptyRoom pins the exact bytes of the first offer a
// joining client sees with sharing off: 4 local recvonly transceivers (audio,
// video and the SCREEN-01 sa/sv share pair) plus AudioSlots() sendonly receive
// pairs, all active from the first offer. An intentional shape change must
// update golden_offer_data_test.go in the same commit and say why.
func TestGoldenParticipantOfferEmptyRoom(t *testing.T) {
	compareGolden(t, BuildParticipantOffer(goldenTransport(), nil, nil, 1, noShareLimits()), goldenEmptyOffer)
}

// T-G2 (SCREEN-01): with ShareSlots = 2 the offer gains two share receive
// pairs after the last r slot, sendonly and empty. 2 is the shipped default
// (Slice 6 sign-off).
func TestGoldenParticipantOfferShareSlots(t *testing.T) {
	l := mediaSlotLimits()
	l.ShareSlots = 2
	compareGolden(t, BuildParticipantOffer(goldenTransport(), nil, nil, 1, l), goldenShareOffer)
	compareGolden(t, BuildParticipantOffer(goldenTransport(), nil, nil, 1, mediaSlotLimits()), goldenShareOffer)
}

func compareGolden(t *testing.T, got, golden string) {
	t.Helper()
	want := crlf(golden)
	if got == want {
		return
	}
	gl, wl := strings.Split(got, "\r\n"), strings.Split(want, "\r\n")
	for i := 0; i < len(gl) && i < len(wl); i++ {
		if gl[i] != wl[i] {
			t.Fatalf("first diff at line %d:\n got: %q\nwant: %q", i+1, gl[i], wl[i])
		}
	}
	t.Fatalf("line count differs: got %d, want %d", len(gl), len(wl))
}

// An occupied slot adds exactly these lines to its section; nothing else moves.
const (
	goldenOccupiedAudio = "a=msid:peer0 peer0-audio\r\n" +
		"a=ssrc:1111 cname:peer0\r\n" +
		"a=ssrc:1111 msid:peer0 peer0-audio\r\n"
	goldenOccupiedVideo = "a=msid:peer0 peer0-video\r\n" +
		"a=ssrc:2222 cname:peer0\r\n" +
		"a=ssrc:2222 msid:peer0 peer0-video\r\n"
)

func TestGoldenParticipantOfferOccupiedSlot(t *testing.T) {
	peers := []RemoteMedia{{ID: "peer0", AudioSSRC: 1111, VideoSSRC: 2222}}
	got := BuildParticipantOffer(goldenTransport(), peers, nil, 1, noShareLimits())

	// The extra lines sit inside the r0a / r0v sections, in order.
	r0a := strings.Index(got, "a=mid:r0a\r\n")
	audio := strings.Index(got, goldenOccupiedAudio)
	r0v := strings.Index(got, "a=mid:r0v\r\n")
	video := strings.Index(got, goldenOccupiedVideo)
	r1a := strings.Index(got, "a=mid:r1a\r\n")
	if !(0 <= r0a && r0a < audio && audio < r0v && r0v < video && video < r1a) {
		t.Fatalf("occupied-slot lines out of order: r0a=%d audio=%d r0v=%d video=%d r1a=%d",
			r0a, audio, r0v, video, r1a)
	}

	// Removing exactly those lines reproduces the empty-room golden byte for byte.
	reduced := strings.Replace(got, goldenOccupiedAudio, "", 1)
	reduced = strings.Replace(reduced, goldenOccupiedVideo, "", 1)
	if reduced != crlf(goldenEmptyOffer) {
		t.Fatal("occupied offer differs from the empty-room golden beyond the slot-0 lines")
	}
}

// T-G2 (SCREEN-01): an occupied share slot carries the sharer's sources under
// the msid stream ID <id>.share, inside its s<i> sections only; nothing else
// moves.
const (
	goldenShareAudio = "a=msid:peer0.share peer0.share-audio\r\n" +
		"a=ssrc:3333 cname:peer0.share\r\n" +
		"a=ssrc:3333 msid:peer0.share peer0.share-audio\r\n"
	goldenShareVideo = "a=msid:peer0.share peer0.share-video\r\n" +
		"a=ssrc:4444 cname:peer0.share\r\n" +
		"a=ssrc:4444 msid:peer0.share peer0.share-video\r\n"
)

func TestGoldenParticipantOfferOccupiedShareSlot(t *testing.T) {
	l := mediaSlotLimits()
	l.ShareSlots = 2
	shares := []RemoteMedia{{}, {ID: "peer0", AudioSSRC: 3333, VideoSSRC: 4444}}
	got := BuildParticipantOffer(goldenTransport(), nil, shares, 1, l)

	s1a := strings.Index(got, "a=mid:s1a\r\n")
	audio := strings.Index(got, goldenShareAudio)
	s1v := strings.Index(got, "a=mid:s1v\r\n")
	video := strings.Index(got, goldenShareVideo)
	if !(0 <= s1a && s1a < audio && audio < s1v && s1v < video) {
		t.Fatalf("share-slot lines out of place: s1a=%d audio=%d s1v=%d video=%d", s1a, audio, s1v, video)
	}
	reduced := strings.Replace(got, goldenShareAudio, "", 1)
	reduced = strings.Replace(reduced, goldenShareVideo, "", 1)
	if reduced != crlf(goldenShareOffer) {
		t.Fatal("occupied share offer differs from goldenShareOffer beyond the s1 lines")
	}
}

// TestGoldenOfferStructureInvariants guards the properties a regenerated golden
// must not silently surrender: fixed mids in fixed order, directions that never
// negotiate inactive, and no SSRCs in unoccupied slots.
func TestGoldenOfferStructureInvariants(t *testing.T) {
	l := mediaSlotLimits()
	l.ShareSlots = 2
	offer := BuildParticipantOffer(goldenTransport(), nil, nil, 1, l)

	mids := []string{"audio", "video", "sa", "sv"}
	for i := 0; i < l.AudioSlots(); i++ {
		mids = append(mids, fmt.Sprintf("r%da", i), fmt.Sprintf("r%dv", i))
	}
	for i := 0; i < l.ShareSlots; i++ {
		mids = append(mids, fmt.Sprintf("s%da", i), fmt.Sprintf("s%dv", i))
	}
	if want := "a=group:BUNDLE " + strings.Join(mids, " ") + "\r\n"; strings.Count(offer, want) != 1 {
		t.Fatalf("BUNDLE line missing or duplicated: %q", want)
	}

	sections := strings.Split(offer, "m=")[1:]
	if len(sections) != len(mids) {
		t.Fatalf("got %d media sections, want %d", len(sections), len(mids))
	}
	for i, sec := range sections {
		if !strings.Contains(sec, "a=mid:"+mids[i]+"\r\n") {
			t.Errorf("section %d: want mid %s", i, mids[i])
		}
		dir := "a=sendonly\r\n"
		if i < 4 {
			dir = "a=recvonly\r\n"
		}
		if !strings.Contains(sec, dir) {
			t.Errorf("section %d (%s): want %s", i, mids[i], strings.TrimSpace(dir))
		}
		if i >= 4 && strings.Contains(sec, "a=ssrc:") {
			t.Errorf("unoccupied slot %s carries an a=ssrc line", mids[i])
		}
	}

	// No section ever negotiates inactive or keeps the base offer's sendrecv.
	for _, banned := range []string{"a=inactive", "a=sendrecv"} {
		if strings.Contains(offer, banned) {
			t.Errorf("offer contains %s", banned)
		}
	}
	// CRLF discipline: every \n is part of a \r\n.
	if strings.Count(offer, "\n") != strings.Count(offer, "\r\n") {
		t.Error("offer contains a bare LF")
	}
}
