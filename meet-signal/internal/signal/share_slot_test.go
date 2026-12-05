package signal

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
)

// SCREEN-01 step 4: share-start, share-stop, share-state, the gate and the
// allocator (design 2.3; T-G3, T-G4).

// messagesOf drains m's queue and decodes every frame.
func messagesOf(t *testing.T, m *Member) []Message {
	t.Helper()
	var out []Message
	for _, raw := range rawMessages(m) {
		var msg Message
		if err := json.Unmarshal([]byte(raw), &msg); err != nil {
			t.Fatal(err)
		}
		out = append(out, msg)
	}
	return out
}

// shareStates returns the share-state frames among msgs as "id:true|false".
func shareStates(msgs []Message) []string {
	var out []string
	for _, msg := range msgs {
		if msg.Type == TypeShareState {
			out = append(out, fmt.Sprintf("%s:%v", msg.ClientID, msg.Sharing != nil && *msg.Sharing))
		}
	}
	return out
}

// answered is mediaMember plus an accepted camera answer.
func answered(t *testing.T, h *Hub, room, id string, audio, video uint32) *Member {
	t.Helper()
	m := mediaMember(t, h, room, id)
	if err := h.handle(m, &Message{Type: TypeAnswer, SDP: answerSDP(audio, video)}); err != nil {
		t.Fatalf("%s answer: %v", id, err)
	}
	return m
}

func codeOf(err error) string {
	if err == nil {
		return ""
	}
	return errorMessage(err).Code
}

// T-G4 [R2-8]: the gate refuses share-start in each of the three reachable
// states without media, with no-media-slot, and grants nothing.
func TestShareGateRefusesMembersWithoutMedia(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	h.limits.MediaSlots = 2
	alice := answered(t, h, "room", "alice", 11, 12)
	room := h.rooms["room"]

	notReady, _ := h.register("room", "nready", "")
	ready := readyMembers(t, h, "room", 2)
	noEndpoint, noSlot := ready[0], ready[1] // g1 took the last media slot and never joined media
	if noEndpoint.slot < 0 || noSlot.slot >= 0 {
		t.Fatalf("setup: g1 slot %d (want >= 0), g2 slot %d (want -1)", noEndpoint.slot, noSlot.slot)
	}
	drain(alice)
	rev := room.MediaRevision
	for _, m := range []*Member{notReady, noSlot, noEndpoint} {
		err := h.handle(m, &Message{Type: TypeShareStart})
		if codeOf(err) != "no-media-slot" {
			t.Fatalf("%s share-start: %v, want coded no-media-slot", m.ID, err)
		}
		if m.shareSlot != -1 {
			t.Fatalf("%s holds share slot %d after a refusal", m.ID, m.shareSlot)
		}
	}
	if room.MediaRevision != rev {
		t.Fatal("a refused share-start bumped MediaRevision")
	}
	if got := shareStates(messagesOf(t, alice)); len(got) != 0 {
		t.Fatalf("share-state after refusals: %v", got)
	}
}

// T-G3: the allocator grants the lowest free share slot to a member with
// media, announces it, bumps MediaRevision once, refuses past the cap and at
// ShareSlots = 0, and a repeat share-start grants nothing and bumps nothing.
func TestShareSlotAllocatorGrantsAndRefuses(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	alice := answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	room := h.rooms["room"]

	h.limits.ShareSlots = 0
	if err := h.handle(alice, &Message{Type: TypeShareStart}); codeOf(err) != "no-share-slot" {
		t.Fatalf("share-start at ShareSlots = 0: %v, want coded no-share-slot", err)
	}

	h.limits.ShareSlots = 1
	drain(alice)
	drain(bob)
	rev := room.MediaRevision
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("alice share-start: %v", err)
	}
	if alice.shareSlot != 0 || room.MediaRevision != rev+1 {
		t.Fatalf("grant: shareSlot %d, MediaRevision +%d; want 0 and +1", alice.shareSlot, room.MediaRevision-rev)
	}
	for _, m := range []*Member{alice, bob} {
		if got := shareStates(messagesOf(t, m)); len(got) != 1 || got[0] != "alice:true" {
			t.Fatalf("%s share-state = %v, want [alice:true]", m.ID, got)
		}
	}
	if err := h.handle(bob, &Message{Type: TypeShareStart}); codeOf(err) != "no-share-slot" {
		t.Fatalf("bob share-start past the cap: %v, want coded no-share-slot", err)
	}
	rev = room.MediaRevision
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("repeat share-start: %v", err)
	}
	if alice.shareSlot != 0 || room.MediaRevision != rev {
		t.Fatalf("repeat share-start: shareSlot %d, MediaRevision +%d; want 0 and +0", alice.shareSlot, room.MediaRevision-rev)
	}
	if got := shareStates(messagesOf(t, bob)); len(got) != 0 {
		t.Fatalf("a repeat share-start was announced: %v", got)
	}
}

// T-G3 [D3]: a share slot is freed on stop, leave and drop (liveness expiry
// takes the drop's path), each free broadcasting share-state false and
// bumping MediaRevision; the slot is then free for another member. share-stop
// without a share spends nothing.
func TestShareSlotFreesAnnounceSharingFalse(t *testing.T) {
	for _, trigger := range []string{"stop", "leave", "drop"} {
		t.Run(trigger, func(t *testing.T) {
			h := shareHub(t, newFakeJVB(t))
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			bob := answered(t, h, "room", "bob", 21, 22)
			room := h.rooms["room"]
			drain(alice)
			rev := room.MediaRevision
			if err := h.handle(bob, &Message{Type: TypeShareStop}); err != nil {
				t.Fatalf("share-stop without a share: %v", err)
			}
			if room.MediaRevision != rev || len(shareStates(messagesOf(t, alice))) != 0 {
				t.Fatal("share-stop without a share spent work")
			}
			if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
				t.Fatalf("share-start: %v", err)
			}
			drain(alice)
			drain(bob)
			rev = room.MediaRevision
			switch trigger {
			case "stop":
				if err := h.handle(alice, &Message{Type: TypeShareStop}); err != nil {
					t.Fatalf("share-stop: %v", err)
				}
			case "leave":
				if err := h.handle(alice, &Message{Type: TypeLeave}); err != nil {
					t.Fatalf("leave: %v", err)
				}
				h.unregister(alice) // the reader's defer, once the socket closes
			case "drop":
				h.unregister(alice)
			}
			if room.MediaRevision <= rev {
				t.Fatal("the free did not bump MediaRevision")
			}
			if got := shareStates(messagesOf(t, bob)); len(got) != 1 || got[0] != "alice:false" {
				t.Fatalf("bob share-state = %v, want [alice:false]", got)
			}
			if trigger == "stop" {
				if got := shareStates(messagesOf(t, alice)); len(got) != 1 || got[0] != "alice:false" {
					t.Fatalf("alice share-state = %v, want [alice:false]", got)
				}
			}
			if err := h.handle(bob, &Message{Type: TypeShareStart}); err != nil || bob.shareSlot != 0 {
				t.Fatalf("bob share-start after the free: %v, slot %d", err, bob.shareSlot)
			}
		})
	}
}

// T-G3: concurrent share-starts never grant one slot twice (run with -race).
func TestConcurrentShareStartsGrantEachSlotOnce(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	members := make([]*Member, 0, 6)
	for i := 0; i < 6; i++ {
		members = append(members, answered(t, h, "room", fmt.Sprintf("m%d", i), uint32(100+2*i), uint32(101+2*i)))
	}
	var wg sync.WaitGroup
	for _, m := range members {
		wg.Add(1)
		go func(m *Member) {
			defer wg.Done()
			h.handle(m, &Message{Type: TypeShareStart})
		}(m)
	}
	wg.Wait()
	h.mu.Lock()
	defer h.mu.Unlock()
	held := map[int]string{}
	for _, m := range members {
		if m.shareSlot < 0 {
			continue
		}
		if other, dup := held[m.shareSlot]; dup {
			t.Fatalf("share slot %d granted to %s and %s", m.shareSlot, other, m.ID)
		}
		held[m.shareSlot] = m.ID
	}
	if len(held) != 2 {
		t.Fatalf("granted %d share slots, want 2", len(held))
	}
}

// T-G3 [R2-S]: stop then start with identical share SSRCs still re-offers
// every receiver with the share (each round once it falls due, 2.3).
func TestShareRestartWithSameSSRCsReoffersReceivers(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	ft := useFakeTimers(h)
	h.limits.ShareSlots = 1
	alice := answered(t, h, "room", "alice", 11, 12)
	bob := answered(t, h, "room", "bob", 21, 22)
	settle(t, h, alice, 11, 12)
	settle(t, h, bob, 21, 22)
	alice.answer.ShareAudioSSRC, alice.answer.ShareVideoSSRCs = 13, []uint32{14}
	for i, step := range []struct {
		msg   string
		share bool
	}{{TypeShareStart, true}, {TypeShareStop, false}, {TypeShareStart, true}} {
		drain(bob)
		if err := h.handle(alice, &Message{Type: step.msg}); err != nil {
			t.Fatalf("step %d %s: %v", i, step.msg, err)
		}
		ft.advance(shareRoundSpacing)
		offer := lastOffer(t, bob)
		if got := strings.Contains(section(offer, "s0v"), "a=ssrc:14 msid:alice.share"); got != step.share {
			t.Fatalf("step %d %s: bob's offer carries alice's share = %v, want %v", i, step.msg, got, step.share)
		}
		settle(t, h, bob, 21, 22)
		alice.negotiating = false // alice answers her own re-offer; her share SSRCs stay as set
	}
}

// settle answers m's pending offers with the same camera SSRCs until none is
// pending.
func settle(t *testing.T, h *Hub, m *Member, audio, video uint32) {
	t.Helper()
	for i := 0; m.negotiating; i++ {
		if i == 5 {
			t.Fatalf("%s still negotiating after 5 answers", m.ID)
		}
		if err := h.handle(m, &Message{Type: TypeAnswer, SDP: answerSDP(audio, video)}); err != nil {
			t.Fatalf("%s answer: %v", m.ID, err)
		}
	}
}

// A share that was already live when a member arrived reaches that member too. share-state is
// broadcast only at a grant or a free, and a waiting guest gets no room traffic, so without this
// someone who joined, or was let in, after the share began never plays its picture or sound.
// The member hears once, at its first media-ready, and each later change as before.
func TestLateJoinerHearsSharesAlreadyLive(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.limits.ShareSlots = 2
	alice := answered(t, h, "room", "alice", 11, 12)
	if err := h.handle(alice, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("alice share-start: %v", err)
	}
	drain(alice)
	bob := mediaMember(t, h, "room", "bob")
	if got := shareStates(messagesOf(t, bob)); len(got) != 0 {
		t.Fatalf("bob heard %v before media-ready", got)
	}
	if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: answerSDP(21, 22)}); err != nil {
		t.Fatalf("bob answer: %v", err)
	}
	msgs := messagesOf(t, bob)
	if got := shareStates(msgs); len(got) != 1 || got[0] != "alice:true" {
		t.Fatalf("bob's first media-ready: share-state %v, want [alice:true]", got)
	}
	ready, state := -1, -1
	for i, msg := range msgs {
		if msg.Type == TypeMediaReady && ready < 0 {
			ready = i
		}
		if msg.Type == TypeShareState {
			state = i
		}
	}
	if ready < 0 || state < ready {
		t.Fatalf("share-state at %d, media-ready at %d: want the replay right after media-ready", state, ready)
	}
	if got := shareStates(messagesOf(t, alice)); len(got) != 0 {
		t.Fatalf("alice was told about shares again: %v", got)
	}

	// A later answer from bob tells him nothing he already knows.
	carol := answered(t, h, "room", "carol", 31, 32)
	drain(carol)
	drain(bob)
	h.mu.Lock()
	h.refreshOffersLocked(h.rooms["room"])
	h.mu.Unlock()
	drain(bob)
	if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: answerSDP(21, 22)}); err != nil {
		t.Fatalf("bob second answer: %v", err)
	}
	if got := shareStates(messagesOf(t, bob)); len(got) != 0 {
		t.Fatalf("bob's later media-ready repeated share-state %v", got)
	}

	// The stop still reaches everyone, bob included.
	if err := h.handle(alice, &Message{Type: TypeShareStop}); err != nil {
		t.Fatalf("alice share-stop: %v", err)
	}
	if got := shareStates(messagesOf(t, bob)); len(got) != 1 || got[0] != "alice:false" {
		t.Fatalf("bob after the stop: %v, want [alice:false]", got)
	}
}
