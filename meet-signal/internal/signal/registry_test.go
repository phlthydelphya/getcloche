package signal

import (
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"latch.local/meet-signal/internal/focus"

	"github.com/gorilla/websocket"
)

type fakeRegistry struct{ known map[string]bool }

func (f *fakeRegistry) Exists(id string) bool         { return f.known[id] }
func (f *fakeRegistry) Joined(string)                 {}
func (f *fakeRegistry) Delete(string)                 {}
func (f *fakeRegistry) ClaimHost(string, string) bool { return false }

// The registry is wired (SEC-TOK-1 test J, package half): a room the registry
// never created is refused after the auth message with no-host and leaves no
// room behind; a room it knows is not refused for the room.
func TestWSRefusesUnknownRoomsWithoutCreatingThem(t *testing.T) {
	h := NewHub(focus.NewClient("http://127.0.0.1:1"), log.New(io.Discard, "", 0))
	h.SetRegistry(&fakeRegistry{known: map[string]bool{"known1": true}})
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	ghost, _ := dialWS(t, base+"?room=ghost1&clientId=c1", nil)
	defer ghost.Close()
	ghost.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, err := ghost.ReadMessage()
	closeErr, ok := err.(*websocket.CloseError)
	if !ok || closeErr.Code != websocket.ClosePolicyViolation || closeErr.Text != "no-host" {
		t.Fatalf("unknown room: got %v, want close 1008 no-host", err)
	}
	h.mu.Lock()
	rooms := len(h.rooms)
	h.mu.Unlock()
	if rooms != 0 {
		t.Fatal("hub must not create rooms for unknown ids")
	}

	known, _ := dialWS(t, base+"?room=known1&clientId=c1", nil)
	defer known.Close()
	known.SetReadDeadline(time.Now().Add(3 * time.Second))
	var joined Message
	if err := known.ReadJSON(&joined); err != nil || joined.Type != TypeJoined {
		t.Fatalf("known room: got %+v, %v; want joined", joined, err)
	}
}
