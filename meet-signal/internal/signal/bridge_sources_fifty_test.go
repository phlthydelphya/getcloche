package signal

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Slice 7 kit step 2: the per-receiver slot table read from JVB's
// AudioSourcesMap / VideoSourcesMap. The frames below use the wire format
// recorded in the kit (step 1 finding 2).

func videoMap(entries ...string) []byte {
	return []byte(`{"colibriClass":"VideoSourcesMap","mappedSources":[` + strings.Join(entries, ",") + `]}`)
}

func audioMap(entries ...string) []byte {
	return []byte(`{"colibriClass":"AudioSourcesMap","mappedSources":[` + strings.Join(entries, ",") + `]}`)
}

func vsrc(owner string, ssrc uint32) string {
	return fmt.Sprintf(`{"source":"%s-v0","owner":"%s","ssrc":%d,"rtx":%d,"videoType":"CAMERA"}`, owner, owner, ssrc, ssrc+1)
}

func asrc(owner string, ssrc uint32) string {
	return fmt.Sprintf(`{"source":"%s-a0","owner":"%s","ssrc":%d}`, owner, owner, ssrc)
}

func owners(srcs []BridgeSource) string {
	var out []string
	for _, s := range srcs {
		out = append(out, fmt.Sprintf("%d=%s", s.SSRC, s.Owner))
	}
	return strings.Join(out, " ")
}

func TestBridgeSourcesTrackEachSlotsCurrentOwner(t *testing.T) {
	var s BridgeSources
	// Two pooled video SSRCs (ssrc-limit 2), three senders: the bridge moves
	// SSRC 100 from bob to dave (finding 4).
	if !s.Apply("m", "alice", videoMap(vsrc("bob", 100), vsrc("carol", 200))) {
		t.Fatal("first map reported no change")
	}
	if !s.Apply("m", "alice", videoMap(vsrc("dave", 100))) {
		t.Fatal("an owner change on a held SSRC reported no change")
	}
	_, video := s.Slots("m", "alice")
	if got, want := owners(video), "100=dave 200=carol"; got != want {
		t.Fatalf("video slots %q, want %q", got, want)
	}
	if video[0].Source != "dave-v0" || video[0].VideoType != "CAMERA" || video[0].RTX != 101 {
		t.Fatalf("slot 100 = %+v", video[0])
	}
	// The same map again changes nothing (no renegotiation trigger).
	if s.Apply("m", "alice", videoMap(vsrc("dave", 100))) {
		t.Error("a repeated map reported a change")
	}

	// A source that moves to another SSRC leaves its old one: one SSRC per source.
	s.Apply("m", "alice", videoMap(vsrc("carol", 300)))
	if _, video = s.Slots("m", "alice"); owners(video) != "100=dave 300=carol" {
		t.Errorf("after carol moved: %q", owners(video))
	}

	// Audio is its own table; frequent owner changes keep the slot count.
	for i := 0; i < 200; i++ {
		who := []string{"bob", "carol", "dave"}[i%3]
		s.Apply("m", "alice", audioMap(asrc(who, uint32(10+i%2))))
	}
	audio, _ := s.Slots("m", "alice")
	if len(audio) != 2 {
		t.Errorf("audio slots %q, want 2 SSRCs after 200 reassignments", owners(audio))
	}

	// An entry with no owner clears its SSRC.
	s.Apply("m", "alice", videoMap(`{"source":"","owner":"","ssrc":300}`))
	if _, video = s.Slots("m", "alice"); owners(video) != "100=dave" {
		t.Errorf("after clearing 300: %q", owners(video))
	}
}

func TestBridgeSourcesAreKeptPerReceiverAndDropped(t *testing.T) {
	var s BridgeSources
	// Each receiver gets its own SSRC numbers for the same source (finding 2).
	s.Apply("m", "alice", videoMap(vsrc("bob", 100)))
	s.Apply("m", "carol", videoMap(vsrc("bob", 555)))
	if _, v := s.Slots("m", "alice"); owners(v) != "100=bob" {
		t.Errorf("alice: %q", owners(v))
	}
	if _, v := s.Slots("m", "carol"); owners(v) != "555=bob" {
		t.Errorf("carol: %q", owners(v))
	}
	if _, v := s.Slots("other-meeting", "alice"); v != nil {
		t.Errorf("another meeting's alice sees %q", owners(v))
	}
	s.Drop("m", "alice")
	if a, v := s.Slots("m", "alice"); a != nil || v != nil {
		t.Error("a dropped receiver still has a table")
	}
	if _, v := s.Slots("m", "carol"); owners(v) != "555=bob" {
		t.Error("dropping alice touched carol")
	}
}

func TestBridgeSourcesIgnoreOtherFramesAndStayBounded(t *testing.T) {
	var s BridgeSources
	for _, f := range []string{
		`{"colibriClass":"ServerHello","version":"x"}`,
		`{"colibriClass":"ForwardedSources","forwardedSources":["bob-v0"]}`,
		`{"colibriClass":"DominantSpeakerEndpointChangeEvent","dominantSpeakerEndpoint":"bob"}`,
		`not json`,
		`{"colibriClass":"VideoSourcesMap","mappedSources":[{"source":"bob-v0","owner":"bob","ssrc":0}]}`,
	} {
		if s.Apply("m", "alice", []byte(f)) {
			t.Errorf("%s changed the table", f)
		}
	}
	var entries []string
	for i := 0; i < maxBridgeSSRCs+50; i++ {
		entries = append(entries, vsrc(fmt.Sprintf("p%d", i), uint32(1000+i)))
	}
	s.Apply("m", "alice", videoMap(entries...))
	if _, v := s.Slots("m", "alice"); len(v) != maxBridgeSSRCs {
		t.Errorf("table holds %d video SSRCs, want the cap %d", len(v), maxBridgeSSRCs)
	}
}

// The proxy feeds every source map it relays into the table, still relays
// the frame, and drops the receiver's table when the channel closes.
func TestBridgeProxyFillsAndDropsTheReceiversTable(t *testing.T) {
	frames := [][]byte{
		[]byte(`{"colibriClass":"ServerHello"}`),
		videoMap(vsrc("bob", 100)),
		audioMap(asrc("bob", 10)),
	}
	jvb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := upgradeWS(w, r)
		if err != nil {
			return
		}
		defer c.Close()
		for _, f := range frames {
			c.WriteMessage(websocket.TextMessage, f)
		}
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer jvb.Close()
	now := time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC)
	p := &BridgeProxy{
		Secret:     []byte("bridge-secret-for-tests"),
		Now:        func() time.Time { return now },
		BridgeAddr: jvb.Listener.Addr().String(),
		Upstream:   func(string, string) string { return "ws" + strings.TrimPrefix(jvb.URL, "http") + "/colibri-ws/x/alice" },
		Sources:    &BridgeSources{},
	}
	srv := httptest.NewServer(p)
	defer srv.Close()

	c, _, err := dialCore("ws"+strings.TrimPrefix(srv.URL, "http")+"/bridge?token="+url.QueryEscape(p.MintToken("m", "alice")), nil)
	if err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	for i, want := range frames {
		_, got, err := c.ReadMessage()
		if err != nil || string(got) != string(want) {
			t.Fatalf("frame %d: %q, %v; want %q", i, got, err, want)
		}
	}
	audio, video := p.Sources.Slots("m", "alice")
	if owners(audio) != "10=bob" || owners(video) != "100=bob" {
		t.Fatalf("table audio %q video %q", owners(audio), owners(video))
	}
	c.Close()
	for deadline := time.Now().Add(3 * time.Second); ; {
		if a, v := p.Sources.Slots("m", "alice"); a == nil && v == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the receiver's table outlived its bridge channel")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// The upstream is dialed before the client is upgraded: no bridge channel
// for the endpoint is a 404, a bridge that is down is a 502, and a URL that
// is not ws:// or not the configured private address is never dialed.
func TestBridgeProxyRefusesWithoutAnUpstream(t *testing.T) {
	now := time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		addr, upstream string
		want           int
	}{
		"no channel":   {"127.0.0.1:1", "", http.StatusNotFound},
		"bridge down":  {"127.0.0.1:1", "ws://127.0.0.1:1/colibri-ws/x/alice", http.StatusBadGateway},
		"wss upstream": {"127.0.0.1:1", "wss://127.0.0.1:1/colibri-ws/x/alice", http.StatusBadGateway},
		"http":         {"127.0.0.1:1", "http://127.0.0.1:1/colibri-ws/x/alice", http.StatusBadGateway},
		"no addr":      {"", "ws://127.0.0.1:1/colibri-ws/x/alice", http.StatusBadGateway},
	} {
		p := &BridgeProxy{
			Secret:     []byte("bridge-secret-for-tests"),
			Now:        func() time.Time { return now },
			BridgeAddr: tc.addr,
			Upstream:   func(string, string) string { return tc.upstream },
		}
		srv := httptest.NewServer(p)
		resp, err := http.Get(srv.URL + "/bridge?token=" + url.QueryEscape(p.MintToken("m", "alice")))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		srv.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("%s: status %d, want %d", name, resp.StatusCode, tc.want)
		}
	}
}

// BRIDGE-1: the dial helper dials only the configured private colibri-ws.
// Every refusal below happens before any connection is attempted.
func TestBridgeDialOnlyReachesTheConfiguredPrivateAddress(t *testing.T) {
	jvb := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("dialed %s", r.URL)
	}))
	defer jvb.Close()
	addr := jvb.Listener.Addr().String()
	for _, tc := range []struct{ addr, url string }{
		{addr, "wss://" + addr + "/colibri-ws/x/a"},
		{addr, "http://" + addr + "/colibri-ws/x/a"},
		{addr, "ws://" + addr + "/ws"},                                       // not colibri-ws
		{addr, "ws://u:p@" + addr + "/colibri-ws/x/a"},                       // user info
		{addr, "ws://127.0.0.2:1/colibri-ws/x/a"},                            // another host
		{addr, "ws://localhost:8443/colibri-ws/x/a"},                         // the image's second URL
		{"", "ws://" + addr + "/colibri-ws/x/a"},                             // nothing configured
		{"jvb.example.com:9090", "ws://jvb.example.com:9090/colibri-ws/x/a"}, // dotted name
		{"203.0.113.7:9090", "ws://203.0.113.7:9090/colibri-ws/x/a"},         // public IP
		{"localhost:9090", "ws://localhost:9090/colibri-ws/x/a"},
		{"jvb", "ws://jvb/colibri-ws/x/a"}, // no port
	} {
		if c, err := dialBridge(tc.addr, tc.url); err == nil {
			c.Close()
			t.Errorf("dialBridge(%q, %q) dialed", tc.addr, tc.url)
		}
	}
	for _, ok := range []string{"jvb:9090", "127.0.0.1:9090", "[fd00::5]:9090", "[::1]:9090"} {
		if !privateBridgeAddr(ok) {
			t.Errorf("privateBridgeAddr(%q) = false", ok)
		}
	}
}

func TestColibriClassRefusesAmbiguousFrames(t *testing.T) {
	for frame, want := range map[string]string{
		`{"colibriClass":"EndpointStats","bitrate":{}}`:                       "EndpointStats",
		`{"colibriClass":"EndpointMessage","colibriClass":"EndpointStats"}`:   "",
		`{"colibriClass":"EndpointStats"} {"colibriClass":"EndpointMessage"}`: "",
		`[{"colibriClass":"EndpointStats"}]`:                                  "",
		`{"colibriClass":7}`:                                                  "",
		`{"colibriClass":"EndpointStats"`:                                     "",
	} {
		if got := colibriClass([]byte(frame)); got != want {
			t.Errorf("colibriClass(%s) = %q, want %q", frame, got, want)
		}
	}
}
