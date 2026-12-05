package signal

import (
	"encoding/json"
	"testing"
)

// memberLeftAdmin returns the admin named by the member-left for clientID in
// m's send queue, and empties the queue.
func memberLeftAdmin(t *testing.T, m *Member, clientID string) (string, bool) {
	t.Helper()
	admin, found := "", false
	for len(m.send) > 0 {
		var msg Message
		if err := json.Unmarshal(<-m.send, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == TypeMemberLeft && msg.ClientID == clientID {
			admin, found = msg.Admin, true
		}
	}
	return admin, found
}

// admittedGuest connects bob after the connections already in the room, as
// the host's Welcome admits him, and readies him.
func admittedGuest(t *testing.T, h *Hub) *Member {
	t.Helper()
	bob, refusal := h.register("room", "bob", "")
	if bob == nil {
		t.Fatalf("guest refused: %q", refusal)
	}
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	bob.admitted = true // what the host's Welcome does (ws.go, TypeMLSWelcome)
	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("admitted guest ready: %v", err)
	}
	drain(bob)
	return bob
}

// When the host leaves, the admin hint must pass to an admitted member. The
// legacy client lets only the named admin commit the frozen room's removals
// (app.js guestRemoveDeparted), so a hint naming a connection outside the
// group leaves the departed host's leaf, and its media keys, in place.
func TestAdminPassesOverAKnocklessConnection(t *testing.T) {
	h, alice, _ := hostedRoom(t) // mallory connects before bob and never knocks
	bob := admittedGuest(t, h)

	alice.leaving = true
	h.unregister(alice)

	admin, found := memberLeftAdmin(t, bob, "alice")
	if !found {
		t.Fatal("the admitted guest was not told the host left")
	}
	if admin != "bob" {
		t.Errorf("admin hint = %q, want %q (the only admitted member left)", admin, "bob")
	}
}

// Without the creator token a waiting guest is not knockless, but it is still
// outside the group and must not be named admin either.
func TestAdminPassesOverAWaitingGuestWithoutHostToken(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "") // the fallback host
	h.rooms["room"].KeyPackages["alice"] = "a2V5"
	if err := h.handle(alice, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready: %v", err)
	}
	mallory, _ := h.register("room", "mallory", "")
	h.rooms["room"].Waiting[mallory.ID] = &WaitingEntry{ClientID: mallory.ID, CreatedAt: h.now()}
	bob, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("guest ready: %v", err)
	}
	drain(bob)

	h.unregister(alice)

	admin, found := memberLeftAdmin(t, bob, "alice")
	if !found {
		t.Fatal("the member was not told the host left")
	}
	if admin != "bob" {
		t.Errorf("admin hint = %q, want %q (the only member in the group)", admin, "bob")
	}
}

// The same holds for a connection that knocked and is still waiting.
func TestAdminPassesOverAWaitingGuest(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	h.rooms["room"].Waiting[mallory.ID] = &WaitingEntry{ClientID: mallory.ID, CreatedAt: h.now()}
	bob := admittedGuest(t, h)

	alice.leaving = true
	h.unregister(alice)

	admin, found := memberLeftAdmin(t, bob, "alice")
	if !found {
		t.Fatal("the admitted guest was not told the host left")
	}
	if admin != "bob" {
		t.Errorf("admin hint = %q, want %q (the only admitted member left)", admin, "bob")
	}
}

// When nothing qualifies, the hint stays where it is. A host that drops with
// only a waiting guest left and then reclaims the seat must still be the
// admin, so that a deliberate leave passes the hint on to an admitted
// member rather than leaving it on the waiting guest.
func TestAdminStaysPutWhenNoConnectionQualifies(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	h.rooms["room"].Waiting[mallory.ID] = &WaitingEntry{ClientID: mallory.ID, CreatedAt: h.now()}
	session := alice.token

	h.unregister(alice) // a dropped connection: the seat is held for the grace
	back, refusal := h.registerWithSession("room", "alice", "", session)
	if back == nil {
		t.Fatalf("the host's reclaim was refused: %q", refusal)
	}
	bob := admittedGuest(t, h)

	back.leaving = true
	h.unregister(back)

	admin, found := memberLeftAdmin(t, bob, "alice")
	if !found {
		t.Fatal("the admitted guest was not told the host left")
	}
	if admin != "bob" {
		t.Errorf("admin hint = %q, want %q (the only admitted member left)", admin, "bob")
	}
}
