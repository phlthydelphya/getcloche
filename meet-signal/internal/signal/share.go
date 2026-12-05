package signal

import "time"

// Screen share slots (SCREEN-01 design 2.3). A member holding share slot i
// sends its share on the sa/sv pair and every other member receives it in
// s<i>. Every grant and every free bumps MediaRevision and broadcasts
// share-state in the same h.mu section.

const (
	codeNoShareSlot = "no-share-slot"
	codeShareRate   = "share-rate"
)

// Share rate limit and coalescing (2.3, G1). The numbers are proposals for
// the T2 sign-off.
const (
	shareMemberBurst  = 3
	shareMemberRefill = 10 * time.Second
	shareRoomRefill   = 5 * time.Second // the room burst is 2 x ShareSlots
	shareRoundSpacing = 500 * time.Millisecond
)

func (h *Hub) handleShareStart(m *Member) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	// The gate comes first: a member without media never gets a share slot
	// (2.3). endpointID and transport are set together; both stay checked.
	// At ShareSlots 0 sharing is off.
	if !m.ready || m.slot < 0 || m.transport == nil || m.endpointID == "" {
		return codedError(codeNoMediaSlot, "share requires media", m.ID)
	}
	if h.limits.ShareSlots == 0 {
		return codedError(codeNoShareSlot, "sharing is off", m.ID)
	}
	room := h.memberRoomLocked(m)
	if room == nil {
		return errText("no such room")
	}
	// Slice 6: while a moderator has guest share off, only the host and the
	// co-hosts may share.
	if room.GuestShareDisabled && !room.moderatorAuthority(m.ID) {
		return codedError(codeGuestShareDisabled, "guest screen share is off", m.ID)
	}
	if m.shareSlot >= 0 {
		return nil
	}
	now, roomBurst := h.now(), 2*h.limits.ShareSlots
	if !m.shareBudget.allow(now, shareMemberBurst, shareMemberRefill) || !room.shareBudget.allow(now, roomBurst, shareRoomRefill) {
		return codedError(codeShareRate, "share-start rate exceeded", m.ID)
	}
	h.assignShareSlotLocked(room, m)
	if m.shareSlot < 0 {
		return codedError(codeNoShareSlot, "no share slot free", m.ID)
	}
	m.shareBudget.spend(now, shareMemberBurst, shareMemberRefill)
	room.shareBudget.spend(now, roomBurst, shareRoomRefill)
	h.startBridgeSyncLocked(room, m)
	sharing := true
	h.broadcastLocked(room, &Message{Type: TypeShareState, ClientID: m.ID, Sharing: &sharing})
	room.MediaRevision++
	h.shareRoundLocked(room)
	return nil
}

// shareRoundLocked sends the re-offer round for a share change at most once
// per shareRoundSpacing per room, so at most once per member (2.3,
// coalescing): at once when the last share round is that old, otherwise once
// when it falls due, carrying the latest state. h.mu must be held.
func (h *Hub) shareRoundLocked(room *Room) {
	if room.shareRoundArmed {
		return
	}
	now := h.now()
	if wait := room.shareRoundAt.Add(shareRoundSpacing).Sub(now); !room.shareRoundAt.IsZero() && wait > 0 {
		room.shareRoundArmed = true
		h.afterFunc(wait, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.rooms[room.ID] != room {
				return
			}
			room.shareRoundArmed = false
			room.shareRoundAt = h.now()
			h.refreshOffersLocked(room)
		})
		return
	}
	room.shareRoundAt = now
	h.refreshOffersLocked(room)
}

// handleShareStop is never refused, and spends work only when a share is live.
func (h *Hub) handleShareStop(m *Member) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.memberRoomLocked(m)
	if room == nil || !h.releaseShareSlotLocked(room, m) {
		return nil
	}
	room.MediaRevision++
	h.shareRoundLocked(room)
	return nil
}

// assignShareSlotLocked gives m the lowest share slot below ShareSlots that no
// member holds, or leaves m.shareSlot at -1 when none is free. It matches
// assignSlotLocked: scalar overwrite, used slots excluded, h.mu held.
func (h *Hub) assignShareSlotLocked(room *Room, m *Member) {
	if m.shareSlot >= 0 {
		return
	}
	used := make(map[int]bool)
	for _, other := range room.Members {
		if other.shareSlot >= 0 {
			used[other.shareSlot] = true
		}
	}
	for s := 0; s < h.limits.ShareSlots; s++ {
		if !used[s] {
			m.shareSlot = s
			return
		}
	}
}

// sendLiveSharesLocked tells m about every share already live, the way it would have heard
// had it been in the room at the grant. share-state is broadcast only at a grant or a free,
// and a waiting guest gets no room traffic, so a member who joined, or was let in, after a
// share began would never play it. The caller sends this once, at m's first media-ready, and
// every later grant and free reaches m by broadcast. h.mu must be held.
func (h *Hub) sendLiveSharesLocked(room *Room, m *Member) {
	sharing := true
	for _, other := range room.Members {
		if other == m || other.shareSlot < 0 {
			continue
		}
		if !m.enqueue(mustMarshal(&Message{Type: TypeShareState, ClientID: other.ID, Sharing: &sharing})) {
			m.stop()
			return
		}
	}
}

// releaseShareSlotLocked frees m's share slot, if it holds one, and tells the
// room so no one is shown sharing after the slot is gone [D3]. The caller
// bumps MediaRevision. It reports whether a slot was freed. h.mu must be held.
func (h *Hub) releaseShareSlotLocked(room *Room, m *Member) bool {
	if m.shareSlot < 0 {
		return false
	}
	m.shareSlot = -1
	h.startBridgeSyncLocked(room, m)
	sharing := false
	h.broadcastLocked(room, &Message{Type: TypeShareState, ClientID: m.ID, Sharing: &sharing})
	return true
}

// answerRejectCap is the number of consecutive rejected answers after which
// a member's media fails for good (2.4, latch pm's Q8 answer).
const answerRejectCap = 3

const codeMediaFailed = "media-failed"

// rejectAnswerLocked is every rejection's path (2.4, R2-2, Q8): the
// negotiation and the reservation are cleared and the rejection is counted
// and logged, never with the SDP (n10). Rejections 1 and 2 retry: a share
// slot the member holds is freed [D3], and the member alone is re-offered,
// unless others already receive the slot's sources, when the room is. The
// third is terminal. h.mu must be held.
func (h *Hub) rejectAnswerLocked(m *Member, reason string) {
	m.pendingSSRCs = nil
	m.negotiating = false
	if m.mediaFailed {
		return
	}
	m.answerRejects++
	h.log.Printf("answer rejected: reason=%s count=%d", reason, m.answerRejects)
	room := h.rooms[m.roomID]
	if m.answerRejects >= answerRejectCap {
		h.failClosedLocked(room, m)
		return
	}
	if h.releaseShareSlotLocked(room, m) && shareCommitted(m) {
		room.MediaRevision++
		h.refreshOffersLocked(room)
		return
	}
	h.offerLocked(room, m)
}

// failClosedLocked is the terminal path, shared by the third rejection and
// the bridge's fail-closed section (2.4, item 7): the flag first, so no
// offer made here or later reaches the member; the share slot freed,
// re-offering the others only when they received its sources; media-failed
// once; and the member's bridge endpoint expired. endpointID stays set, so
// the connection cannot media-join again. h.mu must be held.
func (h *Hub) failClosedLocked(room *Room, m *Member) {
	m.mediaFailed = true
	m.bridgeClosed = true // the free's own sync sends nothing (n12)
	if h.releaseShareSlotLocked(room, m) && shareCommitted(m) {
		room.MediaRevision++
		h.refreshOffersLocked(room)
	}
	if !m.enqueue(mustMarshal(errorMessage(codedError(codeMediaFailed, "media setup failed", m.ID)))) {
		m.stop()
	}
	h.queueExpireLocked(room.MeetingID, m.endpointID)
}

// shareCommitted reports whether m's committed answer carries share SSRCs,
// which is what offerLocked puts in others' s<i>.
func shareCommitted(m *Member) bool {
	return m.answer != nil && (m.answer.ShareAudioSSRC != 0 || len(m.answer.ShareVideoSSRCs) > 0)
}
