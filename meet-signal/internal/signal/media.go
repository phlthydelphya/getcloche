package signal

import (
	"context"
	"latch.local/meet-signal/internal/focus"
	"slices"
	"strings"
)

// assignSlotLocked gives m the lowest free media slot below MediaSlots, or
// leaves m.slot at -1 when none is free (P-S D1 item 3). The hub lock must
// be held.
//
// While a claimed host seat holds no slot — the grace window after the host
// dropped, or the gap between a reclaim and its ready — one free slot is held
// back for the returning host (G-D1-1): a non-host member gets a slot only
// when more than one is free. The hold needs no state of its own: it starts
// when the host's slot frees, and it ends when the host is given a slot, when
// the seat ends (hostDepartedLocked clears the claim on lapse or a deliberate
// leave), or when a fallback host takes over.
func (h *Hub) assignSlotLocked(room *Room, m *Member) {
	if m.slot >= 0 {
		return
	}
	used := make(map[int]bool)
	for _, other := range room.Members {
		if other.slot >= 0 {
			used[other.slot] = true
		}
	}
	free, count := -1, 0
	for s := 0; s < h.limits.MediaSlots; s++ {
		if !used[s] {
			if free == -1 {
				free = s
			}
			count++
		}
	}
	if free == -1 {
		return
	}
	if m.ID != room.Host && h.hostSlotHeldLocked(room) && count == 1 {
		return
	}
	m.slot = free
}

// hostSlotHeldLocked reports whether the claimed host seat holds no slot and
// therefore holds one free slot back. The hub lock must be held.
func (h *Hub) hostSlotHeldLocked(room *Room) bool {
	if !room.hostClaimed || room.Host == "" {
		return false
	}
	host := room.Members[room.Host]
	return host == nil || host.slot < 0
}

// expireBlocksCreateLocked returns a queued expire in m's meeting to wait on
// when the room's other slot holders and the endpoints still expiring leave
// no room for m's endpoint under MediaSlots, or nil. h.mu must be held.
func (h *Hub) expireBlocksCreateLocked(room *Room, m *Member) chan struct{} {
	n := 0
	for _, other := range room.Members {
		if other != m && other.slot >= 0 {
			n++
		}
	}
	var pending chan struct{}
	for key, e := range h.epLocks {
		if e.expiring > 0 && strings.HasPrefix(key, room.MeetingID+"/") {
			n++
			pending = e.expired
		}
	}
	if n < h.limits.MediaSlots {
		return nil
	}
	return pending
}

func (h *Hub) joinMedia(m *Member) error {
	h.mu.Lock()
	if !m.ready || m.endpointID != "" {
		h.mu.Unlock()
		return errText("media-join requires ready member without an endpoint")
	}
	room := h.memberRoomLocked(m)
	if room == nil {
		h.mu.Unlock()
		return errText("no such room")
	}
	// A queued expire for this ID (a previous member's) reaches JVB before
	// this create (2.4 item 2, N3): wait for it holding no lock, then start
	// over. The reader renews its deadline when the handler returns (n3).
	if pending := h.expirePendingLocked(room.MeetingID, m.ID); pending != nil {
		h.mu.Unlock()
		<-pending
		return h.joinMedia(m)
	}
	// A departed member's endpoint keeps its slot on JVB until its expire
	// finishes, or fails (M1): wait for one while this create would put the
	// bridge past MediaSlots, then start over.
	if pending := h.expireBlocksCreateLocked(room, m); pending != nil {
		h.mu.Unlock()
		<-pending
		return h.joinMedia(m)
	}
	// The slot is taken under this lock, before the unlocked CreateEndpoint
	// call below, so two concurrent joins cannot take the same slot. A member
	// without a slot is refused with the coded error: it creates no JVB
	// endpoint, so the conference never exceeds MediaSlots endpoints.
	h.assignSlotLocked(room, m)
	if m.slot < 0 {
		h.mu.Unlock()
		return codedError(codeNoMediaSlot, "no media slot free", m.ID)
	}
	meetingID := room.MeetingID
	h.mu.Unlock()
	unlock := h.lockEndpoint(meetingID, m.ID)
	ctx, cancel := context.WithTimeout(context.Background(), focusTimeout)
	defer cancel()
	transport, _, err := h.focus.CreateEndpoint(ctx, meetingID, m.ID)
	unlock()
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	room = h.memberRoomLocked(m)
	if room == nil {
		// The meeting ended during CreateEndpoint. end_meeting queued no
		// expire for this endpoint, whose ID was not yet set, so queue it here.
		h.queueExpireLocked(meetingID, m.ID)
		return errText("no such room")
	}
	m.endpointID = m.ID
	m.transport = transport
	h.offerLocked(room, m)
	return nil
}

func (h *Hub) answerMedia(m *Member, sdp string) error {
	h.mu.Lock()
	if m.mediaFailed {
		// Terminal (2.4, GM3): the answer is dropped, not counted.
		h.mu.Unlock()
		return nil
	}
	if m.endpointID == "" || !m.negotiating {
		h.mu.Unlock()
		return errText("answer without pending offer")
	}
	room := h.memberRoomLocked(m)
	if room == nil {
		h.mu.Unlock()
		return errText("no such room")
	}
	meetingID := room.MeetingID
	h.mu.Unlock()
	answer, err := focus.ParseAnswer(sdp)
	h.mu.Lock()
	// The room is read again after each unlocked step: end_meeting may have
	// removed it meanwhile, and queued this endpoint's expire as it did.
	if room = h.memberRoomLocked(m); room == nil {
		m.pendingSSRCs, m.negotiating = nil, false
		h.mu.Unlock()
		return errText("no such room")
	}
	if err != nil {
		h.rejectAnswerLocked(m, "parse")
		h.mu.Unlock()
		return nil
	}
	// Check and commit together [D1]: the reuse check covers every other
	// member's committed answer and its in-flight reservation, and a pass
	// reserves this answer's SSRCs until its commit or its failure.
	if h.ssrcTakenLocked(room, m, answer) {
		h.rejectAnswerLocked(m, "ssrc-reuse")
		h.mu.Unlock()
		return nil
	}
	m.pendingSSRCs = answerSSRCs(answer)
	// The slot decides, read in the section that builds the PATCH (2.4 item
	// 1), with the generation it answers to (item 3).
	withShare, want := m.shareSlot >= 0, m.bridgeWant
	h.mu.Unlock()
	if h.answerHeld != nil {
		h.answerHeld(m)
	}
	unlock := h.lockEndpoint(meetingID, m.ID)
	ctx, cancel := context.WithTimeout(context.Background(), focusTimeout)
	err = h.focus.AcceptAnswer(ctx, meetingID, m.ID, answer, withShare)
	cancel()
	h.mu.Lock()
	if m.mediaFailed {
		// The :107 branch (rev 7.9, option (b); rev 7.10, f1): the terminal
		// path ran while this answer was past its check. Whatever
		// AcceptAnswer did, nothing is stored, counted, bumped or sent, and
		// an expire queued after this call returned makes the endpoint's
		// last bridge call an expire. It returns nil: an error would reach
		// the member as an error frame.
		m.pendingSSRCs = nil
		h.queueExpireLocked(meetingID, m.endpointID)
		h.mu.Unlock()
		unlock()
		return nil
	}
	if room = h.memberRoomLocked(m); room == nil {
		m.pendingSSRCs, m.negotiating = nil, false
		h.mu.Unlock()
		unlock()
		return nil
	}
	if err != nil {
		h.rejectAnswerLocked(m, "bridge")
		h.mu.Unlock()
		unlock()
		return nil
	}
	cameraChanged := m.answer == nil || m.answer.AudioSSRC != answer.AudioSSRC || !slices.Equal(m.answer.VideoSSRCs, answer.VideoSSRCs)
	// Others receive a member's share only while it holds a share slot
	// (offerLocked), so only a holder's share SSRCs re-offer the room.
	shareChanged := m.shareSlot >= 0 && (m.answer == nil || m.answer.ShareAudioSSRC != answer.ShareAudioSSRC || !slices.Equal(m.answer.ShareVideoSSRCs, answer.ShareVideoSSRCs))
	if cameraChanged || shareChanged {
		room.MediaRevision++
	}
	m.answer = answer
	m.pendingSSRCs = nil
	m.negotiating = false
	m.answerRejects = 0
	m.bridgeFails = 0
	m.bridgeSent = want
	if !m.enqueue(mustMarshal(&Message{Type: TypeMediaReady, ShareSlots: h.limits.ShareSlots})) {
		m.stop()
	} else if !m.sharesHeard {
		m.sharesHeard = true
		h.sendLiveSharesLocked(room, m)
	}
	h.refreshOffersLocked(room)
	h.mu.Unlock()
	// The re-check at commit (item 3): a grant or free while AcceptAnswer
	// was in flight is sent at once, still under the endpoint lock.
	failed := h.syncBridgeHeld(m, meetingID, false)
	unlock()
	if failed {
		h.failClosedFromBridge(m)
	}
	return nil
}

// ssrcTakenLocked reports whether any SSRC of answer is declared by another
// member's committed answer or held by its in-flight reservation (2.4,
// R2-S, D1). h.mu must be held.
func (h *Hub) ssrcTakenLocked(room *Room, m *Member, answer *focus.AnswerInfo) bool {
	mine := answerSSRCs(answer)
	for _, other := range room.Members {
		if other == m {
			continue
		}
		held := other.pendingSSRCs
		if other.answer != nil {
			held = append(slices.Clone(held), answerSSRCs(other.answer)...)
		}
		for _, s := range mine {
			if slices.Contains(held, s) {
				return true
			}
		}
	}
	return false
}

// answerSSRCs lists every SSRC an answer declares, camera and share.
func answerSSRCs(a *focus.AnswerInfo) []uint32 {
	var out []uint32
	for _, s := range []uint32{a.AudioSSRC, a.ShareAudioSSRC} {
		if s != 0 {
			out = append(out, s)
		}
	}
	out = append(out, a.VideoSSRCs...)
	return append(out, a.ShareVideoSSRCs...)
}

func (h *Hub) refreshOffersLocked(room *Room) {
	for _, m := range room.Members {
		if m.transport != nil && !m.negotiating && !m.mediaFailed && m.offerRevision < room.MediaRevision {
			h.offerLocked(room, m)
		}
	}
}

func (h *Hub) offerLocked(room *Room, member *Member) {
	if member.mediaFailed {
		return // terminal: no offer reaches the member again (2.4, GM3)
	}
	// Slice 7 kit, step 4: a pooled receiver's offer comes from its own slot
	// table. Every shipped hub is pooled (EnablePool); false only in a hub
	// without the bridge (unit tests), which builds the media-slot offer below.
	if h.pooledOfferLocked(room, member) {
		return
	}
	// Paired audio+video slots: AudioSlots() == VideoSlots(DefaultPageSize)
	// while the scaffold keeps them 1:1 (P-L); P-2 re-keys this as the page map.
	peers := make([]focus.RemoteMedia, h.limits.AudioSlots())
	shares := make([]focus.RemoteMedia, h.limits.ShareSlots)
	for _, other := range room.Members {
		if other == member || other.answer == nil {
			continue
		}
		source := focus.RemoteMedia{ID: other.ID, AudioSSRC: other.answer.AudioSSRC}
		if len(other.answer.VideoSSRCs) > 0 {
			source.VideoSSRC = other.answer.VideoSSRCs[0]
		}
		peers[other.slot] = source
		// s<i> carries only the member holding share slot i, and only once its
		// answer carries share SSRCs (SCREEN-01 2.3, "Offer").
		if other.shareSlot >= 0 && (other.answer.ShareAudioSSRC != 0 || len(other.answer.ShareVideoSSRCs) > 0) {
			share := focus.RemoteMedia{ID: other.ID, AudioSSRC: other.answer.ShareAudioSSRC}
			if len(other.answer.ShareVideoSSRCs) > 0 {
				share.VideoSSRC = other.answer.ShareVideoSSRCs[0]
			}
			shares[other.shareSlot] = share
		}
	}
	member.offerVersion++
	member.offerRevision = room.MediaRevision
	member.negotiating = true
	if !member.enqueue(mustMarshal(&Message{Type: TypeOffer, SDP: focus.BuildParticipantOffer(member.transport, peers, shares, member.offerVersion, h.limits)})) {
		member.stop()
	}
}
