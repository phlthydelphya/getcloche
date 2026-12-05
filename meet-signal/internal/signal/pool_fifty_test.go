package signal

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"latch.local/meet-signal/internal/focus"
)

// Slice 7 kit, step 4: a pooled receiver's offer is built from its own slot
// table, with fixed counts. 12 publishers go into 6 audio and 9 video slots.
//
//	go test -run Pooled ./internal/signal/

const poolPublishers = 12

// pooledRoom seats the receiver "rx" and 12 publishers p01..p12 in one room
// of a pooled hub. Every publisher holds an answer and a media slot at or past
// MediaSlots, which the media-slot offer would index out of range: the pooled
// offer never reads a sender's slot. rx declares page size 8, so 9 video
// slots, and has its first offer.
func pooledRoom(t *testing.T) (*Hub, *Room, *Member, *BridgeProxy) {
	t.Helper()
	h := testHub()
	proxy := &BridgeProxy{Secret: []byte("0123456789abcdef0123456789abcdef"), BridgeAddr: "jvb:9090"}
	h.EnablePool(proxy)
	rx := readyMember(t, h, "rx")
	room := h.rooms["room"]
	for i := 1; i <= poolPublishers; i++ {
		p := readyMember(t, h, pub(i))
		p.endpointID = p.ID
		p.slot = h.limits.MediaSlots + i - 1
		p.answer = &focus.AnswerInfo{AudioSSRC: uint32(100 + i), VideoSSRCs: []uint32{uint32(200 + i)}}
	}
	if room.Members[pub(1)].slot < h.limits.MediaSlots {
		t.Fatal("the fixture must put a publisher past MediaSlots")
	}
	rx.endpointID = rx.ID
	rx.transport = &focus.IceUdpTransport{UFrag: "u", Pwd: "p"}
	drain(rx)
	h.mu.Lock()
	h.declarePageSize(rx, 8)
	h.offerLocked(room, rx)
	h.mu.Unlock()
	return h, room, rx, proxy
}

func pub(i int) string { return fmt.Sprintf("p%02d", i) }

// mapFrame is a bridge->client source map: each entry is ssrc:owner, with the
// camera source name; an empty owner clears that SSRC.
func mapFrame(class string, entries ...string) []byte {
	kind := "a"
	if class == "VideoSourcesMap" {
		kind = "v"
	}
	var mapped []BridgeSource
	for _, e := range entries {
		ssrc, owner, _ := strings.Cut(e, ":")
		n, _ := strconv.Atoi(ssrc)
		src := BridgeSource{SSRC: uint32(n), Owner: owner}
		if owner != "" {
			src.Source = owner + "-" + kind + "0"
			if strings.HasSuffix(owner, "+share") {
				src.Owner = strings.TrimSuffix(owner, "+share")
				src.Source = src.Owner + "-" + kind + "1"
			}
		}
		mapped = append(mapped, src)
	}
	data, _ := json.Marshal(map[string]any{"colibriClass": class, "mappedSources": mapped})
	return data
}

// feed applies one frame the way the proxy's relayDown does.
func feed(h *Hub, room *Room, rx *Member, p *BridgeProxy, frame []byte) {
	if p.Sources.Apply(room.MeetingID, rx.endpointID, frame) && p.OnChange != nil {
		p.OnChange(room.MeetingID, rx.endpointID)
	}
}

type sentToRx struct {
	offers  []string
	pageMap []pageSlot
	maps    int
	tokens  []string
}

func collect(t *testing.T, m *Member) sentToRx {
	t.Helper()
	var out sentToRx
	for len(m.send) > 0 {
		raw := <-m.send
		var msg struct {
			Type  string     `json:"type"`
			SDP   string     `json:"sdp"`
			Token string     `json:"token"`
			Slots []pageSlot `json:"slots"`
		}
		if err := json.Unmarshal(raw, &msg); err != nil {
			t.Fatal(err)
		}
		switch msg.Type {
		case TypeOffer:
			out.offers = append(out.offers, msg.SDP)
		case typePageMap:
			out.pageMap = msg.Slots
			out.maps++
		case typeBridgeToken:
			out.tokens = append(out.tokens, msg.Token)
		}
	}
	return out
}

var (
	pooledAudioMid = regexp.MustCompile(`^r(\d+)a$`)
	pooledVideoMid = regexp.MustCompile(`^r(\d+)v$`)
)

// offerSlots reads an offer's receive mids, in order, and the SSRC each one
// carries (0 for none). It fails the test on a mid with two SSRCs or one SSRC
// on two mids.
func offerSlots(t *testing.T, sdp string) (mids []string, ssrc map[string]uint32) {
	t.Helper()
	ssrc = map[string]uint32{}
	owner := map[uint32]string{}
	mid := ""
	for _, line := range strings.Split(sdp, "\r\n") {
		switch {
		case strings.HasPrefix(line, "a=mid:"):
			mid = strings.TrimPrefix(line, "a=mid:")
			mids = append(mids, mid)
		case strings.HasPrefix(line, "a=ssrc:") && strings.Contains(line, " cname:"):
			n, _ := strconv.ParseUint(strings.Fields(strings.TrimPrefix(line, "a=ssrc:"))[0], 10, 32)
			if ssrc[mid] != 0 {
				t.Fatalf("mid %s carries two SSRCs", mid)
			}
			if other, ok := owner[uint32(n)]; ok {
				t.Fatalf("SSRC %d on mids %s and %s", n, other, mid)
			}
			ssrc[mid], owner[uint32(n)] = uint32(n), mid
		}
	}
	return mids, ssrc
}

// assertCounts checks the fixed counts: 6 audio and 9 video receive mids, the
// share pairs, no index past them, and the BUNDLE group naming every mid.
func assertCounts(t *testing.T, h *Hub, sdp string) map[string]uint32 {
	t.Helper()
	mids, ssrc := offerSlots(t, sdp)
	audio, video := 0, 0
	for _, mid := range mids {
		if g := pooledAudioMid.FindStringSubmatch(mid); g != nil {
			if i, _ := strconv.Atoi(g[1]); i >= focus.PooledAudioSlots {
				t.Errorf("audio mid %s past %d slots", mid, focus.PooledAudioSlots)
			}
			audio++
		}
		if g := pooledVideoMid.FindStringSubmatch(mid); g != nil {
			if i, _ := strconv.Atoi(g[1]); i >= 9 {
				t.Errorf("video mid %s past 9 slots", mid)
			}
			video++
		}
	}
	if audio != 6 || video != 9 {
		t.Errorf("%d audio and %d video receive mids, want 6 and 9", audio, video)
	}
	if want := 4 + 6 + 9 + 2*h.limits.ShareSlots; len(mids) != want {
		t.Errorf("%d mids, want %d", len(mids), want)
	}
	if !strings.Contains(sdp, "a=group:BUNDLE "+strings.Join(mids, " ")+"\r\n") {
		t.Error("BUNDLE group does not list the mids in order")
	}
	return ssrc
}

func twelve(class string, base int, owner func(i int) string) []byte {
	var entries []string
	for i := 1; i <= poolPublishers; i++ {
		entries = append(entries, fmt.Sprintf("%d:%s", base+i, owner(i)))
	}
	return mapFrame(class, entries...)
}

func TestPooledOfferFitsTwelvePublishersIntoSixAudioAndNineVideoSlots(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	ht := holdTimers(h)
	first := collect(t, rx)
	if len(first.offers) != 1 {
		t.Fatalf("%d first offers, want 1", len(first.offers))
	}
	if ssrc := assertCounts(t, h, first.offers[0]); len(ssrc) != 0 {
		t.Errorf("an offer before any source map carries %d SSRCs, want 0: sender SSRCs never reach a pooled offer", len(ssrc))
	}
	rx.negotiating = false // the first answer commits

	feed(h, room, rx, proxy, twelve("AudioSourcesMap", 5000, pub))
	feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, pub))
	commit(h, room, rx) // the video change waited for the audio offer's answer
	ht.flush()          // the page-map window ends: the held labels go
	got := collect(t, rx)
	if len(got.offers) == 0 {
		t.Fatal("a new SSRC in the table sent no offer")
	}
	ssrc := assertCounts(t, h, got.offers[len(got.offers)-1])
	for i := 0; i < 6; i++ {
		if want := uint32(5001 + i); ssrc[fmt.Sprintf("r%da", i)] != want {
			t.Errorf("r%da carries %d, want %d (lowest SSRCs fill the lowest mids)", i, ssrc[fmt.Sprintf("r%da", i)], want)
		}
	}
	for i := 0; i < 9; i++ {
		if want := uint32(6001 + i); ssrc[fmt.Sprintf("r%dv", i)] != want {
			t.Errorf("r%dv carries %d, want %d", i, ssrc[fmt.Sprintf("r%dv", i)], want)
		}
	}
	if len(got.pageMap) != 15 {
		t.Errorf("page-map labels %d slots, want 15", len(got.pageMap))
	}
	for _, s := range got.pageMap {
		if !strings.HasPrefix(s.ClientID, "p") {
			t.Errorf("page-map %s labelled %q", s.Mid, s.ClientID)
		}
	}
}

func TestPooledOwnerChangesRelabelWithoutRenegotiating(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	ht := holdTimers(h)
	rx.negotiating = false
	feed(h, room, rx, proxy, twelve("AudioSourcesMap", 5000, pub))
	feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, pub))
	commit(h, room, rx) // the video change waited for the audio offer's answer
	ht.flush()
	before := collect(t, rx)
	ssrcBefore := assertCounts(t, h, before.offers[len(before.offers)-1])
	commit(h, room, rx)
	version := rx.offerVersion

	// Every reassignment the bridge can make on SSRCs rx holds: rotate every
	// owner one place, eleven times, so every SSRC carries every publisher.
	for shift := 1; shift < poolPublishers; shift++ {
		owner := func(i int) string { return pub((i+shift-1)%poolPublishers + 1) }
		feed(h, room, rx, proxy, twelve("AudioSourcesMap", 5000, owner))
		feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, owner))
		ht.flush() // the video relabel was held in the audio one's window
		got := collect(t, rx)
		if len(got.offers) != 0 || rx.offerVersion != version {
			t.Fatalf("shift %d: a change of owner renegotiated", shift)
		}
		if got.maps == 0 {
			t.Fatalf("shift %d: no page-map", shift)
		}
		for _, s := range got.pageMap {
			i, _ := strconv.Atoi(s.Mid[1 : len(s.Mid)-1])
			if want := owner(i + 1); s.ClientID != want {
				t.Errorf("shift %d: %s labelled %s, want %s", shift, s.Mid, s.ClientID, want)
			}
		}
	}
	// The table rx's last offer holds is the one it held before.
	h.mu.Lock()
	h.offerLocked(room, rx) // a room-wide re-offer: same table, so nothing is sent
	h.mu.Unlock()
	if got := collect(t, rx); len(got.offers) != 0 {
		t.Error("a re-offer with an unchanged table was sent")
	}
	if rx.offerVersion != version {
		t.Error("offer version moved without an offer")
	}
	_ = ssrcBefore
}

// heldTimers is a timer seam that fires nothing by itself: flush runs every
// callback armed so far, and those they arm, as if their time had come.
type heldTimers struct {
	mu sync.Mutex
	fs []func()
}

func holdTimers(h *Hub) *heldTimers {
	ht := &heldTimers{}
	h.afterFunc = func(_ time.Duration, f func()) *time.Timer {
		ht.mu.Lock()
		defer ht.mu.Unlock()
		ht.fs = append(ht.fs, f)
		return nil
	}
	return ht
}

func (ht *heldTimers) flush() {
	for {
		ht.mu.Lock()
		fs := ht.fs
		ht.fs = nil
		ht.mu.Unlock()
		if len(fs) == 0 {
			return
		}
		for _, f := range fs {
			f()
		}
	}
}

// Slice 8 kit, finding 5: with many talkers the bridge re-maps a receiver's
// audio slots tens of times a second, and one page-map each filled the send
// queue until the hub dropped the member. A burst of 50 owner changes now
// sends the first page-map at once and one more, with the latest owners, when
// the page-map window ends; nothing renegotiates and the member stays.
func TestPooledPageMapBurstSendsTheFirstAndTheLatest(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	ht := holdTimers(h)
	rx.negotiating = false
	feed(h, room, rx, proxy, twelve("AudioSourcesMap", 5000, pub))
	feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, pub))
	commit(h, room, rx) // the video change waited for the audio offer's answer
	ht.flush()
	collect(t, rx)
	commit(h, room, rx)
	ht.flush() // no window is open when the burst starts
	collect(t, rx)
	version := rx.offerVersion

	rotate := func(shift int) func(int) string {
		return func(i int) string { return pub((i+shift-1)%poolPublishers + 1) }
	}
	labels := func(when string, slots []pageSlot, audioOwner func(int) string) {
		t.Helper()
		if len(slots) != 15 {
			t.Errorf("%s: page-map labels %d slots, want 15", when, len(slots))
		}
		for _, s := range slots {
			i, _ := strconv.Atoi(s.Mid[1 : len(s.Mid)-1])
			want := pub(i + 1)
			if pooledAudioMid.MatchString(s.Mid) {
				want = audioOwner(i + 1)
			}
			if s.ClientID != want {
				t.Errorf("%s: %s labelled %s, want %s", when, s.Mid, s.ClientID, want)
			}
		}
	}

	const burst = 50
	for shift := 1; shift <= burst; shift++ {
		feed(h, room, rx, proxy, twelve("AudioSourcesMap", 5000, rotate(shift)))
	}
	got := collect(t, rx)
	if got.maps != 1 {
		t.Fatalf("%d page-maps inside the window, want 1 (the first change)", got.maps)
	}
	labels("first", got.pageMap, rotate(1))

	ht.flush()
	got = collect(t, rx)
	if got.maps != 1 {
		t.Fatalf("%d page-maps when the window ended, want 1 (the latest)", got.maps)
	}
	labels("latest", got.pageMap, rotate(burst))
	if len(got.offers) != 0 || rx.offerVersion != version {
		t.Error("a change of owner renegotiated")
	}
	select {
	case <-rx.done:
		t.Fatal("the burst dropped the member")
	default:
	}
	ht.flush()
	if got := collect(t, rx); got.maps != 0 {
		t.Errorf("%d page-maps after the burst settled, want 0", got.maps)
	}
}

func TestPooledNewSSRCTakesTheFreedMidAndOthersStay(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	rx.negotiating = false
	feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, pub))
	before := assertCounts(t, h, lastPooledOffer(t, rx))
	rx.negotiating = false

	// p03's SSRC 6003 (on r2v) leaves; p10 moves from 6010 (on no mid) to a
	// new SSRC 6100. The lowest SSRC on no mid, 6011, takes the freed r2v.
	feed(h, room, rx, proxy, mapFrame("VideoSourcesMap", "6003:", "6100:p10"))
	after := assertCounts(t, h, lastPooledOffer(t, rx))
	for mid, ssrc := range before {
		switch mid {
		case "r2v":
			if after[mid] != 6011 {
				t.Errorf("r2v carries %d after 6003 left, want 6011", after[mid])
			}
		default:
			if after[mid] != ssrc {
				t.Errorf("%s moved from %d to %d", mid, ssrc, after[mid])
			}
		}
	}
}

func TestPooledChangeWhileNegotiatingWaitsForTheAnswer(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	collect(t, rx)
	if !rx.negotiating {
		t.Fatal("first offer left rx not negotiating")
	}
	version := rx.offerVersion
	feed(h, room, rx, proxy, twelve("VideoSourcesMap", 6000, pub))
	if got := collect(t, rx); len(got.offers) != 0 || rx.offerVersion != version {
		t.Fatal("an offer was sent while rx was negotiating")
	}
	// The answer commits: answerMedia ends negotiation and refreshes.
	h.mu.Lock()
	rx.negotiating = false
	h.refreshOffersLocked(room)
	h.mu.Unlock()
	if ssrc := assertCounts(t, h, lastPooledOffer(t, rx)); len(ssrc) != 9 {
		t.Errorf("the offer after the answer carries %d video SSRCs, want 9", len(ssrc))
	}
}

func TestPooledRejectedAnswerIsReOffered(t *testing.T) {
	h, room, rx, _ := pooledRoom(t)
	collect(t, rx)
	h.mu.Lock()
	h.rejectAnswerLocked(rx, "parse")
	h.mu.Unlock()
	if got := collect(t, rx); len(got.offers) != 1 {
		t.Fatalf("%d offers after a rejected answer, want 1", len(got.offers))
	}
	_ = room
}

func TestPooledSharesGoOnTheOwnersShareSlot(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	room.Members["p04"].shareSlot = 1
	rx.negotiating = false
	feed(h, room, rx, proxy, mapFrame("AudioSourcesMap", "7101:p04+share"))
	commit(h, room, rx)
	feed(h, room, rx, proxy, mapFrame("VideoSourcesMap", "7001:p04+share", "7002:p05+share", "6001:p01"))
	ssrc := assertCounts(t, h, lastPooledOffer(t, rx))
	if ssrc["s1v"] != 7001 || ssrc["s1a"] != 7101 {
		t.Errorf("p04's share on s1 = %d/%d, want 7101/7001", ssrc["s1a"], ssrc["s1v"])
	}
	if ssrc["s0v"] != 0 {
		t.Errorf("s0v carries %d: p05 holds no share slot", ssrc["s0v"])
	}
	if ssrc["r0v"] != 6001 {
		t.Errorf("r0v carries %d, want the camera 6001", ssrc["r0v"])
	}
}

func TestPooledFirstOfferSendsAVerifiableBridgeToken(t *testing.T) {
	_, room, rx, proxy := pooledRoom(t)
	got := collect(t, rx)
	if len(got.tokens) != 1 {
		t.Fatalf("%d bridge-tokens with the first offer, want 1", len(got.tokens))
	}
	meeting, endpoint, ok := proxy.checkToken(got.tokens[0])
	if !ok || meeting != room.MeetingID || endpoint != rx.endpointID {
		t.Errorf("token names %q/%q ok=%v, want %q/%q", meeting, endpoint, ok, room.MeetingID, rx.endpointID)
	}
}

func TestPooledUpstreamIsTheEndpointsPrivateColibriWS(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	private := "ws://jvb:9090/colibri-ws/jvb/c1/rx?pwd=x"
	rx.transport.WebSockets = []string{"wss://localhost:8443/colibri-ws/jvb/c1/rx?pwd=x", private}
	if got := proxy.Upstream(room.MeetingID, "rx"); got != private {
		t.Errorf("upstream %q, want %q", got, private)
	}
	if got := proxy.Upstream(room.MeetingID, "nobody"); got != "" {
		t.Errorf("upstream for an unknown endpoint %q, want none", got)
	}
	_ = h
}

// commit stands in for answerMedia committing rx's answer: negotiation ends
// and the room's lagging offers go out.
func commit(h *Hub, room *Room, rx *Member) {
	h.mu.Lock()
	defer h.mu.Unlock()
	rx.negotiating = false
	h.refreshOffersLocked(room)
}

func lastPooledOffer(t *testing.T, m *Member) string {
	t.Helper()
	got := collect(t, m)
	if len(got.offers) == 0 {
		t.Fatal("no offer")
	}
	return got.offers[len(got.offers)-1]
}

// An offer may only add m-lines after the ones already negotiated (Chrome
// refuses "The order of m-lines in subsequent offer doesn't match"). A larger
// page appends video mids and moves no other one; a smaller page keeps the
// video mids the member already has.
func TestPooledPageSizeChangeKeepsEveryNegotiatedMidInOrder(t *testing.T) {
	h, room, rx, _ := pooledRoom(t)
	first, _ := offerSlots(t, collect(t, rx).offers[0])
	rx.negotiating = false
	h.mu.Lock()
	h.declarePageSize(rx, 10)
	room.MediaRevision++
	h.refreshOffersLocked(room)
	h.mu.Unlock()
	got := collect(t, rx).offers
	if len(got) != 1 {
		t.Fatalf("%d offers after a larger page, want 1", len(got))
	}
	grown, _ := offerSlots(t, got[0])
	if len(grown) != len(first)+2 || !slices.Equal(grown[:len(first)], first) {
		t.Fatalf("larger page: mids %v do not extend %v", grown, first)
	}
	if tail := grown[len(first):]; tail[0] != "r9v" || tail[1] != "r10v" {
		t.Fatalf("larger page appended %v, want r9v r10v", tail)
	}
	rx.negotiating = false
	h.mu.Lock()
	h.declarePageSize(rx, 3)
	room.MediaRevision++
	h.refreshOffersLocked(room)
	h.mu.Unlock()
	for _, sdp := range collect(t, rx).offers {
		if mids, _ := offerSlots(t, sdp); !slices.Equal(mids, grown) {
			t.Fatalf("smaller page: mids %v, want %v kept", mids, grown)
		}
	}
}

// The bridge reuses a camera SSRC for a share (kit, run 3 of step 6: Chrome
// refused the offer with "Failed to set up audio demuxing for mid='s0v'"). An
// SSRC never changes mid inside one offer: it leaves r<i>v in one offer and
// takes s<i>v in the next, after the answer.
func TestPooledSSRCMovesToAShareMidInTwoOffers(t *testing.T) {
	h, room, rx, proxy := pooledRoom(t)
	room.Members["p04"].shareSlot = 0
	rx.negotiating = false
	feed(h, room, rx, proxy, mapFrame("VideoSourcesMap", "6001:p01", "6004:p04"))
	at := assertCounts(t, h, lastPooledOffer(t, rx))
	camMid := ""
	for mid, ssrc := range at {
		if ssrc == 6004 {
			camMid = mid
		}
	}
	if camMid == "" || !pooledVideoMid.MatchString(camMid) {
		t.Fatalf("6004 is on %q, want a camera mid", camMid)
	}
	commit(h, room, rx)
	collect(t, rx)
	// The bridge now forwards p04's share on 6004.
	feed(h, room, rx, proxy, mapFrame("VideoSourcesMap", "6004:p04+share"))
	first := assertCounts(t, h, lastPooledOffer(t, rx))
	for mid, ssrc := range first {
		if ssrc == 6004 {
			t.Fatalf("the moving SSRC is already on %s in the offer that takes it off %s", mid, camMid)
		}
	}
	commit(h, room, rx)
	second := assertCounts(t, h, lastPooledOffer(t, rx))
	if second["s0v"] != 6004 {
		t.Fatalf("s0v carries %d after the answer, want 6004", second["s0v"])
	}
	if second[camMid] == 6004 {
		t.Fatalf("6004 still on %s", camMid)
	}
}
