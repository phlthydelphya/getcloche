package signal

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// P-1, threat T6 (framework §3.3, §4; Slice 7 kit step 2). Mounted by every
// shipped build since Slice 8 (cmd/meet-signal mountBridge).

// BridgeTokenTTL is how long a minted bridge-token opens /bridge (§3.3).
const BridgeTokenTTL = 60 * time.Second

const (
	bridgeClientReadLimit = 64 << 10 // client->bridge frames are small JSON
	bridgeUpReadLimit     = 1 << 20
	bridgeWriteWait       = 10 * time.Second
	// minBridgeSecret is the shortest HMAC key accepted. FIPS 140-only mode
	// panics on keys under 112 bits; a shorter secret refuses every token.
	minBridgeSecret = 16
)

// bridgeClientAllowlist is every colibriClass a client may send to its
// bridge. Matching is exact. ReceiverVideoConstraints only shapes what this
// endpoint receives; EndpointStats only reports on it.
var bridgeClientAllowlist = map[string]bool{
	"ReceiverVideoConstraints": true,
	"EndpointStats":            true,
}

// BridgeProxy serves /bridge?token=…: it checks an HMAC token bound to one
// conference endpoint with a 60 s TTL, then relays that endpoint's colibri-ws
// on the private network, passing only allowlisted client->bridge messages.
// It logs nothing: no token, endpoint or message reaches a log line.
type BridgeProxy struct {
	Secret   []byte
	Now      func() time.Time
	Upstream func(meetingID, endpointID string) string // private colibri-ws URL
	// BridgeAddr is the one host:port the proxy dials: JVB's colibri-ws on
	// the single-host Docker network, for example "jvb:9090" (BRIDGE-1).
	// Empty refuses every dial.
	BridgeAddr string
	// Sources, when set, is fed every bridge->client source map seen on a
	// relayed channel, keyed by that channel's endpoint. The endpoint's entry
	// is dropped when its channel closes.
	Sources *BridgeSources
	// OnChange, when set, runs after a relayed frame changed the endpoint's
	// entry in Sources, holding no proxy or table lock. The hub re-offers or
	// re-labels that receiver from it (Hub.EnablePool). A channel's close drops
	// the entry without calling it: the receiver keeps its last offer.
	OnChange func(meetingID, endpointID string)
}

func (p *BridgeProxy) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func (p *BridgeProxy) mac(payload []byte) []byte {
	m := hmac.New(sha256.New, p.Secret)
	m.Write(payload)
	return m.Sum(nil)
}

// MintToken issues the `bridge-token` for one conference endpoint:
// base64url(meeting "\n" endpoint "\n" expiry) "." base64url(HMAC-SHA256).
// It returns "" when the secret is too short or an ID is not a plain ID.
func (p *BridgeProxy) MintToken(meetingID, endpointID string) string {
	if len(p.Secret) < minBridgeSecret || !idPattern.MatchString(meetingID) || !idPattern.MatchString(endpointID) {
		return ""
	}
	exp := p.now().Add(BridgeTokenTTL).Unix()
	payload := []byte(meetingID + "\n" + endpointID + "\n" + strconv.FormatInt(exp, 10))
	enc := base64.RawURLEncoding
	return enc.EncodeToString(payload) + "." + enc.EncodeToString(p.mac(payload))
}

// checkToken returns the (meeting, endpoint) a valid, unexpired token names.
func (p *BridgeProxy) checkToken(token string) (meetingID, endpointID string, ok bool) {
	if len(p.Secret) < minBridgeSecret {
		return "", "", false
	}
	b64Payload, b64Mac, found := strings.Cut(token, ".")
	if !found {
		return "", "", false
	}
	enc := base64.RawURLEncoding
	payload, err1 := enc.DecodeString(b64Payload)
	mac, err2 := enc.DecodeString(b64Mac)
	if err1 != nil || err2 != nil || !hmac.Equal(mac, p.mac(payload)) {
		return "", "", false
	}
	// Re-encoding must give the token back: no second spelling of one token.
	if enc.EncodeToString(payload) != b64Payload || enc.EncodeToString(mac) != b64Mac {
		return "", "", false
	}
	parts := strings.Split(string(payload), "\n")
	if len(parts) != 3 || !idPattern.MatchString(parts[0]) || !idPattern.MatchString(parts[1]) {
		return "", "", false
	}
	exp, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return "", "", false
	}
	now := p.now()
	// Expired, or valid for longer than one TTL from now: refused.
	if now.Unix() > exp || time.Unix(exp, 0).Sub(now) > BridgeTokenTTL {
		return "", "", false
	}
	return parts[0], parts[1], true
}

// ServeHTTP is /bridge. A missing, malformed, foreign, altered or expired
// token gets 401 before any colibri-ws connection opens. The upstream is
// dialed before the client is upgraded, so a bridge that is down is a 502.
func (p *BridgeProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	meetingID, endpointID, ok := p.checkToken(r.URL.Query().Get("token"))
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	target := ""
	if p.Upstream != nil {
		target = p.Upstream(meetingID, endpointID)
	}
	if target == "" {
		http.Error(w, "no bridge channel", http.StatusNotFound)
		return
	}
	up, err := dialBridge(p.BridgeAddr, target)
	if err != nil {
		http.Error(w, "bridge unavailable", http.StatusBadGateway)
		return
	}
	defer up.Close()
	client, err := upgradeWS(w, r)
	if err != nil {
		return
	}
	defer client.Close()
	if p.Sources != nil {
		defer p.Sources.Drop(meetingID, endpointID)
	}

	client.SetReadLimit(bridgeClientReadLimit)
	up.SetReadLimit(bridgeUpReadLimit)
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.relayDown(up, client, meetingID, endpointID)
	}()
	relayUp(client, up)
	// Either side ending ends both.
	up.Close()
	client.Close()
	<-done
}

// relayUp passes the client's allowlisted text frames to the bridge, in order,
// and drops everything else. It returns when either side fails.
func relayUp(client, up *websocket.Conn) {
	for {
		kind, data, err := client.ReadMessage()
		if err != nil {
			return
		}
		if kind != websocket.TextMessage || !bridgeClientAllowlist[colibriClass(data)] {
			continue
		}
		up.SetWriteDeadline(time.Now().Add(bridgeWriteWait))
		if err := up.WriteMessage(websocket.TextMessage, data); err != nil {
			return
		}
	}
}

// relayDown passes every bridge text frame to the client and feeds the
// source maps into p.Sources.
func (p *BridgeProxy) relayDown(up, client *websocket.Conn, meetingID, endpointID string) {
	for {
		kind, data, err := up.ReadMessage()
		if err != nil {
			return
		}
		if kind != websocket.TextMessage {
			continue
		}
		if p.Sources != nil && p.Sources.Apply(meetingID, endpointID, data) && p.OnChange != nil {
			p.OnChange(meetingID, endpointID)
		}
		client.SetWriteDeadline(time.Now().Add(bridgeWriteWait))
		if err := client.WriteMessage(websocket.TextMessage, data); err != nil {
			return
		}
	}
}

// colibriClass returns a message's colibriClass, or "" when the frame is not
// one JSON object with unique top-level keys and a string colibriClass. A
// duplicated key is refused so the class checked here is the class JVB reads.
func colibriClass(data []byte) string {
	dec := json.NewDecoder(bytes.NewReader(data))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return ""
	}
	seen := map[string]bool{}
	class := ""
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return ""
		}
		key, _ := t.(string)
		if seen[key] {
			return ""
		}
		seen[key] = true
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return ""
		}
		if key == "colibriClass" {
			if json.Unmarshal(v, &class) != nil {
				return ""
			}
		}
	}
	if t, err := dec.Token(); err != nil || t != json.Delim('}') {
		return ""
	}
	if _, err := dec.Token(); err == nil {
		return "" // trailing data after the object
	}
	return class
}

// BridgeSource is what JVB says one rewritten SSRC carries for one receiver
// (kit, step 1 finding 2).
type BridgeSource struct {
	SSRC      uint32 `json:"ssrc"`
	RTX       uint32 `json:"rtx,omitempty"`
	Source    string `json:"source"`
	Owner     string `json:"owner"`
	VideoType string `json:"videoType,omitempty"`
}

// maxBridgeSSRCs caps each receiver's table per kind. JVB's ssrc-limit
// default is 50; anything past this cap is ignored.
const maxBridgeSSRCs = 128

type endpointSources struct {
	audio map[uint32]BridgeSource
	video map[uint32]BridgeSource
}

// BridgeSources is the per-receiver slot table: for each receiving endpoint,
// rewritten SSRC -> the source JVB currently maps onto it. It lives in memory
// only and an endpoint's entry goes when its bridge channel closes.
type BridgeSources struct {
	mu  sync.Mutex
	eps map[string]*endpointSources
}

func bridgeKey(meetingID, endpointID string) string { return meetingID + "/" + endpointID }

// Apply folds one bridge->client frame into the receiver's table and reports
// whether the table changed. Only AudioSourcesMap and VideoSourcesMap are
// read. Each entry sets its SSRC's mapping; a source holds one SSRC at a
// time, so the source's older SSRC, if any, is cleared. An entry with no
// source or no owner clears its SSRC.
func (s *BridgeSources) Apply(meetingID, endpointID string, data []byte) bool {
	var msg struct {
		ColibriClass  string         `json:"colibriClass"`
		MappedSources []BridgeSource `json:"mappedSources"`
	}
	if json.Unmarshal(data, &msg) != nil {
		return false
	}
	if msg.ColibriClass != "AudioSourcesMap" && msg.ColibriClass != "VideoSourcesMap" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.eps == nil {
		s.eps = map[string]*endpointSources{}
	}
	key := bridgeKey(meetingID, endpointID)
	ep := s.eps[key]
	if ep == nil {
		ep = &endpointSources{audio: map[uint32]BridgeSource{}, video: map[uint32]BridgeSource{}}
		s.eps[key] = ep
	}
	table := ep.video
	if msg.ColibriClass == "AudioSourcesMap" {
		table = ep.audio
	}
	changed := false
	for _, src := range msg.MappedSources {
		if src.SSRC == 0 {
			continue
		}
		if src.Source == "" || src.Owner == "" {
			if _, had := table[src.SSRC]; had {
				delete(table, src.SSRC)
				changed = true
			}
			continue
		}
		if old, had := table[src.SSRC]; had && old == src {
			continue
		}
		if _, had := table[src.SSRC]; !had && len(table) >= maxBridgeSSRCs {
			continue
		}
		for ssrc, other := range table {
			if ssrc != src.SSRC && other.Source == src.Source {
				delete(table, ssrc)
			}
		}
		table[src.SSRC] = src
		changed = true
	}
	return changed
}

// Slots returns the receiver's audio and video mappings, each sorted by SSRC.
func (s *BridgeSources) Slots(meetingID, endpointID string) (audio, video []BridgeSource) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ep := s.eps[bridgeKey(meetingID, endpointID)]
	if ep == nil {
		return nil, nil
	}
	return sortedSources(ep.audio), sortedSources(ep.video)
}

// Drop forgets the receiver's table.
func (s *BridgeSources) Drop(meetingID, endpointID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.eps, bridgeKey(meetingID, endpointID))
}

func sortedSources(m map[uint32]BridgeSource) []BridgeSource {
	out := make([]BridgeSource, 0, len(m))
	for _, src := range m {
		out = append(out, src)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SSRC < out[j].SSRC })
	return out
}
