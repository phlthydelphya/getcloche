package site

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRoomsLifecycle(t *testing.T) {
	now := time.Unix(1000, 0)
	r := NewRooms(10*time.Minute, 2)
	r.now = func() time.Time { return now }
	if err := r.Create("a", Enterprise); err != nil {
		t.Fatal(err)
	}
	if err := r.Create("a", Consumer); err != ErrExists {
		t.Fatalf("duplicate = %v", err)
	}
	if tier, ok := r.Tier("a"); !ok || tier != Enterprise {
		t.Fatalf("tier = %v %v", tier, ok)
	}
	_ = r.Create("b", Consumer)
	if err := r.Create("c", Consumer); err != ErrFull {
		t.Fatalf("cap = %v", err)
	}
	now = now.Add(11 * time.Minute) // unjoined entries expire
	if r.Exists("a") || r.Exists("b") {
		t.Fatal("unjoined rooms must expire")
	}
	_ = r.Create("d", Consumer)
	r.Joined("d")
	now = now.Add(time.Hour)
	if !r.Exists("d") {
		t.Fatal("joined rooms do not expire")
	}
	r.Delete("d")
	if r.Exists("d") {
		t.Fatal("deleted room must be gone")
	}
	// Expired entries never looked up again still free their slots at the cap,
	// and joined rooms stop counting as pending.
	_ = r.Create("e", Consumer)
	_ = r.Create("f", Consumer)
	now = now.Add(11 * time.Minute)
	if err := r.Create("g", Consumer); err != nil {
		t.Fatalf("expired slots not reclaimed: %v", err)
	}
	r.Joined("g")
	_ = r.Create("h", Consumer)
	if err := r.Create("i", Consumer); err != nil {
		t.Fatalf("joined room still counted as pending: %v", err)
	}
}

func createServer() (*Rooms, *Handlers) {
	rooms := NewRooms(time.Minute, 10)
	r := NewResolver("latch.app", []Customer{{Slug: "acme", Name: "Acme Co"}})
	return rooms, &Handlers{Resolver: r, Meta: rooms, Rooms: rooms}
}

func post(h *Handlers, host, ctype, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "http://"+host+"/api/rooms", strings.NewReader(body))
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	rec := httptest.NewRecorder()
	h.ServeCreateRoom(rec, req)
	return rec
}

func TestCreateRoomDerivesTierFromHostOnly(t *testing.T) {
	rooms, h := createServer()
	if rec := post(h, "acme.latch.app", "application/json", `{"roomId":"ent1"}`); rec.Code != 201 || !strings.Contains(rec.Body.String(), `"tier":"enterprise"`) {
		t.Fatalf("customer host: %d %s", rec.Code, rec.Body)
	}
	if rec := post(h, "latch.app", "application/json", `{"roomId":"con1"}`); rec.Code != 201 || !strings.Contains(rec.Body.String(), `"tier":"consumer"`) {
		t.Fatalf("apex host: %d %s", rec.Code, rec.Body)
	}
	if tier, _ := rooms.Tier("ent1"); tier != Enterprise {
		t.Fatal("registry must hold the host-derived tier")
	}
}

func TestCreateRoomRejects(t *testing.T) {
	_, h := createServer()
	cases := []struct {
		name, ctype, body string
		want              int
	}{
		{"client-supplied tier", "application/json", `{"roomId":"x1","tier":"enterprise"}`, 400},
		{"bad locator", "application/json", `{"roomId":"bad id"}`, 400},
		{"not json", "application/json", `nope`, 400},
		{"wrong content type", "text/plain", `{"roomId":"x1"}`, 415},
		{"no content type", "", `{"roomId":"x1"}`, 415},
	}
	for _, c := range cases {
		if got := post(h, "latch.app", c.ctype, c.body).Code; got != c.want {
			t.Errorf("%s: got %d want %d", c.name, got, c.want)
		}
	}
	post(h, "latch.app", "application/json", `{"roomId":"dup"}`)
	if got := post(h, "acme.latch.app", "application/json", `{"roomId":"dup"}`).Code; got != 409 {
		t.Errorf("duplicate must 409, got %d (no tier change)", got)
	}
}

// The creation budget is the server's, not a caller's: the request carries
// nothing that ties it to who sent it, and after the burst every caller waits.
func TestCreateRoomServerWideBudget(t *testing.T) {
	rooms, h := createServer()
	rooms.maxPending = 10 * createBurst // the pending cap is not what this tests
	at := time.Unix(1_700_000_000, 0)
	rooms.now = func() time.Time { return at }
	for i := 0; i < createBurst; i++ {
		body := fmt.Sprintf(`{"roomId":"b%d"}`, i)
		if rec := post(h, "latch.app", "application/json", body); rec.Code != 201 {
			t.Fatalf("create %d: got %d want 201", i, rec.Code)
		}
	}
	if rec := post(h, "latch.app", "application/json", `{"roomId":"over"}`); rec.Code != 429 {
		t.Fatalf("past the burst: got %d want 429", rec.Code)
	}
	if _, err := rooms.CreateFor("direct", Consumer); err != ErrBusy {
		t.Fatalf("the budget is shared by every caller: got %v want ErrBusy", err)
	}
	at = at.Add(createRefill)
	if rec := post(h, "latch.app", "application/json", `{"roomId":"later"}`); rec.Code != 201 {
		t.Fatalf("after one refill: got %d want 201", rec.Code)
	}
}
