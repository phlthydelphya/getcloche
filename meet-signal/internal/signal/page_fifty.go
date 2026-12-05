package signal

import (
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"latch.local/meet-signal/internal/focus"
)

// Pooled receive slots, P-2 (framework §3.2; Slice 7 kit, step 4). Every
// shipped hub has them: mountBridge calls EnablePool at start. A hub without
// EnablePool (unit tests) builds today's offer from media slots instead.
//
// A pooled receiver's offer comes from its own slot table: the rewritten
// SSRCs JVB announced to that receiver on its bridge channel (BridgeSources),
// placed on a fixed number of receive mids. Today's offer indexes a room-wide
// array by each sender's media slot; this one never reads a sender's slot,
// so no room size can index past the offer. A rewritten SSRC keeps its mid
// while it stays in the table, so a change of owner on it is a page-map
// update, not a renegotiation; only a table that gains, loses or moves an
// SSRC re-offers. Nothing here is logged: a source past the fixed slots is
// dropped silently, and the count of slots bounds what can be dropped.

const (
	typePage        = "page"         // client: {pageSize?}; at most one per pageInterval
	typeBridgeToken = "bridge-token" // client asks, server answers {token}
	typePageMap     = "page-map"     // server: {slots: [{mid, clientId}]}

	// pageInterval is the §3.2 `page` rate limit, per member (threat T7).
	pageInterval = 250 * time.Millisecond
	// tokenInterval spaces a member's bridge-token requests.
	tokenInterval = time.Second
)

type hubPool struct {
	// sources is the per-receiver slot table the /bridge proxy fills. While
	// it is set, every member's offer is pooled.
	sources *BridgeSources
	// proxy mints bridge-tokens. Nil: no token is sent.
	proxy *BridgeProxy
}

type memberPool struct {
	on       bool // the member declared a page size: its offers are pooled
	pageSize int  // clamped declared page size
	pageAt   time.Time
	tokenAt  time.Time
	// The slot table of the member's latest offer: the rewritten SSRC on
	// each receive mid, 0 for an empty one.
	audio []uint32
	video []uint32
	share []focus.RemoteMedia
	// pageMap is the last page-map sent, as JSON, so an unchanged one is not
	// sent again.
	pageMap string
	// pageMapHeld is set while the page-map window is open (pageMapWindow);
	// pageMapDue marks a change inside it, sent when the window ends.
	pageMapHeld bool
	pageMapDue  bool
}

// EnablePool turns pooled offers on for every member and wires the /bridge
// proxy to the hub: the proxy's upstream is the endpoint's own colibri-ws URL,
// and a change in a receiver's source maps re-offers or re-labels it.
func (h *Hub) EnablePool(p *BridgeProxy) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if p.Sources == nil {
		p.Sources = &BridgeSources{}
	}
	p.Upstream = h.bridgeUpstream
	p.OnChange = h.poolSourcesChanged
	h.pool = hubPool{sources: p.Sources, proxy: p}
}

// declarePageSize records the pageSize a client declared: absent or < 1 is
// DefaultPageSize and anything past MaxPageSize is MaxPageSize, so the member's
// video receive slots are VideoSlots of it. h.mu must be held when the member
// is shared.
func (h *Hub) declarePageSize(m *Member, pageSize int) {
	if pageSize < 1 {
		pageSize = focus.DefaultPageSize
	}
	if pageSize > h.limits.MaxPageSize {
		pageSize = h.limits.MaxPageSize
	}
	m.pool.on = true
	m.pool.pageSize = pageSize
}

func (h *Hub) pooledLocked(m *Member) bool {
	return h.pool.sources != nil || m.pool.on
}

func (h *Hub) pageSizeLocked(m *Member) int {
	if m.pool.pageSize < 1 {
		return focus.DefaultPageSize
	}
	return m.pool.pageSize
}

// poolLayout is a slot table offerLocked could send.
type poolLayout struct {
	audio, video []uint32
	share        []focus.RemoteMedia
}

func (l poolLayout) sameAs(p memberPool) bool {
	return slices.Equal(l.audio, p.audio) && slices.Equal(l.video, p.video) && slices.Equal(l.share, p.share)
}

// poolLayoutLocked places the receiver's current source maps on its fixed
// slots. A camera SSRC already on a mid keeps it; a new one takes the lowest
// free mid; one past the last mid is dropped. A share SSRC goes on the pair
// of its owner's share slot, and is dropped when the owner holds none. An
// SSRC goes on one mid at most, and a source name that is neither the
// owner's camera (-a0, -v0) nor its share (-a1, -v1) is dropped. The video
// slot count grows with the page size and never shrinks below the member's
// latest offer. h.mu must be held.
func (h *Hub) poolLayoutLocked(room *Room, m *Member) poolLayout {
	var audio, video []BridgeSource
	if h.pool.sources != nil {
		audio, video = h.pool.sources.Slots(room.MeetingID, m.endpointID)
	}
	l := poolLayout{share: make([]focus.RemoteMedia, h.limits.ShareSlots)}
	seen := map[uint32]bool{}
	var camAudio, camVideo []uint32
	for kindIndex, sources := range [][]BridgeSource{audio, video} {
		kind := []string{"a", "v"}[kindIndex]
		for _, src := range sources {
			if seen[src.SSRC] {
				continue
			}
			seen[src.SSRC] = true
			switch src.Source {
			case src.Owner + "-" + kind + "0":
				if kind == "a" {
					camAudio = append(camAudio, src.SSRC)
				} else {
					camVideo = append(camVideo, src.SSRC)
				}
			case src.Owner + "-" + kind + "1":
				i := -1
				if owner := room.Members[src.Owner]; owner != nil && owner.shareSlot >= 0 && owner.shareSlot < len(l.share) {
					i = owner.shareSlot
				}
				switch {
				case i < 0:
					// The owner holds no share slot: dropped.
				case kind == "a" && l.share[i].AudioSSRC == 0:
					l.share[i].AudioSSRC = src.SSRC
				case kind == "v" && l.share[i].VideoSSRC == 0:
					l.share[i].VideoSSRC = src.SSRC
				}
			}
		}
	}
	l.audio = keepSlots(m.pool.audio, camAudio, focus.PooledAudioSlots)
	// A negotiated m-line cannot be taken out of a later offer, so a smaller
	// page keeps the video mids the member already has.
	l.video = keepSlots(m.pool.video, camVideo, max(h.limits.VideoSlots(h.pageSizeLocked(m)), len(m.pool.video)))
	return l
}

// keepSlots places want on n slots: an SSRC already in prev keeps its index,
// the rest fill the lowest free indexes in want's order, and any left over
// are dropped.
func keepSlots(prev, want []uint32, n int) []uint32 {
	next := make([]uint32, n)
	placed := map[uint32]bool{}
	for i, ssrc := range prev {
		if i < n && ssrc != 0 && slices.Contains(want, ssrc) {
			next[i] = ssrc
			placed[ssrc] = true
		}
	}
	free := 0
	for _, ssrc := range want {
		if placed[ssrc] {
			continue
		}
		for free < n && next[free] != 0 {
			free++
		}
		if free == n {
			break
		}
		next[free] = ssrc
		placed[ssrc] = true
	}
	return next
}

// pooledOfferLocked is offerLocked for a pooled member. It reports false when
// the member is not pooled, and offerLocked then builds today's offer.
//
// A re-offer that would carry the same slot table as the member's latest
// offer is not sent: a sender's own SSRCs never reach a pooled offer, so the
// room-wide re-offers of refreshOffersLocked change nothing for it. Its
// revision is brought up to date and its page-map re-checked instead. The
// exceptions are the first offer, and the re-offer after a rejected answer
// (answerRejects > 0 only inside rejectAnswerLocked), which must reach the
// member whatever the table. h.mu must be held.
func (h *Hub) pooledOfferLocked(room *Room, m *Member) bool {
	if !h.pooledLocked(m) {
		return false
	}
	l := h.poolLayoutLocked(room, m)
	deferred := m.offerVersion > 0 && deferMoves(m.pool, &l)
	if m.offerVersion > 0 && m.answerRejects == 0 && l.sameAs(m.pool) {
		m.offerRevision = room.MediaRevision
		h.sendPageMapLocked(room, m)
		return true
	}
	m.pool.audio, m.pool.video, m.pool.share = l.audio, l.video, l.share
	m.offerVersion++
	m.offerRevision = room.MediaRevision
	m.negotiating = true
	sdp := focus.BuildPooledOffer(m.transport, focus.PooledSlots{Audio: l.audio, Video: l.video, Share: l.share}, m.offerVersion)
	if !m.enqueue(mustMarshal(&Message{Type: TypeOffer, SDP: sdp})) {
		m.stop()
		return true
	}
	if m.offerVersion == 1 {
		h.sendBridgeTokenLocked(room, m)
	}
	if deferred {
		// The moved SSRCs go on their new mids in the next offer: the room's
		// revision moves past this one, so the member is re-offered once its
		// answer commits. Every other member's table is unchanged, so its
		// re-offer is skipped.
		room.MediaRevision++
	}
	h.sendPageMapLocked(room, m)
	return true
}

// deferMoves takes off l every SSRC that the member's latest offer carries on
// another mid, and reports whether it took any. Chrome applies an offer's
// m-lines in order, so an SSRC moving to an earlier mid (a camera SSRC the
// bridge reuses for a share) would be claimed before the later mid lets it
// go, and the offer is refused ("Failed to set up ... demuxing"). The SSRC
// leaves its old mid in this offer and takes its new one in the next.
func deferMoves(prev memberPool, l *poolLayout) bool {
	was := map[uint32]string{}
	for i, ssrc := range prev.audio {
		was[ssrc] = fmt.Sprintf("r%da", i)
	}
	for i, ssrc := range prev.video {
		was[ssrc] = fmt.Sprintf("r%dv", i)
	}
	for i, share := range prev.share {
		was[share.AudioSSRC] = fmt.Sprintf("s%da", i)
		was[share.VideoSSRC] = fmt.Sprintf("s%dv", i)
	}
	delete(was, 0)
	moved := false
	take := func(ssrc *uint32, mid string) {
		if at, ok := was[*ssrc]; ok && at != mid {
			*ssrc = 0
			moved = true
		}
	}
	for i := range l.audio {
		take(&l.audio[i], fmt.Sprintf("r%da", i))
	}
	for i := range l.video {
		take(&l.video[i], fmt.Sprintf("r%dv", i))
	}
	for i := range l.share {
		take(&l.share[i].AudioSSRC, fmt.Sprintf("s%da", i))
		take(&l.share[i].VideoSSRC, fmt.Sprintf("s%dv", i))
	}
	return moved
}

type pageSlot struct {
	Mid      string `json:"mid"`
	ClientID string `json:"clientId"`
}

type pageMapMessage struct {
	Type  string     `json:"type"`
	Slots []pageSlot `json:"slots"`
}

// sendPageMapLocked sends the member which room member each occupied mid of
// its latest offer now carries, when that changed since the last page-map.
// The label is the source's owner when the owner is in the room, else "". It
// labels tiles only: the worker reads each frame's sender from the frame.
// A change inside the member's page-map window is held for the window's end
// (holdPageMapLocked). h.mu must be held.
func (h *Hub) sendPageMapLocked(room *Room, m *Member) {
	if m.pool.pageMapHeld {
		m.pool.pageMapDue = true
		return
	}
	owners := map[uint32]string{}
	if h.pool.sources != nil {
		audio, video := h.pool.sources.Slots(room.MeetingID, m.endpointID)
		for _, src := range append(audio, video...) {
			if room.Members[src.Owner] != nil {
				owners[src.SSRC] = src.Owner
			}
		}
	}
	slots := []pageSlot{}
	add := func(mid string, ssrc uint32) {
		if ssrc != 0 {
			slots = append(slots, pageSlot{Mid: mid, ClientID: owners[ssrc]})
		}
	}
	for i, ssrc := range m.pool.audio {
		add(fmt.Sprintf("r%da", i), ssrc)
	}
	for i, ssrc := range m.pool.video {
		add(fmt.Sprintf("r%dv", i), ssrc)
	}
	for i, share := range m.pool.share {
		add(fmt.Sprintf("s%da", i), share.AudioSSRC)
		add(fmt.Sprintf("s%dv", i), share.VideoSSRC)
	}
	if m.pool.pageMap == "" && len(slots) == 0 {
		return
	}
	data, err := json.Marshal(pageMapMessage{Type: typePageMap, Slots: slots})
	if err != nil || string(data) == m.pool.pageMap {
		return
	}
	m.pool.pageMap = string(data)
	if !m.enqueue(data) {
		m.stop()
		return
	}
	h.holdPageMapLocked(m)
}

// pageMapWindow coalesces a member's page-maps (Slice 8 kit, finding 5). With
// many talkers the bridge re-maps a receiver's audio slots tens of times a
// second, and one page-map each filled the member's send queue until the hub
// dropped the member. A page-map is whole state, and the client replaces its
// map with each one, so a held page-map carries nothing the latest does not.
const pageMapWindow = 120 * time.Millisecond

// holdPageMapLocked opens the member's page-map window after a page-map was
// queued: the first change went at once, and changes inside the window are
// held. When the window ends, a held change is sent built from the member's
// then-latest table, which opens the next window. The send runs under h.mu
// like every other, so it queues behind the offers already sent and labels
// the mids of the latest one. h.mu must be held.
func (h *Hub) holdPageMapLocked(m *Member) {
	m.pool.pageMapHeld = true
	h.afterFunc(pageMapWindow, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		m.pool.pageMapHeld = false
		if !m.pool.pageMapDue {
			return
		}
		m.pool.pageMapDue = false
		if room := h.rooms[m.roomID]; room != nil && room.Members[m.ID] == m {
			h.sendPageMapLocked(room, m)
		}
	})
}

// sendBridgeTokenLocked sends the member a bridge-token for its endpoint,
// when the hub has a proxy. h.mu must be held.
func (h *Hub) sendBridgeTokenLocked(room *Room, m *Member) {
	if h.pool.proxy == nil || m.endpointID == "" {
		return
	}
	token := h.pool.proxy.MintToken(room.MeetingID, m.endpointID)
	if token == "" {
		return
	}
	m.pool.tokenAt = h.now()
	if !m.enqueue(mustMarshal(&Message{Type: typeBridgeToken, Token: token})) {
		m.stop()
	}
}

// poolMemberLocked finds the member whose endpoint is endpointID in the
// meeting meetingID. h.mu must be held.
func (h *Hub) poolMemberLocked(meetingID, endpointID string) (*Room, *Member) {
	for _, room := range h.rooms {
		if room.MeetingID != meetingID {
			continue
		}
		for _, m := range room.Members {
			if m.endpointID != "" && m.endpointID == endpointID {
				return room, m
			}
		}
	}
	return nil, nil
}

// poolSourcesChanged is the proxy's OnChange: a receiver's source maps
// changed. A change of owner on SSRCs it already holds sends a page-map only.
// A table that gains, loses or moves an SSRC bumps the room's media revision
// and re-offers through refreshOffersLocked: at once when the receiver is not
// negotiating, else after its answer commits. Every other pooled member's
// table is unchanged, so its re-offer is skipped (pooledOfferLocked).
func (h *Hub) poolSourcesChanged(meetingID, endpointID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	room, m := h.poolMemberLocked(meetingID, endpointID)
	if m == nil || m.transport == nil || m.mediaFailed || !h.pooledLocked(m) || m.offerVersion == 0 {
		return
	}
	if !h.poolLayoutLocked(room, m).sameAs(m.pool) {
		room.MediaRevision++
		h.refreshOffersLocked(room)
	}
	h.sendPageMapLocked(room, m)
}

// bridgeUpstream is the proxy's Upstream: the endpoint's own colibri-ws URL
// from its JVB transport, the one on the proxy's BridgeAddr. Every other URL
// JVB lists (the image also lists a localhost one) is ignored.
func (h *Hub) bridgeUpstream(meetingID, endpointID string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, m := h.poolMemberLocked(meetingID, endpointID)
	if m == nil || m.transport == nil || h.pool.proxy == nil {
		return ""
	}
	for _, raw := range m.transport.WebSockets {
		u, err := url.Parse(raw)
		if err == nil && u.Scheme == "ws" && u.Host == h.pool.proxy.BridgeAddr && u.User == nil && strings.HasPrefix(u.Path, "/colibri-ws/") {
			return raw
		}
	}
	return ""
}

// handlePooled handles the pooled message types, page and bridge-token.
func (h *Hub) handlePooled(m *Member, msg *Message) (bool, error) {
	switch msg.Type {
	case typePage:
		return true, h.handlePage(m, msg)
	case typeBridgeToken:
		return true, h.handleBridgeToken(m)
	}
	return false, nil
}

// handlePage takes a `page`: at most one per pageInterval per member, and a
// refused one changes nothing (threat T7). A pageSize in it is declared, and
// a member whose video slot count changed is re-offered.
func (h *Hub) handlePage(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !m.ready {
		return errText("page requires a ready member")
	}
	now := h.now()
	if !m.pool.pageAt.IsZero() && now.Sub(m.pool.pageAt) < pageInterval {
		return errText("page sooner than 250ms after the last")
	}
	m.pool.pageAt = now
	if msg.PageSize == 0 {
		return nil
	}
	wasOn, before := m.pool.on, h.limits.VideoSlots(h.pageSizeLocked(m))
	h.declarePageSize(m, msg.PageSize)
	if m.transport == nil || m.mediaFailed || (wasOn && before == h.limits.VideoSlots(h.pageSizeLocked(m))) {
		return nil
	}
	room := h.memberRoomLocked(m)
	if room == nil {
		return errText("no such room")
	}
	room.MediaRevision++
	h.refreshOffersLocked(room)
	return nil
}

// handleBridgeToken mints a fresh bridge-token for a member with an endpoint,
// for a bridge channel that closed after the first token expired.
func (h *Hub) handleBridgeToken(m *Member) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pool.proxy == nil || m.endpointID == "" || m.mediaFailed {
		return errText("bridge-token requires a media endpoint")
	}
	if now := h.now(); !m.pool.tokenAt.IsZero() && now.Sub(m.pool.tokenAt) < tokenInterval {
		return errText("bridge-token sooner than 1s after the last")
	}
	room := h.memberRoomLocked(m)
	if room == nil {
		return errText("no such room")
	}
	h.sendBridgeTokenLocked(room, m)
	return nil
}
