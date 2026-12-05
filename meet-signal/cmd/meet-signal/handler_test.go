package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"latch.local/meet-signal/internal/site"

	"github.com/gorilla/websocket"
)

// do sends a request through the fully assembled handler as the consumer host.
func do(t *testing.T, h http.Handler, method, target, body string) int {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.Host = "latch.app"
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

// doBody is do with the response body returned as well.
func doBody(t *testing.T, h http.Handler, method, target, body string) (int, string) {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.Host = "latch.app"
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code, rec.Body.String()
}

// createRoom creates a room through POST /api/rooms and returns its creator
// token from the response body (rooms.go, createResponse).
func createRoom(t *testing.T, h http.Handler, roomID string) string {
	t.Helper()
	code, body := doBody(t, h, "POST", "/api/rooms", `{"roomId":"`+roomID+`"}`)
	if code != http.StatusCreated {
		t.Fatalf("create room = %d, want 201", code)
	}
	var created struct {
		CreatorToken string `json:"creatorToken"`
	}
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.CreatorToken == "" {
		t.Fatalf("create room response carries no creatorToken: %v", err)
	}
	return created.CreatorToken
}

// readClose reads one message and returns the close code and text, failing
// the test on anything but a close.
func readClose(t *testing.T, c *websocket.Conn) (int, string) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, _, err := c.ReadMessage()
	closeErr, ok := err.(*websocket.CloseError)
	if !ok {
		t.Fatalf("got %v, want a close", err)
	}
	return closeErr.Code, closeErr.Text
}

// TestWSUsesRoomRegistry pins the invariant that buildHandler shares one room
// registry between POST /api/rooms and /ws (SEC-TOK-1 test J, handler half).
// Without hub.SetRegistry the hub fails open and would accept rooms nobody
// created; it is the positive half, a creator-token auth that yields joined,
// that tells a wired registry from an unwired one, because an unwired hub
// refuses every creator token with the same no-host as a ghost room.
func TestWSUsesRoomRegistry(t *testing.T) {
	h := buildHandler(site.NewResolver("latch.app", nil), "http://127.0.0.1:1", t.TempDir(), log.New(io.Discard, "", 0), 0)
	srv := httptest.NewServer(h)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	header := http.Header{"Host": []string{"latch.app"}}

	ghost, _, err := dialRaw(base, header, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ghost.Close()
	if err := ghost.WriteJSON(map[string]string{"type": "auth", "room": "ghost1", "clientId": "c1", "creatorToken": "not-a-real-token"}); err != nil {
		t.Fatal(err)
	}
	if code, text := readClose(t, ghost); code != websocket.ClosePolicyViolation || text != "no-host" {
		t.Fatalf("unregistered room on /ws closed %d %q, want 1008 no-host", code, text)
	}

	token := createRoom(t, h, "real1")
	host, _, err := dialRaw(base, header, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	if err := host.WriteJSON(map[string]string{"type": "auth", "room": "real1", "clientId": "host1", "creatorToken": token}); err != nil {
		t.Fatal(err)
	}
	host.SetReadDeadline(time.Now().Add(5 * time.Second))
	var joined struct {
		Type  string `json:"type"`
		Token string `json:"token"`
	}
	if err := host.ReadJSON(&joined); err != nil || joined.Type != "joined" || joined.Token == "" {
		t.Fatalf("room registered via POST /api/rooms: first message = %+v, %v; want joined with a session token (registry not wired?)", joined, err)
	}
}

// lockedBuffer is a bytes.Buffer the handler's logger writes from its
// goroutines while a test reads it.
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

// TestWSAuthLogHoldsNoCredentials is SEC-TOK-1 test L at the handler level:
// through buildHandler's own logger, a run of good and rejected auth messages
// writes none of the values they carried, and no field name of a token. A
// positive control logs a struct holding a canary with %v through the same
// logger and the scan must find it, so the scan is shown able to fail.
func TestWSAuthLogHoldsNoCredentials(t *testing.T) {
	logBuf := &lockedBuffer{}
	logger := log.New(logBuf, "", 0)
	h := buildHandler(site.NewResolver("latch.app", nil), "http://127.0.0.1:1", t.TempDir(), logger, 0)
	srv := httptest.NewServer(h)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	header := http.Header{"Host": []string{"latch.app"}}

	suffix := fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	room := "logroom" + suffix
	hostID := "loghost" + suffix
	guestID := "logguest" + suffix
	wrongCreator := "wrongcreator" + suffix
	wrongSession := "wrongsession" + suffix
	canary := "canaryvalue" + suffix
	creator := createRoom(t, h, room)

	send := func(msg string) (int, string) {
		t.Helper()
		c, _, err := dialRaw(base, header, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if err := c.WriteMessage(websocket.TextMessage, []byte(msg)); err != nil {
			t.Fatal(err)
		}
		return readClose(t, c)
	}
	// Rejected before the hub: a non-auth type carrying values, a bad ID
	// holding the canary, both tokens at once.
	send(`{"type":"ready","room":"` + room + `","clientId":"` + guestID + `","creatorToken":"` + creator + `"}`)
	send(`{"type":"auth","room":"` + canary + `/","clientId":"` + guestID + `"}`)
	send(`{"type":"auth","room":"` + room + `","clientId":"` + guestID + `","creatorToken":"` + creator + `","sessionToken":"` + wrongSession + `"}`)
	// Rejected by the hub: a wrong creator token.
	send(`{"type":"auth","room":"` + room + `","clientId":"` + hostID + `","creatorToken":"` + wrongCreator + `"}`)
	// Accepted: the host joins, then is dropped, then reclaims; a guest joins.
	host, _, err := dialRaw(base, header, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.WriteJSON(map[string]string{"type": "auth", "room": room, "clientId": hostID, "creatorToken": creator}); err != nil {
		t.Fatal(err)
	}
	host.SetReadDeadline(time.Now().Add(5 * time.Second))
	var joined struct {
		Type  string `json:"type"`
		Token string `json:"token"`
	}
	if err := host.ReadJSON(&joined); err != nil || joined.Type != "joined" {
		t.Fatalf("host join: %+v, %v", joined, err)
	}
	session := joined.Token
	// A post-auth junk message makes the server log "message rejected".
	if err := host.WriteMessage(websocket.TextMessage, []byte(`{"type":"no-such-type-`+canary+`"}`)); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Type string `json:"type"`
	}
	if err := host.ReadJSON(&reply); err != nil || reply.Type != "error" {
		t.Fatalf("junk reply: %+v, %v", reply, err)
	}
	host.Close()
	// A wrong session token for the host's seat during the grace.
	send(`{"type":"auth","room":"` + room + `","clientId":"` + hostID + `","sessionToken":"` + wrongSession + `"}`)
	// The real one reclaims it.
	back, _, err := dialRaw(base, header, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer back.Close()
	if err := back.WriteJSON(map[string]string{"type": "auth", "room": room, "clientId": hostID, "sessionToken": session}); err != nil {
		t.Fatal(err)
	}
	back.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := back.ReadJSON(&joined); err != nil || joined.Type != "joined" {
		t.Fatalf("host reclaim: %+v, %v", joined, err)
	}
	// A plain GET with the values in the query makes the server log the
	// upgrade error (ws.go), the one line that could echo a request.
	if code, _ := doBody(t, h, "GET", "/ws?room="+room+"&clientId="+guestID+"&creatorToken="+creator+"&sessionToken="+session, ""); code != http.StatusBadRequest {
		t.Fatalf("plain GET /ws = %d, want 400", code)
	}

	if !strings.Contains(logBuf.String(), "message rejected") || !strings.Contains(logBuf.String(), "upgrade:") {
		t.Fatalf("the run did not reach the logger (no 'message rejected' or 'upgrade:' line); %d bytes logged", logBuf.Len())
	}
	values := map[string]string{"room": room, "hostId": hostID, "guestId": guestID, "creatorToken": creator, "sessionToken": session, "wrongCreator": wrongCreator, "wrongSession": wrongSession, "canary": canary}
	for label, v := range values {
		if n := strings.Count(logBuf.String(), v); n != 0 {
			t.Errorf("the log holds the %s value %d time(s)", label, n)
		}
	}
	for _, field := range []string{"creatorToken", "sessionToken"} {
		if n := strings.Count(logBuf.String(), field); n != 0 {
			t.Errorf("the log names the field %s %d time(s)", field, n)
		}
	}
	// Positive control: the scan finds a canary logged through the same logger.
	before := logBuf.Len()
	logger.Printf("control %v", struct{ A, B string }{"auth", canary})
	if n := strings.Count(logBuf.String()[before:], canary); n != 1 {
		t.Fatalf("control: the scan found the canary %d time(s) after a %%v log of a struct holding it, want 1", n)
	}
}

// Slice 8: every shipped build mounts the /bridge proxy for pooled receive
// slots, and it opens nothing without a valid bridge-token. Before, only the
// fiftyp test build had it, and /bridge fell through to the SPA.
func TestBuildHandlerMountsTheBridgeProxy(t *testing.T) {
	h := buildHandler(site.NewResolver("latch.app", nil), "http://127.0.0.1:1", t.TempDir(), log.New(io.Discard, "", 0), 0)
	for _, target := range []string{"/bridge", "/bridge?token=forged"} {
		if got := do(t, h, "GET", target, ""); got != http.StatusUnauthorized {
			t.Fatalf("GET %s = %d, want 401", target, got)
		}
	}
}

// TestBuildHandlerEnforcesRequireHostToken ensures buildHandler sets
// hub.RequireHostToken = true so a non-creator direct join is refused.
func TestBuildHandlerEnforcesRequireHostToken(t *testing.T) {
	h := buildHandler(site.NewResolver("latch.app", nil), "http://127.0.0.1:1", t.TempDir(), log.New(io.Discard, "", 0), 0)
	srv := httptest.NewServer(h)
	defer srv.Close()

	if got := do(t, h, "POST", "/api/rooms", `{"roomId":"tokenroom"}`); got != http.StatusCreated {
		t.Fatalf("create room = %d, want 201", got)
	}

	u := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?room=tokenroom&clientId=guest1"
	header := http.Header{"Host": []string{"latch.app"}}
	c, _ := dialWS(t, u, header)
	defer c.Close()

	_, _, err := c.ReadMessage()
	if err == nil {
		t.Fatal("expected websocket connection without creator token to be closed with policy violation")
	}
	closeErr, ok := err.(*websocket.CloseError)
	if !ok || closeErr.Code != websocket.ClosePolicyViolation || closeErr.Text != "no-host" {
		t.Fatalf("expected ClosePolicyViolation with 'no-host', got %v", err)
	}
}
