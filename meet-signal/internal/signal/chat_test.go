package signal

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

// UX-04 slice 1, Task 2 (plan 2026-10-03-ux04-chat-wiring.md).

func chatFrame(n int) *Message {
	return &Message{Type: TypeChat, Data: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, n))}
}

// readyGuest admits and readies a guest the way the host's Welcome does
// (ws.go TypeMLSWelcome), with the caller key an upgrade would have set.
func readyGuest(t *testing.T, h *Hub, id, key string) *Member {
	t.Helper()
	m, refusal := h.register("room", id, "")
	if m == nil {
		t.Fatalf("%s refused: %q", id, refusal)
	}
	h.rooms["room"].KeyPackages[id] = "a2V5"
	m.admitted = true
	if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("%s ready: %v", id, err)
	}
	drain(m)
	return m
}

// frames empties m's queue and returns the messages of type typ, in order.
func frames(t *testing.T, m *Member, typ string) []Message {
	t.Helper()
	var out []Message
	for len(m.send) > 0 {
		var msg Message
		if err := json.Unmarshal(<-m.send, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type == typ {
			out = append(out, msg)
		}
	}
	return out
}

// G2.1. The commit first (build review B6): with MLSSeq at 0, a relay that
// copied it would still carry no Seq.
func TestChatRelaysTheSameBytesToAdmittedMembersWithNoFromOrSeq(t *testing.T) {
	h, alice, mallory := hostedRoom(t) // mallory is knockless
	bob := readyGuest(t, h, "bob", "")
	if err := h.handle(alice, &Message{Type: TypeMLSCommit, Data: base64.StdEncoding.EncodeToString([]byte("c"))}); err != nil {
		t.Fatal(err)
	}
	seq := h.rooms["room"].MLSSeq
	if seq == 0 {
		t.Fatal("test needs MLSSeq > 0 before the chat frame")
	}
	for _, m := range []*Member{alice, bob, mallory} {
		drain(m)
	}
	in := chatFrame(40)
	if err := h.handle(bob, in); err != nil {
		t.Fatalf("chat: %v", err)
	}
	for _, m := range []*Member{alice, bob} {
		got := frames(t, m, TypeChat)
		if len(got) != 1 || got[0].Data != in.Data || got[0].From != "" || got[0].Seq != 0 {
			t.Fatalf("%s got %+v; want one chat frame, the same bytes, no From, no Seq", m.ID, got)
		}
	}
	if n := len(frames(t, mallory, TypeChat)); n != 0 {
		t.Fatalf("a knockless connection heard %d chat frames", n)
	}
	if h.rooms["room"].MLSSeq != seq {
		t.Fatal("chat moved MLSSeq")
	}
}

// G2.2
func TestChatFromSomeoneNotReadyIsRefusedAndNotRelayed(t *testing.T) {
	h, alice, mallory := hostedRoom(t)
	if err := h.handle(mallory, chatFrame(8)); err == nil {
		t.Fatal("a knockless connection's chat was accepted")
	}
	if n := len(frames(t, alice, TypeChat)); n != 0 {
		t.Fatalf("host heard %d chat frames from outside the room", n)
	}
}

// G2.2b (build ruling): a member the Welcome admitted, but who has not yet
// announced ready, is neither waiting nor knockless, so only the ready check
// refuses it.
func TestChatFromAnAdmittedMemberBeforeReadyIsRefused(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	bob, refusal := h.register("room", "bob", "")
	if bob == nil {
		t.Fatalf("bob refused: %q", refusal)
	}
	bob.admitted = true // what the host's Welcome does (ws.go TypeMLSWelcome); bob has not sent ready
	drain(alice)
	if err := h.handle(bob, chatFrame(8)); err == nil {
		t.Fatal("an admitted member's chat before ready was accepted")
	}
	if n := len(frames(t, alice, TypeChat)); n != 0 {
		t.Fatalf("host heard %d chat frames from a member who is not ready", n)
	}
}

// G2.3
func TestChatAtTheCapPassesAndOverTheCapIsRefusedForSizeSpendingNothing(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "k1")
	drain(alice)
	if err := h.handle(bob, &Message{Type: TypeChat, Data: strings.Repeat("A", maxChatData)}); err != nil {
		t.Fatalf("a frame at the cap: %v", err)
	}
	if n := len(frames(t, alice, TypeChat)); n != 1 {
		t.Fatalf("a frame at the cap was not relayed (%d)", n)
	}
	drain(bob)
	if err := h.handle(bob, &Message{Type: TypeChat, Data: strings.Repeat("A", maxChatData+4)}); err != nil {
		t.Fatalf("oversize must be chat-refused, not an error: %v", err)
	}
	ref := frames(t, bob, TypeChatRefused)
	if len(ref) != 1 || ref[0].Reason != chatReasonSize || ref[0].RetryAfterMs != 0 {
		t.Fatalf("got %+v; want one size refusal with no wait", ref)
	}
	if n := len(frames(t, alice, TypeChat)); n != 0 {
		t.Fatal("an oversize frame was relayed")
	}
	if got := bob.chatBudget.refill(h.now(), chatMemberBurst, chatMemberRefill); got != chatMemberBurst-1 {
		t.Fatalf("member bucket holds %v after one relay and one size refusal; want %d", got, chatMemberBurst-1)
	}
}

// G2.4
func TestChatRefusesEmptyOrMalformedDataWithoutSpending(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	for _, data := range []string{"", "!!!!"} {
		if err := h.handle(bob, &Message{Type: TypeChat, Data: data}); err == nil {
			t.Fatalf("data %q accepted", data)
		}
	}
	if n := len(frames(t, alice, TypeChat)); n != 0 {
		t.Fatal("malformed chat relayed")
	}
	if !bob.chatBudget.full(h.now(), chatMemberBurst, chatMemberRefill) {
		t.Fatal("a malformed frame spent the member bucket")
	}
}

// G2.5
func TestChatMemberBucketRefusesPastTheBurstAndRefills(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	ft := useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	for i := 0; i < chatMemberBurst; i++ {
		if err := h.handle(bob, chatFrame(8)); err != nil {
			t.Fatal(err)
		}
	}
	drain(bob)
	drain(alice)
	if err := h.handle(bob, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	ref := frames(t, bob, TypeChatRefused)
	if len(ref) != 1 || ref[0].Reason != chatReasonRate || ref[0].RetryAfterMs <= 0 || ref[0].RetryAfterMs > chatMemberRefill.Milliseconds() {
		t.Fatalf("got %+v; want one rate refusal with 0 < retryAfterMs <= %d", ref, chatMemberRefill.Milliseconds())
	}
	if n := len(frames(t, alice, TypeChat)); n != 0 {
		t.Fatal("a refused frame was relayed")
	}
	ft.advance(time.Duration(ref[0].RetryAfterMs) * time.Millisecond)
	if err := h.handle(bob, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeChat)); n != 1 {
		t.Fatal("retrying at retryAfterMs did not go through")
	}
}

// G2.5b (latch pm, build review): a wait that is not a whole millisecond is
// rounded up, so a retry at retryAfterMs never lands early and is refused again.
func TestChatRetryAfterRoundsUpAFractionalWait(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	ft := useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	for i := 0; i < chatMemberBurst; i++ {
		if err := h.handle(bob, chatFrame(8)); err != nil {
			t.Fatal(err)
		}
	}
	ft.advance(500 * time.Microsecond) // the member bucket's wait is now 1999.5 ms
	drain(bob)
	drain(alice)
	if err := h.handle(bob, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	ref := frames(t, bob, TypeChatRefused)
	if len(ref) != 1 || ref[0].Reason != chatReasonRate {
		t.Fatalf("got %+v; want one rate refusal", ref)
	}
	ft.advance(time.Duration(ref[0].RetryAfterMs) * time.Millisecond)
	if err := h.handle(bob, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeChat)); n != 1 {
		t.Fatalf("a retry at retryAfterMs %d was refused: the wait was rounded down", ref[0].RetryAfterMs)
	}
}

// G2.8
func TestChatBetweenTwoCommitsLeavesTheirSeqConsecutive(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	bob := readyGuest(t, h, "bob", "")
	drain(alice)
	commit := &Message{Type: TypeMLSCommit, Data: base64.StdEncoding.EncodeToString([]byte("c"))}
	if err := h.handle(alice, commit); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(bob, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(alice, commit); err != nil {
		t.Fatal(err)
	}
	var seqs []uint64
	for _, m := range frames(t, bob, TypeMLSCommit) {
		seqs = append(seqs, m.Seq)
	}
	if len(seqs) != 2 || seqs[1] != seqs[0]+1 {
		t.Fatalf("commit seqs %v around a chat frame; want consecutive", seqs)
	}
}

// G2.10 (vet F2): many ready members each send their burst while one receiver
// never drains. The room bucket keeps the relayed total under that receiver's
// queue, so broadcastLocked never drops it.
func TestChatRoomBucketKeepsARoomWideBurstUnderAStalledReceiversQueue(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	stalled := readyGuest(t, h, "stalled", "")
	const senders = 20
	if senders*chatMemberBurst <= cap(stalled.send) || chatRoomBurst >= cap(stalled.send) {
		t.Fatalf("test assumes %d x %d > queue %d > chatRoomBurst %d", senders, chatMemberBurst, cap(stalled.send), chatRoomBurst)
	}
	var ss []*Member
	for i := 0; i < senders; i++ {
		ss = append(ss, readyGuest(t, h, fmt.Sprintf("s%d", i), "")) // "" counts against no key bucket
	}
	drain(stalled) // the others' ready traffic; from here on it never drains
	for _, s := range ss {
		for i := 0; i < chatMemberBurst; i++ {
			if err := h.handle(s, chatFrame(8)); err != nil {
				t.Fatal(err)
			}
			for _, m := range append([]*Member{alice}, ss...) {
				drain(m)
			}
		}
	}
	select {
	case <-stalled.done:
		t.Fatal("a room-wide chat burst filled a stalled receiver's queue and it was dropped")
	default:
	}
	if n := len(frames(t, stalled, TypeChat)); n != chatRoomBurst {
		t.Fatalf("the stalled receiver holds %d chat frames; want the room burst %d", n, chatRoomBurst)
	}
}

// G2.11 (build review B1): a rate refusal spends no bucket (plan D12), so one
// member refused again and again cannot drain the room bucket the others share.
func TestChatRateRefusalSpendsNothingFromTheRoomBucket(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	carol := readyGuest(t, h, "carol", "")
	for i := 0; i < chatMemberBurst; i++ {
		if err := h.handle(bob, chatFrame(8)); err != nil {
			t.Fatal(err)
		}
	}
	drain(bob)
	for i := 0; i < chatRoomBurst; i++ { // bob's member bucket is empty, so each is refused
		if err := h.handle(bob, chatFrame(8)); err != nil {
			t.Fatal(err)
		}
	}
	if ref := frames(t, bob, TypeChatRefused); len(ref) != chatRoomBurst {
		t.Fatalf("bob got %d refusals; want %d", len(ref), chatRoomBurst)
	}
	if got := h.rooms["room"].chatBudget.refill(h.now(), chatRoomBurst, chatRoomRefill); got != chatRoomBurst-chatMemberBurst {
		t.Fatalf("room bucket holds %v after %d relays and %d refusals; want %d", got, chatMemberBurst, chatRoomBurst, chatRoomBurst-chatMemberBurst)
	}
	drain(alice)
	if err := h.handle(carol, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeChat)); n != 1 {
		t.Fatal("one member's refused frames drained the room bucket and refused another member")
	}
}

// G2.12 (re-vet R-B-1): a size refusal spends no bucket either, and it has no
// rate limit of its own, so a member sending oversize frames without end must
// not drain the room bucket the others share.
func TestChatSizeRefusalSpendsNothingFromTheRoomBucket(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	useFakeTimers(h)
	bob := readyGuest(t, h, "bob", "")
	carol := readyGuest(t, h, "carol", "")
	drain(bob)
	for i := 0; i < chatRoomBurst+1; i++ {
		if err := h.handle(bob, &Message{Type: TypeChat, Data: strings.Repeat("A", maxChatData+4)}); err != nil {
			t.Fatal(err)
		}
	}
	if ref := frames(t, bob, TypeChatRefused); len(ref) != chatRoomBurst+1 {
		t.Fatalf("bob got %d refusals; want %d", len(ref), chatRoomBurst+1)
	}
	if got := h.rooms["room"].chatBudget.refill(h.now(), chatRoomBurst, chatRoomRefill); got != chatRoomBurst {
		t.Fatalf("room bucket holds %v after %d size refusals; want it full at %d", got, chatRoomBurst+1, chatRoomBurst)
	}
	drain(alice)
	if err := h.handle(carol, chatFrame(8)); err != nil {
		t.Fatal(err)
	}
	if n := len(frames(t, alice, TypeChat)); n != 1 {
		t.Fatal("one member's oversize frames drained the room bucket and refused another member")
	}
}
