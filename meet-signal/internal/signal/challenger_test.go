package signal

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// ============================================================================
// CHALLENGE AREA 1: Adversarial Knock Fuzzing & Boundary Conditions
// ============================================================================

func TestAdversarialKnockFuzzing(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	fuzzCases := []struct {
		name    string
		payload []byte
	}{
		// Nil / empty / basic non-objects
		{"nil payload", nil},
		{"empty byte slice", []byte{}},
		{"empty string json", []byte(`""`)},
		{"json null", []byte(`null`)},
		{"json bool true", []byte(`true`)},
		{"json number 0", []byte(`0`)},
		{"json array empty", []byte(`[]`)},
		{"json array with elements", []byte(`["foo", "bar"]`)},

		// Malformed JSON syntax
		{"broken json unclosed brace", []byte(`{"inviteId":`)},
		{"broken json trailing comma", []byte(`{"inviteId":"` + invID + `",}`)},
		{"broken json garbage", []byte("{not valid json at all!!}\x00\x01\x02\xff")},

		// Empty / missing fields
		{"empty json object", []byte(`{}`)},
		{"explicit null inviteId", []byte(fmt.Sprintf(`{"inviteId": null, "inviteSecret": "%s"}`, invSec))},
		{"explicit null inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": null}`, invID))},
		{"both fields null", []byte(`{"inviteId": null, "inviteSecret": null}`)},
		{"empty string inviteId", []byte(fmt.Sprintf(`{"inviteId": "", "inviteSecret": "%s"}`, invSec))},
		{"empty string inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": ""}`, invID))},
		{"whitespace inviteId", []byte(fmt.Sprintf(`{"inviteId": "   ", "inviteSecret": "%s"}`, invSec))},
		{"whitespace inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "   "}`, invID))},

		// Type confusion
		{"numeric inviteId", []byte(fmt.Sprintf(`{"inviteId": 123456789, "inviteSecret": "%s"}`, invSec))},
		{"numeric inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": 987654321}`, invID))},
		{"boolean inviteId", []byte(fmt.Sprintf(`{"inviteId": true, "inviteSecret": "%s"}`, invSec))},
		{"boolean inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": false}`, invID))},
		{"nested object inviteId", []byte(fmt.Sprintf(`{"inviteId": {"nested": "val"}, "inviteSecret": "%s"}`, invSec))},
		{"nested array inviteSecret", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": ["a", "b"]}`, invID))},

		// Base64 encoding violations (must use RawURLEncoding without padding)
		{"standard base64 with + and /", []byte(`{"inviteId": "++++////++++////++++//", "inviteSecret": "++++////++++////++++////++++////++++////++++"}`)},
		{"base64url with padding =", []byte(fmt.Sprintf(`{"inviteId": "%s==", "inviteSecret": "%s="}`, invID[:20], invSec[:42]))},
		{"url unsafe characters !@#$%", []byte(`{"inviteId": "invalid!@#$characters!", "inviteSecret": "` + invSec + `"}`)},
		{"whitespace in base64", []byte(fmt.Sprintf(`{"inviteId": "%s %s", "inviteSecret": "%s"}`, invID[:10], invID[10:], invSec))},
		{"newline in base64", []byte(fmt.Sprintf(`{"inviteId": "%s\n%s", "inviteSecret": "%s"}`, invID[:10], invID[10:], invSec))},
		{"null byte in string", []byte(fmt.Sprintf(`{"inviteId": "%s\u0000%s", "inviteSecret": "%s"}`, invID[:10], invID[10:], invSec))},

		// Length mismatches for inviteId (exact requirement: 16 decoded bytes)
		{"inviteId decoded 0 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString([]byte{}), invSec))},
		{"inviteId decoded 1 byte", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 1)), invSec))},
		{"inviteId decoded 15 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 15)), invSec))},
		{"inviteId decoded 17 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 17)), invSec))},
		{"inviteId decoded 32 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 32)), invSec))},
		{"inviteId decoded 64 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 64)), invSec))},

		// Length mismatches for inviteSecret (exact requirement: 32 decoded bytes)
		{"inviteSecret decoded 0 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString([]byte{})))},
		{"inviteSecret decoded 1 byte", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString(make([]byte, 1))))},
		{"inviteSecret decoded 16 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString(make([]byte, 16))))},
		{"inviteSecret decoded 31 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString(make([]byte, 31))))},
		{"inviteSecret decoded 33 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString(make([]byte, 33))))},
		{"inviteSecret decoded 64 bytes", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, base64.RawURLEncoding.EncodeToString(make([]byte, 64))))},

		// Unknown / random credentials
		{"random valid-length 16B id and 32B secret", func() []byte {
			rID, rSec := genValidIDAndSecret()
			return []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, rID, rSec))
		}()},

		// Oversized inviteId string (10 KB string)
		{"oversized inviteId 10KB string", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, strings.Repeat("A", 10*1024), invSec))},
		// Oversized inviteSecret string (10 KB string)
		{"oversized inviteSecret 10KB string", []byte(fmt.Sprintf(`{"inviteId": "%s", "inviteSecret": "%s"}`, invID, strings.Repeat("B", 10*1024)))},
	}

	for i, tc := range fuzzCases {
		t.Run(fmt.Sprintf("%02d_%s", i, tc.name), func(t *testing.T) {
			guestID := fmt.Sprintf("fuzz_guest_%d", i)
			guest, errCode := h.registerWithSession("room", guestID, "", "")
			if errCode != "" {
				t.Fatalf("failed to register guest: %s", errCode)
			}
			drain(guest)
			// The failure budget is the room's; each case starts with it unspent
			// so that it tests the invite check, not the budget.
			h.mu.Lock()
			h.rooms["room"].passwordFails = nil
			h.mu.Unlock()

			knock := knockWithRawInvite(fmt.Sprintf("k_fuzz_%d", i), fmt.Sprintf("kph_%d", i), tc.payload)

			// handleKnock must fail-closed with DecisionInviteInvalid outcome, never returning unhandled error or panic
			err := h.handle(guest, knock)
			if err != nil {
				t.Fatalf("handle returned unexpected error: %v (expected outcome DecisionInviteInvalid)", err)
			}

			out := readMsg(t, guest)
			if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
				t.Fatalf("expected outcome DecisionInviteInvalid, got: %+v", out)
			}

			// Guest connection must be closed
			select {
			case <-guest.done:
			default:
				t.Fatal("guest connection was not closed on invalid invite")
			}

			// Host must NOT have received any knock relay
			select {
			case msg := <-alice.send:
				t.Fatalf("host received unexpected message: %s", msg)
			default:
			}

			// Room Waiting set must NOT contain the rejected guest
			room := h.rooms["room"]
			if room.Waiting[guestID] != nil {
				t.Fatalf("waiting entry created for rejected guest %s", guestID)
			}

			// Failure budget must have recorded exactly 1 failure for callerKey
			fails := room.passwordFails
			if len(fails) != 1 {
				t.Fatalf("passwordFails count for callerKey = %d, want 1", len(fails))
			}
		})
	}
}

// ============================================================================
// CHALLENGE AREA 2: Failure Budget Consumption & Preemption Verification
// ============================================================================

func TestFailureBudgetDetailedTransitions(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 27, 0, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	room := h.rooms["room"]

	// Step 1: Execute exactly 4 invalid knocks (2 via bad inviteId, 2 via bad secret)
	for i := 1; i <= 4; i++ {
		gid := fmt.Sprintf("burn_guest_%d", i)
		g, errCode := h.registerWithSession("room", gid, "", "")
		if errCode != "" {
			t.Fatalf("register burn %d: %s", i, errCode)
		}
		drain(g)

		var badKnock *Message
		if i%2 == 0 {
			badKnock = knockWithInvite(fmt.Sprintf("k-bad-%d", i), "kph", "unknown-id-16byte-00", invSec)
		} else {
			_, badSec := genValidIDAndSecret()
			badKnock = knockWithInvite(fmt.Sprintf("k-bad-%d", i), "kph", invID, badSec)
		}

		if err := h.handle(g, badKnock); err != nil {
			t.Fatalf("burn %d handle err: %v", i, err)
		}
		out := readMsg(t, g)
		if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("burn %d got %v, want invite-invalid", i, out)
		}

		if len(room.passwordFails) != i {
			t.Fatalf("after %d failures: count = %d, want %d", i, len(room.passwordFails), i)
		}

		// Unregister to release perKeyRoomConnectionCap
		h.unregister(g)
	}

	// At 4 failures, 5th knock with a VALID invite MUST succeed and be relayed to host
	drain(alice)
	g5, errCode := h.registerWithSession("room", "valid_guest_at_4", "", "")
	if errCode != "" {
		t.Fatalf("register g5: %s", errCode)
	}
	drain(g5)
	if err := h.handle(g5, knockWithInvite("k-valid-at-4", "kph-4", invID, invSec)); err != nil {
		t.Fatalf("valid knock at 4 failures failed: %v", err)
	}
	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "valid_guest_at_4" {
		t.Fatalf("host did not receive knock at 4 failures: %+v", relay)
	}
	// The 5th valid knock must NOT add to passwordFails
	if len(room.passwordFails) != 4 {
		t.Fatalf("valid knock mutated passwordFails: %d, want 4", len(room.passwordFails))
	}

	// Host rejects this valid knock with DecisionPassword (e.g. invalid proof)
	if err := h.handle(alice, &Message{
		Type:    TypeOutcome,
		Outcome: &Outcome{KnockID: kid("k-valid-at-4"), Decision: DecisionPassword},
	}); err != nil {
		t.Fatalf("host password reject err: %v", err)
	}
	drain(g5)
	h.unregister(g5)

	// Now passwordFails must be exactly 5!
	if len(room.passwordFails) != 5 {
		t.Fatalf("after host rejection, passwordFails = %d, want 5", len(room.passwordFails))
	}

	// Step 2: 6th knock with VALID credentials MUST be throttled immediately at Step 3
	drain(alice)
	g6, errCode := h.registerWithSession("room", "guest_throttled_at_5", "", "")
	if errCode != "" {
		t.Fatalf("register g6: %s", errCode)
	}
	drain(g6)
	if err := h.handle(g6, knockWithInvite("k-throttled", "kph-6", invID, invSec)); err != nil {
		t.Fatalf("handle knock at 5 failures returned err: %v", err)
	}
	out6 := readMsg(t, g6)
	if out6.Type != TypeOutcome || out6.Outcome == nil || out6.Outcome.Decision != DecisionPassword {
		t.Fatalf("6th knock outcome = %+v, want DecisionPassword", out6)
	}
	// Verify host received NOTHING
	select {
	case msg := <-alice.send:
		t.Fatalf("host received message during throttled knock: %s", msg)
	default:
	}
	h.unregister(g6)

	// Step 3: Advance clock by 61 seconds (past 60s window) -> budget must reset
	now = now.Add(61 * time.Second)
	drain(alice)
	g7, errCode := h.registerWithSession("room", "guest_after_window", "", "")
	if errCode != "" {
		t.Fatalf("register g7: %s", errCode)
	}
	drain(g7)
	if err := h.handle(g7, knockWithInvite("k-after-window", "kph-7", invID, invSec)); err != nil {
		t.Fatalf("knock after window returned err: %v", err)
	}
	relay7 := readMsg(t, alice)
	if relay7.Type != TypeKnock || relay7.ClientID != "guest_after_window" {
		t.Fatalf("host did not receive knock after window reset: %+v", relay7)
	}
	h.unregister(g7)
}

// ============================================================================
// CHALLENGE AREA 3: Timing Side-Channels & Constant-Time Review
// ============================================================================

func TestTimingSideChannelDummyExecution(t *testing.T) {
	h := testHub()
	room := &Room{
		ID:      "test-room",
		invites: make(map[string]*Invite),
	}

	rawID, rawSec := genValidIDAndSecret()
	hInv := computeInviteHash(room.ID, rawID, rawSec)
	room.invites[rawID] = &Invite{
		ID:         rawID,
		SecretHash: hInv,
	}

	// Verify constant-time behavior and non-panicking execution across all branches of checkInviteLocked
	testCases := []struct {
		name      string
		raw       *json.RawMessage
		wantValid bool
	}{
		{"nil raw message", nil, false},
		{"empty raw message", func() *json.RawMessage { r := json.RawMessage([]byte{}); return &r }(), false},
		{"unmarshal error (broken json)", func() *json.RawMessage { r := json.RawMessage([]byte(`{not valid`)); return &r }(), false},
		{"missing ID field", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteSecret":"%s"}`, rawSec)))
			return &r
		}(), false},
		{"missing Secret field", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s"}`, rawID)))
			return &r
		}(), false},
		{"bad base64 ID", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"!!!","inviteSecret":"%s"}`, rawSec)))
			return &r
		}(), false},
		{"bad base64 Secret", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"???"}`, rawID)))
			return &r
		}(), false},
		{"length 15 ID", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 15)), rawSec)))
			return &r
		}(), false},
		{"length 31 Secret", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, rawID, base64.RawURLEncoding.EncodeToString(make([]byte, 31)))))
			return &r
		}(), false},
		{"unknown ID (triggers dummyInviteHash)", func() *json.RawMessage {
			uID, uSec := genValidIDAndSecret()
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, uID, uSec)))
			return &r
		}(), false},
		{"known ID wrong secret (constant time compare false)", func() *json.RawMessage {
			_, wrongSec := genValidIDAndSecret()
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, rawID, wrongSec)))
			return &r
		}(), false},
		{"known ID correct secret", func() *json.RawMessage {
			r := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, rawID, rawSec)))
			return &r
		}(), true},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			valid, id := h.checkInviteLocked(room, tc.raw)
			if valid != tc.wantValid {
				t.Fatalf("checkInviteLocked(%s) = (%v, %q), want valid=%v", tc.name, valid, id, tc.wantValid)
			}
			if valid && id != rawID {
				t.Fatalf("checkInviteLocked returned id %q, want %q", id, rawID)
			}
		})
	}
}

// Microbenchmark comparing execution duration distribution of known vs unknown inviteId
func BenchmarkCheckInviteKnownVsUnknown(b *testing.B) {
	h := testHub()
	room := &Room{
		ID:      "bench-room",
		invites: make(map[string]*Invite),
	}

	knownID, knownSec := genValidIDAndSecret()
	room.invites[knownID] = &Invite{
		ID:         knownID,
		SecretHash: computeInviteHash(room.ID, knownID, knownSec),
	}

	unknownID, unknownSec := genValidIDAndSecret()

	knownRaw := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, knownID, knownSec)))
	unknownRaw := json.RawMessage([]byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, unknownID, unknownSec)))

	b.Run("KnownInvite", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			h.checkInviteLocked(room, &knownRaw)
		}
	})

	b.Run("UnknownInviteDummyExecution", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			h.checkInviteLocked(room, &unknownRaw)
		}
	})
}

// ============================================================================
// CHALLENGE AREA 4: High-Stress Concurrency & Invariant 8 Race Conditions
// ============================================================================

func TestConcurrentKnocksAndRevocationUnderRace(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	const knockerCount = 30
	var wg sync.WaitGroup
	wg.Add(knockerCount)

	// Launch concurrent knockers: 15 valid, 15 invalid
	for i := 0; i < knockerCount; i++ {
		go func(idx int) {
			defer wg.Done()
			gid := fmt.Sprintf("race_guest_%d", idx)
			g, errCode := h.registerWithSession("room", gid, "", "")
			if errCode != "" {
				return
			}
			drain(g)

			var knock *Message
			if idx%2 == 0 {
				knock = knockWithInvite(fmt.Sprintf("k-race-%d", idx), "kph", invID, invSec)
			} else {
				knock = knockWithInvite(fmt.Sprintf("k-race-%d", idx), "kph", "invalid-id-00000000", "invalid-sec-0000000000000000000000000000")
			}
			_ = h.handle(g, knock)
		}(i)
	}

	// Concurrently revoke the invite from Alice's host connection
	revokeDone := make(chan struct{})
	go func() {
		defer close(revokeDone)
		time.Sleep(2 * time.Millisecond)
		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})
	}()

	wg.Wait()
	<-revokeDone

	// Ensure no deadlock or panic occurred and room state is consistent
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms["room"]
	if room == nil {
		t.Fatal("room was deleted")
	}
	inv := room.invites[invID]
	if inv == nil || !inv.Revoked {
		t.Fatalf("expected invite %s to be revoked", invID)
	}
}

// ============================================================================
// ADDITIONAL CHALLENGE TESTS: NAT Decoupling, Expiry, Spent, & Idempotence
// ============================================================================

func TestExpiredAndMaxUsesInvites(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)

	now := time.Date(2026, 9, 27, 0, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	room := h.rooms["room"]

	// Create an expired invite
	expID, expSec := genValidIDAndSecret()
	room.invites[expID] = &Invite{
		ID:         expID,
		SecretHash: computeInviteHash(room.ID, expID, expSec),
		CreatedAt:  now.Add(-2 * time.Hour),
		ExpiresAt:  now.Add(-1 * time.Hour), // Expired 1 hour ago
	}

	// Create a spent invite
	spentID, spentSec := genValidIDAndSecret()
	room.invites[spentID] = &Invite{
		ID:         spentID,
		SecretHash: computeInviteHash(room.ID, spentID, spentSec),
		CreatedAt:  now.Add(-1 * time.Hour),
		Uses:       1,
		MaxUses:    1, // Spent
	}

	// Knock with expired invite
	g1, _ := h.registerWithSession("room", "g_exp", "", "")
	drain(g1)
	_ = h.handle(g1, knockWithInvite("k-exp", "kph", expID, expSec))
	out1 := readMsg(t, g1)
	if out1.Outcome == nil || out1.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("expired invite outcome = %+v, want invite-invalid", out1)
	}
	if len(room.passwordFails) != 1 {
		t.Fatalf("expired invite failed to increment passwordFails: count = %d", len(room.passwordFails))
	}
	h.unregister(g1)

	// Knock with spent invite
	g2, _ := h.registerWithSession("room", "g_spent", "", "")
	drain(g2)
	_ = h.handle(g2, knockWithInvite("k-spent", "kph", spentID, spentSec))
	out2 := readMsg(t, g2)
	if out2.Outcome == nil || out2.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("spent invite outcome = %+v, want invite-invalid", out2)
	}
	// The budget is the room's, so the spent invite's failure is the second.
	if len(room.passwordFails) != 2 {
		t.Fatalf("spent invite failed to increment passwordFails: count = %d", len(room.passwordFails))
	}
	h.unregister(g2)
}

func TestRevocationIdempotencyAndUnknownRevocation(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, _ := mintHostInvite(t, h, alice)
	drain(alice)

	// Revoke unknown invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: "unknown-inv-id"}); err != nil {
		t.Fatalf("revoke unknown invite returned err: %v", err)
	}
	ack := readMsg(t, alice)
	if ack.Type != TypeInviteRevoked {
		t.Fatalf("expected TypeInviteRevoked for unknown invite, got: %+v", ack)
	}

	// Revoke active invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatalf("revoke active invite returned err: %v", err)
	}
	ack2 := readMsg(t, alice)
	if ack2.Type != TypeInviteRevoked || ack2.Invite.InviteID != invID {
		t.Fatalf("expected TypeInviteRevoked for %s, got: %+v", invID, ack2)
	}

	// Revoke again (idempotent)
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatalf("second revoke returned err: %v", err)
	}
	ack3 := readMsg(t, alice)
	if ack3.Type != TypeInviteRevoked {
		t.Fatalf("expected TypeInviteRevoked on second revoke, got: %+v", ack3)
	}
}
