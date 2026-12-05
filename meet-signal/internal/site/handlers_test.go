package site

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testServer(meta Meta) http.Handler {
	r := NewResolver("latch.app", []Customer{{Slug: "acme", Name: "Acme Co"}})
	h := &Handlers{Resolver: r, Meta: meta}
	mux := http.NewServeMux()
	h.Register(mux)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
	return HostGate(r, mux)
}

func get(t *testing.T, h http.Handler, method, url string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, url, nil))
	return rec
}

func TestConfig(t *testing.T) {
	h := testServer(NewMemoryMeta())
	apex := get(t, h, "GET", "http://latch.app/api/config")
	if apex.Code != 200 || !strings.Contains(apex.Body.String(), `"tier":"consumer"`) || !strings.Contains(apex.Body.String(), `"capabilities":[]`) {
		t.Fatalf("apex: %d %s", apex.Code, apex.Body)
	}
	if apex.Header().Get("Cache-Control") != "no-store" {
		t.Error("config must be no-store")
	}
	cust := get(t, h, "GET", "http://acme.latch.app/api/config")
	if cust.Code != 200 || !strings.Contains(cust.Body.String(), `"tier":"enterprise"`) || !strings.Contains(cust.Body.String(), `"name":"Acme Co"`) {
		t.Fatalf("customer: %d %s", cust.Code, cust.Body)
	}
	if get(t, h, "POST", "http://latch.app/api/config").Code != http.StatusMethodNotAllowed {
		t.Error("POST must be 405")
	}
}

func TestHostGateFailsClosed(t *testing.T) {
	h := testServer(NewMemoryMeta())
	for _, path := range []string{"/", "/api/config", "/ws", "/abc123"} {
		if got := get(t, h, "GET", "http://globex.latch.app"+path).Code; got != 404 {
			t.Errorf("%s on invalid host = %d, want 404", path, got)
		}
	}
	if get(t, h, "GET", "http://globex.latch.app/healthz").Code != 200 {
		t.Error("healthz must stay reachable")
	}
}

func TestRoomMeta(t *testing.T) {
	meta := NewMemoryMeta()
	meta.Set("ent-room", Enterprise)
	h := testServer(meta)
	if get(t, h, "GET", "http://latch.app/api/rooms/unknown/meta").Code != 404 {
		t.Error("unknown room must 404, not default to consumer")
	}
	rec := get(t, h, "GET", "http://latch.app/api/rooms/ent-room/meta")
	if !strings.Contains(rec.Body.String(), `"tier":"enterprise"`) || rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("seeded tier: %s %v", rec.Body, rec.Header())
	}
	if get(t, h, "GET", "http://latch.app/api/rooms/bad%20id/meta").Code != 404 {
		t.Error("malformed id must 404")
	}
}
