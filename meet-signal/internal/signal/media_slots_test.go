package signal

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"latch.local/meet-signal/internal/focus"
)

// readyMembers registers and readies count direct joiners named g1..gN in
// room, each with a key package, and returns them in order.
func readyMembers(t *testing.T, h *Hub, room string, count int) []*Member {
	t.Helper()
	members := make([]*Member, 0, count)
	for i := 1; i <= count; i++ {
		m, refusal := h.register(room, fmt.Sprintf("g%d", i), "")
		if m == nil {
			t.Fatalf("g%d refused at the door: %q", i, refusal)
		}
		h.rooms[room].KeyPackages[m.ID] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s ready failed: %v", m.ID, err)
		}
		members = append(members, m)
	}
	return members
}

// mediaJoinError runs one media-join and returns the coded error message, or
// nil when the join was accepted (the test focus is unreachable, so an
// accepted join fails later with an uncoded transport error).
func mediaJoinError(t *testing.T, h *Hub, m *Member) *Message {
	t.Helper()
	drain(m)
	err := h.handle(m, &Message{Type: TypeMediaJoin})
	if err == nil {
		return nil
	}
	return errorMessage(err)
}

// P-S D1 item 9, replacing the old constant pin: with more ready members than
// media slots, the allocator bounds slot holders; a member without a slot
// reaches no media; a freed slot goes to the next retry.
func TestSlotlessMemberNeverReachesMedia(t *testing.T) {
	h := testHub()
	h.limits.Admit = 10
	h.limits.MediaSlots = 8 // fewer slots than members, so the allocator runs out
	alice, _ := h.register("room", "alice", "")
	h.rooms["room"].KeyPackages["alice"] = "a2V5"
	if err := h.handle(alice, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("alice ready failed: %v", err)
	}
	readyMembers(t, h, "room", 9) // 10 ready, 8 slots

	room := h.rooms["room"]
	slots := map[int]string{}
	slotless := []string{}
	for id, m := range room.Members {
		if m.slot < -1 || m.slot >= h.limits.MediaSlots {
			t.Fatalf("member %s holds slot %d, outside [-1, %d)", id, m.slot, h.limits.MediaSlots)
		}
		if m.slot == -1 {
			slotless = append(slotless, id)
			continue
		}
		if other, taken := slots[m.slot]; taken {
			t.Fatalf("members %s and %s share slot %d", other, id, m.slot)
		}
		slots[m.slot] = id
	}
	if len(slotless) != 2 || len(slots) != 8 {
		t.Fatalf("slotless = %v, slotted = %d; want 2 slotless and 8 slots", slotless, len(slots))
	}

	// A slotless member gets the coded refusal, creates no endpoint and has no
	// place in any offer.
	victim := room.Members[slotless[0]]
	msg := mediaJoinError(t, h, victim)
	if msg == nil || msg.Code != "no-media-slot" {
		t.Fatalf("slotless media-join error = %+v, want coded no-media-slot", msg)
	}
	if victim.endpointID != "" || victim.transport != nil {
		t.Fatal("a refused media-join created an endpoint")
	}
	room = h.rooms["room"]
	alice.transport = &focus.IceUdpTransport{UFrag: "u", Pwd: "p"}
	peer := room.Members["g1"]
	peer.transport = &focus.IceUdpTransport{UFrag: "u2", Pwd: "p2"}
	peer.answer = &focus.AnswerInfo{AudioSSRC: 1111, VideoSSRCs: []uint32{2222}}
	room.MediaRevision++
	drain(alice)
	h.mu.Lock()
	h.refreshOffersLocked(room)
	h.mu.Unlock()
	var offer string
	for len(alice.send) > 0 {
		var m Message
		if err := json.Unmarshal(<-alice.send, &m); err != nil {
			t.Fatal(err)
		}
		if m.Type == TypeOffer {
			offer = m.SDP
		}
	}
	if offer == "" {
		t.Fatal("alice was not offered after a peer answered")
	}
	if !strings.Contains(offer, "a=ssrc:1111 cname:g1") {
		t.Error("the offer does not carry g1's answered source")
	}
	if strings.Contains(offer, victim.ID) {
		t.Fatal("an offer carries a member that has no endpoint")
	}

	// A member holding a slot leaves; the slotless retry takes the freed slot.
	// (The test focus is unreachable, so a taken slot surfaces as an uncoded
	// transport error; the coded refusal is the failure.)
	leaverSlot := peer.slot
	h.unregister(peer)
	if err := h.handle(victim, &Message{Type: TypeMediaJoin}); err != nil {
		if msg := errorMessage(err); msg.Code == "no-media-slot" {
			t.Fatalf("retry after a slot freed: %+v, want the slot taken", msg)
		}
	}
	if victim.slot != leaverSlot {
		t.Fatalf("victim slot = %d, want the freed slot %d", victim.slot, leaverSlot)
	}
}

// Eight concurrent media-joins (and more waiting ready members) never share a
// slot; only the coded refusal or a distinct slot is possible.
func TestConcurrentMediaJoinsNeverShareASlot(t *testing.T) {
	for i := 0; i < 20; i++ {
		h := testHub()
		h.limits.Admit = 12
		h.limits.MediaSlots = 8 // fewer slots than members, so the allocator runs out
		members := readyMembers(t, h, "room", 12)

		var wg sync.WaitGroup
		for _, m := range members {
			wg.Add(1)
			go func(m *Member) {
				defer wg.Done()
				h.handle(m, &Message{Type: TypeMediaJoin})
			}(m)
		}
		wg.Wait()

		seen := map[int]string{}
		refusals := 0
		for _, m := range members {
			if m.slot == -1 {
				refusals++
				continue
			}
			if m.slot >= h.limits.MediaSlots {
				t.Fatalf("member %s holds slot %d, outside [0, %d)", m.ID, m.slot, h.limits.MediaSlots)
			}
			if other, taken := seen[m.slot]; taken {
				t.Fatalf("members %s and %s share slot %d", other, m.ID, m.slot)
			}
			seen[m.slot] = m.ID
		}
		if len(seen) != h.limits.MediaSlots || refusals != len(members)-h.limits.MediaSlots {
			t.Fatalf("slots = %d, refusals = %d; want %d slots and %d refusals", len(seen), refusals, h.limits.MediaSlots, len(members)-h.limits.MediaSlots)
		}
	}
}

// 50 members admitted over real WebSocket signaling share the 8 media slots:
// exactly 8 offers, and every media-join past that gets the coded refusal.
func TestFiftyAdmittedMembersShareEightSlotsOverSignaling(t *testing.T) {
	h := testHub()
	h.limits.Admit = 50
	h.limits.MediaSlots = 8 // fewer slots than members, so the allocator runs out
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = r.Header.Get("X-Test-Peer") // stands in for the TCP peer
		h.ServeWS(w, r)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?room=room&clientId="

	// 198.18.0.0/15 test addresses: one peer per member, so the per-key
	// connection cap (T3) does not refuse what this test means to exercise.
	conns := make([]*websocket.Conn, 0, 50)
	for i := 1; i <= 50; i++ {
		c, _, err := dialCore(base+fmt.Sprintf("m%02d", i),
			http.Header{"X-Test-Peer": {fmt.Sprintf("198.18.%d.%d:40000", i/250, i%250)}})
		if err != nil {
			t.Fatalf("dial m%02d: %v", i, err)
		}
		defer c.Close()
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		var joined Message
		if err := c.ReadJSON(&joined); err != nil || joined.Type != TypeJoined {
			t.Fatalf("m%02d joined = %+v, %v", i, joined, err)
		}
		c.SetReadDeadline(time.Time{})
		conns = append(conns, c)
	}
	h.mu.Lock()
	for i := 1; i <= 50; i++ {
		h.rooms["room"].KeyPackages[fmt.Sprintf("m%02d", i)] = "a2V5"
	}
	h.mu.Unlock()
	for _, c := range conns {
		if err := c.WriteJSON(Message{Type: TypeReady}); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range conns {
		if err := c.WriteJSON(Message{Type: TypeMediaJoin}); err != nil {
			t.Fatal(err)
		}
	}

	offers, refused := 0, 0
	pending := 0
	results := make(chan string, 200)
	for _, c := range conns {
		pending++
		go func(c *websocket.Conn) {
			for {
				var m Message
				if err := c.ReadJSON(&m); err != nil {
					return
				}
				if m.Type == TypeOffer {
					results <- "offer"
					return
				}
				if m.Type == TypeError {
					if m.Code == "no-media-slot" {
						results <- "refused"
					} else {
						// The test focus is unreachable: an uncoded error
						// means the join passed the slot check and the slot
						// was taken.
						results <- "offer"
					}
					return
				}
			}
		}(c)
	}
	timeout := time.After(15 * time.Second)
	for pending > 0 {
		select {
		case outcome := <-results:
			pending--
			if outcome == "offer" {
				offers++
			} else {
				refused++
			}
		case <-timeout:
			t.Fatalf("timed out with %d slots taken and %d coded refusals", offers, refused)
		}
	}
	if offers != 8 || refused != 42 {
		t.Fatalf("slots taken = %d, no-media-slot = %d; want 8 and 42", offers, refused)
	}
}

// G-D1-1: while the claimed host's seat holds no slot (the grace window after
// a drop, and the reclaim gap before the returning host's ready), one free
// slot is held back for the host; a guest's retry gets the coded refusal. The
// host's ready takes the held slot; once the seat ends (lapse), the next
// retry takes a slot.
func TestTheReturningHostsSlotIsHeld(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 25, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	scheduled := fakeScheduler(h)
	h.limits.Admit = 10
	h.limits.MediaSlots = 8 // fewer slots than members, so the allocator runs out

	host, _ := h.register("room", "host", "tok")
	h.rooms["room"].KeyPackages["host"] = "a2V5"
	if err := h.handle(host, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready failed: %v", err)
	}
	readyMembers(t, h, "room", 7) // 8 slots held: host + 7
	waiter, _ := h.register("room", "waiter", "")
	h.rooms["room"].KeyPackages["waiter"] = "a2V5"
	if err := h.handle(waiter, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("waiter ready failed: %v", err)
	}
	if waiter.slot != -1 {
		t.Fatalf("waiter slot = %d, want -1: all 8 slots are held", waiter.slot)
	}
	session := host.token

	h.unregister(host) // a drop: the grace starts
	if msg := mediaJoinError(t, h, waiter); msg == nil || msg.Code != "no-media-slot" {
		t.Fatalf("grace-window retry error = %+v, want coded no-media-slot (the host's slot is held)", msg)
	}

	back, refusal := h.registerWithSession("room", "host", "", session)
	if back == nil {
		t.Fatalf("host reclaim refused: %q", refusal)
	}
	if msg := mediaJoinError(t, h, waiter); msg == nil || msg.Code != "no-media-slot" {
		t.Fatalf("reclaim-gap retry error = %+v, want coded no-media-slot (the hold survives the reclaim)", msg)
	}
	h.rooms["room"].KeyPackages["host"] = "a2V5"
	if err := h.handle(back, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("returning host ready failed: %v", err)
	}
	if back.slot < 0 {
		t.Fatal("the returning host was not given a slot at ready")
	}

	// The host drops again and the grace lapses: the seat ends, the hold ends,
	// and the next retry takes a slot.
	h.unregister(back)
	now = now.Add(hostGrace)
	(*scheduled)[len(*scheduled)-1]() // the grace timer
	if got := h.rooms["room"].hostClaimed; got {
		t.Fatal("the seat is still claimed after the lapse")
	}
	if err := h.handle(waiter, &Message{Type: TypeMediaJoin}); err != nil {
		if msg := errorMessage(err); msg.Code == "no-media-slot" {
			t.Fatalf("retry after the lapse: %+v, want the slot taken", msg)
		}
	}
	if waiter.slot < 0 {
		t.Fatal("the waiter took no slot after the hold ended")
	}
}

// liveCount replays the fake JVB's calls: a create adds the endpoint and an
// expire removes it. It returns how many endpoints the bridge holds.
func (f *fakeJVB) liveCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	live := map[string]bool{}
	for _, c := range f.calls {
		for _, ep := range c.Body.Endpoints {
			switch {
			case ep.Create:
				live[ep.ID] = true
			case ep.Expire:
				delete(live, ep.ID)
			}
		}
	}
	return len(live)
}

// firstCall returns the index of the first call the fake JVB received that
// creates or expires endpoint id, or -1 when there is none.
func (f *fakeJVB) firstCall(id, kind string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, c := range f.calls {
		for _, ep := range c.Body.Endpoints {
			if ep.ID == id && (kind == "create" && ep.Create || kind == "expire" && ep.Expire) {
				return i
			}
		}
	}
	return -1
}

// M1: a departed member's endpoint keeps its slot on the bridge until its
// expire finishes. A slotless joiner that takes the freed slot must not
// create its endpoint while that expire is queued, or the bridge holds
// MediaSlots+1 endpoints.
func TestFreedSlotWaitsForTheDepartedEndpointsExpire(t *testing.T) {
	f := newFakeJVB(t)
	h := shareHub(t, f)
	h.limits.Admit = 12
	h.limits.MediaSlots = 8 // fewer slots than members, so the allocator runs out
	release := make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	h.expireHeld = func(id string) {
		if id == "g1" {
			<-release
		}
	}
	var members []*Member
	for i := 1; i <= h.limits.MediaSlots; i++ {
		members = append(members, mediaMember(t, h, "room", fmt.Sprintf("g%d", i)))
	}
	waiter, _ := h.register("room", "g9", "")
	h.rooms["room"].KeyPackages["g9"] = "a2V5"
	if err := h.handle(waiter, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("g9 ready: %v", err)
	}
	if waiter.slot != -1 {
		t.Fatalf("g9 slot = %d before the departure, want -1", waiter.slot)
	}
	h.unregister(members[0])
	done := make(chan error, 1)
	go func() { done <- h.handle(waiter, &Message{Type: TypeMediaJoin}) }()
	// An unordered create reaches the fake JVB within milliseconds; this
	// window detects it and is not a settle.
	for deadline := time.Now().Add(300 * time.Millisecond); time.Now().Before(deadline); {
		if live := f.liveCount(); live > h.limits.MediaSlots {
			t.Fatalf("%d live endpoints at the bridge for %d media slots while g1's expire is queued; g9 calls %v",
				live, h.limits.MediaSlots, f.kinds("g9"))
		}
		time.Sleep(5 * time.Millisecond)
	}
	once.Do(func() { close(release) })
	if err := <-done; err != nil {
		t.Fatalf("g9 media-join after g1's expire: %v", err)
	}
	if expire, create := f.firstCall("g1", "expire"), f.firstCall("g9", "create"); expire < 0 || create < expire {
		t.Fatalf("g1 expire at call %d, g9 create at call %d: want the expire first", expire, create)
	}
}
