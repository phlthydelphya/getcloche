package signal

import (
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// SCREEN-01 step 8, batch D: bounded sync retries and the bridge fail-closed
// path (design 2.4 item 7; T-G11 (f), (g), (h), kit K-1).

// failingSyncs records the fake-clock time of each failed sync PATCH.
type failingSyncs struct {
	mu    sync.Mutex
	times []time.Time
}

func (fs *failingSyncs) count() int {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	return len(fs.times)
}

// failSyncs makes the fake JVB fail every PATCH for id from now on; hold3,
// when set, runs on the third before it fails.
func failSyncs(f *fakeJVB, ft *fakeTimers, id string, hold3 func()) *failingSyncs {
	fs := &failingSyncs{}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fail = func(c jvbCall) bool {
		if len(f.kindsOf(c, id)) == 0 {
			return false
		}
		fs.mu.Lock()
		fs.times = append(fs.times, ft.at())
		n := len(fs.times)
		fs.mu.Unlock()
		if n == 3 && hold3 != nil {
			hold3()
		}
		return true
	}
	return fs
}

// sharerWithFailingBridge readies alice with committed share SSRCs (and bob,
// unless alone), makes every PATCH for alice fail, and grants alice a share
// slot, which starts the sync and its first failed attempt.
func sharerWithFailingBridge(t *testing.T, f *fakeJVB, h *Hub, ft *fakeTimers, alone bool, hold3 func()) (*Member, *failingSyncs) {
	t.Helper()
	h.limits.ShareSlots = 1
	alice := answered(t, h, "room", "alice", 11, 12)
	if !alone {
		answered(t, h, "room", "bob", 21, 22)
	}
	h.mu.Lock()
	alice.negotiating = true
	h.mu.Unlock()
	if err := h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}); err != nil {
		t.Fatal(err)
	}
	ft.advance(time.Second) // past the spacing after the answer's PATCH
	fs := failSyncs(f, ft, "alice", hold3)
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "sync attempt 1", func() bool { return fs.count() == 1 })
	return alice, fs
}

// retry advances the fake clock to the n-th attempt's due time, checking it
// is not armed earlier, and waits for it to reach the fake JVB.
func retry(t *testing.T, ft *fakeTimers, fs *failingSyncs, gap time.Duration, n int) {
	t.Helper()
	ft.advance(gap - time.Millisecond)
	if fs.count() != n-1 {
		t.Fatalf("attempt %d came before its %v gap", n, gap)
	}
	ft.advance(time.Millisecond)
	waitFor(t, fmt.Sprintf("sync attempt %d", n), func() bool { return fs.count() == n })
}

// T-G11 (f) [N4]: the fake JVB fails every sync PATCH: exactly three
// attempts, 500 ms and then 1 s apart, then media-failed to the member,
// share-state false to the room, an expire, and no fourth PATCH.
func TestFailingSyncPatchesFailClosedAfterThree(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	ft := useFakeTimers(h)
	alice, fs := sharerWithFailingBridge(t, f, h, ft, false, nil)
	h.mu.Lock()
	bob := h.rooms["room"].Members["bob"]
	drain(bob)
	drain(alice)
	h.mu.Unlock()
	retry(t, ft, fs, 500*time.Millisecond, 2)
	retry(t, ft, fs, time.Second, 3)
	waitFor(t, "the fail-closed expire", func() bool { return slices.Contains(f.kinds("alice"), "expire") })
	ft.advance(10 * time.Second)
	quiet(t, h)
	if fs.count() != 3 {
		t.Fatalf("%d sync attempts, want exactly 3", fs.count())
	}
	fs.mu.Lock()
	gap1, gap2 := fs.times[1].Sub(fs.times[0]), fs.times[2].Sub(fs.times[1])
	fs.mu.Unlock()
	if gap1 < 500*time.Millisecond || gap2 < time.Second {
		t.Fatalf("gaps %v and %v, want >= 500ms and >= 1s", gap1, gap2)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if codes := errorCodes(messagesOf(t, alice)); !slices.Equal(codes, []string{"media-failed"}) {
		t.Fatalf("alice error frames %v, want [media-failed]", codes)
	}
	if got := shareStates(messagesOf(t, bob)); !slices.Contains(got, "alice:false") {
		t.Fatalf("bob share-state %v, want alice:false", got)
	}
	if k := f.kinds("alice"); k[len(k)-1] != "expire" {
		t.Fatalf("alice's last JVB call %v, want the expire", k)
	}
}

// T-G11 (g) [rev 7.9]: two expires queued on one endpoint. After (f)'s
// fail-closed, a hook holds its expire before it takes the endpoint lock;
// the member is removed, and the removal's expire lands and finishes first;
// the member rejoins: its media-join waits until the held expire is done,
// the fake JVB gets both expires before the new create, and the rejoined
// endpoint exists.
func TestRejoinWaitsForEveryQueuedExpire(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	ft := useFakeTimers(h)
	release := make(chan struct{})
	var once sync.Once
	var first atomic.Bool
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	heldAt := make(chan struct{}, 1)
	h.expireHeld = func(id string) {
		if id == "alice" && first.CompareAndSwap(false, true) { // hold only the first expire
			heldAt <- struct{}{}
			<-release
		}
	}
	alice, fs := sharerWithFailingBridge(t, f, h, ft, false, nil)
	retry(t, ft, fs, 500*time.Millisecond, 2)
	retry(t, ft, fs, time.Second, 3)
	select {
	case <-heldAt:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("the fail-closed expire never reached the hook")
	}
	h.unregister(alice)
	waitFor(t, "the removal's expire", func() bool { return slices.Contains(f.kinds("alice"), "expire") })
	back := rejoin(t, h, "room", "alice")
	done := make(chan error, 1)
	go func() { done <- h.handle(back, &Message{Type: TypeMediaJoin}) }()
	time.Sleep(200 * time.Millisecond) // detection window: a create that skipped the wait would land now
	if k := f.kinds("alice"); k[len(k)-1] == "create" {
		t.Fatalf("the rejoin created while an expire was still queued: %v", k)
	}
	once.Do(func() { close(release) })
	if err := <-done; err != nil {
		t.Fatalf("rejoin media-join: %v", err)
	}
	quiet(t, h)
	k := f.kinds("alice")
	if len(k) < 3 || !slices.Equal(k[len(k)-3:], []string{"expire", "expire", "create"}) || !endpointExists(f, "alice") {
		t.Fatalf("fake JVB calls for alice: %v, want both expires, then the new create", k)
	}
}

// T-G11 (h) [rev 7.10, n13; K-1]: the fake JVB fails every sync PATCH and
// holds the third; the member is removed while it is held; the PATCH is then
// released and fails; the member rejoins under the same ID. The fake JVB gets
// exactly one expire (the removal's) before the new create and none after,
// and the rejoined endpoint exists. Run with the K-1 hook holding the
// fail-closed section (after syncBridge released the endpoint lock, before
// h.mu) until the new CreateEndpoint has returned, and without it. (h') is
// the removal emptying the room: the fail-closed section must not touch the
// deleted room.
func TestFailClosedDefersToARemoval(t *testing.T) {
	for _, run := range []string{"hook-held", "no hook", "(h') alone, room deleted"} {
		t.Run(run, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			ft := useFakeTimers(h)
			patchHeld, patchRelease := make(chan struct{}, 1), make(chan struct{})
			hookRelease, hookAt := make(chan struct{}), make(chan struct{}, 1)
			var o1, o2 sync.Once
			t.Cleanup(func() {
				o1.Do(func() { close(patchRelease) })
				o2.Do(func() { close(hookRelease) })
			})
			if run == "hook-held" {
				h.failClosedHeld = func(m *Member) { hookAt <- struct{}{}; <-hookRelease }
			}
			alone := run == "(h') alone, room deleted"
			alice, fs := sharerWithFailingBridge(t, f, h, ft, alone, func() { patchHeld <- struct{}{}; <-patchRelease })
			retry(t, ft, fs, 500*time.Millisecond, 2)
			ft.advance(time.Second)
			select {
			case <-patchHeld:
			case <-time.After(5 * time.Second): // a failure detector, never a settle
				t.Fatal("the third sync PATCH never reached the fake JVB")
			}
			n := len(f.kinds("alice"))
			h.unregister(alice)
			o1.Do(func() { close(patchRelease) })
			if run == "hook-held" {
				select {
				case <-hookAt:
				case <-time.After(5 * time.Second):
					t.Fatal("n14: the fail-closed section never reached the K-1 hook")
				}
			}
			if !alone {
				waitFor(t, "the removal's expire", func() bool { return len(f.kinds("alice")) > n })
				back := rejoin(t, h, "room", "alice")
				done := make(chan error, 1)
				go func() { done <- h.handle(back, &Message{Type: TypeMediaJoin}) }()
				select {
				case err := <-done:
					if err != nil {
						t.Fatalf("rejoin media-join: %v", err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("n14: the rejoin's CreateEndpoint never returned while the fail-closed section was held")
				}
			}
			o2.Do(func() { close(hookRelease) })
			quiet(t, h)
			after := f.kinds("alice")[n-1:]
			want := []string{"accept", "expire", "create"}
			if alone {
				want = []string{"accept", "expire"}
			}
			if !slices.Equal(after, want) {
				t.Fatalf("fake JVB calls for alice from the third PATCH on: %v, want %v", after, want)
			}
			if !alone && !endpointExists(f, "alice") {
				t.Fatal("the rejoined endpoint does not exist")
			}
			if f.overlapped("alice") != 0 {
				t.Fatal("alice's endpoint had two JVB calls in flight at once")
			}
		})
	}
}
