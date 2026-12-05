package signal

import (
	"crypto/fips140"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// fipsOnly reports whether the run is the fips140=only gate.
func fipsOnly() bool { return strings.Contains(os.Getenv("GODEBUG"), "fips140=only") }

// Test 5, helper arm: under fips140=only, enforcement is back on right after
// the helper returns, and right after the server's wrapped Upgrade returns
// (the wraps did not leak). The server side is checked from a handler that
// runs after ServeWS has returned.
func TestDialHelperLeavesEnforcementOn(t *testing.T) {
	h := testHub()
	serverSide := make(chan bool, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeWS(w, r)
		serverSide <- fips140.Enforced()
	}))
	defer srv.Close()

	c, _ := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=enforced&clientId=c1", nil)
	if got := fips140.Enforced(); got != fipsOnly() {
		t.Fatalf("client side: fips140.Enforced() = %v right after the helper returned, want %v", got, fipsOnly())
	}
	c.Close()
	select {
	case got := <-serverSide:
		if got != fipsOnly() {
			t.Fatalf("server side: fips140.Enforced() = %v after ServeWS returned, want %v", got, fipsOnly())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ServeWS did not return after the client closed")
	}
}

// The helper takes ws:// only: a wss:// URL is an error, never a dial.
func TestDialCoreRefusesNonWS(t *testing.T) {
	for _, u := range []string{"wss://127.0.0.1:1/ws", "http://127.0.0.1:1/ws", "127.0.0.1:1"} {
		if c, _, err := dialCore(u, nil); err == nil {
			c.Close()
			t.Fatalf("dialCore(%q) dialed", u)
		}
	}
}
