package signal

import (
	"testing"
	"time"
)

// fakeScheduler replaces the hub's timer seam with one that records every
// scheduled callback, so a test can advance the fake clock and fire the
// callback by hand instead of waiting out the delay.
func fakeScheduler(h *Hub) *[]func() {
	scheduled := []func(){}
	h.afterFunc = func(_ time.Duration, f func()) *time.Timer {
		scheduled = append(scheduled, f)
		return nil
	}
	return &scheduled
}

// Defect 6: a Not now hide ends when its 60 s are up, not on the next janitor
// tick (3.4). Firing the scheduled callback alone — never Sweep() — must put
// the knock back in front of the host.
func TestNotNowReShowsTheKnockWhenTheHideEnds(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	scheduled := fakeScheduler(h)

	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	drain(bob)

	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("knock refused: %v", err)
	}
	if relay := readMsg(t, alice); relay.Type != TypeKnock || relay.Knock.ID != kid("k1") {
		t.Fatalf("host relay = %+v, want knock k1", relay)
	}

	if err := h.handle(alice, &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: kid("k1"), Decision: DecisionNotNow}}); err != nil {
		t.Fatalf("not-now refused: %v", err)
	}
	if out := readMsg(t, bob); out.Type != TypeOutcome || out.Outcome.Decision != DecisionNotNow {
		t.Fatalf("guest outcome = %+v, want not-now", out)
	}
	if len(*scheduled) != 1 {
		t.Fatalf("Not now armed %d timers, want 1", len(*scheduled))
	}
	select {
	case data := <-alice.send:
		t.Fatalf("the knock reappeared before the hide ended: %s", data)
	default:
	}

	now = now.Add(notNowHide)
	(*scheduled)[0]() // no Sweep: the hide ending must re-show on its own

	if again := readMsg(t, alice); again.Type != TypeKnock || again.ClientID != "bob" || again.Knock.ID != kid("k1") {
		t.Fatalf("re-show = %+v, want the knock for bob again", again)
	}
}

// A room that ends before its hide does must make the scheduled callback a
// silent no-op: nothing is sent and nothing panics.
func TestNotNowReShowAfterTheRoomEndedDoesNotPanic(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	scheduled := fakeScheduler(h)

	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	drain(bob)

	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("knock refused: %v", err)
	}
	readMsg(t, alice)
	if err := h.handle(alice, &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: kid("k1"), Decision: DecisionNotNow}}); err != nil {
		t.Fatalf("not-now refused: %v", err)
	}
	readMsg(t, bob)

	delete(h.rooms, "room") // the room ended before the hide did
	now = now.Add(notNowHide)
	(*scheduled)[0]() // must not panic

	if len(alice.send) != 0 || len(bob.send) != 0 {
		t.Fatal("a re-show for an ended room sent a message")
	}
}
