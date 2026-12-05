package signal

import (
	"encoding/base64"
	"time"
)

// UX-04 group chat (plan docs/superpowers/plans/2026-10-03-ux04-chat-wiring.md,
// Task 2). A `chat` frame carries one MLS application message. The server
// checks who sent it, its size and three token buckets, then relays the bytes
// verbatim to every admitted member, the sender included: the sender uses its
// echo to learn where the frame fell in the room's order (plan D15). It never
// reads, stores or numbers chat, and the relay carries no From (plan D5, D6).
const (
	chatReasonSize = "size"
	chatReasonRate = "rate"

	// maxChatData caps a frame's base64 Data, in characters. scripts/mls.test.cjs
	// ("chat T1.8") seals the largest plaintext an honest client builds and
	// asserts it fits; the two numbers move together.
	maxChatData = 8192

	// Rate caps (plan D12): proposals for the T2 sign-off, as share.go's are.
	// One bucket per member, and one per room. Nothing ties a member to a
	// caller, so a rejoin under a new clientId starts a fresh member bucket;
	// the room's bucket still bounds the room. The room's bucket keeps a room-wide burst under a receiver's 64-slot send queue, because
	// broadcastLocked drops a member whose queue is full (vet F2).
	chatMemberBurst  = 5
	chatMemberRefill = 2 * time.Second
	chatRoomBurst    = 32
	chatRoomRefill   = time.Second / 16
)

// chatMemberLocked reports whether m may chat: a ready member, neither
// waiting nor knockless, which are the people broadcastLocked sends room
// traffic to. The hub lock must be held.
func (h *Hub) chatMemberLocked(room *Room, m *Member) bool {
	return m.ready && room.Waiting[m.ID] == nil && !h.knockless(room, m)
}

func (h *Hub) handleChat(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	if room == nil || !h.chatMemberLocked(room, m) {
		return errText("only ready members may chat")
	}
	// Size before decode, and both before any bucket: a refusal spends nothing.
	if len(msg.Data) > maxChatData {
		h.refuseChatLocked(m, chatReasonSize, 0)
		return nil
	}
	if data, err := base64.StdEncoding.DecodeString(msg.Data); err != nil || len(data) == 0 {
		return errText("invalid chat data")
	}
	now := h.now()
	wait := budgetWait(&m.chatBudget, now, chatMemberBurst, chatMemberRefill)
	if w := budgetWait(&room.chatBudget, now, chatRoomBurst, chatRoomRefill); w > wait {
		wait = w
	}
	if wait > 0 {
		h.refuseChatLocked(m, chatReasonRate, wait)
		return nil
	}
	m.chatBudget.spend(now, chatMemberBurst, chatMemberRefill)
	room.chatBudget.spend(now, chatRoomBurst, chatRoomRefill)
	h.broadcastLocked(room, &Message{Type: TypeChat, Data: msg.Data})
	return nil
}

// budgetWait is how long until b holds a token at now; 0 when it holds one.
func budgetWait(b *joinBudget, now time.Time, burst int, interval time.Duration) time.Duration {
	tokens := b.refill(now, burst, interval)
	if tokens >= 1 {
		return 0
	}
	return time.Duration((1 - tokens) * float64(interval))
}

// refuseChatLocked tells only the sender (amendment §3.6). The wait is rounded
// up, so a retry at retryAfterMs never lands early. A sender whose queue is
// full is dropped, as broadcastLocked drops one.
func (h *Hub) refuseChatLocked(m *Member, reason string, wait time.Duration) {
	ms := wait.Milliseconds()
	if time.Duration(ms)*time.Millisecond < wait {
		ms++
	}
	if !m.enqueue(mustMarshal(&Message{Type: TypeChatRefused, Reason: reason, RetryAfterMs: ms})) {
		m.stop()
	}
}
