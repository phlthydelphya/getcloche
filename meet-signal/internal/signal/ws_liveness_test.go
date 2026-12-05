package signal

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"latch.local/meet-signal/internal/focus"
)

// IR-H1: WebSocket liveness. The timers run shortened through the Hub seam;
// everything else is the production wiring over a real httptest server and a
// real gorilla client.

const (
	livenessPongWait   = 200 * time.Millisecond
	livenessPingPeriod = 100 * time.Millisecond
)

func livenessServer(t *testing.T) (*Hub, string) {
	t.Helper()
	h := testHub()
	h.pongWait = livenessPongWait
	h.pingPeriod = livenessPingPeriod
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return h, "ws" + strings.TrimPrefix(srv.URL, "http")
}

// livenessHubWithFocus returns a liveness test server whose hub uses the
// given focus client URL. The /api/rooms/ handler is wired for key-package
// uploads so a client can become ready end-to-end.
func livenessHubWithFocus(t *testing.T, focusURL string) (*Hub, string) {
	t.Helper()
	h := testHub()
	h.pongWait = livenessPongWait
	h.pingPeriod = livenessPingPeriod
	h.focus = focus.NewClient(focusURL)
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	mux.HandleFunc("/api/rooms/", h.ServeKeyPackages)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return h, "ws" + strings.TrimPrefix(srv.URL, "http")
}

// slowFocusServer returns an httptest server that mimics JVB's Colibri2
// create endpoint, but sleeps for delay before responding.
func slowFocusServer(t *testing.T, delay time.Duration) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(delay)
		if r.Method == http.MethodPost && r.URL.Path == "/colibri/v2/conferences" {
			var body focus.ConferenceModify
			_ = json.NewDecoder(r.Body).Decode(&body)
			endpointID := ""
			if len(body.Endpoints) > 0 {
				endpointID = body.Endpoints[0].ID
			}
			resp := focus.ConferenceModified{
				Endpoints: []struct {
					ID        string                   `json:"id"`
					Transport *focus.EndpointTransport `json:"transport"`
				}{
					{
						ID: endpointID,
						Transport: &focus.EndpointTransport{
							Transport: &focus.IceUdpTransport{
								XMLNS:   "urn:xmpp:jingle:transports:ice-udp:1",
								UFrag:   "ufrag",
								Pwd:     "pwd",
								RtcpMux: true,
								Candidates: []focus.Candidate{{
									Foundation: "1", Component: "1", Protocol: "udp", Priority: "2130706431",
									IP: "127.0.0.1", Port: "10000", Type: "host", ID: "c1",
								}},
								Fingerprints: []focus.Fingerprint{{
									Fingerprint: "fp", Hash: "sha-256", Setup: "actpass",
								}},
							},
						},
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(resp)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// liveClient is a joined gorilla client. The read loop is started by the
// test, not by dialLive: a reading client is what answers the server's
// pings, so the silent members in these tests simply never read.
type liveClient struct {
	conn  *websocket.Conn
	id    string
	token string
	msgs  chan Message
	errs  chan error
}

// dialLive joins room "live" with the given query and consumes the joined
// snapshot. It does not read further; call readLoop for a live member.
func dialLive(t *testing.T, base, query string) *liveClient {
	t.Helper()
	c, _ := dialWS(t, base+"/ws?room=live&"+query, nil)
	t.Cleanup(func() { c.Close() })
	lc := &liveClient{conn: c, msgs: make(chan Message, 16), errs: make(chan error, 1)}
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	var joined Message
	if err := c.ReadJSON(&joined); err != nil {
		t.Fatalf("joined: %v", err)
	}
	if joined.Type != TypeJoined {
		t.Fatalf("first message = %q, want joined", joined.Type)
	}
	lc.id, lc.token = joined.ClientID, joined.Token
	return lc
}

// uploadKeyPackage posts a base64 key package for this client. The server
// requires a connected session, so the client's token from joined is used.
func (lc *liveClient) uploadKeyPackage(t *testing.T, base string) {
	t.Helper()
	httpBase := strings.Replace(base, "ws://", "http://", 1)
	body, _ := json.Marshal(map[string]string{"clientId": lc.id, "keyPackage": "a2V5"})
	req, err := http.NewRequest(http.MethodPost, httpBase+"/api/rooms/live/keypackages", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+lc.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("key-package upload: %d", resp.StatusCode)
	}
}

// readLoop keeps the client reading; read messages land on msgs and the
// first read error on errs, which ends the loop. It also lets the client's
// ping handler answer the server's pings, keeping a live member alive.
func (lc *liveClient) readLoop() {
	go func() {
		for {
			lc.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, data, err := lc.conn.ReadMessage()
			if err != nil {
				lc.errs <- err
				return
			}
			var msg Message
			if err := json.Unmarshal(data, &msg); err != nil {
				continue
			}
			lc.msgs <- msg
		}
	}()
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// liveRoomState is a lock-protected snapshot of room "live": the test may
// not touch Room fields without h.mu, because unregister writes them.
type liveRoomState struct {
	exists   bool
	hasAlice bool
	hasBob   bool
	hasCarol bool
	bobKP    bool
	host     string
	admin    string
	hostGone bool
}

func snapshot(h *Hub) liveRoomState {
	h.mu.Lock()
	defer h.mu.Unlock()
	var s liveRoomState
	room := h.rooms["live"]
	if room == nil {
		return s
	}
	s.exists = true
	_, s.hasAlice = room.Members["alice"]
	_, s.hasBob = room.Members["bob"]
	_, s.hasCarol = room.Members["carol"]
	_, s.bobKP = room.KeyPackages["bob"]
	s.host, s.admin, s.hostGone = room.Host, room.Admin, !room.HostGoneAt.IsZero()
	return s
}

func (lc *liveClient) nextMessage(t *testing.T, what string) Message {
	t.Helper()
	select {
	case msg := <-lc.msgs:
		return msg
	case err := <-lc.errs:
		t.Fatalf("connection closed while waiting for %s: %v", what, err)
		return Message{}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		return Message{}
	}
}

// Test 1 (IR-H1): a member that joins and then never reads — so it never
// answers a ping — is unregistered within pongWait plus a margin. Its seat
// is freed and the others get member-left. Kills M1 (no read deadline), M2
// (no pong handler) and M5 (a timeout that skips unregister: the seat would
// stay taken).
func TestSilentMemberIsUnregisteredWithinPongWait(t *testing.T) {
	h, base := livenessServer(t)
	alice := dialLive(t, base, "clientId=alice")
	alice.readLoop()

	// IR-H1-F2: the bound must be tight enough to catch a liveness timeout
	// that is several times too long. Start the clock just before the silent
	// member connects.
	start := time.Now()
	dialLive(t, base, "clientId=bob")

	waitFor(t, "the silent member's seat to be freed", func() bool {
		return !snapshot(h).hasBob
	})
	elapsed := time.Since(start)
	if elapsed > livenessPongWait+150*time.Millisecond {
		t.Fatalf("silent member removed after %v, want within %v", elapsed, livenessPongWait+150*time.Millisecond)
	}

	s := snapshot(h)
	if !s.exists || !s.hasAlice {
		t.Fatal("the live member lost her seat with the silent one")
	}
	if s.bobKP {
		t.Fatal("the silent member kept its key package")
	}

	left := alice.nextMessage(t, "the silent member's departure")
	if left.Type != TypeMemberLeft || left.ClientID != "bob" {
		t.Fatalf("departure = %+v, want member-left for bob", left)
	}
}

// Test 2 (IR-H1): a silent host takes the same path as a socket close. The
// 45 s grace starts — observed through the room state, not a real wait; the
// afterFunc seam records the arming — the seat is retained inside it, and
// the admin routing hint moves to the surviving member.
func TestSilentHostStartsGraceAndAdminMoves(t *testing.T) {
	h, base := livenessServer(t)
	h.SetRegistry(&hostRegistry{token: "tok"})

	var mu sync.Mutex
	var armings []time.Duration
	h.afterFunc = func(d time.Duration, f func()) *time.Timer {
		mu.Lock()
		armings = append(armings, d)
		mu.Unlock()
		return nil
	}

	dialLive(t, base, "clientId=alice&creatorToken=tok")
	bob := dialLive(t, base, "clientId=bob")
	bob.readLoop()

	waitFor(t, "the host grace to start", func() bool {
		return snapshot(h).hostGone
	})
	s := snapshot(h)
	if s.host != "alice" {
		t.Fatalf("Host = %q inside the grace; the seat is retained and never rotates", s.host)
	}
	if s.admin != "bob" {
		t.Fatalf("Admin = %q after the silent host dropped, want bob", s.admin)
	}
	mu.Lock()
	found := false
	for _, d := range armings {
		if d == hostGrace {
			found = true
		}
	}
	mu.Unlock()
	if !found {
		t.Fatalf("the grace timer was never armed for %v; armings: %v", hostGrace, armings)
	}

	left := bob.nextMessage(t, "the silent host's departure")
	if left.Type != TypeMemberLeft || left.ClientID != "alice" || left.Admin != "bob" {
		t.Fatalf("departure = %+v, want member-left for alice with admin bob", left)
	}
}

// Test 3 (IR-H1): a member that reads — and so answers pings — but sends
// nothing stays connected across at least three pongWait periods. Kills M2
// from the other side: without the pong handler the deadline is never
// extended and the live member ages out after one pongWait.
func TestLiveMemberSurvivesPastThreePongWaits(t *testing.T) {
	h, base := livenessServer(t)
	carol := dialLive(t, base, "clientId=carol")
	carol.readLoop()

	time.Sleep(3*livenessPongWait + livenessPingPeriod)
	select {
	case err := <-carol.errs:
		t.Fatalf("the live connection died: %v", err)
	default:
	}
	if !snapshot(h).hasCarol {
		t.Fatal("the live member was unregistered")
	}
}

// Test 4 (IR-H1): the server sends a ping within pingPeriod plus a margin.
// Kills M3 (no ping ticker).
func TestServerPingsWithinPingPeriod(t *testing.T) {
	_, base := livenessServer(t)
	dave := dialLive(t, base, "clientId=dave")

	pinged := make(chan struct{}, 4)
	dave.conn.SetPingHandler(func(msg string) error {
		select {
		case pinged <- struct{}{}:
		default:
		}
		return dave.conn.WriteControl(websocket.PongMessage, []byte(msg), time.Now().Add(time.Second))
	})
	dave.readLoop()

	select {
	case <-pinged:
	case err := <-dave.errs:
		t.Fatalf("the connection closed before any ping: %v", err)
	case <-time.After(livenessPingPeriod + 2*time.Second):
		t.Fatal("no ping within pingPeriod plus a margin")
	}
}

// The keepalive interval must sit inside the liveness window: at
// pingPeriod >= pongWait a live member would age out before the first ping
// could extend its deadline. Kills M4. The second check pins the IR-H1
// values so a drift in either direction fails here instead of in the field.
func TestPingPeriodFitsInsidePongWait(t *testing.T) {
	h := testHub()
	if h.pingPeriod >= h.pongWait {
		t.Fatalf("pingPeriod %v must stay below pongWait %v", h.pingPeriod, h.pongWait)
	}
	if h.pongWait != 30*time.Second || h.pingPeriod != 20*time.Second {
		t.Fatalf("pongWait/pingPeriod = %v/%v, want the IR-H1 values 30s/20s", h.pongWait, h.pingPeriod)
	}
}

// Test 6 (IR-H1-F1): a live member that triggers a slow JVB call survives it.
// The focus stub sleeps for longer than pongWait but well under focusTimeout.
// While the reader goroutine is blocked inside the handler, pings still arrive
// and the client answers them, but those pongs cannot be processed until the
// handler returns. Without the post-handle deadline refresh, the connection is
// dropped even though the member is alive.
func TestLiveMemberSurvivesSlowJVBCall(t *testing.T) {
	slow := slowFocusServer(t, 3*livenessPongWait/2)
	h, base := livenessHubWithFocus(t, slow.URL)

	alice := dialLive(t, base, "clientId=alice")
	alice.readLoop()
	alice.uploadKeyPackage(t, base)
	alice.conn.WriteJSON(Message{Type: TypeReady})

	waitFor(t, "alice to become ready", func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		room := h.rooms["live"]
		return room != nil && room.Members["alice"] != nil && room.Members["alice"].ready
	})

	alice.conn.WriteJSON(Message{Type: TypeMediaJoin})
	offer := alice.nextMessage(t, "media offer")
	if offer.Type != TypeOffer {
		t.Fatalf("first message after media-join = %q, want offer", offer.Type)
	}

	// The slow call has returned. A live member must survive at least two
	// more keepalive periods, not age out because pongs were delayed while
	// the reader was busy.
	time.Sleep(2*livenessPingPeriod + livenessPingPeriod/2)
	select {
	case err := <-alice.errs:
		t.Fatalf("the live connection died after the slow call: %v", err)
	default:
	}
	if !snapshot(h).hasAlice {
		t.Fatal("alice was unregistered though she was answering pings")
	}
}
