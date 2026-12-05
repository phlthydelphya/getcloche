package signal

import (
	"slices"
	"sync"
	"testing"
	"time"
)

// ENDPOINT-LOCK-TEST-1 (SCREEN-01 2.4 item 2): lockEndpoint serialises a
// member's JVB calls. bob's answer PATCH is held at the fake JVB inside
// answerMedia's lockEndpoint section, and the terminal path then queues an
// expire for bob's endpoint. The test waits until the expire's goroutine is
// parked on bob's endpoint lock or the expire has reached the fake JVB,
// whichever comes first; no real-time window decides. With the lock held,
// only the first can happen; without it, nothing holds the expire back. The
// test then asserts that no expire reached the fake JVB while the answer was
// in flight and, after the release, that both calls were made, one at a
// time, the answer first.
func TestLockEndpointHoldsAnExpireBehindAnAnswerInFlight(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	settle(t, h, bob, 21, 22)
	h.mu.Lock()
	bob.negotiating = true
	meetingID := h.rooms["room"].MeetingID
	h.mu.Unlock()
	drain(bob)
	held, release := make(chan struct{}, 1), make(chan struct{})
	var once, holding sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	f.hold = func(c jvbCall) {
		if len(f.kindsOf(c, "bob")) > 0 {
			holding.Do(func() { held <- struct{}{}; <-release })
		}
	}
	n := len(f.kinds("bob"))
	expires := func() int {
		k := 0
		for _, kind := range f.kinds("bob")[n:] {
			if kind == "expire" {
				k++
			}
		}
		return k
	}
	done := make(chan error, 1)
	go func() { done <- h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 0, 0)}) }()
	select {
	case <-held:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("bob's answer PATCH never reached the fake JVB")
	}
	if got := f.kinds("bob")[n:]; !slices.Equal(got, []string{"accept"}) {
		t.Fatalf("setup: the held call is not bob's answer PATCH: %v", got)
	}

	// The first call, bob's answer PATCH, holds the only reference on his
	// endpoint queue; the terminal path's expire, the second call, takes
	// another on the same queue.
	h.mu.Lock()
	ep := h.epLocks[epKey(meetingID, bob.ID)]
	before := 0
	if ep != nil {
		before = ep.refs
	}
	h.failClosedLocked(h.rooms["room"], bob)
	after := 0
	if e := h.epLocks[epKey(meetingID, bob.ID)]; e == ep && e != nil {
		after = e.refs
	}
	h.mu.Unlock()
	if before != 1 || after != 2 {
		t.Fatalf("setup: bob's endpoint refs %d with the answer held (want 1), %d with the expire queued (want 2)", before, after)
	}

	waitFor(t, "bob's expire to park on his endpoint lock or reach the fake JVB", func() bool {
		return parkedOnLock(&ep.mu, "(*Hub).queueExpireLocked.func1") == 1 || expires() > 0
	})
	if expires() != 0 || f.overlapped("bob") != 0 {
		t.Fatalf("an expire reached the fake JVB while bob's answer PATCH was in flight under lockEndpoint: calls %v, overlaps %d", f.kinds("bob")[n:], f.overlapped("bob"))
	}

	once.Do(func() { close(release) })
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the held answer returned %v", err)
		}
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("the held answer never returned")
	}
	// The fail-closed expire, then answerMedia's own (the mediaFailed branch).
	waitFor(t, "both queued expires to reach the fake JVB after the answer", func() bool { return expires() == 2 })
	quiet(t, h)
	if got := f.kinds("bob")[n:]; !slices.Equal(got, []string{"accept", "expire", "expire"}) {
		t.Fatalf("fake JVB calls for bob from the held answer on: %v, want [accept expire expire]", got)
	}
	if f.overlapped("bob") != 0 {
		t.Fatal("bob's endpoint had two JVB calls in flight at once")
	}
}
