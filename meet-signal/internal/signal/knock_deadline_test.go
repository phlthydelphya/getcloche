package signal

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// lockedScheduler is fakeScheduler made safe for callbacks armed from the
// server goroutines of a real WebSocket test.
type lockedScheduler struct {
	mu        sync.Mutex
	delays    []time.Duration
	callbacks []func()
}

func (s *lockedScheduler) install(h *Hub) {
	h.afterFunc = func(d time.Duration, f func()) *time.Timer {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.delays = append(s.delays, d)
		s.callbacks = append(s.callbacks, f)
		return nil
	}
}

// fire runs every callback armed so far and reports their delays.
func (s *lockedScheduler) fire() []time.Duration {
	s.mu.Lock()
	callbacks, delays := s.callbacks, s.delays
	s.callbacks, s.delays = nil, nil
	s.mu.Unlock()
	for _, f := range callbacks {
		f()
	}
	return delays
}

func deadlineHub(t *testing.T) (*Hub, *lockedScheduler) {
	t.Helper()
	h := hostHub(t)
	h.RequireHostToken = true
	s := &lockedScheduler{}
	s.install(h)
	return h, s
}

func memberCount(h *Hub) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if room := h.rooms["room"]; room != nil {
		return len(room.Members)
	}
	return 0
}

// readType reads WebSocket messages until one of type want arrives.
func readType(t *testing.T, c *websocket.Conn, want string) Message {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("waiting for %q: %v", want, err)
		}
		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == want {
			return msg
		}
	}
}

// An idle socket that never knocks is closed at the knock deadline, its
// connection slot is recovered, and a real guest can then get in and knock.
func TestAnIdleSocketIsClosedAtTheKnockDeadlineAndItsSlotRecovered(t *testing.T) {
	h, sched := deadlineHub(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = r.Header.Get("X-Test-Peer") // stands in for the TCP peer
		h.ServeWS(w, r)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?room=room&clientId="
	// 198.18.0.0/15 test addresses: one peer per idle socket, so the per-key
	// connection cap (T3) does not refuse what this test means to exercise.
	dial := func(query, peer string) (*websocket.Conn, error) {
		c, _, err := dialCore(base+query, http.Header{"X-Test-Peer": {peer}})
		return c, err
	}

	host, err := dial("alice&creatorToken=tok", "203.0.113.1:40000")
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	readType(t, host, TypeJoined)

	var idle []*websocket.Conn
	for i := 1; i < h.limits.Admit+maxWaitingPerRoom; i++ {
		c, err := dial("idle"+strconv.Itoa(i), "198.18.0."+strconv.Itoa(i)+":40000")
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		readType(t, c, TypeJoined)
		idle = append(idle, c)
	}

	// The room is full of idle sockets: a real guest is refused at the door.
	refused, err := dial("guest", "198.18.1.1:40000")
	if err != nil {
		t.Fatal(err)
	}
	refused.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := refused.ReadMessage(); !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Fatalf("guest in a full room: %v, want a policy close", err)
	}
	refused.Close()

	delays := sched.fire()
	armed := 0
	for _, d := range delays {
		if d == knockDeadline {
			armed++
		}
	}
	if armed != len(idle) {
		t.Fatalf("knock deadline armed for %d sockets, want %d (delays %v)", armed, len(idle), delays)
	}

	for i, c := range idle {
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				if ne, ok := err.(interface{ Timeout() bool }); ok && ne.Timeout() {
					t.Fatalf("idle socket %d still open after the knock deadline", i+1)
				}
				break
			}
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for memberCount(h) != 1 {
		if time.Now().After(deadline) {
			t.Fatalf("room holds %d connections after the deadline, want only the host", memberCount(h))
		}
		time.Sleep(10 * time.Millisecond)
	}

	guest, err := dial("guest", "198.18.1.1:40001")
	if err != nil {
		t.Fatal(err)
	}
	defer guest.Close()
	readType(t, guest, TypeJoined)
	if err := guest.WriteJSON(knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	if relay := readType(t, host, TypeKnock); relay.ClientID != "guest" || relay.Knock.ID != kid("k1") {
		t.Fatalf("host relay = %+v, want the guest's knock k1", relay)
	}
}

// The deadline closes only a connection that stayed knockless: the host, a
// guest still waiting on its knock, and a guest already admitted by the
// host's Welcome are left connected.
func TestTheKnockDeadlineSparesTheHostAndGuestsThatKnocked(t *testing.T) {
	h, sched := deadlineHub(t)
	alice, _ := h.register("room", "alice", "tok")
	alice.ready = true
	bob, _ := h.register("room", "bob", "")
	carol, _ := h.register("room", "carol", "")
	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(carol, knockMsg("k2", "hash2")); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "carol", Data: "a2V5"}); err != nil {
		t.Fatal(err)
	}
	if h.rooms["room"].Waiting["carol"] != nil || !carol.admitted {
		t.Fatal("carol was not admitted by the Welcome")
	}

	sched.fire()

	for _, m := range []*Member{alice, bob, carol} {
		select {
		case <-m.done:
			t.Fatalf("%s was closed by the knock deadline", m.ID)
		default:
		}
	}
}
