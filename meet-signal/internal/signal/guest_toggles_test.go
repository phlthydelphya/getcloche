package signal

import (
	"slices"
	"testing"
)

// Slice 6: the host or a co-host turns guest screen share and guest chat off
// and back on. Each test asserts who heard what, what Room holds, and which
// shares the server ended or refused.

func guestToggle(action string, on bool) *Message {
	return &Message{Type: TypeHostDirective, Directive: &Directive{Action: action, Enabled: &on}}
}

func TestHostAndCohostToggleGuestShareAndChatAndTheRoomHears(t *testing.T) {
	h, alice, bob, carol, wendy, _ := directiveRoom(t)
	room := h.rooms["room"]
	promote(t, h, alice, "bob", alice, bob, carol)

	if err := h.handle(alice, guestToggle(actionDisableGuestShare, true)); err != nil {
		t.Fatalf("host disable_guest_share: %v", err)
	}
	if err := h.handle(bob, guestToggle(actionDisableGuestChat, true)); err != nil {
		t.Fatalf("co-host disable_guest_chat: %v", err)
	}
	if !room.GuestShareDisabled || !room.GuestChatDisabled {
		t.Fatalf("GuestShareDisabled %v GuestChatDisabled %v, want both true", room.GuestShareDisabled, room.GuestChatDisabled)
	}
	for _, m := range []*Member{alice, bob, carol} {
		got := directivesTo(m)
		if len(got) != 2 ||
			got[0].From != "alice" || got[0].Directive.Action != actionDisableGuestShare || got[0].Directive.Enabled == nil || !*got[0].Directive.Enabled ||
			got[1].From != "bob" || got[1].Directive.Action != actionDisableGuestChat || got[1].Directive.Enabled == nil || !*got[1].Directive.Enabled ||
			got[1].Directive.Seq != got[0].Directive.Seq+1 {
			t.Fatalf("%s got %+v, want share off from alice then chat off from bob, in seq order", m.ID, got)
		}
	}
	if got := directivesTo(wendy); len(got) != 0 {
		t.Fatalf("a waiting guest heard %+v", got)
	}

	// A repeat changes nothing and tells nobody.
	seq := room.DirectiveSeq
	if err := h.handle(bob, guestToggle(actionDisableGuestShare, true)); err != nil {
		t.Fatalf("repeat: %v", err)
	}
	if room.DirectiveSeq != seq || len(directivesTo(carol)) != 0 {
		t.Fatalf("a repeat bumped seq %d -> %d or was broadcast", seq, room.DirectiveSeq)
	}

	// Back on.
	if err := h.handle(alice, guestToggle(actionDisableGuestChat, false)); err != nil {
		t.Fatalf("host re-enable chat: %v", err)
	}
	if room.GuestChatDisabled {
		t.Fatal("guest chat still off after the host turned it back on")
	}
	if got := directivesTo(carol); len(got) != 1 || got[0].Directive.Enabled == nil || *got[0].Directive.Enabled {
		t.Fatalf("carol got %+v, want one chat-back-on", got)
	}
}

func TestAGuestCannotToggleAndAToggleNeedsEnabled(t *testing.T) {
	h, alice, _, carol, _, _ := directiveRoom(t)
	room := h.rooms["room"]
	if err := h.handle(carol, guestToggle(actionDisableGuestShare, true)); codeOf(err) != codeNotModerator {
		t.Fatalf("a guest's toggle: %v, want coded %s", err, codeNotModerator)
	}
	if err := h.handle(alice, moderate(actionDisableGuestChat, "")); err == nil {
		t.Fatal("a toggle without enabled was accepted")
	}
	if room.GuestShareDisabled || room.GuestChatDisabled || room.DirectiveSeq != 0 {
		t.Fatalf("refused toggles changed the room: share %v chat %v seq %d", room.GuestShareDisabled, room.GuestChatDisabled, room.DirectiveSeq)
	}
}

func TestJoinStateCarriesTheGuestToggles(t *testing.T) {
	h, alice, _, _, _, _ := directiveRoom(t)
	for _, action := range []string{actionDisableGuestShare, actionDisableGuestChat} {
		if err := h.handle(alice, guestToggle(action, true)); err != nil {
			t.Fatalf("%s: %v", action, err)
		}
	}
	s := directiveStateLocked(h.rooms["room"], "dave")
	if !s.GuestShareDisabled || !s.GuestChatDisabled || s.Seq != 2 {
		t.Fatalf("join state %+v, want both toggles off at seq 2", s)
	}
}

// When the host's seat ends, guest share and chat come back on, as in a fresh
// room, told From the departing host like the lock.
func TestHostDepartureTurnsGuestShareAndChatBackOn(t *testing.T) {
	h, alice, _, carol, _, _ := directiveRoom(t)
	room := h.rooms["room"]
	for _, action := range []string{actionDisableGuestShare, actionDisableGuestChat} {
		if err := h.handle(alice, guestToggle(action, true)); err != nil {
			t.Fatalf("%s: %v", action, err)
		}
	}
	drain(carol)
	h.mu.Lock()
	h.endDirectivesLocked(room)
	h.mu.Unlock()
	if room.GuestShareDisabled || room.GuestChatDisabled {
		t.Fatalf("toggles survived the host seat: share %v chat %v", room.GuestShareDisabled, room.GuestChatDisabled)
	}
	var actions []string
	for _, msg := range directivesTo(carol) {
		if msg.From != "alice" || msg.Directive.Enabled == nil || *msg.Directive.Enabled {
			t.Fatalf("reset %+v, want back-on From alice", msg)
		}
		actions = append(actions, msg.Directive.Action)
	}
	if !slices.Equal(actions, []string{actionDisableGuestShare, actionDisableGuestChat}) {
		t.Fatalf("carol heard %v, want share then chat back on", actions)
	}
}

// With guest share off, a guest's share-start is refused with a code its
// client survives, while the host and a co-host still share. Turning it off
// ends a live guest share at once; demoting a sharing co-host ends theirs.
func TestGuestShareOffRefusesAndEndsGuestSharesOnly(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	alice := answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	carol := answered(t, h, "room", "carol", 31, 32)
	room := h.rooms["room"]
	h.mu.Lock()
	room.Host = "alice"
	room.Cohosts["bob"] = true
	h.mu.Unlock()

	if err := h.handle(carol, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("guest share-start with guest share on: %v", err)
	}
	if err := h.handle(bob, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("co-host share-start: %v", err)
	}
	drain(alice)
	drain(bob)
	drain(carol)
	rev := room.MediaRevision

	if err := h.handle(alice, guestToggle(actionDisableGuestShare, true)); err != nil {
		t.Fatalf("host disable_guest_share: %v", err)
	}
	if carol.shareSlot != -1 || bob.shareSlot < 0 || room.MediaRevision != rev+1 {
		t.Fatalf("after share off: carol slot %d bob slot %d rev %d (was %d), want carol freed, bob kept, one bump",
			carol.shareSlot, bob.shareSlot, room.MediaRevision, rev)
	}
	if got := shareStates(messagesOf(t, carol)); !slices.Equal(got, []string{"carol:false"}) {
		t.Fatalf("carol heard share-state %v, want carol:false", got)
	}

	if err := h.handle(carol, &Message{Type: TypeShareStart}); codeOf(err) != codeGuestShareDisabled {
		t.Fatalf("guest share-start with guest share off: %v, want coded %s", err, codeGuestShareDisabled)
	}
	if carol.shareSlot != -1 {
		t.Fatal("a refused guest share-start was granted a slot")
	}
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("host share-start with guest share off: %v", err)
	}

	// A demoted co-host is a guest: its live share ends.
	if err := h.handle(alice, moderate(actionDemoteCohost, "bob")); err != nil {
		t.Fatalf("demote bob: %v", err)
	}
	if bob.shareSlot != -1 || alice.shareSlot < 0 {
		t.Fatalf("after demotion: bob slot %d alice slot %d, want bob freed and alice kept", bob.shareSlot, alice.shareSlot)
	}
}
