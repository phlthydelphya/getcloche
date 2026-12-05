package signal

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

// TestEmpiricalInvariant8SelectiveRevocation verifies that revoking invite A
// withdraws knocks using invite A BEFORE host receives invite-revoked,
// while knocks using invite B remain completely unaffected and can be admitted.
func TestEmpiricalInvariant8SelectiveRevocation(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	alice.ready = true
	drain(alice)

	invA_ID, invA_Sec := mintHostInvite(t, h, alice)
	invB_ID, invB_Sec := mintHostInvite(t, h, alice)

	// Guests 1 and 2 knock with Invite A
	g1, _ := h.registerWithSession("room", "g1", "", "")
	g2, _ := h.registerWithSession("room", "g2", "", "")
	drain(g1)
	drain(g2)
	if err := h.handle(g1, knockWithInvite("k1", "hash1", invA_ID, invA_Sec)); err != nil {
		t.Fatalf("g1 knock failed: %v", err)
	}
	if err := h.handle(g2, knockWithInvite("k2", "hash2", invA_ID, invA_Sec)); err != nil {
		t.Fatalf("g2 knock failed: %v", err)
	}

	// Guests 3 and 4 knock with Invite B
	g3, _ := h.registerWithSession("room", "g3", "", "")
	g4, _ := h.registerWithSession("room", "g4", "", "")
	drain(g3)
	drain(g4)
	if err := h.handle(g3, knockWithInvite("k3", "hash3", invB_ID, invB_Sec)); err != nil {
		t.Fatalf("g3 knock failed: %v", err)
	}
	if err := h.handle(g4, knockWithInvite("k4", "hash4", invB_ID, invB_Sec)); err != nil {
		t.Fatalf("g4 knock failed: %v", err)
	}

	// Drain host notifications of the 4 knocks
	for i := 0; i < 4; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnock {
			t.Fatalf("host expected TypeKnock, got %s", msg.Type)
		}
	}

	// Host revokes Invite A
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invA_ID}); err != nil {
		t.Fatalf("handle invite-revoke: %v", err)
	}

	// Strict verification of message order to host:
	// Exactly 2 TypeKnockWithdrawn messages for g1 and g2, THEN 1 TypeInviteRevoked
	withdrawnClients := make(map[string]bool)
	for i := 0; i < 2; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnockWithdrawn {
			t.Fatalf("message %d before ack: expected TypeKnockWithdrawn, got %s", i, msg.Type)
		}
		withdrawnClients[msg.ClientID] = true
	}
	if !withdrawnClients["g1"] || !withdrawnClients["g2"] {
		t.Fatalf("withdrawn clients = %+v, want g1 and g2", withdrawnClients)
	}

	// Next message MUST be the revocation ack
	ack := readMsg(t, alice)
	if ack.Type != TypeInviteRevoked || ack.InviteID != invA_ID {
		t.Fatalf("expected TypeInviteRevoked for %s, got %+v", invA_ID, ack)
	}

	// Verify no more messages queued for alice
	select {
	case m := <-alice.send:
		t.Fatalf("unexpected extra message to host: %s", m)
	default:
	}

	// Verify g1 and g2 received invite-invalid and are closed
	for _, g := range []*Member{g1, g2} {
		out := readMsg(t, g)
		if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("guest outcome = %+v, want invite-invalid", out)
		}
		select {
		case <-g.done:
		default:
			t.Fatalf("guest %s connection was not closed", g.ID)
		}
	}

	// Verify g3 and g4 are STILL waiting in room
	room := h.rooms["room"]
	if room.Waiting["g3"] == nil || room.Waiting["g4"] == nil {
		t.Fatal("g3 or g4 was unexpectedly removed from room.Waiting")
	}

	// Host can now admit g3
	if err := h.handle(alice, &Message{
		Type: TypeMLSWelcome,
		To:   "g3",
		Data: "dGVzdC1kYXRh", // base64
	}); err != nil {
		t.Fatalf("host admit g3 failed: %v", err)
	}

	if !g3.admitted {
		t.Fatal("g3 was not admitted")
	}
	if room.Waiting["g3"] != nil {
		t.Fatal("g3 is still in Waiting after admission")
	}

	// New knock with revoked Invite A is rejected
	g5, _ := h.registerWithSession("room", "g5", "", "")
	drain(g5)
	if err := h.handle(g5, knockWithInvite("k5", "hash5", invA_ID, invA_Sec)); err != nil {
		t.Fatalf("g5 knock unexpected error: %v", err)
	}
	out5 := readMsg(t, g5)
	if out5.Outcome == nil || out5.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("g5 with revoked invite got %+v, want invite-invalid", out5)
	}

	// New knock with active Invite B is accepted into waiting
	g6, _ := h.registerWithSession("room", "g6", "", "")
	drain(g6)
	if err := h.handle(g6, knockWithInvite("k6", "hash6", invB_ID, invB_Sec)); err != nil {
		t.Fatalf("g6 knock unexpected error: %v", err)
	}
	if room.Waiting["g6"] == nil {
		t.Fatal("g6 with active Invite B was not added to room.Waiting")
	}
}

// TestEmpiricalBufferExhaustionFailClosed tests all edge boundaries of host send buffer
// during revocation to confirm strict fail-closed termination with no acknowledgment.
func TestEmpiricalBufferExhaustionFailClosed(t *testing.T) {
	// Case 1: Buffer completely full (64/64). 1 knock waiting.
	// 1st withdrawal fails -> host closed, no ack.
	t.Run("Buffer64FullOnWithdrawal", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		bob, _ := h.register("room", "bob", "")
		drain(bob)
		_ = h.handle(bob, knockWithInvite("kb", "hb", invID, invSec))

		// Fill Alice's send buffer to capacity (64)
		for len(alice.send) < cap(alice.send) {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

		// Host must be terminated
		select {
		case <-alice.done:
		default:
			t.Fatal("host was not stopped when send buffer was full")
		}

		// Drain buffer and ensure NO TypeInviteRevoked was ever enqueued
		for len(alice.send) > 0 {
			raw := <-alice.send
			var m Message
			_ = json.Unmarshal(raw, &m)
			if m.Type == TypeInviteRevoked {
				t.Fatal("host send buffer contains TypeInviteRevoked after buffer exhaustion")
			}
		}
	})

	// Case 2: Buffer has 1 slot left (63/64). 2 knocks waiting.
	// 1st withdrawal succeeds (64/64), 2nd withdrawal fails -> host closed, no ack.
	t.Run("BufferExhaustedOnSecondWithdrawal", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		b1, _ := h.registerWithSession("room", "b1", "", "")
		b2, _ := h.registerWithSession("room", "b2", "", "")
		drain(b1)
		drain(b2)
		_ = h.handle(b1, knockWithInvite("k1", "h1", invID, invSec))
		_ = h.handle(b2, knockWithInvite("k2", "h2", invID, invSec))
		drain(alice)

		// Fill Alice's buffer to exactly cap - 1 (63 items)
		for len(alice.send) < cap(alice.send)-1 {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

		select {
		case <-alice.done:
		default:
			t.Fatal("host was not stopped when 2nd withdrawal failed to enqueue")
		}

		// Ensure no TypeInviteRevoked was enqueued
		for len(alice.send) > 0 {
			raw := <-alice.send
			var m Message
			_ = json.Unmarshal(raw, &m)
			if m.Type == TypeInviteRevoked {
				t.Fatal("host buffer received TypeInviteRevoked when withdrawal failed")
			}
		}
	})

	// Case 3: Buffer has 1 slot left (63/64). 1 knock waiting.
	// 1st withdrawal succeeds (64/64), but ack fails to enqueue -> host closed, no ack delivered.
	t.Run("BufferExhaustedOnAckEnqueue", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		b1, _ := h.registerWithSession("room", "b1", "", "")
		drain(b1)
		_ = h.handle(b1, knockWithInvite("k1", "h1", invID, invSec))
		drain(alice)

		// Fill Alice's buffer to exactly cap - 1 (63 items)
		for len(alice.send) < cap(alice.send)-1 {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

		select {
		case <-alice.done:
		default:
			t.Fatal("host was not stopped when ack failed to enqueue")
		}

		// Ensure no TypeInviteRevoked was enqueued
		for len(alice.send) > 0 {
			raw := <-alice.send
			var m Message
			_ = json.Unmarshal(raw, &m)
			if m.Type == TypeInviteRevoked {
				t.Fatal("host buffer received TypeInviteRevoked despite ack enqueue failure")
			}
		}
	})

	// Case 4: Buffer has exactly enough slots (62/64 for 1 withdrawal + 1 ack).
	// Both succeed, host remains alive, ack is delivered after withdrawal.
	t.Run("BufferHasExactCapacitySucceeds", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		b1, _ := h.registerWithSession("room", "b1", "", "")
		drain(b1)
		_ = h.handle(b1, knockWithInvite("k1", "h1", invID, invSec))
		drain(alice)

		// Fill Alice's buffer to exactly cap - 2 (62 items)
		for len(alice.send) < cap(alice.send)-2 {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}

		// Host should NOT be closed
		select {
		case <-alice.done:
			t.Fatal("host was unexpectedly closed when buffer had exact capacity")
		default:
		}

		// Drain dummy items
		for i := 0; i < cap(alice.send)-2; i++ {
			<-alice.send
		}

		// 63rd message must be TypeKnockWithdrawn
		msg1 := readMsg(t, alice)
		if msg1.Type != TypeKnockWithdrawn || msg1.ClientID != "b1" {
			t.Fatalf("expected knock-withdrawn for b1, got %+v", msg1)
		}

		// 64th message must be TypeInviteRevoked
		msg2 := readMsg(t, alice)
		if msg2.Type != TypeInviteRevoked || msg2.InviteID != invID {
			t.Fatalf("expected invite-revoked for %s, got %+v", invID, msg2)
		}
	})
}

// TestEmpiricalConcurrentRevokeAndKnockStress conducts high-concurrency
// adversarial stress testing to verify Invariant 8 holds under race conditions.
func TestEmpiricalConcurrentRevokeAndKnockStress(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	const knockerCount = 20
	var wg sync.WaitGroup

	// Start knockers concurrently
	for i := 0; i < knockerCount; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			cid := fmt.Sprintf("stress_g%d", id)
			g, refusal := h.registerWithSession("room", cid, "", "")
			if refusal != "" || g == nil {
				return
			}
			drain(g)
			// Half knock with valid invite, half with invalid secret
			sec := invSec
			if id%2 == 1 {
				sec = "wrong-secret-32byte-wrong-secret-00"
			}
			_ = h.handle(g, knockWithInvite(fmt.Sprintf("kid-%d", id), "hash", invID, sec))
		}(i)
	}

	// Host revokes the invite concurrently after a slight yield
	time.Sleep(2 * time.Millisecond)
	_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

	wg.Wait()

	// Invariant 8 check: Once host revokes the invite, NO member in room.Waiting
	// may hold this invite ID!
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms["room"]
	for clientID, entry := range room.Waiting {
		if entry.InviteID == invID {
			t.Fatalf("INVARIANT 8 VIOLATION: waiting entry for %s still has revoked invite %s", clientID, invID)
		}
	}
}
