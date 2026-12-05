package signal

import (
	"testing"
	"time"
)

// T9/D4 (owner, 2026-09-25): the join-rate budget is spent when a knock is
// accepted, before the host's decision, and is never refunded. With the
// room's burst set to four, four knocks, each declined by the host, leave the
// fifth refused inside one refill interval.

func TestJoinRateNoRefundOnHostDecline(t *testing.T) {
	h := hostHub(t)
	h.RequireHostToken = true
	h.limits.Admit = 4 // the room's join burst is Limits.Admit
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	host, _ := h.registerWithSession("room", "host", "tok", "")
	if host == nil {
		t.Fatal("the host was refused at the door")
	}
	h.rooms["room"].KeyPackages["host"] = "a2V5"
	if err := h.handle(host, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready refused: %v", err)
	}
	drain(host)
	for i := 1; i <= 4; i++ {
		id := string(rune('a' + i - 1))
		m, refusal := h.registerWithSession("room", "id-"+id, "", "")
		if m == nil {
			t.Fatalf("join %d refused at the door: %q", i, refusal)
		}
		drain(m)
		if err := h.handle(m, knockMsg("k-"+id, "hash-"+id)); err != nil {
			t.Fatalf("knock %d refused: %v", i, err)
		}
		entry := h.rooms["room"].Waiting[m.ID]
		if entry == nil {
			t.Fatalf("knock %d was not accepted", i)
		}
		if err := h.handle(host, &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: entry.KnockID, Decision: DecisionDenied}}); err != nil {
			t.Fatalf("decline %d refused: %v", i, err)
		}
		h.unregister(m) // the close the server performs right after the outcome
		drain(host)
	}

	// No refund: inside one refill interval the fifth knock is refused, and
	// it never reaches the host.
	fifth, _ := h.registerWithSession("room", "id-e", "", "")
	if fifth == nil {
		t.Fatal("the fifth join was refused at the door")
	}
	drain(fifth)
	if err := h.handle(fifth, knockMsg("k-e", "hash-e")); err != nil {
		t.Fatalf("the fifth knock errored instead of being refused: %v", err)
	}
	got := readMsg(t, fifth)
	if got.Type != TypeOutcome || got.Outcome == nil || got.Outcome.Decision != DecisionFull {
		t.Fatalf("the fifth knock got %+v, want a server-said full outcome", got)
	}
	select {
	case <-fifth.done:
	default:
		t.Fatal("the refused fifth knock kept its connection open")
	}
	for _, m := range collectMsgs(host) {
		if m.Type == TypeKnock && m.ClientID == "id-e" {
			t.Fatal("the refused fifth knock reached the host")
		}
	}

	// One refill interval buys exactly one more join.
	now = now.Add(roomJoinRefill)
	sixth, _ := h.registerWithSession("room", "id-f", "", "")
	if sixth == nil {
		t.Fatal("the join after a refill was refused at the door")
	}
	drain(sixth)
	if err := h.handle(sixth, knockMsg("k-f", "hash-f")); err != nil {
		t.Fatalf("the sixth knock after a refill was refused: %v", err)
	}
	if h.rooms["room"].Waiting["id-f"] == nil {
		t.Fatal("the sixth knock after a refill was not accepted")
	}
}

// A re-knock after a drop is a new join and spends a token: there is no
// reconnect exemption (D4, owner 2026-09-25).
func TestJoinRateNoReconnectExemption(t *testing.T) {
	h := hostHub(t)
	h.RequireHostToken = true
	h.limits.Admit = 4 // the room's join burst is Limits.Admit
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	host, _ := h.registerWithSession("room", "host", "tok", "")
	if host == nil {
		t.Fatal("the host was refused at the door")
	}
	h.rooms["room"].KeyPackages["host"] = "a2V5"
	if err := h.handle(host, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready refused: %v", err)
	}
	drain(host)
	joinAndDrop := func(i int) {
		t.Helper()
		id := string(rune('a' + i - 1))
		m, refusal := h.registerWithSession("room", "id-"+id, "", "")
		if m == nil {
			t.Fatalf("join %d refused at the door: %q", i, refusal)
		}
		drain(m)
		if err := h.handle(m, knockMsg("k-"+id, "hash-"+id)); err != nil {
			t.Fatalf("knock %d refused: %v", i, err)
		}
		entry := h.rooms["room"].Waiting[m.ID]
		if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: m.ID, Data: "d2VsY29tZQ=="}); err != nil {
			t.Fatalf("welcome %d refused: %v", i, err)
		}
		_ = entry
		h.rooms["room"].KeyPackages[m.ID] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("ready %d refused: %v", i, err)
		}
		h.unregister(m) // the drop; a re-knock is a new join
		drain(host)
	}
	for i := 1; i <= 4; i++ {
		joinAndDrop(i)
	}

	fifth, _ := h.registerWithSession("room", "id-e", "", "")
	if fifth == nil {
		t.Fatal("the fifth join was refused at the door")
	}
	drain(fifth)
	if err := h.handle(fifth, knockMsg("k-e", "hash-e")); err != nil {
		t.Fatalf("the re-knock errored instead of being refused: %v", err)
	}
	got := readMsg(t, fifth)
	if got.Type != TypeOutcome || got.Outcome == nil || got.Outcome.Decision != DecisionFull {
		t.Fatalf("the fifth join got %+v, want a server-said full outcome", got)
	}

	now = now.Add(roomJoinRefill)
	sixth, _ := h.registerWithSession("room", "id-f", "", "")
	if sixth == nil {
		t.Fatal("the join after a refill was refused at the door")
	}
	drain(sixth)
	if err := h.handle(sixth, knockMsg("k-f", "hash-f")); err != nil {
		t.Fatalf("the join after a refill was refused: %v", err)
	}
	if h.rooms["room"].Waiting["id-f"] == nil {
		t.Fatal("the join after a refill was not accepted")
	}
}
