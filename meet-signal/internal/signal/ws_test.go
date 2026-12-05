package signal

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestWebSocketDeliveryAndSessionBoundKeyPackages(t *testing.T) {
	h := testHub()
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	mux.HandleFunc("/api/rooms/", h.ServeKeyPackages)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	read := func(c *websocket.Conn) Message {
		t.Helper()
		c.SetReadDeadline(time.Now().Add(3 * time.Second))
		var m Message
		if err := c.ReadJSON(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	connect := func(id string) (*websocket.Conn, Message) {
		t.Helper()
		c, _ := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=demo&clientId="+id, nil)
		snapshot := read(c)
		if snapshot.Type != TypeJoined || snapshot.Token == "" {
			t.Fatalf("bad snapshot: %s", snapshot.Type)
		}
		return c, snapshot
	}
	post := func(id, token string) int {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"clientId": id, "keyPackage": "a2V5"})
		req, _ := http.NewRequest("POST", srv.URL+"/api/rooms/demo/keypackages", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		return response.StatusCode
	}
	alice, a := connect("alice")
	defer alice.Close()
	if code := post("alice", a.Token); code != 204 {
		t.Fatalf("own package upload: %d", code)
	}
	alice.WriteJSON(Message{Type: TypeReady})
	bob, b := connect("bob")
	defer bob.Close()
	if code := post("bob", ""); code != 401 {
		t.Fatalf("anonymous upload: %d", code)
	}
	if code := post("alice", b.Token); code != 400 {
		t.Fatalf("identity substitution: %d", code)
	}
	if code := post("bob", b.Token); code != 204 {
		t.Fatalf("own package upload: %d", code)
	}
	bob.WriteJSON(Message{Type: TypeReady})
	if m := read(alice); m.Type != TypeMemberJoined {
		t.Fatalf("expected presence, got %s", m.Type)
	}
	for attempt, expected := range []int{http.StatusOK, http.StatusNotFound} {
		req, _ := http.NewRequest("GET", srv.URL+"/api/rooms/demo/keypackages/bob", nil)
		req.Header.Set("Authorization", "Bearer "+a.Token)
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != expected {
			t.Fatalf("key-package fetch %d: %d", attempt, response.StatusCode)
		}
		if response.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("key package response permits caching")
		}
	}
	alice.WriteJSON(Message{Type: TypeMLSCommit, Data: "Y29tbWl0"})
	for _, c := range []*websocket.Conn{alice, bob} {
		// Bob can hear alice's presence first: her ready may land after he joins.
		_, m := readPastPresence(t, c)
		if m.Type != TypeMLSCommit || m.Seq != 1 || m.From != "alice" {
			t.Fatalf("bad commit: %+v", m)
		}
	}
	alice.WriteJSON(Message{Type: TypeMLSWelcome, To: "bob", Data: "d2VsY29tZQ=="})
	if m := read(bob); m.Type != TypeMLSWelcome || m.Seq != 1 {
		t.Fatalf("bad Welcome: %+v", m)
	}
	bob.WriteJSON(Message{Type: TypeMLSCommit, Data: "Y29tbWl0"})
	if m := read(bob); m.Type != TypeError {
		t.Fatalf("non-admin commit accepted: %s", m.Type)
	}
	bob.WriteJSON(Message{Type: TypeLeave})
	if m := read(alice); m.Type != TypeMemberLeft || m.ClientID != "bob" {
		t.Fatalf("bad departure: %+v", m)
	}
}
