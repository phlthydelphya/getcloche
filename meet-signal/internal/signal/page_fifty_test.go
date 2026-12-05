package signal

import (
	"encoding/json"
	"math"
	"regexp"
	"testing"
	"time"

	"latch.local/meet-signal/internal/focus"
)

// Failing-first gates for threat T7 (framework §4): page-size and page-flip
// amplification. Controls (§3.2): the server clamps the declared pageSize, and
// `page` messages are at least specPageInterval apart per member. RED by design
// until P-2:
//
//	go test -run 'PageSize|PageFlips' ./internal/signal/

// specPageInterval is the §3.2 `page` rate limit.
const specPageInterval = 250 * time.Millisecond

var videoSlotMid = regexp.MustCompile(`(?m)^a=mid:r\d+v\r?$`)

// seatedMediaMember seats a guest that has finished negotiating, so the server may
// renegotiate it at any time. The guest is admitted in process through the
// same knock -> admit exchange as the socket harness (admission), the S1b path
// for anyone but the host: the host's Welcome admits it, then it announces
// ready.
func seatedMediaMember(t *testing.T, h *Hub, roomID, id string) *Member {
	t.Helper()
	host, _ := h.register(roomID, "host", "")
	m, _ := h.register(roomID, id, "")
	room := h.rooms[roomID]
	room.KeyPackages["host"], room.KeyPackages[id] = "a2V5", "a2V5"
	knock, commit, welcome := admission(id)
	knock.Knock.Invite = testFixtureInviteRaw // testHub's rooms take knocks by invite
	for _, step := range []struct {
		from *Member
		msg  *Message
	}{
		{host, &Message{Type: TypeReady}},
		{m, knock},
		{host, commit},
		{host, welcome},
		{m, &Message{Type: TypeReady}},
	} {
		if err := h.handle(step.from, step.msg); err != nil {
			t.Fatalf("admitting %s: %s: %v", id, step.msg.Type, err)
		}
	}
	if !m.admitted || !m.ready {
		t.Fatalf("%s was not admitted", id)
	}
	drain(host)
	m.endpointID = id
	m.transport = &focus.IceUdpTransport{UFrag: "u", Pwd: "p"}
	m.answer = &focus.AnswerInfo{AudioSSRC: 1, VideoSSRCs: []uint32{2}}
	drain(m)
	return m
}

func TestJoinPageSizeIsClampedServerSide(t *testing.T) {
	l := focus.DefaultLimits
	for _, c := range []struct {
		name     string
		declared int
		want     int
		atMost   bool // the security property is the bound, not the exact count
	}{
		{"declared size is honoured", 3, l.VideoSlots(3), false},
		{"absent means the default", 0, l.VideoSlots(focus.DefaultPageSize), false},
		{"negative means the default", -5, l.VideoSlots(focus.DefaultPageSize), false},
		{"oversized is clamped", 1000, l.VideoSlots(l.MaxPageSize), true},
		{"max int is clamped", math.MaxInt, l.VideoSlots(l.MaxPageSize), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := testHub()
			m := seatedMediaMember(t, h, "room", "alice")
			h.declarePageSize(m, c.declared)
			h.mu.Lock()
			h.offerLocked(h.rooms["room"], m)
			h.mu.Unlock()
			var offer Message
			json.Unmarshal(<-m.send, &offer)
			got := len(videoSlotMid.FindAllString(offer.SDP, -1))
			if c.atMost && got > c.want {
				t.Errorf("pageSize %d: %d video receive slots, want at most %d", c.declared, got, c.want)
			}
			if !c.atMost && got != c.want {
				t.Errorf("pageSize %d: %d video receive slots, want %d", c.declared, got, c.want)
			}
		})
	}
}

func TestPageFlipsAreRateLimited(t *testing.T) {
	h := testHub()
	m := seatedMediaMember(t, h, "room", "alice")
	// Decoded the way readPump decodes a frame, so P-2's `page` field is read
	// from the wire JSON.
	page := func() error {
		var msg Message
		if err := json.Unmarshal([]byte(`{"type":"page","page":0}`), &msg); err != nil {
			t.Fatal(err)
		}
		return h.handle(m, &msg)
	}
	if err := page(); err != nil {
		t.Fatalf("first page refused: %v", err)
	}
	drain(m)
	version := m.offerVersion
	if page() == nil {
		t.Errorf("a page sooner than %v after the last one was accepted", specPageInterval)
	}
	// Enforcement: a refused flip renegotiates nothing.
	if m.offerVersion != version || len(m.send) != 0 {
		t.Error("a refused page still renegotiated the member")
	}
	time.Sleep(specPageInterval + 20*time.Millisecond)
	if err := page(); err != nil {
		t.Errorf("a page after the interval was refused: %v", err)
	}
}
