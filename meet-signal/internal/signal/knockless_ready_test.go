package signal

import (
	"encoding/json"
	"testing"
)

// hostedRoom seats alice as the token-crowned, ready host of a room that
// requires the creator token, then connects mallory, who never knocks.
func hostedRoom(t *testing.T) (*Hub, *Member, *Member) {
	t.Helper()
	h := hostHub(t)
	h.RequireHostToken = true
	alice, refusal := h.register("room", "alice", "tok")
	if alice == nil {
		t.Fatalf("host refused: %q", refusal)
	}
	h.rooms["room"].KeyPackages["alice"] = "a2V5"
	if err := h.handle(alice, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready: %v", err)
	}
	mallory, refusal := h.register("room", "mallory", "")
	if mallory == nil {
		t.Fatalf("a connection to a hosted room was refused at the door: %q", refusal)
	}
	h.rooms["room"].KeyPackages["mallory"] = "a2V5"
	drain(alice)
	drain(mallory)
	return h, alice, mallory
}

// queued returns the types of every message waiting in m's send queue that
// name clientID, and empties the queue.
func queued(t *testing.T, m *Member, clientID string) []string {
	t.Helper()
	var types []string
	for len(m.send) > 0 {
		var msg Message
		if err := json.Unmarshal(<-m.send, &msg); err != nil {
			t.Fatal(err)
		}
		if clientID == "" || msg.ClientID == clientID {
			types = append(types, msg.Type)
		}
	}
	return types
}

// A non-host the host's Welcome never admitted cannot announce ready: it
// would skip the knock and the host's Let in and take an admitted seat and a
// media slot (S1b admission; Slice D reopened 2026-09-23).
func TestAKnocklessNonHostCannotReadyIntoAHostedRoom(t *testing.T) {
	h, alice, mallory := hostedRoom(t)

	_ = h.handle(mallory, &Message{Type: TypeReady})

	if mallory.admitted {
		t.Error("a knockless non-host was counted as admitted")
	}
	if mallory.ready {
		t.Error("a knockless non-host was marked ready")
	}
	if mallory.slot != -1 {
		t.Errorf("a knockless non-host was given media slot %d", mallory.slot)
	}
	if got := admittedCount(h.rooms["room"]); got != 1 {
		t.Errorf("admittedCount = %d, want 1 (the host only)", got)
	}
	if got := queued(t, alice, "mallory"); len(got) != 0 {
		t.Errorf("the host was told about a knockless connection: %v", got)
	}
}

// A connection that has not knocked hears no room traffic: it is neither an
// admitted member nor a waiting guest.
func TestAKnocklessConnectionHearsNoRoomTraffic(t *testing.T) {
	h, alice, mallory := hostedRoom(t)

	if err := h.handle(alice, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatalf("host commit: %v", err)
	}

	if got := queued(t, mallory, ""); len(got) != 0 {
		t.Errorf("a knockless connection received room traffic: %v", got)
	}
}

// A knockless connection is not told who joins, either.
func TestAKnocklessConnectionIsNotToldOfJoins(t *testing.T) {
	h, _, mallory := hostedRoom(t)
	bob, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	bob.admitted = true // what the host's Welcome does (ws.go, TypeMLSWelcome)

	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("admitted guest ready: %v", err)
	}

	if got := queued(t, mallory, "bob"); len(got) != 0 {
		t.Errorf("a knockless connection was told of a join: %v", got)
	}
}

// A knockless connection was never announced, so its departure is not
// either: the host never learns its clientId.
func TestAKnocklessDepartureIsNotAnnounced(t *testing.T) {
	h, alice, mallory := hostedRoom(t)

	h.unregister(mallory)

	if got := queued(t, alice, "mallory"); len(got) != 0 {
		t.Errorf("the host was told a knockless connection left: %v", got)
	}
}
