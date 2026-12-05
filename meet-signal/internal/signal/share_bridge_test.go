package signal

import (
	"slices"
	"sync"
	"testing"
	"time"
)

// SCREEN-01 step 8: bridge sources follow the slot (design 2.4 items 1 to 7;
// T-G10, T-G11, T-G5's PATCH clause).

// lastSources returns the source names of the last AcceptAnswer or sync
// PATCH the fake JVB received for id, sorted, and whether there was one.
func (f *fakeJVB) lastSources(id string) ([]string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := len(f.calls) - 1; i >= 0; i-- {
		for _, ep := range f.calls[i].Body.Endpoints {
			if ep.ID != id || ep.Create || ep.Expire {
				continue
			}
			var names []string
			for _, s := range ep.Sources {
				names = append(names, s.ID)
			}
			slices.Sort(names)
			return names, true
		}
	}
	return nil, false
}

func base(id string) []string { return []string{id + "-a0", id + "-v0"} }
func full(id string) []string {
	return []string{id + "-a0", id + "-a1", id + "-v0", id + "-v1"}
}

// synced reports, under h.mu, whether m's bridge generation is caught up.
func synced(h *Hub, m *Member) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return m.bridgeSent == m.bridgeWant
}

// T-G10 [rev 7, B1]: a member with no share slot whose answer carries sa/sv
// SSRCs is accepted, and its PATCH has -a0/-v0 only; after a grant the next
// PATCH has all four. T-G5: a fresh joiner's PATCH is base-only, and every
// PATCH for a sharer carries all four sources.
func TestBridgeSourcesFollowTheSlotNotTheAnswer(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	h.limits.ShareSlots = 1
	answered(t, h, "room", "bob", 21, 22)
	alice := mediaMember(t, h, "room", "alice")
	if err := h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}); err != nil || alice.answer == nil {
		t.Fatalf("alice's answer with idle share SSRCs: %v", err)
	}
	if got, _ := f.lastSources("alice"); !slices.Equal(got, base("alice")) {
		t.Fatalf("no-slot PATCH sources %v, want %v", got, base("alice"))
	}
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("share-start: %v", err)
	}
	waitFor(t, "the grant's PATCH", func() bool {
		got, _ := f.lastSources("alice")
		return slices.Equal(got, full("alice")) && synced(h, alice)
	})
	settle(t, h, alice, 11, 12) // camera-only answers: the committed answer loses its share SSRCs
	h.mu.Lock()
	alice.negotiating = true
	h.mu.Unlock()
	if err := h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}); err != nil {
		t.Fatalf("sharer's answer: %v", err)
	}
	if got, _ := f.lastSources("alice"); !slices.Equal(got, full("alice")) {
		t.Fatalf("a sharer's answer PATCH has %v, want all four %v", got, full("alice"))
	}
}

// T-G11 (a): the fake JVB holds a sharer's sync PATCH (built with the slot
// held) until a share-stop has freed the slot, then releases it: the last
// PATCH it receives is base-only. (b): a grant while a no-slot answer's
// PATCH is held: the endpoint ends with all four sources.
func TestBridgeGenerationCorrectsAStalePatch(t *testing.T) {
	for _, tc := range []string{"(a) free while a full PATCH is held", "(b) grant while a base PATCH is held"} {
		t.Run(tc, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			answered(t, h, "room", "bob", 21, 22)
			h.mu.Lock()
			alice.negotiating = true
			h.mu.Unlock()
			if err := h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}); err != nil {
				t.Fatal(err)
			}
			held, release := make(chan struct{}, 1), make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			var holding sync.Once
			f.hold = func(c jvbCall) {
				if len(f.kindsOf(c, "alice")) > 0 {
					holding.Do(func() { held <- struct{}{}; <-release })
				}
			}
			done := make(chan error, 1)
			if tc == "(a) free while a full PATCH is held" {
				go func() { done <- h.handle(alice, &Message{Type: TypeShareStart}) }() // its sync PATCH is full
			} else {
				h.mu.Lock()
				alice.negotiating = true
				h.mu.Unlock()
				go func() { done <- h.handle(alice, &Message{Type: TypeAnswer, SDP: shareSDP(11, 12, 13, 14)}) }() // base: no slot yet
			}
			select {
			case <-held:
			case <-time.After(5 * time.Second): // a failure detector, never a settle
				t.Fatal("the first PATCH never reached the fake JVB")
			}
			if tc == "(a) free while a full PATCH is held" {
				select {
				case err := <-done: // share-start returns; its sync PATCH stays held
					if err != nil {
						t.Fatal(err)
					}
				case <-time.After(5 * time.Second): // a failure detector, never a settle
					t.Fatalf("%s: share-start never returned while its PATCH was held", tc)
				}
			}
			next := TypeShareStop
			if tc != "(a) free while a full PATCH is held" {
				next = TypeShareStart
			}
			if err := h.handle(alice, &Message{Type: next}); err != nil {
				t.Fatalf("%s: %v", next, err)
			}
			once.Do(func() { close(release) })
			if tc != "(a) free while a full PATCH is held" {
				select {
				case err := <-done:
					if err != nil {
						t.Fatalf("the held answer: %v", err)
					}
				case <-time.After(5 * time.Second): // a failure detector, never a settle
					t.Fatalf("%s: the held answer never returned after release", tc)
				}
			}
			want := base("alice")
			if tc != "(a) free while a full PATCH is held" {
				want = full("alice")
			}
			waitFor(t, "the corrective PATCH", func() bool {
				got, _ := f.lastSources("alice")
				return slices.Equal(got, want) && synced(h, alice)
			})
		})
	}
}

// quiet waits until no endpoint queue is in use: every JVB call the hub
// queued has finished, so none can follow.
func quiet(t *testing.T, h *Hub) {
	t.Helper()
	waitFor(t, "the endpoint queues to drain", func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return len(h.epLocks) == 0
	})
}

// endpointExists replays the fake JVB's creates and expires for id.
func endpointExists(f *fakeJVB, id string) bool {
	exists := false
	for _, k := range f.kinds(id) {
		switch k {
		case "create":
			exists = true
		case "expire":
			exists = false
		}
	}
	return exists
}

// T-G11 (c) [n2]: the member is removed while its sync PATCH is held, and
// the removal empties and deletes the room. The fake JVB gets the PATCH,
// then the expire, and nothing after; nothing is committed; no panic.
func TestRemovalDuringASyncPatchEndsWithTheExpire(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	h.limits.ShareSlots = 1
	alice := answered(t, h, "room", "alice", 11, 12)
	held, release := make(chan struct{}, 1), make(chan struct{})
	var once, holding sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	f.hold = func(c jvbCall) {
		if len(f.kindsOf(c, "alice")) > 0 {
			holding.Do(func() { held <- struct{}{}; <-release })
		}
	}
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-held:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("the sync PATCH never reached the fake JVB")
	}
	h.mu.Lock()
	sent := alice.bridgeSent
	h.mu.Unlock()
	n := len(f.kinds("alice"))
	h.unregister(alice)
	if h.rooms["room"] != nil {
		t.Fatal("setup: the removal did not delete the room")
	}
	// Detection window: an expire that skipped the endpoint queue would reach
	// the fake JVB now, beside the held PATCH. Correct code only waits.
	time.Sleep(200 * time.Millisecond)
	once.Do(func() { close(release) })
	quiet(t, h)
	if after := f.kinds("alice")[n-1:]; !slices.Equal(after, []string{"accept", "expire"}) {
		t.Fatalf("fake JVB calls from the held PATCH on: %v, want [accept expire]", after)
	}
	if f.overlapped("alice") != 0 {
		t.Fatal("the expire reached the fake JVB while the PATCH was in flight")
	}
	if alice.bridgeSent != sent {
		t.Fatal("a PATCH that returned after the removal was committed")
	}
}

// rejoin registers id again in room, readies it, and returns it.
func rejoin(t *testing.T, h *Hub, room, id string) *Member {
	t.Helper()
	m, refusal := h.register(room, id, "")
	if m == nil {
		t.Fatalf("%s rejoin refused: %q", id, refusal)
	}
	h.mu.Lock()
	h.rooms[room].KeyPackages[id] = "a2V5"
	h.mu.Unlock()
	if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("%s ready: %v", id, err)
	}
	return m
}

// T-G11 (d): the member rejoins under the same ID while its old expire is
// held at the fake JVB: the new CreateEndpoint reaches the fake JVB after the
// expire, and the rejoined member's endpoint exists at the end.
func TestRejoinCreatesAfterTheHeldExpire(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	alice := answered(t, h, "room", "alice", 11, 12)
	answered(t, h, "room", "bob", 21, 22) // keeps the room, and its meeting, alive
	held, release := make(chan struct{}, 1), make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	f.hold = func(c jvbCall) {
		for _, ep := range c.Body.Endpoints {
			if ep.ID == "alice" && ep.Expire {
				held <- struct{}{}
				<-release
			}
		}
	}
	h.unregister(alice)
	select {
	case <-held:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("the old expire never reached the fake JVB")
	}
	back := rejoin(t, h, "room", "alice")
	done := make(chan error, 1)
	go func() { done <- h.handle(back, &Message{Type: TypeMediaJoin}) }()
	once.Do(func() { close(release) })
	if err := <-done; err != nil {
		t.Fatalf("rejoin media-join: %v", err)
	}
	quiet(t, h)
	k := f.kinds("alice")
	if len(k) < 2 || !slices.Equal(k[len(k)-2:], []string{"expire", "create"}) || !endpointExists(f, "alice") {
		t.Fatalf("fake JVB calls for alice: %v, want the old expire, then the new create", k)
	}
	if n := f.overlapped("alice"); n != 0 {
		t.Fatalf("alice's endpoint had two JVB calls in flight at once (%d times)", n)
	}
}

// T-G11 (e) [N3, n3]: a test hook holds the old expire goroutine before it
// takes the endpoint lock, so the rejoin's media-join gets to the lock
// first; the fake JVB still gets the old expire before the new create. The
// expire is held for three (shortened) pongWaits: the rejoining member's
// socket stays open and its media-join completes after the expire.
func TestRejoinWaitsForTheQueuedExpireOnALiveSocket(t *testing.T) {
	f := newFakeJVB(t)
	h, base := livenessHubWithFocus(t, f.srv.URL)
	release := make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	join := func(id string) *liveClient {
		lc := dialLive(t, base, "clientId="+id)
		lc.readLoop()
		lc.uploadKeyPackage(t, base)
		lc.conn.WriteJSON(Message{Type: TypeReady})
		waitFor(t, id+" ready", func() bool {
			h.mu.Lock()
			defer h.mu.Unlock()
			m := h.rooms["live"].Members[id]
			return m != nil && m.ready
		})
		return lc
	}
	join("bob") // keeps the room, and its meeting, alive
	alice := join("alice")
	alice.conn.WriteJSON(Message{Type: TypeMediaJoin})
	if msg := alice.nextMessage(t, "alice's offer"); msg.Type != TypeOffer {
		t.Fatalf("alice got %q, want offer", msg.Type)
	}
	heldAt := make(chan struct{}, 1)
	h.mu.Lock()
	h.expireHeld = func(id string) {
		if id == "alice" {
			heldAt <- struct{}{}
			<-release
		}
	}
	h.mu.Unlock()
	alice.conn.Close()
	select {
	case <-heldAt:
	case <-time.After(5 * time.Second): // a failure detector, never a settle
		t.Fatal("the old expire goroutine never reached the hook")
	}
	back := join("alice")
	back.conn.WriteJSON(Message{Type: TypeMediaJoin})
	time.Sleep(3 * livenessPongWait) // the hold the test is about: longer than pongWait
	if n := slices.Index(f.kinds("alice"), "expire"); n >= 0 {
		t.Fatalf("setup: the held expire reached the fake JVB early: %v", f.kinds("alice"))
	}
	once.Do(func() { close(release) })
	if msg := back.nextMessage(t, "the rejoined alice's offer"); msg.Type != TypeOffer {
		t.Fatalf("rejoined alice got %q, want offer", msg.Type)
	}
	select {
	case err := <-back.errs:
		t.Fatalf("the rejoining socket closed during the wait: %v", err)
	default:
	}
	k := f.kinds("alice")
	if len(k) < 2 || !slices.Equal(k[len(k)-2:], []string{"expire", "create"}) || !endpointExists(f, "alice") {
		t.Fatalf("fake JVB calls for alice: %v, want the old expire, then the new create", k)
	}
	if n := f.overlapped("alice"); n != 0 {
		t.Fatalf("alice's endpoint had two JVB calls in flight at once (%d times)", n)
	}
}
