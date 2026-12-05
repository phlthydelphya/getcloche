package signal

import (
	"sync"
	"testing"
	"time"
)

// SCREEN-01 step 5: the share rate limit and re-offer coalescing (design 2.3;
// T-G6, fake clock).

type fakeTimer struct {
	at time.Time
	f  func()
}

// fakeTimers is the hub clock and timer seam under test control: advance
// moves the clock and fires every callback that falls due, in due order.
// Hub goroutines read and arm it too, so it is locked.
type fakeTimers struct {
	mu  sync.Mutex
	now time.Time
	due []fakeTimer
	// idle, when set, runs on the test goroutine before every clock move.
	// A test sets it to wait until the hub has no JVB call queued or in
	// flight, so the clock stands still from the moment the hub reads it to
	// send a call until the fake JVB has seen that call.
	idle func()
}

func useFakeTimers(h *Hub) *fakeTimers {
	ft := &fakeTimers{now: time.Date(2026, 9, 29, 12, 0, 0, 0, time.UTC)}
	h.now = func() time.Time {
		ft.mu.Lock()
		defer ft.mu.Unlock()
		return ft.now
	}
	h.afterFunc = func(d time.Duration, f func()) *time.Timer {
		ft.mu.Lock()
		defer ft.mu.Unlock()
		ft.due = append(ft.due, fakeTimer{ft.now.Add(d), f})
		return nil
	}
	return ft
}

// at reads the fake clock.
func (ft *fakeTimers) at() time.Time {
	ft.mu.Lock()
	defer ft.mu.Unlock()
	return ft.now
}

func (ft *fakeTimers) advance(d time.Duration) {
	ft.mu.Lock()
	end := ft.now.Add(d)
	ft.mu.Unlock()
	for {
		if ft.idle != nil {
			ft.idle()
		}
		ft.mu.Lock()
		next := -1
		for i, t := range ft.due {
			if !t.at.After(end) && (next < 0 || t.at.Before(ft.due[next].at)) {
				next = i
			}
		}
		if next < 0 {
			ft.now = end
			ft.mu.Unlock()
			return
		}
		t := ft.due[next]
		ft.due = append(ft.due[:next], ft.due[next+1:]...)
		if t.at.After(ft.now) {
			ft.now = t.at
		}
		ft.mu.Unlock()
		t.f()
	}
}

// offersTo answers every offer in m's queue at once (a fast receiver) and
// returns the fake-clock time of each offer it got.
func offersTo(t *testing.T, h *Hub, ft *fakeTimers, m *Member, audio, video uint32) []time.Time {
	t.Helper()
	var at []time.Time
	for {
		got := 0
		for _, msg := range messagesOf(t, m) {
			if msg.Type == TypeOffer {
				got++
				at = append(at, ft.at())
			}
		}
		if got == 0 || !m.negotiating {
			return at
		}
		if err := h.handle(m, &Message{Type: TypeAnswer, SDP: answerSDP(audio, video)}); err != nil {
			t.Fatalf("%s answer: %v", m.ID, err)
		}
	}
}

// T-G6: 100 alternating share-start/share-stop from one member in 1 s: at
// most 3 grants (burst 3), every other start refused share-rate, no stop
// refused, and a fast receiver gets its share-driven re-offers at least
// 500 ms apart, at most one round per 500 ms of the burst; the sharer's
// bridge gets its sync PATCHes on the same bound (step 8). The member bucket
// then refills one start per 10 s.
func TestShareBurstIsRateLimitedAndCoalesced(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	ft := useFakeTimers(h)
	h.limits.ShareSlots = 2
	alice := answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	settle(t, h, alice, 11, 12)
	settle(t, h, bob, 21, 22)
	drain(alice)
	drain(bob)
	ft.advance(time.Second)

	// Each PATCH is stamped at the fake JVB, so the clock must not move
	// while one is between the hub and the bridge: a stamp then reads the
	// fake time the hub sent it at, not a later one (SHARE-RATE-FLAKY-1).
	ft.idle = func() { quiet(t, h) }
	var patchMu sync.Mutex
	var patches []time.Time // alice's sync PATCHes, on the fake clock
	f.hold = func(c jvbCall) {
		if len(f.kindsOf(c, "alice")) > 0 {
			patchMu.Lock()
			patches = append(patches, ft.at())
			patchMu.Unlock()
		}
	}
	grants, rated := 0, 0
	var offers []time.Time
	for i := 0; i < 100; i++ {
		if i%2 == 1 {
			if err := h.handle(alice, &Message{Type: TypeShareStop}); err != nil {
				t.Fatalf("share-stop %d refused: %v", i, err)
			}
		} else {
			err := h.handle(alice, &Message{Type: TypeShareStart})
			switch {
			case err == nil && alice.shareSlot >= 0:
				grants++
			case codeOf(err) == "share-rate":
				rated++
			default:
				t.Fatalf("share-start %d: %v (slot %d)", i, err, alice.shareSlot)
			}
		}
		offers = append(offers, offersTo(t, h, ft, bob, 21, 22)...)
		ft.advance(10 * time.Millisecond)
	}
	ft.advance(time.Second) // a round still due fires
	offers = append(offers, offersTo(t, h, ft, bob, 21, 22)...)
	ft.advance(time.Second) // and a paced sync PATCH
	quiet(t, h)
	patchMu.Lock()
	if len(patches) == 0 || len(patches) > 3 {
		t.Fatalf("alice's bridge got %d sync PATCHes for the burst, want 1 to 3", len(patches))
	}
	for i := 1; i < len(patches); i++ {
		if gap := patches[i].Sub(patches[i-1]); gap < 500*time.Millisecond {
			t.Fatalf("sync PATCHes %d and %d are %v apart, want >= 500ms", i-1, i, gap)
		}
	}
	patchMu.Unlock()
	if grants != 3 || rated != 47 {
		t.Fatalf("grants %d, share-rate %d; want 3 and 47", grants, rated)
	}
	if len(offers) == 0 || len(offers) > 3 {
		t.Fatalf("bob got %d re-offers for the burst, want 1 to 3", len(offers))
	}
	for i := 1; i < len(offers); i++ {
		if gap := offers[i].Sub(offers[i-1]); gap < 500*time.Millisecond {
			t.Fatalf("re-offers %d and %d are %v apart, want >= 500ms", i-1, i, gap)
		}
	}
	if alice.shareSlot != -1 {
		t.Fatal("the burst ended on a stop, yet alice holds a slot")
	}

	ft.advance(10 * time.Second)
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil || alice.shareSlot < 0 {
		t.Fatalf("share-start after 10 s: %v, slot %d; want one refilled start granted", err, alice.shareSlot)
	}
}

// T-G6: the room bucket (burst 2 x ShareSlots, then one per 5 s) caps
// several members, each well inside its own bucket.
func TestShareRoomBucketCapsSeveralMembers(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	ft := useFakeTimers(h)
	h.limits.ShareSlots = 1
	a := answered(t, h, "room", "a", 11, 12)
	b := answered(t, h, "room", "b", 21, 22)
	c := answered(t, h, "room", "c", 31, 32)
	for _, m := range []*Member{a, b} {
		if err := h.handle(m, &Message{Type: TypeShareStart}); err != nil {
			t.Fatalf("%s share-start: %v", m.ID, err)
		}
		if err := h.handle(m, &Message{Type: TypeShareStop}); err != nil {
			t.Fatalf("%s share-stop: %v", m.ID, err)
		}
	}
	if err := h.handle(c, &Message{Type: TypeShareStart}); codeOf(err) != "share-rate" || c.shareSlot != -1 {
		t.Fatalf("c share-start with the room bucket empty: %v, slot %d; want share-rate", err, c.shareSlot)
	}
	ft.advance(5 * time.Second)
	if err := h.handle(c, &Message{Type: TypeShareStart}); err != nil || c.shareSlot != 0 {
		t.Fatalf("c share-start after 5 s: %v, slot %d; want granted", err, c.shareSlot)
	}
}
