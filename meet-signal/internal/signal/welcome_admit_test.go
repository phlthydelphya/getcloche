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

// The Slice C wire ruling (owner, 2026-09-22): `admitAuth` travels as a nested
// `admit` payload beside the Welcome, is relayed verbatim, and is never
// checked by the server. These tests read the raw frame so the shape (nested,
// not sibling root fields) is asserted as well as the values.
func welcomeAdmitServer(t *testing.T) (func(string) (*websocket.Conn, Message), func(string, string)) {
	t.Helper()
	h := testHub()
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	mux.HandleFunc("/api/rooms/", h.ServeKeyPackages)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	connect := func(id string) (*websocket.Conn, Message) {
		t.Helper()
		c, _ := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=demo&clientId="+id, nil)
		c.SetReadDeadline(time.Now().Add(3 * time.Second))
		var snapshot Message
		if err := c.ReadJSON(&snapshot); err != nil {
			t.Fatal(err)
		}
		if snapshot.Type != TypeJoined {
			t.Fatalf("bad snapshot: %s", snapshot.Type)
		}
		return c, snapshot
	}
	post := func(id, token string) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"clientId": id, "keyPackage": "a2V5"})
		req, _ := http.NewRequest("POST", srv.URL+"/api/rooms/demo/keypackages", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != 204 {
			t.Fatalf("key-package upload: %d", response.StatusCode)
		}
	}
	return connect, post
}

// readPastPresence reads the next frame that is not member-joined: bob can hear
// alice's presence before the frame a test is waiting for.
func readPastPresence(t *testing.T, c *websocket.Conn) (string, Message) {
	t.Helper()
	raw, m := readRawFrame(t, c)
	for m.Type == TypeMemberJoined {
		raw, m = readRawFrame(t, c)
	}
	return raw, m
}

func readRawFrame(t *testing.T, c *websocket.Conn) (string, Message) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, raw, err := c.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	var m Message
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return string(raw), m
}

func mustRead(t *testing.T, c *websocket.Conn) Message {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	var m Message
	if err := c.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestWelcomeRelaysAdmitVerbatimAsANestedPayload(t *testing.T) {
	connect, post := welcomeAdmitServer(t)
	alice, a := connect("alice")
	defer alice.Close()
	post("alice", a.Token)
	alice.WriteJSON(Message{Type: TypeReady})

	bob, b := connect("bob")
	defer bob.Close()
	post("bob", b.Token)
	bob.WriteJSON(Message{Type: TypeKnock, Knock: &Knock{ID: kid("k1"), KPHash: kph("hash1"), Proof: testProof, NameCt: testNameCt, Invite: testFixtureInviteRaw}})
	if m := mustRead(t, alice); m.Type != TypeKnock || m.Knock == nil || m.Knock.ID != kid("k1") {
		t.Fatalf("knock not relayed to the host: %+v", m)
	}

	alice.WriteJSON(Message{
		Type:  TypeMLSWelcome,
		To:    "bob",
		Data:  "d2VsY29tZQ==",
		Admit: &Admit{KnockID: "k1", AdmitAuth: "YXV0aA=="},
	})
	raw, m := readPastPresence(t, bob)
	if m.Type != TypeMLSWelcome || m.From != "alice" || m.Data != "d2VsY29tZQ==" {
		t.Fatalf("bad Welcome: %+v", m)
	}
	if m.Admit == nil || m.Admit.KnockID != "k1" || m.Admit.AdmitAuth != "YXV0aA==" {
		t.Fatalf("admit not relayed: %+v", m.Admit)
	}
	if want := `"admit":{"knockId":"k1","admitAuth":"YXV0aA=="}`; !strings.Contains(raw, want) {
		t.Fatalf("admit is not a nested payload %s in %s", want, raw)
	}
}

func TestWelcomeWithAdmitStillOnlyLeavesTheHost(t *testing.T) {
	connect, post := welcomeAdmitServer(t)
	alice, a := connect("alice")
	defer alice.Close()
	post("alice", a.Token)
	alice.WriteJSON(Message{Type: TypeReady})

	bob, b := connect("bob")
	defer bob.Close()
	post("bob", b.Token)
	bob.WriteJSON(Message{Type: TypeReady})
	if m := mustRead(t, alice); m.Type != TypeMemberJoined {
		t.Fatalf("expected presence, got %s", m.Type)
	}

	bob.WriteJSON(Message{
		Type:  TypeMLSWelcome,
		To:    "alice",
		Data:  "d2VsY29tZQ==",
		Admit: &Admit{KnockID: "k1", AdmitAuth: "YXV0aA=="},
	})
	if _, m := readPastPresence(t, bob); m.Type != TypeError {
		t.Fatalf("a non-host Welcome with admit was accepted: %+v", m)
	}

	alice.WriteJSON(Message{
		Type:  TypeMLSWelcome,
		To:    "bob",
		Data:  "d2VsY29tZQ==",
		Admit: &Admit{KnockID: "k1", AdmitAuth: "YXV0aA=="},
	})
	if _, m := readPastPresence(t, bob); m.Type != TypeMLSWelcome || m.Admit == nil {
		t.Fatalf("the host's Welcome with admit did not arrive: %+v", m)
	}
}
