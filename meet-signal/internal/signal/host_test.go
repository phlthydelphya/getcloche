package signal

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// hostRegistry checks one creator token without spending it, the way
// site.Rooms.ClaimHost does: the pass lasts as long as the room.
type hostRegistry struct {
	token string
}

func (r *hostRegistry) Exists(string) bool { return true }
func (r *hostRegistry) Joined(string)      {}
func (r *hostRegistry) Delete(string)      {}
func (r *hostRegistry) ClaimHost(_, token string) bool {
	return token != "" && token == r.token
}

func hostHub(t *testing.T) *Hub {
	t.Helper()
	h := testHub()
	h.SetRegistry(&hostRegistry{token: "tok"})
	return h
}

func TestCreatorTokenCrownsTheHost(t *testing.T) {
	h := hostHub(t)
	alice, refusal := h.register("room", "alice", "tok")
	if alice == nil {
		t.Fatalf("the creator's own token was refused: %q", refusal)
	}
	if got := h.rooms["room"].Host; got != "alice" {
		t.Fatalf("Host = %q, want alice", got)
	}
	if _, refusal := h.register("room", "bob", ""); refusal != "" {
		t.Fatalf("a token-less guest was refused: %q", refusal)
	}
	if got := h.rooms["room"].Host; got != "alice" {
		t.Fatalf("Host = %q after a second connection joined", got)
	}
}

func TestRequireHostTokenRefusesDirectJoinAndRequiresCreatorToken(t *testing.T) {
	h := hostHub(t)
	h.RequireHostToken = true

	// Non-creator cannot create room or become host without a knock and admission
	bob, refusal := h.register("room", "bob", "")
	if bob != nil {
		t.Fatal("a non-creator was admitted to an empty room without creator token")
	}
	if refusal != refuseNoHost {
		t.Fatalf("refusal = %q, want %q", refusal, refuseNoHost)
	}

	// Creator with token can create and become host
	alice, refusal := h.register("room", "alice", "tok")
	if alice == nil || refusal != "" {
		t.Fatalf("creator was refused: %q", refusal)
	}
	if got := h.rooms["room"].Host; got != "alice" {
		t.Fatalf("Host = %q, want alice", got)
	}
}

func TestAWrongCreatorTokenIsRefusedWithNoHost(t *testing.T) {
	h := hostHub(t)
	m, refusal := h.register("room", "mallory", "guess")
	if m != nil {
		t.Fatal("a connection presenting a wrong creator token was admitted")
	}
	if refusal != refuseNoHost {
		t.Fatalf("refusal = %q, want %q", refusal, refuseNoHost)
	}
	if room := h.rooms["room"]; room != nil && len(room.Members) != 0 {
		t.Fatal("a refused connection left a member behind")
	}
	// The real token still works: a wrong guess must not spend it.
	if _, refusal := h.register("room", "alice", "tok"); refusal != "" {
		t.Fatalf("the creator was refused after a wrong guess: %q", refusal)
	}
}

func TestOnlyTheHostMayCommitWhileTheHostIsPresent(t *testing.T) {
	h := hostHub(t)
	h.register("room", "alice", "tok")
	bob, _ := h.register("room", "bob", "")
	bob.ready = true
	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err == nil {
		t.Fatal("a guest commit was accepted while the host was present")
	}
	if h.rooms["room"].MLSSeq != 0 {
		t.Fatal("a rejected commit advanced the sequence")
	}
	if err := h.handle(bob, &Message{Type: TypeMLSWelcome, To: "alice", Data: "d2VsY29tZQ=="}); err == nil {
		t.Fatal("a guest Welcome was accepted while the host was present")
	}
}

// A host seated by the first-joiner fallback (RequireHostToken false) gets
// no grace: once it has gone the server has no host to gate on, so it relays
// from any ready member immediately (owner decision, 2026-09-22), exactly as
// at B1. The grace of 3.5 is reserved for the token-crowned host. The
// removal-only rule for a frozen room stays in the clients: meet-signal
// never parses MLS.
func TestOnceTheHostHasGoneAnyReadyMemberMayCommit(t *testing.T) {
	h := testHub() // no registry: alice is host by the fallback, not the token
	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	bob.ready = true
	drain(bob)

	h.unregister(alice)
	if got := h.rooms["room"].Host; got != "" {
		t.Fatalf("Host = %q after a fallback host departed; it must clear at once", got)
	}
	var left Message
	if err := json.Unmarshal(<-bob.send, &left); err != nil {
		t.Fatal(err)
	}
	if left.Type != TypeMemberLeft || left.Admin != "bob" {
		t.Fatalf("member-left routing hint = %q/%q, want member-left/bob", left.Type, left.Admin)
	}
	// No clock advance, no sweep: the direct-join path keeps working.
	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatalf("commit in a host-less room refused: %v", err)
	}
	if h.rooms["room"].MLSSeq != 1 {
		t.Fatal("the commit was not relayed")
	}
}

// The host grace (3.5) applies only to a host crowned by the creator token:
// its seat is retained through the reconnect window, so commits stay
// host-only until the grace lapses.
func TestTokenCrownedHostKeepsTheSeatDuringGrace(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, _ := h.register("room", "alice", "tok")
	bob, _ := h.register("room", "bob", "")
	bob.ready = true
	drain(bob)

	h.unregister(alice)
	if got := h.rooms["room"].Host; got != "alice" {
		t.Fatalf("Host = %q inside the grace; the seat must be retained", got)
	}
	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err == nil {
		t.Fatal("a guest commit was accepted during the host grace")
	}
	if h.rooms["room"].MLSSeq != 0 {
		t.Fatal("a rejected commit advanced the sequence")
	}

	now = now.Add(46 * time.Second)
	h.Sweep()
	if got := h.rooms["room"].Host; got != "" {
		t.Fatalf("Host = %q after the grace lapsed; it must not rotate", got)
	}
	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatalf("commit in a host-less room refused: %v", err)
	}
	if h.rooms["room"].MLSSeq != 1 {
		t.Fatal("the commit was not relayed")
	}
}

func TestKeyPackageFetchFollowsTheSameHostRule(t *testing.T) {
	h := hostHub(t)
	alice, _ := h.register("room", "alice", "tok")
	bob, _ := h.register("room", "bob", "")
	get := func(m *Member) int {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/rooms/room/keypackages", nil)
		req.Header.Set("Authorization", "Bearer "+m.token)
		rec := httptest.NewRecorder()
		h.ServeKeyPackages(rec, req)
		return rec.Code
	}
	if code := get(bob); code != http.StatusForbidden {
		t.Fatalf("guest key-package fetch = %d, want 403", code)
	}
	if code := get(alice); code != http.StatusOK {
		t.Fatalf("host key-package fetch = %d, want 200", code)
	}
	now := time.Now()
	h.now = func() time.Time { return now }
	h.unregister(alice)
	if code := get(bob); code != http.StatusForbidden {
		t.Fatalf("guest fetch during the host grace = %d, want 403: the seat is retained", code)
	}
	now = now.Add(46 * time.Second)
	h.Sweep()
	if code := get(bob); code != http.StatusOK {
		t.Fatalf("fetch in a host-less room = %d, want 200", code)
	}
}
