package signal

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The knock -> admit path the T3 and T9 gates join through (framework §4).
// Since the S1b Slice D flip a guest's seat is the knock -> admit grant: the
// guest knocks, the host's Welcome is the admission (S1b 3.3), and the guest
// then announces ready. The harness host plays the real client: on a relayed
// knock it sends the add commit, which reaches every member, then the Welcome.
//
// The harness stands in for distinct peers by setting RemoteAddr from
// X-Test-Peer (ClientKeyer with TRUSTED_PROXIES empty keys by the peer host).

// answerWait bounds each step: within it the server admits or refuses.
const answerWait = 3 * time.Second

type admitHarness struct {
	t         *testing.T
	h         *Hub
	srv       *httptest.Server
	hosts     map[string]*admitConn // room -> its seated host
	hostToken string                // when set, hosts are seated by this creator token
}

// admitConn is one connection. in carries what it is sent, and closes when the
// connection ends.
type admitConn struct {
	c  *websocket.Conn
	in chan Message
}

func newAdmitHarness(t *testing.T, h *Hub) *admitHarness {
	a := &admitHarness{t: t, h: h, hosts: map[string]*admitConn{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = r.Header.Get("X-Test-Peer") // stands in for the TCP peer
		h.ServeWS(w, r)
	})
	a.srv = httptest.NewServer(mux)
	t.Cleanup(a.srv.Close)
	return a
}

// next returns the connection's next message, or false once it has ended.
func (a *admitHarness) next(c *admitConn) (Message, bool) {
	a.t.Helper()
	select {
	case m, ok := <-c.in:
		return m, ok
	case <-time.After(answerWait):
		a.t.Fatalf("the server neither admitted nor refused within %v", answerWait)
		return Message{}, false
	}
}

// dial opens a connection and stores its key package, as the client uploads
// one before it knocks. nil means refused at the door: no "joined" snapshot.
func (a *admitHarness) dial(room, peer, id string) *admitConn {
	a.t.Helper()
	return a.dialWith(room, peer, id, "")
}

// dialWith is dial presenting creatorToken, as the room's creator does.
func (a *admitHarness) dialWith(room, peer, id, creatorToken string) *admitConn {
	a.t.Helper()
	u := "ws" + strings.TrimPrefix(a.srv.URL, "http") + "/ws?room=" + room + "&clientId=" + id
	if creatorToken != "" {
		u += "&creatorToken=" + creatorToken
	}
	ws, _, err := dialCore(u, http.Header{"X-Test-Peer": {peer}})
	if err != nil {
		return nil
	}
	a.t.Cleanup(func() { ws.Close() })
	c := &admitConn{c: ws, in: make(chan Message, 1024)}
	go func() {
		defer close(c.in)
		for {
			var m Message
			if ws.ReadJSON(&m) != nil {
				return
			}
			c.in <- m
		}
	}()
	if m, ok := a.next(c); !ok || m.Type != TypeJoined {
		ws.Close()
		return nil
	}
	a.h.mu.Lock()
	if r := a.h.rooms[room]; r != nil {
		r.KeyPackages[id] = "a2V5"
	}
	a.h.mu.Unlock()
	return c
}

// seated reports whether id holds a seat in room: admitted, not waiting.
func (a *admitHarness) seated(room, id string) bool {
	a.h.mu.Lock()
	defer a.h.mu.Unlock()
	r := a.h.rooms[room]
	return r != nil && r.Members[id] != nil && r.Members[id].admitted
}

// await polls the hub until cond holds for room (nil once the room is gone).
func (a *admitHarness) await(room, what string, cond func(r *Room) bool) {
	a.t.Helper()
	for deadline := time.Now().Add(answerWait); ; time.Sleep(5 * time.Millisecond) {
		a.h.mu.Lock()
		done := cond(a.h.rooms[room])
		a.h.mu.Unlock()
		if done {
			return
		}
		if time.Now().After(deadline) {
			a.t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// seatHost seats the room's host: by the creator token when the harness has
// one, otherwise by the first-joiner fallback, as in the S1b tests. It
// announces ready as a direct join: the host's own seat is not a knock ->
// admit grant.
func (a *admitHarness) seatHost(room, peer string) {
	a.t.Helper()
	c := a.dialWith(room, peer, "host", a.hostToken)
	if c == nil {
		a.t.Fatalf("host of %s refused", room)
	}
	c.c.WriteJSON(Message{Type: TypeReady})
	a.await(room, "the host ready", func(r *Room) bool { return r != nil && r.Members["host"] != nil && r.Members["host"].ready })
	a.hosts[room] = c
}

// addCommit is the add commit the harness host sends for id; its bytes name
// the guest, so a member can tell which join a commit paid for.
func addCommit(id string) string { return base64.StdEncoding.EncodeToString([]byte("add:" + id)) }

// admission is the knock -> admit exchange for guest id, the one shape every
// gate admits through, over the socket or in process: the guest's knock, then
// the host's add commit and the Welcome that admits it (S1b 3.3). The guest
// then announces ready. The knock carries the fixture invite: testHub's rooms
// take knocks by invite (Invariant 5).
func admission(id string) (knock, commit, welcome *Message) {
	knockID := kid("k-" + id)
	knock = &Message{Type: TypeKnock, Knock: &Knock{ID: knockID, KPHash: kph("kp-" + id), Proof: wire("proof-"+id, 32), NameCt: "bmFtZQ==", Invite: testFixtureInviteRaw}}
	commit = &Message{Type: TypeMLSCommit, Data: addCommit(id)}
	welcome = &Message{Type: TypeMLSWelcome, To: id, Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: knockID, AdmitAuth: "YXV0aA=="}}
	return knock, commit, welcome
}

// exchange returns the next message sent to the host or to guest c before
// deadline, whether it went to the host, and whether the guest's connection
// ended, which is a refusal. The host's connection ending fails the test: a
// closed channel is always ready, so a wait on it would spin, never time out.
func (a *admitHarness) exchange(host, c *admitConn, deadline time.Time, step string) (Message, bool, bool) {
	a.t.Helper()
	select {
	case m, open := <-host.in:
		if !open {
			a.t.Fatalf("%s: the host's connection ended", step)
		}
		return m, true, false
	case m, open := <-c.in:
		return m, false, !open
	case <-time.After(time.Until(deadline)):
		a.t.Fatalf("%s: the server neither went on nor refused within %v", step, answerWait)
	}
	return Message{}, false, true
}

// admit takes a guest through knock -> admit and reports whether the room
// seated it. A refusal anywhere on the way counts: the gates assert what a
// refused guest did not get, not where it was refused. c is nil when the
// guest was refused at the door.
func (a *admitHarness) admit(room, peer, id string) (c *admitConn, ok bool) {
	a.t.Helper()
	host := a.hosts[room]
	if c = a.dial(room, peer, id); c == nil {
		return nil, a.seated(room, id)
	}
	refused := func(m Message, ended bool) bool { return ended || m.Type == TypeOutcome || m.Type == TypeError }
	knock, commit, welcome := admission(id)
	c.c.WriteJSON(knock)
	// The host is shown the knock, or the guest is refused.
	for deadline := time.Now().Add(answerWait); ; {
		m, toHost, ended := a.exchange(host, c, deadline, "knock "+id)
		if toHost && m.Type == TypeKnock && m.ClientID == id {
			break
		}
		if !toHost && refused(m, ended) {
			return c, a.seated(room, id)
		}
	}
	host.c.WriteJSON(commit)
	host.c.WriteJSON(welcome)
	// The guest is sent the Welcome, or the host is refused.
	for deadline := time.Now().Add(answerWait); ; {
		m, toHost, ended := a.exchange(host, c, deadline, "welcome "+id)
		if !toHost && m.Type == TypeMLSWelcome {
			break
		}
		if (toHost && m.Type == TypeError) || (!toHost && refused(m, ended)) {
			return c, a.seated(room, id)
		}
	}
	c.c.WriteJSON(Message{Type: TypeReady})
	// The host is told the guest joined, or the guest is refused.
	for deadline := time.Now().Add(answerWait); ; {
		m, toHost, ended := a.exchange(host, c, deadline, "ready "+id)
		if (toHost && m.Type == TypeMemberJoined && m.ClientID == id) || (!toHost && refused(m, ended)) {
			return c, a.seated(room, id)
		}
	}
}

// flush returns what c is sent before the server answers a probe c sends now.
// The server handles a connection's messages in order and queues a member's
// messages in order, so by then everything already queued for c has arrived.
func (a *admitHarness) flush(c *admitConn) []Message {
	a.t.Helper()
	c.c.WriteJSON(Message{Type: "flush"})
	var seen []Message
	for {
		m, ok := a.next(c)
		if !ok || (m.Type == TypeError && strings.Contains(m.Error, "flush")) {
			return seen
		}
		seen = append(seen, m)
	}
}

// leave closes a guest's connection and waits until the room has let it go.
func (a *admitHarness) leave(room, id string, c *admitConn) {
	a.t.Helper()
	if c != nil {
		c.c.Close()
	}
	a.await(room, id+" gone", func(r *Room) bool { return r == nil || r.Members[id] == nil })
}
