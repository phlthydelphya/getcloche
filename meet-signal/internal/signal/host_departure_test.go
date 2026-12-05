package signal

import (
	"encoding/json"
	"testing"
	"time"
)

// collectMsgs drains m's queue in order.
func collectMsgs(m *Member) []Message {
	var out []Message
	for len(m.send) > 0 {
		var msg Message
		if err := json.Unmarshal(<-m.send, &msg); err != nil {
			panic(err)
		}
		out = append(out, msg)
	}
	return out
}

// Ruling k: a deliberate host `leave` ends the seat at once. The members get
// member-left for the host and then host-departed, a waiting guest is answered
// no-host, and the remaining ready admin may commit.
func TestDeliberateHostLeaveEndsTheSeatAtOnce(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	fakeScheduler(h)

	host, _ := h.register("room", "host", "tok")
	admin, _ := h.register("room", "admin", "")
	waiting, _ := h.register("room", "waiting", "")
	admin.ready = true
	drain(host)
	drain(admin)
	drain(waiting)

	if err := h.handle(waiting, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("knock refused: %v", err)
	}
	drain(host)

	if err := h.handle(host, &Message{Type: TypeLeave}); err != nil {
		t.Fatalf("leave refused: %v", err)
	}
	h.unregister(host)

	room := h.rooms["room"]
	if room == nil {
		t.Fatal("the room ended with two members still in it")
	}
	if room.Host != "" {
		t.Fatalf("Host = %q after a deliberate leave; the seat must end at once", room.Host)
	}
	if room.hostClaimed {
		t.Fatal("the seat is still marked claimed after a deliberate leave")
	}

	msgs := collectMsgs(admin)
	if len(msgs) < 2 || msgs[0].Type != TypeMemberLeft || msgs[0].ClientID != "host" {
		t.Fatalf("admin messages = %+v, want member-left for the host first", msgs)
	}
	if msgs[1].Type != TypeHostDeparted || msgs[1].ClientID != "host" {
		t.Fatalf("second admin message = %+v, want host-departed for the host", msgs[1])
	}

	wm := collectMsgs(waiting)
	if len(wm) == 0 || wm[0].Type != TypeOutcome || wm[0].Outcome.Decision != DecisionNoHost {
		t.Fatalf("waiting guest messages = %+v, want outcome no-host", wm)
	}
	select {
	case <-waiting.done:
	default:
		t.Fatal("the waiting guest was not closed on host departure")
	}

	if err := h.handle(admin, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatalf("commit from the remaining ready admin refused: %v", err)
	}
	if room.MLSSeq != 1 {
		t.Fatal("the admin's commit was not relayed")
	}
}

// A drop keeps the seat through the grace: no host-departed, and the guest
// admin's commit is still refused. The grace timer then ends the seat.
func TestDroppedHostKeepsTheSeatUntilTheGraceLapses(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	scheduled := fakeScheduler(h)

	host, _ := h.register("room", "host", "tok")
	admin, _ := h.register("room", "admin", "")
	admin.ready = true
	drain(host)
	drain(admin)

	h.unregister(host) // no leave: a real drop

	room := h.rooms["room"]
	if room.Host != "host" {
		t.Fatalf("Host = %q inside the grace; the seat must be kept", room.Host)
	}
	for _, msg := range collectMsgs(admin) {
		if msg.Type == TypeHostDeparted {
			t.Fatal("host-departed was sent on a drop")
		}
	}
	if err := h.handle(admin, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err == nil {
		t.Fatal("a commit was accepted while the dropped host's seat was kept")
	}
	if len(*scheduled) != 1 {
		t.Fatalf("grace timers = %d, want 1", len(*scheduled))
	}

	now = now.Add(hostGrace)
	(*scheduled)[0]() // the grace ends without a janitor tick

	if room.Host != "" {
		t.Fatalf("Host = %q after the grace lapsed", room.Host)
	}
	found := false
	for _, msg := range collectMsgs(admin) {
		if msg.Type == TypeHostDeparted && msg.ClientID == "host" {
			found = true
		}
	}
	if !found {
		t.Fatal("host-departed was not sent when the grace lapsed")
	}
}

// A reconnect inside the grace keeps the seat, and the grace timer that fires
// afterwards does nothing.
func TestHostReconnectWithinTheGraceKeepsTheSeat(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	scheduled := fakeScheduler(h)

	host, _ := h.register("room", "host", "tok")
	admin, _ := h.register("room", "admin", "")
	admin.ready = true
	drain(host)
	drain(admin)
	session := host.token

	h.unregister(host)

	back, refusal := h.registerWithSession("room", "host", "", session)
	if back == nil {
		t.Fatalf("host reconnect refused: %q", refusal)
	}
	drain(back)
	drain(admin)

	now = now.Add(hostGrace)
	(*scheduled)[0]()

	if got := h.rooms["room"].Host; got != "host" {
		t.Fatalf("Host = %q after a reconnect and the timer; the seat must be kept", got)
	}
	for _, msg := range collectMsgs(admin) {
		if msg.Type == TypeHostDeparted {
			t.Fatal("host-departed was sent after the host reconnected")
		}
	}
}

// A guest's leave leaves the host seat alone and sends no host-departed.
func TestAGuestLeaveLeavesTheSeatAlone(t *testing.T) {
	h := hostHub(t)
	host, _ := h.register("room", "host", "tok")
	guest, _ := h.register("room", "guest", "")
	drain(host)
	drain(guest)

	if err := h.handle(guest, &Message{Type: TypeLeave}); err != nil {
		t.Fatalf("guest leave refused: %v", err)
	}
	h.unregister(guest)

	if got := h.rooms["room"].Host; got != "host" {
		t.Fatalf("Host = %q after a guest left; it must be unchanged", got)
	}
	for _, msg := range collectMsgs(host) {
		if msg.Type == TypeHostDeparted {
			t.Fatal("host-departed was sent when a guest left")
		}
	}
}
