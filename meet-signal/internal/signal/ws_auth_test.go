package signal

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"latch.local/meet-signal/internal/focus"

	"github.com/gorilla/websocket"
)

// SEC-TOK-1 (kit revision 3, section 4.1): the server authenticates a new
// /ws connection from its first message, under an absolute deadline, before
// anything can change room state. Test names start with TestWSAuth so one
// -run selects them. Close texts are literals, never the Go constants, so a
// changed constant fails the test.

// recordingRegistry is a RoomRegistry that knows named rooms, checks one
// creator token per room without spending it (as site.Rooms.ClaimHost does)
// and counts every call, so a test can assert the hub was or was not reached.
type recordingRegistry struct {
	mu                                 sync.Mutex
	tokens                             map[string]string // room -> creator token
	exists, claimHost, joined, deleted int
}

func newRecordingRegistry() *recordingRegistry {
	return &recordingRegistry{tokens: map[string]string{}}
}

func (r *recordingRegistry) add(room, token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.tokens[room] = token
}

func (r *recordingRegistry) Exists(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.exists++
	_, ok := r.tokens[id]
	return ok
}

func (r *recordingRegistry) Joined(string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.joined++
}

func (r *recordingRegistry) Delete(string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.deleted++
}

func (r *recordingRegistry) ClaimHost(room, token string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.claimHost++
	return token != "" && r.tokens[room] == token
}

type registryCounts struct{ Exists, ClaimHost, Joined, Deleted int }

// lockedBuffer is a bytes.Buffer the hub's logger writes from its goroutines
// while a test reads it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *lockedBuffer) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Len()
}

func (r *recordingRegistry) counts() registryCounts {
	r.mu.Lock()
	defer r.mu.Unlock()
	return registryCounts{r.exists, r.claimHost, r.joined, r.deleted}
}

// roomSnap is the part of a room's state the auth phase must not touch.
type roomSnap struct {
	Members, Waiting         []string
	Host, Admin, HostSession string
	HostGoneZero             bool
	KeyCounts                map[string]int
}

// authFixture is the kit's test fixture: a hub with RequireHostToken (as
// handler.go sets it), a recording registry, a caller key per connection
// (so the per-key cap never interferes), a logger writing to a buffer, and a
// server mounting ServeWS at /ws.
type authFixture struct {
	t    *testing.T
	h    *Hub
	reg  *recordingRegistry
	log  *lockedBuffer
	srv  *httptest.Server
	base string
	keys atomic.Int64
	// served counts ServeWS returns, so a test can wait for a connection's
	// server side to be released.
	served atomic.Int64
}

func newAuthFixture(t *testing.T) *authFixture {
	t.Helper()
	f := &authFixture{t: t, reg: newRecordingRegistry(), log: &lockedBuffer{}}
	f.h = NewHub(focus.NewClient("http://127.0.0.1:1"), log.New(f.log, "", 0))
	f.h.RequireHostToken = true
	f.h.SetRegistry(f.reg)
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		f.h.ServeWS(w, r)
		f.served.Add(1)
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	f.base = "ws" + strings.TrimPrefix(f.srv.URL, "http") + "/ws"
	return f
}

// setAuthTimeout shortens the package deadline for one test and restores it.
func setAuthTimeout(t *testing.T, d time.Duration) {
	t.Helper()
	old := authTimeout
	authTimeout = d
	t.Cleanup(func() { authTimeout = old })
}

// snapshot returns every room's state and the registry counters, taken
// under h.mu. "Room state unchanged" means two snapshots are equal.
func (f *authFixture) snapshot() (map[string]roomSnap, registryCounts) {
	f.h.mu.Lock()
	defer f.h.mu.Unlock()
	rooms := map[string]roomSnap{}
	for id, room := range f.h.rooms {
		s := roomSnap{Host: room.Host, Admin: room.Admin, HostSession: room.HostSession, HostGoneZero: room.HostGoneAt.IsZero(), KeyCounts: map[string]int{}}
		for id := range room.Members {
			s.Members = append(s.Members, id)
		}
		for id := range room.Waiting {
			s.Waiting = append(s.Waiting, id)
		}
		sort.Strings(s.Members)
		sort.Strings(s.Waiting)
		rooms[id] = s
	}
	return rooms, f.reg.counts()
}

// rooms is the room half of snapshot.
func (f *authFixture) rooms() map[string]roomSnap {
	rooms, _ := f.snapshot()
	return rooms
}

// room returns one room's snapshot and fails the test if the room is absent.
func (f *authFixture) room(id string) roomSnap {
	f.t.Helper()
	s, ok := f.rooms()[id]
	if !ok {
		f.t.Fatalf("room %q does not exist in the hub", id)
	}
	return s
}

func (f *authFixture) dialRaw(header http.Header) *websocket.Conn {
	f.t.Helper()
	c, _, err := dialRaw(f.base, header)
	if err != nil {
		f.t.Fatalf("dial: %v", err)
	}
	f.t.Cleanup(func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	return c
}

// send dials and writes one text frame holding raw.
func (f *authFixture) send(raw string) *websocket.Conn {
	f.t.Helper()
	c := f.dialRaw(nil)
	if err := c.WriteMessage(websocket.TextMessage, []byte(raw)); err != nil {
		f.t.Fatalf("write: %v", err)
	}
	return c
}

// auth dials and sends an auth message built from the given fields; a token
// key is present only when non-empty.
func (f *authFixture) auth(room, clientID, creatorToken, sessionToken string) *websocket.Conn {
	f.t.Helper()
	msg := map[string]string{"type": "auth", "room": room, "clientId": clientID}
	if creatorToken != "" {
		msg["creatorToken"] = creatorToken
	}
	if sessionToken != "" {
		msg["sessionToken"] = sessionToken
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		f.t.Fatal(err)
	}
	return f.send(string(raw))
}

// readClose expects the next read to be a close and returns its code and text.
func readCloseFrame(t *testing.T, c *websocket.Conn) (int, string) {
	t.Helper()
	_, data, err := c.ReadMessage()
	closeErr, ok := err.(*websocket.CloseError)
	if !ok {
		t.Fatalf("got %v (data %q), want a close", err, data)
	}
	return closeErr.Code, closeErr.Text
}

// expectClose asserts a 1008 close with the literal text.
func expectClose(t *testing.T, c *websocket.Conn, text string) {
	t.Helper()
	code, got := readCloseFrame(t, c)
	if code != websocket.ClosePolicyViolation || got != text {
		t.Fatalf("close = %d %q, want 1008 %q", code, got, text)
	}
}

// readJoined asserts the next message is joined and returns it.
func readJoined(t *testing.T, c *websocket.Conn) Message {
	t.Helper()
	var msg Message
	if err := c.ReadJSON(&msg); err != nil {
		t.Fatalf("read: %v, want joined", err)
	}
	if msg.Type != TypeJoined {
		t.Fatalf("first message = %q, want joined", msg.Type)
	}
	return msg
}

// stageHost creates a room, joins it as host with the creator token and
// returns the connection and the session token.
func (f *authFixture) stageHost(room, hostID string) (*websocket.Conn, string) {
	f.t.Helper()
	token := "creator-" + room
	f.reg.add(room, token)
	c := f.auth(room, hostID, token, "")
	joined := readJoined(f.t, c)
	if joined.Token == "" {
		f.t.Fatal("joined carries no session token")
	}
	return c, joined.Token
}

// stageHostInGrace joins the host, drops it and waits for the grace to start
// (waiting_test.go, TestHostReclaimOverTheWebSocket).
func (f *authFixture) stageHostInGrace(room, hostID string) string {
	f.t.Helper()
	c, session := f.stageHost(room, hostID)
	c.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if s := f.room(room); !s.HostGoneZero {
			return session
		}
		if time.Now().After(deadline) {
			f.t.Fatal("the host grace never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (f *authFixture) waitServed(n int64) {
	f.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for f.served.Load() < n {
		if time.Now().After(deadline) {
			f.t.Fatalf("ServeWS returned %d times, want %d", f.served.Load(), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A1 (spec line 32): a non-auth first message that carries valid-looking
// room and clientId fields closes with bad-auth and changes nothing.
func TestWSAuthRefusesNonAuthFirstMessageWithIDs(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before, counts := f.snapshot()
	c := f.send(`{"type":"ready","room":"r1","clientId":"c1"}`)
	expectClose(t, c, "bad-auth")
	f.waitServed(1)
	after, countsAfter := f.snapshot()
	if !reflect.DeepEqual(before, after) || counts != countsAfter {
		t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
	}
}

// A2: bare non-auth types, a JSON array, non-JSON, an empty frame and a
// binary frame holding a valid auth each close with bad-auth.
func TestWSAuthRefusesNonAuthFirstMessages(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before, counts := f.snapshot()
	rows := []string{`{"type":"ready"}`, `{"type":"knock"}`, `{"type":"chat"}`, `[1,2,3]`, `not json`, ``}
	var served int64
	for _, raw := range rows {
		c := f.send(raw)
		expectClose(t, c, "bad-auth")
		served++
	}
	bin := f.dialRaw(nil)
	if err := bin.WriteMessage(websocket.BinaryMessage, []byte(`{"type":"auth","room":"r1","clientId":"c1","creatorToken":"creator-r1"}`)); err != nil {
		t.Fatal(err)
	}
	expectClose(t, bin, "bad-auth")
	served++
	f.waitServed(served)
	after, countsAfter := f.snapshot()
	if !reflect.DeepEqual(before, after) || counts != countsAfter {
		t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
	}
}

// A3 (F6): a legacy-form dial whose query carries a valid room, clientId and
// the room's real creator token, then a non-auth first message: closed, the
// token unspent and no join reported. This is the test that sees a
// registration made from the query.
func TestWSAuthIgnoresQueryCredentialsOnNonAuthFirstMessage(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before := f.rooms()
	c, _, err := dialRaw(f.base+"?room=r1&clientId=c1&creatorToken=creator-r1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"type":"ready"}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.ReadMessage(); err == nil {
		t.Fatal("the connection was not closed")
	}
	f.waitServed(1)
	after := f.rooms()
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("room state changed: %+v -> %+v", before, after)
	}
	if n := f.reg.counts(); n.ClaimHost != 0 || n.Joined != 0 {
		t.Fatalf("registry ClaimHost=%d Joined=%d, want 0 and 0", n.ClaimHost, n.Joined)
	}
}

// B1 (spec line 33): a wrong creator token closes with no-host, changes no
// room state and leaves the real token claimable.
func TestWSAuthWrongCreatorTokenIsNoHost(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before := f.rooms()
	c := f.auth("r1", "h1", "wrong-token", "")
	expectClose(t, c, "no-host")
	f.waitServed(1)
	if after := f.rooms(); !reflect.DeepEqual(before, after) {
		t.Fatalf("room state changed: %+v -> %+v", before, after)
	}
	real := f.auth("r1", "h1", "creator-r1", "")
	readJoined(t, real)
}

// B2: a creator token for a room the registry never created closes with
// no-host and no room appears in the hub.
func TestWSAuthUnknownRoomIsNoHost(t *testing.T) {
	f := newAuthFixture(t)
	c := f.auth("ghost1", "h1", "any-token", "")
	expectClose(t, c, "no-host")
	f.waitServed(1)
	if rooms := f.rooms(); len(rooms) != 0 {
		t.Fatalf("rooms = %+v, want none", rooms)
	}
}

// B3: with the host in grace, the host's clientId with a wrong session token
// closes with the duplicate text; the seat is unspent and the real session
// token still reclaims it.
func TestWSAuthWrongSessionTokenInGraceIsTaken(t *testing.T) {
	f := newAuthFixture(t)
	session := f.stageHostInGrace("r1", "h1")
	before := f.room("r1")
	c := f.auth("r1", "h1", "", "wrong-session")
	expectClose(t, c, "duplicate clientId or room full")
	f.waitServed(2)
	if after := f.room("r1"); after.Host != "h1" || after.HostSession != before.HostSession || after.HostGoneZero || !reflect.DeepEqual(before, after) {
		t.Fatalf("seat changed: %+v -> %+v", before, after)
	}
	back := f.auth("r1", "h1", "", session)
	readJoined(t, back)
}

// B4: the same with an empty session token and no creator token.
func TestWSAuthEmptySessionTokenInGraceIsTaken(t *testing.T) {
	f := newAuthFixture(t)
	session := f.stageHostInGrace("r1", "h1")
	before := f.room("r1")
	c := f.send(`{"type":"auth","room":"r1","clientId":"h1","sessionToken":""}`)
	expectClose(t, c, "duplicate clientId or room full")
	f.waitServed(2)
	if after := f.room("r1"); after.Host != "h1" || after.HostSession != before.HostSession || after.HostGoneZero || !reflect.DeepEqual(before, after) {
		t.Fatalf("seat changed: %+v -> %+v", before, after)
	}
	back := f.auth("r1", "h1", "", session)
	readJoined(t, back)
}

// B5: a session token presented by any other clientId is not examined: the
// join proceeds exactly as the same auth without a token (a control
// connection), the host seat is unchanged and the newcomer is not the host.
func TestWSAuthSessionTokenFromOtherClientIsIgnored(t *testing.T) {
	f := newAuthFixture(t)
	host, _ := f.stageHost("r1", "h1")
	defer host.Close()
	before := f.room("r1")
	withToken := f.auth("r1", "g1", "", "bogus-session")
	j1 := readJoined(t, withToken)
	control := f.auth("r1", "g2", "", "")
	j2 := readJoined(t, control)
	for _, j := range []Message{j1, j2} {
		if j.Token == "" || j.Members != nil || j.Admin != "" {
			t.Fatalf("knockless joined = %+v, want a token, no roster and no admin", j)
		}
	}
	after := f.room("r1")
	if after.Host != before.Host || after.HostSession != before.HostSession || after.Admin != before.Admin {
		t.Fatalf("host seat changed: %+v -> %+v", before, after)
	}
	f.h.mu.Lock()
	g1, g2 := f.h.rooms["r1"].Members["g1"], f.h.rooms["r1"].Members["g2"]
	var state [2][2]bool
	if g1 != nil && g2 != nil {
		state = [2][2]bool{{g1.admitted, g1.ready}, {g2.admitted, g2.ready}}
	}
	f.h.mu.Unlock()
	if g1 == nil || g2 == nil || state[0] != state[1] || state[0][0] {
		t.Fatalf("members g1=%v g2=%v state=%v, want both present, both knockless", g1 != nil, g2 != nil, state)
	}
}

// B6 (KQ5, second-pass R3): both tokens at once is bad-auth with the creator
// token unspent; an empty or null sessionToken beside the creator token is
// the creator token alone; a number in a token field is bad-auth with the
// hub untouched.
func TestWSAuthTokenPresence(t *testing.T) {
	t.Run("both tokens", func(t *testing.T) {
		f := newAuthFixture(t)
		f.reg.add("r1", "creator-r1")
		before, counts := f.snapshot()
		c := f.send(`{"type":"auth","room":"r1","clientId":"h1","creatorToken":"creator-r1","sessionToken":"some-session"}`)
		expectClose(t, c, "bad-auth")
		f.waitServed(1)
		after, countsAfter := f.snapshot()
		if !reflect.DeepEqual(before, after) || counts != countsAfter {
			t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
		}
		real := f.auth("r1", "h1", "creator-r1", "")
		readJoined(t, real)
	})
	for name, raw := range map[string]string{
		"empty sessionToken": `{"type":"auth","room":"r1","clientId":"h1","creatorToken":"creator-r1","sessionToken":""}`,
		"null sessionToken":  `{"type":"auth","room":"r1","clientId":"h1","creatorToken":"creator-r1","sessionToken":null}`,
	} {
		t.Run(name, func(t *testing.T) {
			f := newAuthFixture(t)
			f.reg.add("r1", "creator-r1")
			c := f.send(raw)
			readJoined(t, c)
			if s := f.room("r1"); s.Host != "h1" {
				t.Fatalf("host = %q, want h1", s.Host)
			}
		})
	}
	t.Run("number in creatorToken", func(t *testing.T) {
		f := newAuthFixture(t)
		f.reg.add("r1", "creator-r1")
		c := f.send(`{"type":"auth","room":"r1","clientId":"h1","creatorToken":5}`)
		expectClose(t, c, "bad-auth")
		f.waitServed(1)
		if n := f.reg.counts(); n != (registryCounts{}) {
			t.Fatalf("registry called: %+v", n)
		}
		if rooms := f.rooms(); len(rooms) != 0 {
			t.Fatalf("rooms = %+v, want none", rooms)
		}
	})
}

// B7: the clientId of a connected member closes with the duplicate text and
// the existing member is the same object afterwards.
func TestWSAuthDuplicateClientIDIsTaken(t *testing.T) {
	f := newAuthFixture(t)
	host, _ := f.stageHost("r1", "h1")
	defer host.Close()
	f.h.mu.Lock()
	first := f.h.rooms["r1"].Members["h1"]
	f.h.mu.Unlock()
	dup := f.auth("r1", "h1", "", "")
	expectClose(t, dup, "duplicate clientId or room full")
	f.waitServed(1)
	f.h.mu.Lock()
	same := f.h.rooms["r1"].Members["h1"] == first
	f.h.mu.Unlock()
	if !same {
		t.Fatal("the connected member was replaced")
	}
}

// C (spec line 34): a silent connection is closed with auth-timeout within
// the deadline plus 2 s, and room state is unchanged.
func TestWSAuthSilentConnectionTimesOut(t *testing.T) {
	setAuthTimeout(t, 300*time.Millisecond)
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before, counts := f.snapshot()
	start := time.Now()
	c := f.dialRaw(nil)
	c.SetReadDeadline(start.Add(authTimeout + 2*time.Second))
	expectClose(t, c, "auth-timeout")
	if elapsed := time.Since(start); elapsed > authTimeout+2*time.Second {
		t.Fatalf("closed after %v, want within %v", elapsed, authTimeout+2*time.Second)
	}
	f.waitServed(1)
	after, countsAfter := f.snapshot()
	if !reflect.DeepEqual(before, after) || counts != countsAfter {
		t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
	}
}

// deadlineUnderTraffic is C2a to C2c: the caller sends only the given
// traffic (never an auth message) for 10 * authTimeout and must still see
// the auth-timeout close no later than authTimeout + 2 s after the upgrade,
// with the server side released and nothing changed. The bound is the
// deadline plus 2 s, not the window, so a deadline extended by a single
// frame already fails.
func deadlineUnderTraffic(t *testing.T, traffic func(c *websocket.Conn, stop <-chan struct{})) {
	t.Helper()
	setAuthTimeout(t, 300*time.Millisecond)
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before, counts := f.snapshot()
	start := time.Now()
	c := f.dialRaw(nil)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		traffic(c, stop)
	}()
	c.SetReadDeadline(start.Add(10 * authTimeout))
	code, text := readCloseFrame(t, c)
	elapsed := time.Since(start)
	close(stop)
	<-done
	if code != websocket.ClosePolicyViolation || text != "auth-timeout" {
		t.Fatalf("close = %d %q, want 1008 auth-timeout", code, text)
	}
	if elapsed > authTimeout+2*time.Second {
		t.Fatalf("closed after %v, want within %v: the deadline was extended", elapsed, authTimeout+2*time.Second)
	}
	f.waitServed(1)
	after, countsAfter := f.snapshot()
	if !reflect.DeepEqual(before, after) || counts != countsAfter || countsAfter != (registryCounts{}) {
		t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
	}
}

// ticks runs send every authTimeout/3 until stop closes or send fails.
func ticks(stop <-chan struct{}, send func() error) {
	ticker := time.NewTicker(authTimeout / 3)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if err := send(); err != nil {
				return
			}
		}
	}
}

// C2a: unsolicited pongs do not extend the deadline.
func TestWSAuthDeadlineIsAbsoluteUnderPongs(t *testing.T) {
	deadlineUnderTraffic(t, func(c *websocket.Conn, stop <-chan struct{}) {
		ticks(stop, func() error {
			return c.WriteControl(websocket.PongMessage, []byte("p"), time.Now().Add(time.Second))
		})
	})
}

// C2b: pings (which the server's default handler answers with pongs) do not
// extend the deadline. The reader in deadlineUnderTraffic consumes the pongs.
func TestWSAuthDeadlineIsAbsoluteUnderPings(t *testing.T) {
	deadlineUnderTraffic(t, func(c *websocket.Conn, stop <-chan struct{}) {
		ticks(stop, func() error {
			return c.WriteControl(websocket.PingMessage, []byte("p"), time.Now().Add(time.Second))
		})
	})
}

// partialFrameHeader is a masked text-frame header declaring a 100-byte
// payload (6 bytes: FIN+text, mask bit and length, 4 mask bytes). It stays
// under authReadLimit so only the deadline, never the read limit, ends it.
func partialFrameHeader() []byte {
	return []byte{0x81, 0x80 | 100, 0x11, 0x22, 0x33, 0x44}
}

// C2c: a partial frame does not extend the deadline, whether written once
// (the header and 3 payload bytes) or dripped: the header at once, so the
// server has started the message, then one payload byte every
// authTimeout/3 past the deadline. A server that re-arms the deadline on
// received bytes (for example reading the message in chunks with a fresh
// deadline before each) stays open under the drip; a header dripped slower
// than the deadline would be closed by any implementation and tell nothing.
func TestWSAuthDeadlineIsAbsoluteUnderPartialFrame(t *testing.T) {
	t.Run("once", func(t *testing.T) {
		deadlineUnderTraffic(t, func(c *websocket.Conn, stop <-chan struct{}) {
			c.NetConn().Write(append(partialFrameHeader(), 'a', 'b', 'c'))
			<-stop
		})
	})
	t.Run("drip", func(t *testing.T) {
		deadlineUnderTraffic(t, func(c *websocket.Conn, stop <-chan struct{}) {
			if _, err := c.NetConn().Write(partialFrameHeader()); err != nil {
				return
			}
			ticks(stop, func() error {
				_, err := c.NetConn().Write([]byte{'x'})
				return err
			})
		})
	})
}

// E1 (requirement 1): credentials only in the query string, and no auth
// message, is closed at the deadline; the creator token is still claimable.
func TestWSAuthQueryAloneGrantsNothing(t *testing.T) {
	setAuthTimeout(t, 300*time.Millisecond)
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	c, _, err := dialRaw(f.base+"?room=r1&clientId=h1&creatorToken=creator-r1&sessionToken=some-session", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(authTimeout + 2*time.Second))
	expectClose(t, c, "auth-timeout")
	f.waitServed(1)
	if rooms := f.rooms(); len(rooms) != 0 {
		t.Fatalf("rooms = %+v, want none", rooms)
	}
	real := f.auth("r1", "h1", "creator-r1", "")
	readJoined(t, real)
}

// E2 (N1): the query carries the real creator token and the auth message
// carries none: no host, ClaimHost untouched, no-host. A server that fell
// back to the query would join as host.
func TestWSAuthNoFallbackToQueryCreatorToken(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	c, _, err := dialRaw(f.base+"?room=r1&clientId=h1&creatorToken=creator-r1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"type":"auth","room":"r1","clientId":"h1"}`)); err != nil {
		t.Fatal(err)
	}
	expectClose(t, c, "no-host")
	f.waitServed(1)
	if n := f.reg.counts(); n.ClaimHost != 0 {
		t.Fatalf("ClaimHost called %d times, want 0", n.ClaimHost)
	}
	// A refused host-less join creates no room (hub.go, registerWithSession),
	// so no room means no host.
	if rooms := f.rooms(); len(rooms) != 0 {
		t.Fatalf("rooms = %+v, want none (a host was made from the query?)", rooms)
	}
}

// E3 (N1): the query carries the real session token during the grace and the
// auth message names the host's clientId with no token: the duplicate text,
// and the seat is unspent.
func TestWSAuthNoFallbackToQuerySessionToken(t *testing.T) {
	f := newAuthFixture(t)
	session := f.stageHostInGrace("r1", "h1")
	before := f.room("r1")
	c, _, err := dialRaw(f.base+"?room=r1&clientId=h1&sessionToken="+session, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"type":"auth","room":"r1","clientId":"h1"}`)); err != nil {
		t.Fatal(err)
	}
	expectClose(t, c, "duplicate clientId or room full")
	f.waitServed(2)
	if after := f.room("r1"); !reflect.DeepEqual(before, after) || after.HostGoneZero {
		t.Fatalf("seat changed: %+v -> %+v", before, after)
	}
	back := f.auth("r1", "h1", "", session)
	readJoined(t, back)
}

// F (design flow step 6): a second auth message after a successful auth
// closes the connection with bad-auth; the member is gone afterwards; the
// host seat and the ClaimHost count are unchanged.
func TestWSAuthSecondAuthCloses(t *testing.T) {
	f := newAuthFixture(t)
	host, _ := f.stageHost("r1", "h1")
	claims := f.reg.counts().ClaimHost
	if err := host.WriteMessage(websocket.TextMessage, []byte(`{"type":"auth","room":"r1","clientId":"h1","creatorToken":"creator-r1"}`)); err != nil {
		t.Fatal(err)
	}
	expectClose(t, host, "bad-auth")
	f.waitServed(1)
	s := f.room("r1")
	if len(s.Members) != 0 {
		t.Fatalf("members = %v after the close, want none", s.Members)
	}
	if s.Host != "h1" || f.reg.counts().ClaimHost != claims {
		t.Fatalf("host = %q, ClaimHost = %d, want h1 and %d", s.Host, f.reg.counts().ClaimHost, claims)
	}
}

// longestLegalAuth builds the longest auth message the server can accept:
// 64-character IDs and the longest token it issues (the 36-character session
// token). It returns the message and the token's room and host IDs.
func longestLegalAuth(session string) ([]byte, string, string) {
	room := strings.Repeat("r", 64)
	host := strings.Repeat("h", 64)
	return []byte(`{"type":"auth","room":"` + room + `","clientId":"` + host + `","sessionToken":"` + session + `"}`), room, host
}

// paddedAuth is a valid auth message padded with an ignored field pad so the
// whole message is exactly size bytes.
func paddedAuth(t *testing.T, room, clientID, creatorToken string, size int) []byte {
	t.Helper()
	head := `{"type":"auth","room":"` + room + `","clientId":"` + clientID + `","creatorToken":"` + creatorToken + `","pad":"`
	tail := `"}`
	n := size - len(head) - len(tail)
	if n < 0 {
		t.Fatalf("size %d is too small", size)
	}
	msg := []byte(head + strings.Repeat("p", n) + tail)
	if len(msg) != size {
		t.Fatalf("built %d bytes, want %d", len(msg), size)
	}
	return msg
}

// G (N2): a valid auth message padded one byte over the read limit is
// refused: the client sees a close (1009 from gorilla or 1008), never
// joined, and room state is unchanged. A server without the limit would
// register it.
func TestWSAuthOversizedFirstMessageIsRefused(t *testing.T) {
	f := newAuthFixture(t)
	f.reg.add("r1", "creator-r1")
	before, counts := f.snapshot()
	c := f.dialRaw(nil)
	if err := c.WriteMessage(websocket.TextMessage, paddedAuth(t, "r1", "h1", "creator-r1", authReadLimit+1)); err != nil {
		t.Fatal(err)
	}
	code, text := readCloseFrame(t, c)
	if code != websocket.CloseMessageTooBig && code != websocket.ClosePolicyViolation {
		t.Fatalf("close = %d %q, want 1009 or 1008", code, text)
	}
	f.waitServed(1)
	after, countsAfter := f.snapshot()
	if !reflect.DeepEqual(before, after) || counts != countsAfter {
		t.Fatalf("state changed: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
	}
}

// G2: the longest legal auth message is accepted (so the limit is not set
// below legitimate use), and so is a valid message padded to exactly the
// limit.
func TestWSAuthLongestLegalMessageIsAccepted(t *testing.T) {
	t.Run("longest token", func(t *testing.T) {
		f := newAuthFixture(t)
		_, room, host := longestLegalAuth("")
		session := f.stageHostInGrace(room, host)
		msg, _, _ := longestLegalAuth(session)
		if len(session) != 36 {
			t.Fatalf("session token is %d characters, want 36 (newMeetingID)", len(session))
		}
		t.Logf("longest legal auth message: %d bytes; authReadLimit %d", len(msg), authReadLimit)
		if len(msg) > authReadLimit {
			t.Fatalf("the longest legal message (%d bytes) is over the read limit (%d)", len(msg), authReadLimit)
		}
		c := f.send(string(msg))
		readJoined(t, c)
	})
	t.Run("exactly the limit", func(t *testing.T) {
		f := newAuthFixture(t)
		f.reg.add("r1", "creator-r1")
		c := f.send(string(paddedAuth(t, "r1", "h1", "creator-r1", authReadLimit)))
		readJoined(t, c)
	})
}

// H (positive): the host joins with the creator token and gets a session
// token; after a drop the session token reclaims the seat inside the grace
// with a fresh token; a guest joins the hosted room.
func TestWSAuthHostAndGuestJoin(t *testing.T) {
	f := newAuthFixture(t)
	session := f.stageHostInGrace("r1", "h1")
	back := f.auth("r1", "h1", "", session)
	rejoined := readJoined(t, back)
	if rejoined.Token == "" || rejoined.Token == session {
		t.Fatalf("reclaim token %q, want a fresh one", rejoined.Token)
	}
	if s := f.room("r1"); s.Host != "h1" || !s.HostGoneZero || s.HostSession != rejoined.Token {
		t.Fatalf("seat after reclaim: %+v", s)
	}
	guest := f.auth("r1", "g1", "", "")
	readJoined(t, guest)
	if s := f.room("r1"); !reflect.DeepEqual(s.Members, []string{"g1", "h1"}) {
		t.Fatalf("members = %v, want g1 and h1", s.Members)
	}
}

// I (F2): a well-formed auth message with one bad ID closes with bad-auth
// without reaching the hub; boundary IDs of every allowed class are
// accepted; wrong JSON types for room are bad-auth.
func TestWSAuthIDValidation(t *testing.T) {
	bad := map[string]string{
		"empty":            "",
		"65 chars":         strings.Repeat("a", 65),
		"space":            "a b",
		"slash":            "a/b",
		"dotdot":           "..",
		"percent":          "%41",
		"non-ascii":        "caf\u00e9",
		"embedded newline": "a\nb",
		"trailing newline": "ab\n",
		"NUL":              "a\x00b",
	}
	for _, field := range []string{"room", "clientId"} {
		for name, value := range bad {
			t.Run(field+" "+name, func(t *testing.T) {
				f := newAuthFixture(t)
				f.reg.add("r1", "creator-r1")
				msg := map[string]string{"type": "auth", "room": "r1", "clientId": "c1", "creatorToken": "creator-r1"}
				msg[field] = value
				raw, err := json.Marshal(msg)
				if err != nil {
					t.Fatal(err)
				}
				before, counts := f.snapshot()
				c := f.send(string(raw))
				code, text := readCloseFrame(t, c)
				if code != websocket.ClosePolicyViolation || text != "bad-auth" {
					t.Fatalf("close = %d %q, want 1008 bad-auth", code, text)
				}
				if value != "" && strings.Contains(text, value) {
					t.Fatalf("the close text echoes the value")
				}
				f.waitServed(1)
				after, countsAfter := f.snapshot()
				if !reflect.DeepEqual(before, after) || counts != countsAfter || countsAfter != (registryCounts{}) {
					t.Fatalf("the hub was reached: %+v %+v -> %+v %+v", before, counts, after, countsAfter)
				}
			})
		}
	}
	for _, class := range []string{"A", "z", "0", "_", "-"} {
		for _, n := range []int{1, 64} {
			id := strings.Repeat(class, n)
			t.Run(fmt.Sprintf("boundary %q x%d", class, n), func(t *testing.T) {
				f := newAuthFixture(t)
				f.reg.add(id, "creator-"+id)
				asRoom := f.auth(id, "c1", "creator-"+id, "")
				readJoined(t, asRoom)
				f.reg.add("r1", "creator-r1")
				asClient := f.auth("r1", id, "creator-r1", "")
				readJoined(t, asClient)
			})
		}
	}
	for name, raw := range map[string]string{
		"number": `{"type":"auth","room":5,"clientId":"c1","creatorToken":"creator-r1"}`,
		"null":   `{"type":"auth","room":null,"clientId":"c1","creatorToken":"creator-r1"}`,
		"object": `{"type":"auth","room":{},"clientId":"c1","creatorToken":"creator-r1"}`,
	} {
		t.Run("room type "+name, func(t *testing.T) {
			f := newAuthFixture(t)
			f.reg.add("r1", "creator-r1")
			c := f.send(raw)
			expectClose(t, c, "bad-auth")
			f.waitServed(1)
			if n := f.reg.counts(); n != (registryCounts{}) {
				t.Fatalf("registry called: %+v", n)
			}
		})
	}
}

// L (spec line 40, requirement 6): the hub's logger writes none of the
// values a run of good and rejected auth messages carried, and never a
// token's field name. A positive control logs a struct holding a canary
// with %v through the same logger and the scan must find it.
func TestWSAuthLogHoldsNoCredentials(t *testing.T) {
	setAuthTimeout(t, 300*time.Millisecond)
	f := newAuthFixture(t)
	suffix := fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	room := "logroom" + suffix
	hostID := "loghost" + suffix
	guestID := "logguest" + suffix
	creator := "creator" + suffix
	wrongCreator := "wrongcreator" + suffix
	wrongSession := "wrongsession" + suffix
	canary := "canaryvalue" + suffix
	f.reg.add(room, creator)

	// A (non-auth type with values), I (bad ID holding the canary), B6 (both
	// tokens), B1 (wrong creator token), G (oversized), C (silent).
	expectClose(t, f.send(`{"type":"ready","room":"`+room+`","clientId":"`+guestID+`","creatorToken":"`+creator+`"}`), "bad-auth")
	expectClose(t, f.send(`{"type":"auth","room":"`+canary+`/","clientId":"`+guestID+`"}`), "bad-auth")
	expectClose(t, f.send(`{"type":"auth","room":"`+room+`","clientId":"`+guestID+`","creatorToken":"`+creator+`","sessionToken":"`+wrongSession+`"}`), "bad-auth")
	expectClose(t, f.auth(room, hostID, wrongCreator, ""), "no-host")
	big := f.dialRaw(nil)
	if err := big.WriteMessage(websocket.TextMessage, paddedAuth(t, room, hostID, creator, authReadLimit+1)); err != nil {
		t.Fatal(err)
	}
	readCloseFrame(t, big)
	silent := f.dialRaw(nil)
	expectClose(t, silent, "auth-timeout")
	// H, F: the host joins, sends junk (logged as "message rejected"), then a
	// second auth; E3/B3: a wrong session token in the grace; the reclaim.
	host, session := f.stageHost(room, hostID)
	if err := host.WriteMessage(websocket.TextMessage, []byte(`{"type":"no-such-type-`+canary+`"}`)); err != nil {
		t.Fatal(err)
	}
	var reply Message
	if err := host.ReadJSON(&reply); err != nil || reply.Type != TypeError {
		t.Fatalf("junk reply: %+v, %v", reply, err)
	}
	if err := host.WriteMessage(websocket.TextMessage, []byte(`{"type":"auth","room":"`+room+`","clientId":"`+hostID+`","sessionToken":"`+session+`"}`)); err != nil {
		t.Fatal(err)
	}
	expectClose(t, host, "bad-auth")
	deadline := time.Now().Add(3 * time.Second)
	for f.room(room).HostGoneZero {
		if time.Now().After(deadline) {
			t.Fatal("the host grace never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
	expectClose(t, f.auth(room, hostID, "", wrongSession), "duplicate clientId or room full")
	readJoined(t, f.auth(room, hostID, "", session))

	logged := f.log.String()
	if !strings.Contains(logged, "message rejected") {
		t.Fatalf("the run did not reach the logger (no 'message rejected' line); %d bytes logged", len(logged))
	}
	values := map[string]string{"room": room, "hostId": hostID, "guestId": guestID, "creatorToken": creator, "sessionToken": session, "wrongCreator": wrongCreator, "wrongSession": wrongSession, "canary": canary}
	for label, v := range values {
		if n := strings.Count(logged, v); n != 0 {
			t.Errorf("the log holds the %s value %d time(s)", label, n)
		}
	}
	for _, field := range []string{"creatorToken", "sessionToken"} {
		if n := strings.Count(logged, field); n != 0 {
			t.Errorf("the log names the field %s %d time(s)", field, n)
		}
	}
	// Positive control: the scan finds a canary logged through the same
	// logger with %v (which prints values and no field names).
	before := f.log.Len()
	f.h.log.Printf("control %v", authMessage{Type: "auth", Room: room, ClientID: canary})
	if n := strings.Count(f.log.String()[before:], canary); n != 1 {
		t.Fatalf("control: the scan found the canary %d time(s) after a %%v log of a struct holding it, want 1", n)
	}
}
