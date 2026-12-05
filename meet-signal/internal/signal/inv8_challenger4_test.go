package signal

import (
	"encoding/json"
	"fmt"
	"testing"
)

// TestChallenger4_Invariant8_MultiInviteSelectiveRevokeAndRevokeAll tests selective revocation
// of one invite vs Revoke All across multiple active invites and pending knocks.
func TestChallenger4_Invariant8_MultiInviteSelectiveRevokeAndRevokeAll(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room-c4-1", "alice", "")
	alice.ready = true
	drain(alice)

	invA_ID, invA_Sec := mintHostInvite(t, h, alice)
	invB_ID, invB_Sec := mintHostInvite(t, h, alice)
	invC_ID, invC_Sec := mintHostInvite(t, h, alice)

	// 2 guests knock with InvA
	gA1, _ := h.registerWithSession("room-c4-1", "gA1", "", "")
	gA2, _ := h.registerWithSession("room-c4-1", "gA2", "", "")
	drain(gA1)
	drain(gA2)
	if err := h.handle(gA1, knockWithInvite("kA1", "hA1", invA_ID, invA_Sec)); err != nil {
		t.Fatalf("gA1 knock failed: %v", err)
	}
	if err := h.handle(gA2, knockWithInvite("kA2", "hA2", invA_ID, invA_Sec)); err != nil {
		t.Fatalf("gA2 knock failed: %v", err)
	}

	// 2 guests knock with InvB
	gB1, _ := h.registerWithSession("room-c4-1", "gB1", "", "")
	gB2, _ := h.registerWithSession("room-c4-1", "gB2", "", "")
	drain(gB1)
	drain(gB2)
	if err := h.handle(gB1, knockWithInvite("kB1", "hB1", invB_ID, invB_Sec)); err != nil {
		t.Fatalf("gB1 knock failed: %v", err)
	}
	if err := h.handle(gB2, knockWithInvite("kB2", "hB2", invB_ID, invB_Sec)); err != nil {
		t.Fatalf("gB2 knock failed: %v", err)
	}

	// 2 guests knock with InvC
	gC1, _ := h.registerWithSession("room-c4-1", "gC1", "", "")
	gC2, _ := h.registerWithSession("room-c4-1", "gC2", "", "")
	drain(gC1)
	drain(gC2)
	if err := h.handle(gC1, knockWithInvite("kC1", "hC1", invC_ID, invC_Sec)); err != nil {
		t.Fatalf("gC1 knock failed: %v", err)
	}
	if err := h.handle(gC2, knockWithInvite("kC2", "hC2", invC_ID, invC_Sec)); err != nil {
		t.Fatalf("gC2 knock failed: %v", err)
	}

	// Host drains all 6 knock messages
	for i := 0; i < 6; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnock {
			t.Fatalf("expected knock message %d, got %s", i, msg.Type)
		}
	}

	// 1. Revoke InvB selectively
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invB_ID}); err != nil {
		t.Fatalf("revoke InvB failed: %v", err)
	}

	// Assert host receives exactly 2 knock-withdrawn for gB1 and gB2, then invite-revoked
	withdrawnB := make(map[string]bool)
	for i := 0; i < 2; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnockWithdrawn {
			t.Fatalf("expected knock-withdrawn, got %s", msg.Type)
		}
		withdrawnB[msg.ClientID] = true
	}
	if !withdrawnB["gB1"] || !withdrawnB["gB2"] {
		t.Fatalf("expected gB1 and gB2 to be withdrawn, got %+v", withdrawnB)
	}

	ackB := readMsg(t, alice)
	if ackB.Type != TypeInviteRevoked || ackB.InviteID != invB_ID {
		t.Fatalf("expected invite-revoked for InvB, got %+v", ackB)
	}

	// gB1 and gB2 received invite-invalid and are closed
	for _, g := range []*Member{gB1, gB2} {
		out := readMsg(t, g)
		if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("expected invite-invalid outcome, got %+v", out)
		}
		select {
		case <-g.done:
		default:
			t.Fatalf("guest %s was not closed", g.ID)
		}
	}

	// Verify gA1, gA2, gC1, gC2 are STILL in Waiting
	room := h.rooms["room-c4-1"]
	for _, id := range []string{"gA1", "gA2", "gC1", "gC2"} {
		if room.Waiting[id] == nil {
			t.Fatalf("guest %s should still be in room.Waiting", id)
		}
	}

	// 2. Revoke All invites
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, All: true}); err != nil {
		t.Fatalf("revoke all failed: %v", err)
	}

	// Assert host receives exactly 4 knock-withdrawn for gA1, gA2, gC1, gC2, then invite-revoked
	withdrawnAll := make(map[string]bool)
	for i := 0; i < 4; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnockWithdrawn {
			t.Fatalf("expected knock-withdrawn, got %s", msg.Type)
		}
		withdrawnAll[msg.ClientID] = true
	}
	for _, id := range []string{"gA1", "gA2", "gC1", "gC2"} {
		if !withdrawnAll[id] {
			t.Fatalf("expected %s in withdrawnAll, got %+v", id, withdrawnAll)
		}
	}

	ackAll := readMsg(t, alice)
	if ackAll.Type != TypeInviteRevoked {
		t.Fatalf("expected invite-revoked ack for revokeAll, got %+v", ackAll)
	}

	// room.Waiting must be completely empty now
	if len(room.Waiting) != 0 {
		t.Fatalf("room.Waiting not empty: %+v", room.Waiting)
	}
}

// TestChallenger4_Invariant8_ZeroKnocksAndRedundantRevocation tests revoking when no knocks
// exist, and revoking an already-revoked invite.
func TestChallenger4_Invariant8_ZeroKnocksAndRedundantRevocation(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room-c4-3", "alice", "")
	alice.ready = true
	drain(alice)

	invID, _ := mintHostInvite(t, h, alice)

	// Revoke with 0 knocks waiting
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatal(err)
	}

	ack := readMsg(t, alice)
	if ack.Type != TypeInviteRevoked || ack.InviteID != invID {
		t.Fatalf("expected invite-revoked ack, got %+v", ack)
	}

	// Redundant revocation of already revoked invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatal(err)
	}

	ack2 := readMsg(t, alice)
	if ack2.Type != TypeInviteRevoked || ack2.InviteID != invID {
		t.Fatalf("expected second invite-revoked ack, got %+v", ack2)
	}
}

// TestChallenger4_Invariant8_AdmittedParticipantsPreservedOnRevocation verifies V10 invariant:
// Revoking an invite only affects pending knocks in Waiting, leaving admitted call participants
// completely untouched with active connections intact.
func TestChallenger4_Invariant8_AdmittedParticipantsPreservedOnRevocation(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room-c4-4", "alice", "")
	alice.ready = true
	drain(alice)

	invID, invSec := mintHostInvite(t, h, alice)

	// Guest 1 knocks and is admitted
	g1, _ := h.registerWithSession("room-c4-4", "g1", "", "")
	drain(g1)
	if err := h.handle(g1, knockWithInvite("k1", "h1", invID, invSec)); err != nil {
		t.Fatal(err)
	}
	drain(alice)

	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatal(err)
	}
	if !g1.admitted {
		t.Fatal("g1 was not admitted")
	}
	g1.ready = true
	drain(g1)

	// Guest 2 knocks with same invite and is waiting
	g2, _ := h.registerWithSession("room-c4-4", "g2", "", "")
	drain(g2)
	if err := h.handle(g2, knockWithInvite("k2", "h2", invID, invSec)); err != nil {
		t.Fatal(err)
	}
	drain(alice)

	// Alice revokes the invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatal(err)
	}

	// Host gets knock-withdrawn for g2, then invite-revoked
	msg1 := readMsg(t, alice)
	if msg1.Type != TypeKnockWithdrawn || msg1.ClientID != "g2" {
		t.Fatalf("expected knock-withdrawn for g2, got %+v", msg1)
	}
	ack := readMsg(t, alice)
	if ack.Type != TypeInviteRevoked {
		t.Fatalf("expected invite-revoked, got %+v", ack)
	}

	// g2 received invite-invalid and is closed
	out2 := readMsg(t, g2)
	if out2.Outcome == nil || out2.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("g2 expected invite-invalid, got %+v", out2)
	}
	select {
	case <-g2.done:
	default:
		t.Fatal("g2 was not closed")
	}

	// V10: g1 MUST REMAIN ADMITTED AND OPEN!
	select {
	case <-g1.done:
		t.Fatal("INVARIANT VIOLATION: Admitted participant g1 was disconnected by invite revocation!")
	default:
	}
	if !g1.admitted || !g1.ready {
		t.Fatal("g1 admission state mutated by invite revocation")
	}
}

// TestChallenger4_BufferExhaustion_Matrix verifies all boundary conditions of the 64-slot
// host send buffer during invite revocation to ensure strict fail-closed termination.
func TestChallenger4_BufferExhaustion_Matrix(t *testing.T) {
	// Case A: 3 knocks waiting. Buffer has room for exactly 3 withdrawals + 1 ack (4 slots free).
	t.Run("ExactFitSucceeds", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room-b1", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		for i := 0; i < 3; i++ {
			g, _ := h.registerWithSession("room-b1", fmt.Sprintf("g%d", i), "", "")
			drain(g)
			_ = h.handle(g, knockWithInvite(fmt.Sprintf("k%d", i), "h", invID, invSec))
		}
		drain(alice)

		// Fill buffer until exactly 4 free slots remain (60 / 64)
		for len(alice.send) < cap(alice.send)-4 {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
			t.Fatal(err)
		}

		// Alice must NOT be stopped
		select {
		case <-alice.done:
			t.Fatal("host unexpectedly stopped on exact buffer capacity")
		default:
		}

		// Drain dummies
		for i := 0; i < cap(alice.send)-4; i++ {
			<-alice.send
		}

		// 3 knock-withdrawn messages
		for i := 0; i < 3; i++ {
			m := readMsg(t, alice)
			if m.Type != TypeKnockWithdrawn {
				t.Fatalf("expected knock-withdrawn, got %s", m.Type)
			}
		}

		// 1 invite-revoked ack
		ack := readMsg(t, alice)
		if ack.Type != TypeInviteRevoked {
			t.Fatalf("expected invite-revoked ack, got %+v", ack)
		}
	})

	// Case B: 3 knocks waiting. Buffer has room for 3 withdrawals, but NOT for ack (3 slots free).
	// Withdrawals succeed, but ack fails to enqueue -> Host terminated fail-closed, NO ack enqueued!
	t.Run("AckDropTerminatesHost", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room-b2", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		for i := 0; i < 3; i++ {
			g, _ := h.registerWithSession("room-b2", fmt.Sprintf("g%d", i), "", "")
			drain(g)
			_ = h.handle(g, knockWithInvite(fmt.Sprintf("k%d", i), "h", invID, invSec))
		}
		drain(alice)

		// Fill buffer until exactly 3 free slots remain (61 / 64)
		for len(alice.send) < cap(alice.send)-3 {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

		// Host must be stopped
		select {
		case <-alice.done:
		default:
			t.Fatal("host was not stopped when ack failed to enqueue")
		}

		// Drain buffer and ensure NO TypeInviteRevoked was enqueued
		for len(alice.send) > 0 {
			raw := <-alice.send
			var m Message
			_ = json.Unmarshal(raw, &m)
			if m.Type == TypeInviteRevoked {
				t.Fatal("host buffer received TypeInviteRevoked despite ack enqueue failure")
			}
		}
	})

	// Case C: Buffer completely full (64/64). 1 knock waiting.
	// 1st withdrawal fails immediately -> Host terminated fail-closed, NO ack enqueued!
	t.Run("ZeroCapacityTerminatesImmediately", func(t *testing.T) {
		h := freshHub()
		alice, _ := h.register("room-b3", "alice", "")
		invID, invSec := mintHostInvite(t, h, alice)

		g, _ := h.register("room-b3", "g0", "")
		drain(g)
		_ = h.handle(g, knockWithInvite("k0", "h0", invID, invSec))
		drain(alice)

		// Fill buffer completely
		for len(alice.send) < cap(alice.send) {
			alice.send <- []byte(`{"type":"dummy"}`)
		}

		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

		select {
		case <-alice.done:
		default:
			t.Fatal("host was not stopped when buffer was 100% full")
		}

		for len(alice.send) > 0 {
			raw := <-alice.send
			var m Message
			_ = json.Unmarshal(raw, &m)
			if m.Type == TypeInviteRevoked {
				t.Fatal("host buffer received TypeInviteRevoked on 0-capacity failure")
			}
		}
	})
}
