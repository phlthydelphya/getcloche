package signal

import (
	"crypto/fips140"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Failing-first gates for threat T6 (framework §4): bridge channel abuse.
// Controls (§3.3): a token-bound proxy with a client->bridge message allowlist;
// colibri-ws stays unpublished. RED by design until P-1:
//
//	go test -run Bridge ./internal/signal/

const bridgeTTL = 60 * time.Second // §3.3

// fakeColibri stands in for one JVB colibri-ws on the private network and
// records what reaches it.
type fakeColibri struct {
	srv   *httptest.Server
	dials atomic.Int32
	path  atomic.Value // string
	got   chan string
}

func newFakeColibri(t *testing.T) *fakeColibri {
	f := &fakeColibri{got: make(chan string, 16)}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.dials.Add(1)
		f.path.Store(r.URL.Path)
		// FIPS-01 D3(a): the RFC 6455 SHA-1 handshake checksum runs outside the
		// validated module. One statement, no-op unless fips140=only.
		var c *websocket.Conn
		var err error
		fips140.WithoutEnforcement(func() { c, err = upgrader.Upgrade(w, r, nil) })
		if err != nil {
			return
		}
		defer c.Close()
		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				return
			}
			f.got <- string(data)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func newBridge(f *fakeColibri, secret string, now *time.Time) *BridgeProxy {
	return &BridgeProxy{
		Secret: []byte(secret),
		Now:    func() time.Time { return *now },
		// BRIDGE-1: the proxy dials only this one private host:port.
		BridgeAddr: f.srv.Listener.Addr().String(),
		Upstream: func(meetingID, endpointID string) string {
			return "ws" + strings.TrimPrefix(f.srv.URL, "http") + "/colibri-ws/" + meetingID + "/" + endpointID
		},
	}
}

func TestBridgeRefusesMissingBadOrExpiredTokens(t *testing.T) {
	f := newFakeColibri(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	p := newBridge(f, "bridge-secret-one", &now)
	srv := httptest.NewServer(p)
	defer srv.Close()

	valid := p.MintToken("meeting-1", "alice")
	foreign := newBridge(f, "bridge-secret-two", &now).MintToken("meeting-1", "alice")
	// Change one character mid-token: a trailing base64 character can carry only
	// padding bits, so changing it may not change the decoded bytes.
	tampered := valid
	if i := len(valid) / 2; len(valid) > 0 {
		swap := byte('A')
		if valid[i] == 'A' {
			swap = 'B'
		}
		tampered = valid[:i] + string(swap) + valid[i+1:]
	}
	status := func(query string) int {
		t.Helper()
		resp, err := http.Get(srv.URL + "/bridge" + query)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	for name, query := range map[string]string{
		"no token":         "",
		"empty token":      "?token=",
		"garbage":          "?token=not-a-token",
		"another secret":   "?token=" + url.QueryEscape(foreign),
		"one char changed": "?token=" + url.QueryEscape(tampered),
	} {
		if got := status(query); got != http.StatusUnauthorized {
			t.Errorf("%s: status %d, want 401", name, got)
		}
	}
	now = now.Add(bridgeTTL + time.Second)
	if got := status("?token=" + url.QueryEscape(valid)); got != http.StatusUnauthorized {
		t.Errorf("expired token: status %d, want 401", got)
	}
	// Enforcement: a refused token never reaches colibri-ws.
	if n := f.dials.Load(); n != 0 {
		t.Errorf("refused tokens opened %d colibri-ws connections", n)
	}
}

func TestBridgeRelaysOnlyAllowlistedClientMessages(t *testing.T) {
	f := newFakeColibri(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	p := newBridge(f, "bridge-secret-one", &now)
	srv := httptest.NewServer(p)
	defer srv.Close()

	token := p.MintToken("meeting-1", "alice")
	c, _, err := dialCore("ws"+strings.TrimPrefix(srv.URL, "http")+"/bridge?token="+url.QueryEscape(token), nil)
	if err != nil {
		t.Fatalf("a fresh token did not open the bridge: %v", err)
	}
	defer c.Close()

	const (
		constraints = `{"colibriClass":"ReceiverVideoConstraints","constraints":{}}`
		stats       = `{"colibriClass":"EndpointStats","bitrate":{}}`
		sentinel    = `{"colibriClass":"ReceiverVideoConstraints","lastN":0}`
	)
	for _, msg := range []string{
		`{"colibriClass":"EndpointMessage","to":"bob","msgPayload":{}}`, // relays to another endpoint
		constraints,
		`{"colibriClass":"SelectedEndpointsChangedEvent","selectedEndpoints":["bob"]}`,
		`{"colibriClass":"receivervideoconstraints","constraints":{}}`, // exact match only
		`not json`,
		stats,
		`{"colibriClass":"LastNChangedEvent","lastN":50}`,
		sentinel, // allowlisted and last: everything relayed arrives before it
	} {
		if err := c.WriteMessage(websocket.TextMessage, []byte(msg)); err != nil {
			t.Fatal(err)
		}
	}
	var relayed []string
	for timeout := time.After(3 * time.Second); len(relayed) == 0 || relayed[len(relayed)-1] != sentinel; {
		select {
		case m := <-f.got:
			relayed = append(relayed, m)
		case <-timeout:
			t.Fatalf("sentinel never reached colibri-ws; relayed %q", relayed)
		}
	}
	if want := []string{constraints, stats, sentinel}; strings.Join(relayed, "\n") != strings.Join(want, "\n") {
		t.Errorf("relayed %q, want only the allowlisted %q", relayed, want)
	}
	// The token names one endpoint; the proxy opens that endpoint's colibri-ws.
	if path, _ := f.path.Load().(string); path != "/colibri-ws/meeting-1/alice" {
		t.Errorf("proxied to %q, want the token's endpoint", path)
	}
}
