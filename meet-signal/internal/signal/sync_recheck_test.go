package signal

import (
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// parkedOnLock counts the goroutines that are parked waiting for mu, whose
// first frame in this package is fn (for example
// "(*Hub).syncBridgeLocked.func1"). It reads runtime.Stack, whose text is not
// a stable API: it relies on the "[sync.Mutex.Lock" wait reason in a
// goroutine's header and on the mutex's address in the
// internal/sync.(*Mutex).lockSlow frame (Go 1.26.8). If either stops
// matching, the count stays 0 and a waitFor on it fails loudly; it cannot
// make a test pass.
func parkedOnLock(mu *sync.Mutex, fn string) int {
	buf := make([]byte, 1<<22)
	buf = buf[:runtime.Stack(buf, true)]
	slow := fmt.Sprintf("internal/sync.(*Mutex).lockSlow(%p)", mu)
	n := 0
	for _, g := range strings.Split(string(buf), "\n\n") {
		lines := strings.Split(g, "\n")
		if !strings.Contains(lines[0], "[sync.Mutex.Lock") || !slices.Contains(lines, slow) {
			continue
		}
		for _, l := range lines[1:] {
			if strings.HasPrefix(l, "latch.local/meet-signal/internal/signal.") {
				if strings.HasPrefix(l, "latch.local/meet-signal/internal/signal."+fn+"(") {
					n++
				}
				break
			}
		}
	}
	return n
}

// SCREEN-01 2.4 items 4 and 7 (SYNC-RECHECK-TEST-1): a bridge sync re-checks
// bridgeClosed before every attempt (bridge.go, syncBridgeHeld), so once the
// member's endpoint is closed, by the terminal path (failClosedLocked) or by
// a removal (unregisterLocked), no further Colibri2 PATCH for the member is
// sent: the fake JVB's calls for the endpoint end with the expire.

// TestSyncQueuedBeforeTheTerminalPathSendsNothing: alice's grant PATCH is
// held at the fake JVB, under her endpoint lock. Her share-stop starts a
// second sync, and the test waits until that sync's goroutine is parked on
// alice's endpoint lock (parkedOnLock), with bridgeClosed still false. Only
// then is the endpoint closed and its expire queued behind the same lock.
// When the held PATCH is released, the queued sync must send nothing: the
// bridgeClosed re-check runs after the endpoint-lock wait, not before it.
// The sync parks before the expire is queued, so the expire-first order is
// not forced here. The failClosedLocked case calls the function directly
// with h.mu held; its production callers (failClosedFromBridge, and
// rejectAnswerLocked from answerMedia) also call it with h.mu held, so the
// flag is set and the expire queued in one h.mu section, as here.
func TestSyncQueuedBeforeTheTerminalPathSendsNothing(t *testing.T) {
	for _, tc := range []struct {
		name  string
		close func(h *Hub, m *Member)
	}{
		{"failClosedLocked", func(h *Hub, m *Member) {
			h.mu.Lock()
			h.failClosedLocked(h.rooms[m.roomID], m) // the bridge's fail-closed section, 2.4 item 7
			h.mu.Unlock()
		}},
		{"unregister", func(h *Hub, m *Member) { h.unregister(m) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			ft := useFakeTimers(h)
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			answered(t, h, "room", "bob", 21, 22) // keeps the room, and its meeting, alive
			meetingID := h.rooms["room"].MeetingID
			held, release := make(chan struct{}, 1), make(chan struct{})
			var once, holding sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			f.hold = func(c jvbCall) {
				if len(f.kindsOf(c, "alice")) > 0 {
					holding.Do(func() { held <- struct{}{}; <-release })
				}
			}
			if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
				t.Fatalf("share-start: %v", err)
			}
			select {
			case <-held:
			case <-time.After(5 * time.Second): // a failure detector, never a settle
				t.Fatal("the grant's sync PATCH never reached the fake JVB")
			}
			n := len(f.kinds("alice"))
			if n == 0 || f.kinds("alice")[n-1] != "accept" {
				t.Fatalf("setup: the held call is not a PATCH for alice: %v", f.kinds("alice"))
			}
			h.mu.Lock()
			ep := h.epLocks[epKey(meetingID, alice.ID)]
			h.mu.Unlock()
			if ep == nil {
				t.Fatal("setup: alice's endpoint queue does not exist while her PATCH is held")
			}
			if q := parkedOnLock(&ep.mu, "(*Hub).syncBridgeLocked.func1"); q != 0 {
				t.Fatalf("setup: %d syncs parked on alice's endpoint lock before share-stop", q)
			}
			if err := h.handle(alice, &Message{Type: TypeShareStop}); err != nil {
				t.Fatalf("share-stop: %v", err)
			}
			// The free's sync is started: it holds a second reference on alice's
			// endpoint queue, and it has work to send. The reference is taken
			// before its goroutine runs, so it does not show the sync is waiting.
			h.mu.Lock()
			refs := 0
			if e := h.epLocks[epKey(meetingID, alice.ID)]; e == ep {
				refs = e.refs
			}
			sent, want, closed := alice.bridgeSent, alice.bridgeWant, alice.bridgeClosed
			h.mu.Unlock()
			if refs != 2 || sent == want || closed {
				t.Fatalf("setup: endpoint refs %d (want 2), bridgeSent %d, bridgeWant %d, bridgeClosed %v", refs, sent, want, closed)
			}
			// The queued sync's goroutine is parked on alice's endpoint lock,
			// held by the PATCH, before the close below sets bridgeClosed.
			waitFor(t, "the queued sync to park on alice's endpoint lock", func() bool {
				return parkedOnLock(&ep.mu, "(*Hub).syncBridgeLocked.func1") == 1
			})

			tc.close(h, alice)
			accepts := f.accepts("alice")
			// Tied to the pacing constant, not a fixed time: a queued sync that
			// skipped or misplaced the bridgeClosed re-check is due at bridgeAt
			// (the held PATCH's send time) + shareRoundSpacing (bridge.go,
			// syncBridgeHeld). Advancing past that before the release makes
			// such a sync send at once instead of arming a timer, whatever the
			// constant is; a fixed advance below it would let the defect pass.
			ft.advance(shareRoundSpacing + time.Second)
			once.Do(func() { close(release) })
			quiet(t, h)
			ft.advance(shareRoundSpacing + time.Second) // any sync timer armed after the release fires now
			quiet(t, h)

			if after := f.kinds("alice")[n-1:]; !slices.Equal(after, []string{"accept", "expire"}) {
				t.Fatalf("fake JVB calls for alice from the held PATCH on: %v, want [accept expire]", after)
			}
			// Implied by the check above (a new PATCH is also an extra
			// "accept" there); kept as a plain count, not separate evidence.
			if got := f.accepts("alice"); got != accepts {
				t.Fatalf("%d PATCHes for alice reached the fake JVB after %s", got-accepts, tc.name)
			}
			// An overlap check only, not proof of the endpoint lock: the release
			// follows the close at once, so this test has no window in which a
			// call that skipped the lock would be seen beside the held PATCH.
			if f.overlapped("alice") != 0 {
				t.Fatal("alice's endpoint had two JVB calls in flight at once")
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			if alice.bridgeSent != sent {
				t.Fatalf("bridgeSent moved from %d to %d after %s", sent, alice.bridgeSent, tc.name)
			}
		})
	}
}
