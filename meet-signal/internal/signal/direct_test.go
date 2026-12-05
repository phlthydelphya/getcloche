package signal

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
)

// Direct chats (direct.go).

func directFrame(to, kind string, n int, ref uint64) *Message {
	msg := &Message{Type: TypeDirect, To: to, Kind: kind, Ref: ref}
	if n > 0 {
		msg.Data = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, n))
	}
	return msg
}

// A direct frame reaches its receiver only, with the server's From, and no
// one else in the room, the sender included, hears anything.
func TestDirectGoesToTheReceiverOnlyWithTheServersFrom(t *testing.T) {
	h, alice, mallory := hostedRoom(t) // mallory is knockless
	bob := readyGuest(t, h, "bob", "")
	carol := readyGuest(t, h, "carol", "")
	for _, m := range []*Member{alice, bob, carol, mallory} {
		drain(m)
	}
	for i, kind := range []string{directKindKP, directKindWelcome, directKindMsg} {
		in := directFrame("carol", kind, 40, uint64(i+1))
		in.From = "alice" // a client-written From is never relayed
		if err := h.handle(bob, in); err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		got := frames(t, carol, TypeDirect)
		if len(got) != 1 || got[0].From != "bob" || got[0].Kind != kind || got[0].Data != in.Data || got[0].To != "" || got[0].Ref != 0 {
			t.Fatalf("%s: carol got %+v; want one frame from bob with the same bytes, no To, no Ref", kind, got)
		}
	}
	if err := h.handle(bob, directFrame("carol", directKindKPRequest, 0, 9)); err != nil {
		t.Fatal(err)
	}
	if got := frames(t, carol, TypeDirect); len(got) != 1 || got[0].Kind != directKindKPRequest || got[0].Data != "" {
		t.Fatalf("carol got %+v; want one kp-request with no data", got)
	}
	for _, m := range []*Member{alice, bob, mallory} {
		if n := len(m.send); n != 0 {
			t.Fatalf("%s heard %d frames from a direct between bob and carol", m.ID, n)
		}
	}
}

func TestDirectFromOutsideTheRoomOrMalformedIsAnErrorAndRelaysNothing(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	bob := readyGuest(t, h, "bob", "")
	drain(alice)
	if err := h.handle(mallory, directFrame("alice", directKindMsg, 8, 1)); err == nil {
		t.Fatal("a knockless connection's direct frame was accepted")
	}
	for _, bad := range []*Message{
		directFrame("alice", "commit", 8, 1),
		directFrame("alice", "", 8, 1),
		directFrame("alice", directKindMsg, 0, 1),
		directFrame("alice", directKindKPRequest, 8, 1),
		{Type: TypeDirect, To: "alice", Kind: directKindMsg, Data: "not base64!"},
	} {
		if err := h.handle(bob, bad); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	if n := len(alice.send); n != 0 {
		t.Fatalf("alice heard %d frames", n)
	}
}

// A receiver that is not a ready member here, or the sender itself, is
// refused as gone, to the sender only, naming its ref.
func TestDirectToSomeoneNotInTheRoomIsRefusedAsGone(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	bob := readyGuest(t, h, "bob", "")
	drain(alice)
	drain(mallory)
	for i, to := range []string{"nobody", "mallory", "bob", ""} {
		ref := uint64(10 + i)
		if err := h.handle(bob, directFrame(to, directKindMsg, 8, ref)); err != nil {
			t.Fatalf("to %q: %v", to, err)
		}
		got := frames(t, bob, TypeDirectRefused)
		if len(got) != 1 || got[0].Reason != directReasonGone || got[0].Ref != ref {
			t.Fatalf("to %q: bob got %+v; want one gone refusal for ref %d", to, got, ref)
		}
	}
	if len(alice.send)+len(mallory.send) != 0 {
		t.Fatal("a refused direct frame reached someone")
	}
}

func TestDirectAtTheCapPassesAndOverIsRefusedForSize(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	drain(alice)
	atCap := &Message{Type: TypeDirect, To: "alice", Kind: directKindWelcome, Ref: 1,
		Data: strings.Repeat("A", maxDirectData)}
	if err := h.handle(bob, atCap); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeDirect)); n != 1 {
		t.Fatalf("alice got %d frames at the cap", n)
	}
	over := &Message{Type: TypeDirect, To: "alice", Kind: directKindWelcome, Ref: 2,
		Data: strings.Repeat("A", maxDirectData+4)}
	if err := h.handle(bob, over); err != nil {
		t.Fatal(err)
	}
	if got := frames(t, bob, TypeDirectRefused); len(got) != 1 || got[0].Reason != directReasonSize || got[0].Ref != 2 {
		t.Fatalf("bob got %+v; want a size refusal for ref 2", got)
	}
	if n := len(alice.send); n != 0 {
		t.Fatal("an oversize frame was relayed")
	}
}

// Guest chat off stops a guest's messages, not its pair setup, and never the
// host's or a co-host's messages.
func TestGuestChatOffStopsAGuestsDirectMessagesOnly(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	bob := readyGuest(t, h, "bob", "")
	carol := readyGuest(t, h, "carol", "")
	room := h.rooms["room"]
	room.GuestChatDisabled = true
	room.Cohosts = map[string]bool{"carol": true}
	drain(alice)
	if err := h.handle(bob, directFrame("alice", directKindMsg, 8, 1)); err != nil {
		t.Fatal(err)
	}
	if got := frames(t, bob, TypeDirectRefused); len(got) != 1 || got[0].Reason != directReasonOff || got[0].Ref != 1 {
		t.Fatalf("bob got %+v; want an off refusal", got)
	}
	if err := h.handle(bob, directFrame("alice", directKindKP, 8, 2)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeDirect)); n != 1 {
		t.Fatalf("a guest's key package did not go through (%d frames)", n)
	}
	if err := h.handle(alice, directFrame("bob", directKindMsg, 8, 3)); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(carol, directFrame("bob", directKindMsg, 8, 4)); err != nil {
		t.Fatal(err)
	}
	if got := frames(t, bob, TypeDirect); len(got) != 2 {
		t.Fatalf("bob got %d messages from the host and a co-host; want 2", len(got))
	}
}

// Messages and setup frames have their own member buckets, and a refusal
// carries the wait.
func TestDirectRateBucketsAreSeparateForMessagesAndSetup(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	ft := useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	drain(alice)
	for i := 0; i < directMemberBurst; i++ {
		if err := h.handle(bob, directFrame("alice", directKindMsg, 8, uint64(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.handle(bob, directFrame("alice", directKindMsg, 8, 99)); err != nil {
		t.Fatal(err)
	}
	got := frames(t, bob, TypeDirectRefused)
	if len(got) != 1 || got[0].Reason != directReasonRate || got[0].Ref != 99 || got[0].RetryAfterMs <= 0 {
		t.Fatalf("bob got %+v; want a rate refusal with a wait", got)
	}
	// A spent message bucket leaves setup alone.
	if err := h.handle(bob, directFrame("alice", directKindKPRequest, 0, 100)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, bob, TypeDirectRefused)); n != 0 {
		t.Fatal("setup was refused by the message bucket")
	}
	ft.advance(directMemberRefill)
	if err := h.handle(bob, directFrame("alice", directKindMsg, 8, 101)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, bob, TypeDirectRefused)); n != 0 {
		t.Fatal("a message after the wait was refused")
	}
	if n := len(frames(t, alice, TypeDirect)); n != directMemberBurst+2 {
		t.Fatalf("alice got %d frames; want %d", n, directMemberBurst+2)
	}
}
