package signal

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// SCREEN-01 step 6: answers through answerMedia. The cross-member reuse
// check with its reservation, and a rejected answer's recovery: no error
// frame, the member alone re-offered, no AcceptAnswer, no MediaRevision bump
// (design 2.4; T-G1b through the hub, cases (a), (d), (e), (f), (h)).

type sec struct {
	mid   string
	ssrcs []uint32
}

// answerOf builds a browser answer from its sections, in order.
func answerOf(secs ...sec) string {
	var b strings.Builder
	b.WriteString("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n")
	for i, s := range secs {
		kind := "audio"
		if strings.HasSuffix(s.mid, "v") || s.mid == "video" {
			kind = "video"
		}
		fmt.Fprintf(&b, "m=%s 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:%s\r\n", kind, s.mid)
		if i == 0 {
			b.WriteString("a=ice-ufrag:uf\r\na=ice-pwd:pwpwpwpwpwpwpwpwpwpwpwpw\r\na=fingerprint:sha-256 11:22\r\na=setup:active\r\n")
		}
		for _, ssrc := range s.ssrcs {
			fmt.Fprintf(&b, "a=ssrc:%d cname:c\r\n", ssrc)
		}
	}
	return b.String()
}

// shareSDP is a full answer: the camera pair and the share pair.
func shareSDP(audio, video, sa, sv uint32) string {
	var secs []sec
	for _, s := range []struct {
		mid  string
		ssrc uint32
	}{{"audio", audio}, {"video", video}, {"sa", sa}, {"sv", sv}} {
		var ssrcs []uint32
		if s.ssrc != 0 {
			ssrcs = []uint32{s.ssrc}
		}
		secs = append(secs, sec{s.mid, ssrcs})
	}
	return answerOf(append(secs, sec{"r0a", nil}, sec{"r0v", nil})...)
}

// assertRetried checks a first rejection of m's answer: handle returned no
// error (so no error frame), m's only message is one re-offer with the next
// version, the fake JVB got no AcceptAnswer for m, MediaRevision did not move
// and no other member was offered.
func assertRetried(t *testing.T, h *Hub, f *fakeJVB, m *Member, err error, version uint64, rev uint64, others ...*Member) {
	t.Helper()
	if err != nil {
		t.Fatalf("rejection returned %v: it would reach the client as an error frame", err)
	}
	msgs := messagesOf(t, m)
	if len(msgs) != 1 || msgs[0].Type != TypeOffer {
		t.Fatalf("%s got %v after a rejection, want exactly one offer", m.ID, msgs)
	}
	if m.offerVersion != version+1 {
		t.Fatalf("re-offer version %d, want %d", m.offerVersion, version+1)
	}
	if n := f.accepts(m.ID); n != 0 {
		t.Fatalf("a rejected answer reached AcceptAnswer (%d calls)", n)
	}
	if room := h.rooms[m.roomID]; room.MediaRevision != rev {
		t.Fatalf("MediaRevision moved %d -> %d on a rejection", rev, room.MediaRevision)
	}
	for _, o := range others {
		for _, msg := range messagesOf(t, o) {
			if msg.Type == TypeOffer {
				t.Fatalf("%s was offered because of %s's rejection", o.ID, m.ID)
			}
		}
	}
}

// T-G1b through the hub: each hostile answer is a first rejection, recovered
// by a member-only re-offer; the member's next valid answer is accepted.
func TestHostileAnswerIsRetriedForThatMemberAlone(t *testing.T) {
	for _, tc := range []struct {
		name string
		sdp  string
	}{
		{"(a) 2 SSRCs on sa", answerOf(sec{"audio", []uint32{21}}, sec{"video", []uint32{22}}, sec{"sa", []uint32{23, 24}})},
		{"(d) an SSRC on s0a", answerOf(sec{"audio", []uint32{21}}, sec{"video", []uint32{22}}, sec{"s0a", []uint32{23}})},
		{"(e) one SSRC on video and sv", shareSDP(21, 22, 0, 22)},
		{"(f) an SSRC alice holds, on audio", shareSDP(11, 22, 0, 0)},
		{"(f) an SSRC alice holds, on sv", shareSDP(21, 22, 0, 12)},
		{"parse error", "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			bob := mediaMember(t, h, "room", "bob")
			drain(alice)
			drain(bob)
			alice.negotiating = false
			version, rev := bob.offerVersion, h.rooms["room"].MediaRevision
			err := h.handle(bob, &Message{Type: TypeAnswer, SDP: tc.sdp})
			assertRetried(t, h, f, bob, err, version, rev, alice)
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 0, 0)}); err != nil {
				t.Fatalf("valid answer after the retry: %v", err)
			}
			if f.accepts("bob") != 1 || bob.answer == nil || bob.answer.AudioSSRC != 21 {
				t.Fatal("the valid answer after the retry was not accepted")
			}
		})
	}
}

// T-G1b (h) [D1]: two members' answers carrying one SSRC, both in flight.
// The fake JVB holds the first AcceptAnswer until the second has been
// checked: exactly one is accepted, and the other is rejected before
// AcceptAnswer. Run with -race.
func TestInFlightAnswersNeverShareAnSSRC(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	alice := mediaMember(t, h, "room", "alice")
	bob := mediaMember(t, h, "room", "bob")
	arrived, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) }) // runs before the fake JVB closes
	f.hold = func(c jvbCall) {
		for _, ep := range c.Body.Endpoints {
			if ep.ID == "alice" && ep.Transport != nil && !ep.Create {
				close(arrived)
				<-release
			}
		}
	}
	done := make(chan error, 1)
	go func() { done <- h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(500, 501, 0, 0)}) }()
	select {
	case <-arrived:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("alice's AcceptAnswer never reached the fake JVB")
	}
	h.mu.Lock()
	drain(bob)
	version, rev := bob.offerVersion, h.rooms["room"].MediaRevision
	h.mu.Unlock()
	err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(500, 502, 0, 0)})
	h.mu.Lock()
	if err != nil || bob.offerVersion != version+1 || h.rooms["room"].MediaRevision != rev || bob.answer != nil {
		h.mu.Unlock()
		t.Fatalf("bob's colliding answer: err %v, version %d->%d, answer %v; want a member-only retry", err, version, bob.offerVersion, bob.answer)
	}
	h.mu.Unlock()
	releaseOnce.Do(func() { close(release) })
	if err := <-done; err != nil {
		t.Fatalf("alice's answer: %v", err)
	}
	if f.accepts("alice") != 1 || f.accepts("bob") != 0 {
		t.Fatalf("AcceptAnswer calls: alice %d, bob %d; want 1 and 0", f.accepts("alice"), f.accepts("bob"))
	}
	if alice.answer == nil || alice.answer.AudioSSRC != 500 {
		t.Fatal("alice's answer was not committed")
	}
}

// Share start, step 3 (2.2): a share slot holder's answer that brings new
// share SSRCs re-offers the room; a member without a slot whose idle share
// SSRCs change does not.
func TestSlotHolderAnswerWithNewShareSSRCsReoffersTheRoom(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	ft := useFakeTimers(h)
	h.limits.ShareSlots = 1
	alice := answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	settle(t, h, alice, 11, 12)
	settle(t, h, bob, 21, 22)
	room := h.rooms["room"]

	rev := room.MediaRevision
	if err := h.handle(bob, &Message{Type: TypeShareStop}); err != nil {
		t.Fatal(err)
	}
	bob.negotiating = true // bob answers a re-offer with idle share SSRCs
	if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 25, 26)}); err != nil {
		t.Fatalf("bob answer: %v", err)
	}
	if room.MediaRevision != rev {
		t.Fatal("idle share SSRCs of a member without a slot bumped MediaRevision")
	}

	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("share-start: %v", err)
	}
	settle(t, h, bob, 21, 22)
	ft.advance(shareRoundSpacing)
	drain(bob)
	rev = room.MediaRevision
	if err := h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}); err != nil {
		t.Fatalf("alice's share answer: %v", err)
	}
	if room.MediaRevision != rev+1 {
		t.Fatalf("the sharer's answer with share SSRCs moved MediaRevision by %d, want 1", room.MediaRevision-rev)
	}
	if offer := lastOffer(t, bob); !strings.Contains(section(offer, "s0v"), "a=ssrc:14 msid:alice.share") {
		t.Fatal("bob was not re-offered alice's share")
	}
}
