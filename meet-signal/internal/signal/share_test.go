package signal

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"latch.local/meet-signal/internal/focus"
)

// SCREEN-01 server tests (design docs/design/2026-09-27-screen-01.md, section 4).

// jvbCall is one Colibri2 request as the fake JVB received it.
type jvbCall struct {
	Method string
	Body   focus.ConferenceModify
}

// fakeJVB stands in for JVB's private Colibri2 REST API and records every
// request. Endpoint creates get a transport back; everything else gets 200.
type fakeJVB struct {
	srv   *httptest.Server
	mu    sync.Mutex
	calls []jvbCall
	// hold, when set, runs on every request after it is recorded and before
	// the reply; a test blocks in it to hold a call at the bridge.
	hold func(jvbCall)
	// fail, when set and true for a call, answers it 500.
	fail func(jvbCall) bool
	// inflight counts calls in flight per endpoint; overlaps records each
	// endpoint that ever had two at once (2.4 item 2 allows one).
	inflight map[string]int
	overlaps map[string]int
}

// overlapped reports how often id had two JVB calls in flight at once.
func (f *fakeJVB) overlapped(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.overlaps[id]
}

// kinds lists what the fake JVB received for endpoint id, in arrival order:
// "create", "accept" (an AcceptAnswer or sync PATCH), "expire".
func (f *fakeJVB) kinds(id string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		for _, ep := range c.Body.Endpoints {
			switch {
			case ep.ID != id:
			case ep.Create:
				out = append(out, "create")
			case ep.Expire:
				out = append(out, "expire")
			default:
				out = append(out, "accept")
			}
		}
	}
	return out
}

// accepts counts the AcceptAnswer PATCHes the fake JVB received for id.
func (f *fakeJVB) accepts(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		for _, ep := range c.Body.Endpoints {
			if ep.ID == id && !ep.Create && !ep.Expire && ep.Transport != nil {
				n++
			}
		}
	}
	return n
}

func newFakeJVB(t *testing.T) *fakeJVB {
	t.Helper()
	f := &fakeJVB{inflight: map[string]int{}, overlaps: map[string]int{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body focus.ConferenceModify
		if err := json.Unmarshal(raw, &body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		call := jvbCall{Method: r.Method, Body: body}
		f.mu.Lock()
		f.calls = append(f.calls, call)
		for _, ep := range body.Endpoints {
			if f.inflight[ep.ID]++; f.inflight[ep.ID] > 1 {
				f.overlaps[ep.ID]++
			}
		}
		hold := f.hold
		f.mu.Unlock()
		defer func() {
			f.mu.Lock()
			for _, ep := range body.Endpoints {
				f.inflight[ep.ID]--
			}
			f.mu.Unlock()
		}()
		if hold != nil {
			hold(call)
		}
		f.mu.Lock()
		fail := f.fail
		f.mu.Unlock()
		if fail != nil && fail(call) {
			http.Error(w, "fake JVB failure", http.StatusInternalServerError)
			return
		}
		var resp focus.ConferenceModified
		for _, ep := range body.Endpoints {
			if !ep.Create {
				continue
			}
			resp.Endpoints = append(resp.Endpoints, struct {
				ID        string                   `json:"id"`
				Transport *focus.EndpointTransport `json:"transport"`
			}{ID: ep.ID, Transport: &focus.EndpointTransport{Transport: &focus.IceUdpTransport{
				UFrag: "jvb-" + ep.ID, Pwd: "jvbpwd-" + ep.ID,
				Fingerprints: []focus.Fingerprint{{Hash: "sha-256", Fingerprint: "AA:BB", Setup: "actpass"}},
			}}})
		}
		json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

// shareHub is testHub with the focus pointed at a fake JVB.
func shareHub(t *testing.T, f *fakeJVB) *Hub {
	t.Helper()
	h := NewHub(focus.NewClient(f.srv.URL), log.New(io.Discard, "", 0))
	h.onRoomCreated = func(r *Room) { initTestInvite(r) }
	return h
}

// answerSDP is a browser answer for the camera pair with one SSRC each.
func answerSDP(audio, video uint32) string {
	return strings.Join([]string{
		"v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0",
		"a=ice-ufrag:uf", "a=ice-pwd:pwpwpwpwpwpwpwpwpwpwpwpw", "a=fingerprint:sha-256 11:22", "a=setup:active",
		"m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:audio", "a=recvonly", fmt.Sprintf("a=ssrc:%d cname:c", audio),
		"m=video 9 UDP/TLS/RTP/SAVPF 100", "a=mid:video", "a=recvonly", fmt.Sprintf("a=ssrc:%d cname:c", video),
		"",
	}, "\r\n")
}

// mediaMember readies one direct joiner, runs media-join against the fake JVB
// and returns it with its offer pending.
func mediaMember(t *testing.T, h *Hub, room, id string) *Member {
	t.Helper()
	m, refusal := h.register(room, id, "")
	if m == nil {
		t.Fatalf("%s refused at the door: %q", id, refusal)
	}
	h.rooms[room].KeyPackages[m.ID] = "a2V5"
	if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("%s ready: %v", id, err)
	}
	if err := h.handle(m, &Message{Type: TypeMediaJoin}); err != nil {
		t.Fatalf("%s media-join: %v", id, err)
	}
	return m
}

// rawMessages drains m's queue and returns each frame as raw JSON.
func rawMessages(m *Member) []string {
	var out []string
	for len(m.send) > 0 {
		out = append(out, string(<-m.send))
	}
	return out
}

// T-G5, fresh-joiner case [rev 7.7, G2]: the Member literal in register gives
// a joiner no share slot, before and after ready and after media-join. (The
// offer and PATCH clauses of T-G5 join this test at steps 3 and 8.)
func TestFreshJoinerHoldsNoShareSlot(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	m, refusal := h.register("room", "alice", "")
	if m == nil {
		t.Fatalf("alice refused at the door: %q", refusal)
	}
	if m.shareSlot != -1 {
		t.Fatalf("fresh joiner shareSlot = %d, want -1", m.shareSlot)
	}
	h.rooms["room"].KeyPackages[m.ID] = "a2V5"
	if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("ready: %v", err)
	}
	if err := h.handle(m, &Message{Type: TypeMediaJoin}); err != nil {
		t.Fatalf("media-join: %v", err)
	}
	if m.shareSlot != -1 {
		t.Fatalf("after ready and media-join shareSlot = %d, want -1", m.shareSlot)
	}

	// Its answer carries idle share SSRCs (an idle sendonly sa/sv can carry
	// them, T-C1); it is still in no s<i> of another member's offer.
	m.answer = &focus.AnswerInfo{AudioSSRC: 11, VideoSSRCs: []uint32{12}, ShareAudioSSRC: 13, ShareVideoSSRCs: []uint32{14}}
	m.negotiating = false
	bob := mediaMember(t, h, "room", "bob")
	offer := lastOffer(t, bob)
	if !strings.Contains(offer, "a=ssrc:11 msid:alice alice-audio") {
		t.Fatal("bob's offer lacks alice's camera: the test is void")
	}
	if strings.Contains(offer, "alice.share") || strings.Contains(offer, "a=ssrc:13 ") || strings.Contains(offer, "a=ssrc:14 ") {
		t.Fatal("a fresh joiner's share sources are in another member's offer")
	}
}

// lastOffer drains m's queue and returns the SDP of the last offer in it.
func lastOffer(t *testing.T, m *Member) string {
	t.Helper()
	var sdp string
	for _, raw := range rawMessages(m) {
		var msg Message
		if err := json.Unmarshal([]byte(raw), &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == TypeOffer {
			sdp = msg.SDP
		}
	}
	if sdp == "" {
		t.Fatalf("%s got no offer", m.ID)
	}
	return sdp
}

// section returns the offer's media section with the given mid.
func section(offer, mid string) string {
	for _, s := range strings.Split(offer, "m=")[1:] {
		if strings.Contains(s, "a=mid:"+mid+"\r\n") {
			return s
		}
	}
	return ""
}

// Step 3 (2.3, "Offer"): offerLocked fills s<i> from the member whose
// shareSlot == i and whose answer carries share SSRCs, under <id>.share; a
// member with share SSRCs but no slot, and a slot holder with no share SSRCs,
// fill nothing; nobody is offered their own share.
func TestOfferFillsShareSlotFromItsHolder(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	alice := mediaMember(t, h, "room", "alice")
	bob := mediaMember(t, h, "room", "bob")
	carol := mediaMember(t, h, "room", "carol")
	dave := mediaMember(t, h, "room", "dave")
	bob.answer = &focus.AnswerInfo{AudioSSRC: 21, VideoSSRCs: []uint32{22}, ShareAudioSSRC: 23, ShareVideoSSRCs: []uint32{24}}
	bob.shareSlot = 1
	carol.answer = &focus.AnswerInfo{AudioSSRC: 31, VideoSSRCs: []uint32{32}, ShareAudioSSRC: 33, ShareVideoSSRCs: []uint32{34}}
	dave.answer = &focus.AnswerInfo{AudioSSRC: 41, VideoSSRCs: []uint32{42}}
	dave.shareSlot = 0
	for _, m := range []*Member{alice, bob, carol, dave} {
		m.negotiating = false
		drain(m)
	}
	room := h.rooms["room"]
	room.MediaRevision++
	h.mu.Lock()
	h.refreshOffersLocked(room)
	h.mu.Unlock()

	offer := lastOffer(t, alice)
	if s := section(offer, "s1a"); !strings.Contains(s, "a=ssrc:23 msid:bob.share bob.share-audio\r\n") {
		t.Fatalf("s1a does not carry bob's share audio:\n%s", s)
	}
	if s := section(offer, "s1v"); !strings.Contains(s, "a=ssrc:24 msid:bob.share bob.share-video\r\n") {
		t.Fatalf("s1v does not carry bob's share video:\n%s", s)
	}
	for _, mid := range []string{"s0a", "s0v"} {
		if strings.Contains(section(offer, mid), "a=ssrc:") {
			t.Fatalf("%s carries a source, but its holder dave answered no share SSRCs", mid)
		}
	}
	if strings.Contains(offer, "carol.share") || strings.Contains(offer, "a=ssrc:33 ") {
		t.Fatal("carol holds no share slot, yet her share sources are offered")
	}
	if own := lastOffer(t, bob); strings.Contains(own, "bob.share") {
		t.Fatal("bob is offered his own share")
	}
}

// T-G8 [R2-3]: media-ready carries shareSlots equal to Limits.ShareSlots, and
// omits it at 0.
func TestMediaReadyAnnouncesShareSlots(t *testing.T) {
	for _, tc := range []struct {
		slots int
		want  string // the substring media-ready must carry, or "" for absent
	}{{2, `"shareSlots":2`}, {0, ""}} {
		t.Run(fmt.Sprintf("ShareSlots=%d", tc.slots), func(t *testing.T) {
			h := shareHub(t, newFakeJVB(t))
			h.limits.ShareSlots = tc.slots
			m := mediaMember(t, h, "room", "alice")
			drain(m)
			if err := h.handle(m, &Message{Type: TypeAnswer, SDP: answerSDP(1111, 2222)}); err != nil {
				t.Fatalf("answer: %v", err)
			}
			var ready string
			for _, raw := range rawMessages(m) {
				if strings.Contains(raw, `"type":"media-ready"`) {
					ready = raw
				}
			}
			if ready == "" {
				t.Fatal("no media-ready after an accepted answer")
			}
			if tc.want != "" && !strings.Contains(ready, tc.want) {
				t.Fatalf("media-ready = %s, want %s", ready, tc.want)
			}
			if tc.want == "" && strings.Contains(ready, "shareSlots") {
				t.Fatalf("media-ready = %s, want shareSlots omitted at 0", ready)
			}
		})
	}
}
