package signal

import (
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	"latch.local/meet-signal/internal/focus"
)

var audioReceiveMid = regexp.MustCompile(`^a=mid:r\d+a$`)

// The re-offer after a peer's answer is sized by the hub's limits, which only
// NewHub sets: without them the peer array is empty and the answered peer's
// slot indexes past it.
func TestAnswerReofferCarriesEveryAudioSlot(t *testing.T) {
	h := testHub()
	alice, _ := h.register("demo", "alice", "")
	bob, _ := h.register("demo", "bob", "")
	if alice == nil || bob == nil {
		t.Fatal("register refused a member")
	}

	h.mu.Lock()
	room := h.rooms["demo"]
	for i, m := range []*Member{alice, bob} {
		m.slot = i
		m.transport = &focus.IceUdpTransport{UFrag: "u", Pwd: "p"}
	}
	bob.answer = &focus.AnswerInfo{AudioSSRC: 1111, VideoSSRCs: []uint32{2222}}
	room.MediaRevision++
	h.refreshOffersLocked(room)
	h.mu.Unlock()

	var sdp string
	for len(alice.send) > 0 {
		var m Message
		if err := json.Unmarshal(<-alice.send, &m); err != nil {
			t.Fatal(err)
		}
		if m.Type == TypeOffer {
			sdp = m.SDP
		}
	}
	if sdp == "" {
		t.Fatal("alice was not re-offered after bob answered")
	}
	slots := 0
	for _, line := range strings.Split(sdp, "\r\n") {
		if audioReceiveMid.MatchString(line) {
			slots++
		}
	}
	if want := focus.DefaultLimits.AudioSlots(); slots != want {
		t.Errorf("offer has %d audio receive slots, want %d", slots, want)
	}
	if !strings.Contains(sdp, "a=ssrc:1111 cname:bob") {
		t.Error("offer does not carry bob's answered audio source")
	}
}
