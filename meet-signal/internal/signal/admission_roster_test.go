package signal

import (
	"encoding/json"
	"testing"
)

// firstOfType returns the first message of type typ in m's send queue and
// empties the queue.
func firstOfType(t *testing.T, m *Member, typ string) *Message {
	t.Helper()
	var found *Message
	for len(m.send) > 0 {
		var msg Message
		if err := json.Unmarshal(<-m.send, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == typ && found == nil {
			found = &msg
		}
	}
	if found == nil {
		t.Fatalf("no %s in the send queue", typ)
	}
	return found
}

// The member list is room traffic (owner ruling 2026-09-23): a connection
// the host has not admitted learns from "joined" only its own id and
// session token, never who is in the room, the admin, or the MLS sequence.
func TestJoinedTellsAKnocklessConnectionNothingAboutTheRoom(t *testing.T) {
	h, _, _ := hostedRoom(t) // alice is ready in the group
	h.rooms["room"].MLSSeq = 3

	carol, refusal := h.register("room", "carol", "")
	if carol == nil {
		t.Fatalf("guest refused: %q", refusal)
	}
	joined := firstOfType(t, carol, TypeJoined)
	if joined.ClientID != "carol" || joined.Token == "" {
		t.Fatalf("joined lost the connection's own id or token: %+v", joined)
	}
	for _, id := range joined.Members {
		if id != "carol" {
			t.Errorf("joined names room member %q to a connection the host has not admitted", id)
		}
	}
	if joined.Admin != "" {
		t.Errorf("joined names the admin %q to a connection the host has not admitted", joined.Admin)
	}
	if joined.Seq != 0 {
		t.Errorf("joined carries MLS sequence %d to a connection the host has not admitted", joined.Seq)
	}
}

// The roster moves to admission: the Welcome that admits a guest carries the
// ready members, and only them.
func TestTheAdmittingWelcomeCarriesTheRoster(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	room := h.rooms["room"]
	room.Waiting[mallory.ID] = &WaitingEntry{ClientID: mallory.ID, CreatedAt: h.now()}
	carol, _ := h.register("room", "carol", "") // knockless: not in the roster
	drain(carol)
	room.MLSSeq = 4

	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: mallory.ID, Data: "a2V5"}); err != nil {
		t.Fatalf("host Welcome: %v", err)
	}
	welcome := firstOfType(t, mallory, TypeMLSWelcome)
	if welcome.Seq != 4 {
		t.Errorf("Welcome seq = %d, want 4", welcome.Seq)
	}
	got := map[string]bool{}
	for _, id := range welcome.Members {
		got[id] = true
	}
	if !got["alice"] || !got["mallory"] || got["carol"] || len(welcome.Members) != 2 {
		t.Errorf("Welcome roster = %v, want mallory and the ready host alice only", welcome.Members)
	}
}
