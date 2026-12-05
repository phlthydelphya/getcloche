package signal

import (
	"encoding/base64"
	"time"
)

// Direct chats (owner ruling 2026-11-23). Two members talk through a
// two-person MLS group of their own, made on the first message. A `direct`
// frame goes to one member only, so no one else in the room receives it or
// can tell it happened. The server sees who sends to whom and how much, as it
// must to route the frame, and keeps none of it: nothing here is stored,
// logged or counted beyond the rate buckets. It never reads Data.
//
// Kinds:
//   - kp-request: no Data. "Send me a fresh key package for our pair."
//   - kp: one KeyPackage, which the receiver binds to the sender's room key.
//   - welcome: the Welcome into the pair group.
//   - msg: one MLS application message in the pair group.
const (
	directKindKPRequest = "kp-request"
	directKindKP        = "kp"
	directKindWelcome   = "welcome"
	directKindMsg       = "msg"

	directReasonSize = "size"
	directReasonRate = "rate"
	directReasonGone = "gone" // the receiver is not a ready member of this room
	directReasonOff  = "off"  // a guest's message while a moderator has guest chat off

	// maxDirectData caps a frame's base64 Data, in characters. A pair Welcome
	// is the largest frame; scripts/mls.test.cjs ("direct T5") measures every
	// kind against this number, and the two move together.
	maxDirectData = 12288

	// Messages: the same per-member pace as group chat, in a bucket of their own.
	directMemberBurst  = 5
	directMemberRefill = 2 * time.Second
	// Setup: a pair costs one or two frames a side, so a member opening a
	// few pairs at once fits the burst, and minting packages stays slow after.
	setupMemberBurst  = 6
	setupMemberRefill = 5 * time.Second
	// Every direct frame in a room, setup included, shares one bucket that
	// keeps a burst under a receiver's 64-slot send queue, as chat's does.
	directRoomBurst  = 32
	directRoomRefill = time.Second / 16
)

func validDirectKind(kind string) bool {
	switch kind {
	case directKindKPRequest, directKindKP, directKindWelcome, directKindMsg:
		return true
	}
	return false
}

func (h *Hub) handleDirect(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	if room == nil || !h.chatMemberLocked(room, m) {
		return errText("only ready members may send direct frames")
	}
	if !validDirectKind(msg.Kind) {
		return errText("invalid direct kind")
	}
	if msg.Kind == directKindKPRequest {
		if msg.Data != "" {
			return errText("invalid direct data")
		}
	} else {
		// Size before decode, and both before any bucket: a refusal spends nothing.
		if len(msg.Data) > maxDirectData {
			h.refuseDirectLocked(m, msg.Ref, directReasonSize, 0)
			return nil
		}
		if data, err := base64.StdEncoding.DecodeString(msg.Data); err != nil || len(data) == 0 {
			return errText("invalid direct data")
		}
	}
	to := room.Members[msg.To]
	if to == nil || to == m || !h.chatMemberLocked(room, to) {
		h.refuseDirectLocked(m, msg.Ref, directReasonGone, 0)
		return nil
	}
	// The host and the co-hosts keep talking; a guest's pair setup still goes
	// through, so a guest can read what a moderator sends it.
	if msg.Kind == directKindMsg && room.GuestChatDisabled && !room.moderatorAuthority(m.ID) {
		h.refuseDirectLocked(m, msg.Ref, directReasonOff, 0)
		return nil
	}
	now := h.now()
	member, burst, refill := &m.setupBudget, setupMemberBurst, setupMemberRefill
	if msg.Kind == directKindMsg {
		member, burst, refill = &m.directBudget, directMemberBurst, directMemberRefill
	}
	wait := budgetWait(member, now, burst, refill)
	if w := budgetWait(&room.directBudget, now, directRoomBurst, directRoomRefill); w > wait {
		wait = w
	}
	if wait > 0 {
		h.refuseDirectLocked(m, msg.Ref, directReasonRate, wait)
		return nil
	}
	member.spend(now, burst, refill)
	room.directBudget.spend(now, directRoomBurst, directRoomRefill)
	// From is the server's own record of the sender; the receiver still
	// checks it against the MLS sender, so a wrong From only fails to open.
	if !to.enqueue(mustMarshal(&Message{Type: TypeDirect, From: m.ID, Kind: msg.Kind, Data: msg.Data})) {
		to.stop()
	}
	return nil
}

// refuseDirectLocked tells only the sender, naming the frame by the sender's
// own ref. The wait is rounded up, as chat's is.
func (h *Hub) refuseDirectLocked(m *Member, ref uint64, reason string, wait time.Duration) {
	ms := wait.Milliseconds()
	if time.Duration(ms)*time.Millisecond < wait {
		ms++
	}
	if !m.enqueue(mustMarshal(&Message{Type: TypeDirectRefused, Ref: ref, Reason: reason, RetryAfterMs: ms})) {
		m.stop()
	}
}
