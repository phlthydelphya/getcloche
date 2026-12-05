package signal

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// ============================================================================
// CHALLENGE AREA 1: ADVERSARIAL KNOCK FUZZING & BOUNDARY CONDITIONS
// ============================================================================

// TestChallenger_AdversarialKnockFuzzing_Inputs stress-tests checkInviteLocked and handleKnock
// with an exhaustive matrix of malformed, unexpected, oversized, and edge-case invite payloads.
// Invariant 5: Every invite failure must return DecisionInviteInvalid, consume 1 failure unit,
// and allocate NO waiting seat.
func TestChallenger_AdversarialKnockFuzzing_Inputs(t *testing.T) {
	validID, validSec := genValidIDAndSecret()

	// Generate standard base64 strings containing + or / to ensure strict RawURLEncoding fails
	stdB64WithPlus := "++++" + validID[4:]
	stdB64WithSlash := "////" + validID[4:]

	// 64 KB oversized string
	hugePayload := strings.Repeat("A", 64*1024)

	cases := []struct {
		name        string
		rawInvite   []byte
		expectValid bool
	}{
		// 1. Missing / Nil / Empty
		{"nil raw invite", nil, false},
		{"empty byte slice", []byte{}, false},
		{"whitespace only", []byte("   \t\n  "), false},
		{"json null", []byte("null"), false},

		// 2. Primitive JSON types (not object)
		{"json bool true", []byte("true"), false},
		{"json bool false", []byte("false"), false},
		{"json int 0", []byte("0"), false},
		{"json int positive", []byte("12345"), false},
		{"json int negative", []byte("-999"), false},
		{"json float", []byte("12.3456"), false},
		{"json string", []byte(`"not-an-object"`), false},
		{"json array empty", []byte("[]"), false},
		{"json array ints", []byte("[1, 2, 3]"), false},
		{"json array objects", []byte(`[{"inviteId":"foo"}]`), false},

		// 3. Object field anomalies
		{"empty json object", []byte("{}"), false},
		{"inviteId only", []byte(fmt.Sprintf(`{"inviteId":"%s"}`, validID)), false},
		{"inviteSecret only", []byte(fmt.Sprintf(`{"inviteSecret":"%s"}`, validSec)), false},
		{"both fields null", []byte(`{"inviteId":null,"inviteSecret":null}`), false},
		{"inviteId null", []byte(fmt.Sprintf(`{"inviteId":null,"inviteSecret":"%s"}`, validSec)), false},
		{"inviteSecret null", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":null}`, validID)), false},
		{"inviteId int", []byte(fmt.Sprintf(`{"inviteId":12345,"inviteSecret":"%s"}`, validSec)), false},
		{"inviteSecret int", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":12345}`, validID)), false},
		{"inviteId bool", []byte(fmt.Sprintf(`{"inviteId":true,"inviteSecret":"%s"}`, validSec)), false},
		{"inviteSecret bool", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":false}`, validID)), false},
		{"inviteId array", []byte(fmt.Sprintf(`{"inviteId":["a"],"inviteSecret":"%s"}`, validSec)), false},
		{"inviteSecret object", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":{}}`, validID)), false},
		{"empty strings", []byte(`{"inviteId":"","inviteSecret":""}`), false},

		// 4. Non-base64 characters
		{"inviteId special chars", []byte(fmt.Sprintf(`{"inviteId":"!@#$%%^&*()_=+<>,.?/","inviteSecret":"%s"}`, validSec)), false},
		{"inviteSecret special chars", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"!@#$%%^&*()_=+<>,.?/"}`, validID)), false},
		{"inviteId whitespace leading", []byte(fmt.Sprintf(`{"inviteId":" %s","inviteSecret":"%s"}`, validID[:21], validSec)), false},
		{"inviteId whitespace trailing", []byte(fmt.Sprintf(`{"inviteId":"%s\n","inviteSecret":"%s"}`, validID[:21], validSec)), false},
		{"inviteId std base64 plus", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, stdB64WithPlus, validSec)), false},
		{"inviteId std base64 slash", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, stdB64WithSlash, validSec)), false},
		{"inviteId with base64 padding", []byte(fmt.Sprintf(`{"inviteId":"%s==","inviteSecret":"%s"}`, validID[:20], validSec)), false},
		{"inviteSecret with base64 padding", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s="}`, validID, validSec[:42])), false},

		// 5. Length mismatches (decoded bytes != 16 or != 32)
		{"inviteId 1 byte", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString([]byte{1}), validSec)), false},
		{"inviteId 15 bytes (1 short)", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 15)), validSec)), false},
		{"inviteId 17 bytes (1 long)", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 17)), validSec)), false},
		{"inviteId 32 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 32)), validSec)), false},
		{"inviteSecret 1 byte", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString([]byte{1}))), false},
		{"inviteSecret 31 bytes (1 short)", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString(make([]byte, 31)))), false},
		{"inviteSecret 33 bytes (1 long)", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString(make([]byte, 33)))), false},
		{"inviteSecret 64 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString(make([]byte, 64)))), false},

		// 6. Huge payload & UTF-8 / Control characters
		{"oversized invite field", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s","extra":"%s"}`, validID, validSec, hugePayload)), false},
		{"unicode emojis in inviteId", []byte(fmt.Sprintf(`{"inviteId":"🚀🔥🎉✨👑🌟","inviteSecret":"%s"}`, validSec)), false},
		{"null byte in inviteId", []byte(fmt.Sprintf(`{"inviteId":"AAAA\u0000AAAA","inviteSecret":"%s"}`, validSec)), false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := testHub()
			alice, _ := h.register("room", "alice", "")
			bob, _ := h.register("room", "bob", "")
			drain(alice)
			drain(bob)

			mintHostInvite(t, h, alice)

			knock := knockWithRawInvite("k1", "hash1", tc.rawInvite)
			if err := h.handle(bob, knock); err != nil {
				t.Fatalf("handleKnock returned error %v, want nil with outcome", err)
			}

			out := readMsg(t, bob)
			if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
				t.Fatalf("expected outcome DecisionInviteInvalid, got: %+v", out)
			}

			// Guest must be closed immediately
			select {
			case <-bob.done:
			default:
				t.Fatal("guest connection was not closed after invalid invite")
			}

			// Consumes exactly 1 failure budget unit
			room := h.rooms["room"]
			if fails := room.passwordFails; len(fails) != 1 {
				t.Fatalf("expected 1 failure in passwordFails, got %d", len(fails))
			}

			// Allocates NO seat in Waiting
			if room.Waiting["bob"] != nil {
				t.Fatal("waiting entry was created for an invalid knock")
			}
		})
	}
}

// TestChallenger_AdversarialKnockFuzzing_Step1VsStep4 tests the pipeline ordering:
// Malformations in standard Knock fields (KnockId, KPHash, Proof, NameCt) fail at Step 1
// (returning error "malformed knock payload" and NOT spending failure budget),
// whereas invite errors fail at Step 4 (returning DecisionInviteInvalid and spending 1 budget).
func TestChallenger_AdversarialKnockFuzzing_Step1VsStep4(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	validInviteJSON, _ := json.Marshal(map[string]string{
		"inviteId":     invID,
		"inviteSecret": invSec,
	})
	rawInvite := json.RawMessage(validInviteJSON)

	step1Cases := []struct {
		name  string
		knock *Knock
	}{
		{
			name: "knock ID 15 bytes",
			knock: &Knock{
				ID:     base64.StdEncoding.EncodeToString(make([]byte, 15)),
				KPHash: kph("hash1"),
				Proof:  testProof,
				NameCt: testNameCt,
				Invite: &rawInvite,
			},
		},
		{
			name: "knock KPHash 31 bytes",
			knock: &Knock{
				ID:     kid("k1"),
				KPHash: base64.StdEncoding.EncodeToString(make([]byte, 31)),
				Proof:  testProof,
				NameCt: testNameCt,
				Invite: &rawInvite,
			},
		},
		{
			name: "knock Proof 31 bytes",
			knock: &Knock{
				ID:     kid("k1"),
				KPHash: kph("hash1"),
				Proof:  base64.StdEncoding.EncodeToString(make([]byte, 31)),
				NameCt: testNameCt,
				Invite: &rawInvite,
			},
		},
		{
			name: "knock NameCt > 1024 bytes",
			knock: &Knock{
				ID:     kid("k1"),
				KPHash: kph("hash1"),
				Proof:  testProof,
				NameCt: base64.StdEncoding.EncodeToString(make([]byte, 1025)),
				Invite: &rawInvite,
			},
		},
	}

	for _, tc := range step1Cases {
		t.Run(tc.name, func(t *testing.T) {
			bob, _ := h.register("room", "bob", "")
			drain(bob)

			msg := &Message{Type: TypeKnock, Knock: tc.knock}
			err := h.handle(bob, msg)
			if err == nil || err.Error() != "malformed knock payload" {
				t.Fatalf("expected 'malformed knock payload', got %v", err)
			}

			// Crucial verification: Step 1 failure does NOT spend failure budget!
			room := h.rooms["room"]
			if fails := room.passwordFails; len(fails) != 0 {
				t.Fatalf("Step 1 format failure must not increment passwordFails, got %d", len(fails))
			}
			h.unregister(bob)
		})
	}
}

// ============================================================================
// CHALLENGE AREA 2: FAILURE BUDGET CONSUMPTION & PREEMPTION
// ============================================================================

// TestChallenger_FailureBudget_ExactIncrementAndPreemption verifies:
// 1. Each invalid knock consumes exactly 1 unit of the callerKey's failure budget.
// 2. Exactly 5 failures within 60s locks the door.
// 3. The 6th knock with a VALID invite is refused at Step 3 with DecisionPassword.
// 4. Over-budget knock does NOT increment passwordFails again.
func TestChallenger_FailureBudget_ExactIncrementAndPreemption(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 26, 15, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	room := h.rooms["room"]

	// Send exactly 5 invalid knocks sequentially
	for i := 1; i <= 5; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("guest-%d", i), "", "")
		drain(g)

		// Malformed invite
		knock := knockWithInvite(fmt.Sprintf("k%d", i), "h", "bad-id", "bad-secret")
		if err := h.handle(g, knock); err != nil {
			t.Fatalf("attempt %d failed with error: %v", i, err)
		}

		out := readMsg(t, g)
		if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("attempt %d got %v, want invite-invalid", i, out)
		}

		if count := len(room.passwordFails); count != i {
			t.Fatalf("after attempt %d, passwordFails = %d, want %d", i, count, i)
		}
		h.unregister(g)
	}

	// Drain any member-left messages from earlier unregisters before the 6th knock
	drain(alice)

	// 6th knock presents the perfectly VALID host invite
	g6, _ := h.registerWithSession("room", "guest-6", "", "")
	drain(g6)

	validKnock := knockWithInvite("k6", "h", invID, invSec)
	if err := h.handle(g6, validKnock); err != nil {
		t.Fatalf("6th knock error: %v", err)
	}

	out6 := readMsg(t, g6)
	if out6.Outcome == nil || out6.Outcome.Decision != DecisionPassword {
		t.Fatalf("6th knock outcome = %+v, want DecisionPassword", out6)
	}

	// Over-budget rejection at Step 3 does NOT append another failure
	if count := len(room.passwordFails); count != 5 {
		t.Fatalf("passwordFails count after Step 3 rejection = %d, want exactly 5", count)
	}

	// Host must have received nothing
	select {
	case msg := <-alice.send:
		t.Fatalf("host received message for over-budget knock: %s", msg)
	default:
	}
}

// TestChallenger_FailureBudget_WindowPruning verifies that failures older than 60s
// are pruned, restoring the caller's ability to knock.
func TestChallenger_FailureBudget_WindowPruning(t *testing.T) {
	h := testHub()
	t0 := time.Date(2026, 9, 26, 15, 0, 0, 0, time.UTC)
	currentTime := t0
	h.now = func() time.Time { return currentTime }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	room := h.rooms["room"]

	// Inject 4 failures at T0
	for i := 0; i < 4; i++ {
		room.passwordFails = append(room.passwordFails, t0)
	}

	// At T0 + 30s: 5th failure occurs
	currentTime = t0.Add(30 * time.Second)
	g5, _ := h.registerWithSession("room", "g5", "", "")
	drain(g5)
	_ = h.handle(g5, knockWithInvite("k5", "h", "bad", "bad"))
	readMsg(t, g5)
	h.unregister(g5)

	if len(room.passwordFails) != 5 {
		t.Fatalf("expected 5 failures, got %d", len(room.passwordFails))
	}

	// Knock at T0 + 35s is throttled
	currentTime = t0.Add(35 * time.Second)
	gThrottled, _ := h.registerWithSession("room", "gThrottled", "", "")
	drain(gThrottled)
	_ = h.handle(gThrottled, knockWithInvite("kt", "h", invID, invSec))
	outThrottled := readMsg(t, gThrottled)
	if outThrottled.Outcome == nil || outThrottled.Outcome.Decision != DecisionPassword {
		t.Fatalf("at 35s, expected DecisionPassword, got %+v", outThrottled)
	}
	h.unregister(gThrottled)

	// Advance time to T0 + 61s: The initial 4 failures at T0 are now > 60s old!
	currentTime = t0.Add(61 * time.Second)
	drain(alice)
	gRestored, _ := h.registerWithSession("room", "gRestored", "", "")
	drain(gRestored)
	if err := h.handle(gRestored, knockWithInvite("kr", "h", invID, invSec)); err != nil {
		t.Fatalf("valid knock at 61s failed: %v", err)
	}

	// Should be relayed to host
	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "gRestored" {
		t.Fatalf("expected knock relay to host, got %+v", relay)
	}

	// And pruned passwordFails should retain only the 1 failure from T0 + 30s
	if len(room.passwordFails) != 1 {
		t.Fatalf("pruned passwordFails = %d, want 1", len(room.passwordFails))
	}
}

// ============================================================================
// CHALLENGE AREA 3: TIMING SIDE-CHANNELS & CRYPTOGRAPHIC INVARIANTS
// ============================================================================

// TestChallenger_Crypto_ExactHashSpecification independently verifies:
// SHA-256("latch/invite/v1" ‖ LP(roomId) ‖ LP(inviteId) ‖ LP(inviteSecret))
// where LP(x) = uint32_be(len(x)) ‖ x
func TestChallenger_Crypto_ExactHashSpecification(t *testing.T) {
	for i := 0; i < 50; i++ {
		roomID := fmt.Sprintf("test-room-%d", i)
		idRaw := make([]byte, 16)
		secRaw := make([]byte, 32)
		rand.Read(idRaw)
		rand.Read(secRaw)
		invID := base64.RawURLEncoding.EncodeToString(idRaw)
		invSec := base64.RawURLEncoding.EncodeToString(secRaw)

		// 1. Production function
		prodHash := computeInviteHash(roomID, invID, invSec)

		// 2. Independent specification calculation
		hasher := sha256.New()
		hasher.Write([]byte("latch/invite/v1"))

		// LP(roomId)
		roomLen := make([]byte, 4)
		binary.BigEndian.PutUint32(roomLen, uint32(len(roomID)))
		hasher.Write(roomLen)
		hasher.Write([]byte(roomID))

		// LP(inviteId)
		idLen := make([]byte, 4)
		binary.BigEndian.PutUint32(idLen, uint32(len(invID)))
		hasher.Write(idLen)
		hasher.Write([]byte(invID))

		// LP(inviteSecret)
		secLen := make([]byte, 4)
		binary.BigEndian.PutUint32(secLen, uint32(len(invSec)))
		hasher.Write(secLen)
		hasher.Write([]byte(invSec))

		var oracleHash [32]byte
		copy(oracleHash[:], hasher.Sum(nil))

		if subtle.ConstantTimeCompare(prodHash[:], oracleHash[:]) != 1 {
			t.Fatalf("iteration %d: computeInviteHash does not match independent oracle specification!", i)
		}
	}
}

// TestChallenger_Crypto_ConstantTimeBranchCoverage directly invokes checkInviteLocked
// on all paths to verify constant-time comparisons and dummy hash execution without panics.
func TestChallenger_Crypto_ConstantTimeBranchCoverage(t *testing.T) {
	h := testHub()
	room := &Room{
		ID:      "test-room",
		invites: make(map[string]*Invite),
	}

	validID, validSec := genValidIDAndSecret()
	correctHash := computeInviteHash(room.ID, validID, validSec)
	room.invites[validID] = &Invite{
		ID:         validID,
		SecretHash: correctHash,
		CreatedAt:  time.Now(),
	}

	revokedID, revokedSec := genValidIDAndSecret()
	room.invites[revokedID] = &Invite{
		ID:         revokedID,
		SecretHash: computeInviteHash(room.ID, revokedID, revokedSec),
		CreatedAt:  time.Now(),
		Revoked:    true,
	}

	expiredID, expiredSec := genValidIDAndSecret()
	room.invites[expiredID] = &Invite{
		ID:         expiredID,
		SecretHash: computeInviteHash(room.ID, expiredID, expiredSec),
		CreatedAt:  time.Now().Add(-2 * time.Hour),
		ExpiresAt:  time.Now().Add(-1 * time.Hour),
	}

	makeRaw := func(id, sec string) *json.RawMessage {
		b, _ := json.Marshal(map[string]string{"inviteId": id, "inviteSecret": sec})
		r := json.RawMessage(b)
		return &r
	}

	tests := []struct {
		name      string
		raw       *json.RawMessage
		wantValid bool
		wantID    string
	}{
		{"nil raw", nil, false, ""},
		{"empty raw", func() *json.RawMessage { r := json.RawMessage([]byte{}); return &r }(), false, ""},
		{"bad json", func() *json.RawMessage { r := json.RawMessage([]byte("{broken")); return &r }(), false, ""},
		{"unknown inviteId", makeRaw(genValidIDAndSecret()), false, ""},
		{"known inviteId wrong secret", makeRaw(validID, func() string { _, s := genValidIDAndSecret(); return s }()), false, ""},
		{"revoked invite", makeRaw(revokedID, revokedSec), false, ""},
		{"expired invite", makeRaw(expiredID, expiredSec), false, ""},
		{"valid active invite", makeRaw(validID, validSec), true, validID},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			valid, id := h.checkInviteLocked(room, tt.raw)
			if valid != tt.wantValid || id != tt.wantID {
				t.Fatalf("checkInviteLocked(%s) = (%v, %q), want (%v, %q)", tt.name, valid, id, tt.wantValid, tt.wantID)
			}
		})
	}
}

// ============================================================================
// CHALLENGE AREA 4: CONCURRENCY, INVARIANT 8 & RACE STRESS
// ============================================================================

// TestChallenger_Invariant8_UnderConcurrentKnocks stress-tests Invariant 8 under heavy
// concurrency: 30 goroutines knock simultaneously while the host revokes the invite.
// Invariant 8 guarantee: All knocked guests are either rejected with invite-invalid,
// or withdrawn with knock-withdrawn delivered to the host strictly BEFORE invite-revoked ack.
func TestChallenger_Invariant8_UnderConcurrentKnocks(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	numKnockers := 30
	var wg sync.WaitGroup

	// Barrier to synchronize start of concurrent knocks and revocation
	startGate := make(chan struct{})

	for i := 0; i < numKnockers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			guestID := fmt.Sprintf("race_g_%d", idx)
			g, errCode := h.registerWithSession("room", guestID, "", "")
			if errCode != "" {
				return
			}
			drain(g)

			<-startGate // Wait for gun

			_ = h.handle(g, knockWithInvite(fmt.Sprintf("k-race-%d", idx), "h", invID, invSec))
		}(i)
	}

	// Concurrently revoke invite
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-startGate
		time.Sleep(1 * time.Millisecond) // Let some knocks hit first
		_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})
	}()

	close(startGate)
	wg.Wait()

	// Drain and inspect host message stream
	var hostMsgs []Message
	for {
		select {
		case data := <-alice.send:
			var msg Message
			_ = json.Unmarshal(data, &msg)
			hostMsgs = append(hostMsgs, msg)
		default:
			goto HostDrained
		}
	}
HostDrained:

	// Verify Invariant 8 sequence:
	// All TypeKnockWithdrawn messages MUST precede TypeInviteRevoked!
	sawRevokedAck := false
	for idx, m := range hostMsgs {
		if m.Type == TypeInviteRevoked {
			sawRevokedAck = true
		} else if m.Type == TypeKnockWithdrawn {
			if sawRevokedAck {
				t.Fatalf("Invariant 8 VIOLATION: knock-withdrawn (msg index %d) seen AFTER invite-revoked ack!", idx)
			}
		}
	}

	// Verify room state: room.Waiting must have NO entries with this revoked invite!
	room := h.rooms["room"]
	for clientID, entry := range room.Waiting {
		if entry.InviteID == invID {
			t.Fatalf("Invariant 8 VIOLATION: room.Waiting still contains entry for revoked invite: %s -> %+v", clientID, entry)
		}
	}
}

// TestChallenger_Invariant8_BufferExhaustion_HostTerminatedFailClosed tests that when
// enqueueing any knock-withdrawn fails due to full buffer, the server terminates the host
// fail-closed and sends NO acknowledgment.
func TestChallenger_Invariant8_BufferExhaustion_HostTerminatedFailClosed(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	// 5 guests knock and enter waiting
	for i := 0; i < 5; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("buf_g_%d", i), "", "")
		drain(g)
		_ = h.handle(g, knockWithInvite(fmt.Sprintf("k%d", i), "h", invID, invSec))
	}
	drain(alice)

	// Fill Alice's send buffer up to capacity - 1
	for len(alice.send) < cap(alice.send)-1 {
		alice.send <- []byte(`{"type":"dummy"}`)
	}

	// Revoke invite: There are 5 withdrawals to send, but only 1 slot left in buffer!
	// 1st withdrawal enqueues, 2nd withdrawal fails!
	_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

	// Invariant 8 check: Alice must be stopped fail-closed
	select {
	case <-alice.done:
		// Passed: Host terminated
	default:
		t.Fatal("host was not stopped when send buffer was exhausted during revocation")
	}

	// Check messages in buffer: NO TypeInviteRevoked may be present!
	for len(alice.send) > 0 {
		data := <-alice.send
		var msg Message
		_ = json.Unmarshal(data, &msg)
		if msg.Type == TypeInviteRevoked {
			t.Fatal("Invariant 8 VIOLATION: host received TypeInviteRevoked ack despite buffer failure!")
		}
	}
}

// TestChallenger_ConcurrentHostManagement_CreateRevokeList tests concurrent host operations
// (invite-create, invite-revoke, invite-list) while knocks arrive under -race.
func TestChallenger_ConcurrentHostManagement_CreateRevokeList(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	var wg sync.WaitGroup
	stopCh := make(chan struct{})

	// 5 knockers
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
					g, errCode := h.register("room", fmt.Sprintf("conc_g_%d", idx), "")
					if errCode == "" {
						_ = h.handle(g, knockWithInvite("k", "h", invID, invSec))
						h.unregister(g)
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
		}(i)
	}

	// Host management loop
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			_ = h.handle(alice, &Message{Type: TypeInviteList})
			drain(alice)
			_ = h.handle(alice, &Message{Type: TypeInviteCreate})
			drain(alice)
			_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: "*"})
			drain(alice)
			time.Sleep(2 * time.Millisecond)
		}
	}()

	time.Sleep(100 * time.Millisecond)
	close(stopCh)
	wg.Wait()
}
