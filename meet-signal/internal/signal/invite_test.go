package signal

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func freshHub() *Hub {
	h := testHub()
	h.onRoomCreated = nil
	return h
}

func mintHostInvite(t *testing.T, h *Hub, host *Member) (string, string) {
	t.Helper()
	drain(host)
	if err := h.handle(host, &Message{Type: TypeInviteCreate}); err != nil {
		t.Fatalf("handle invite-create: %v", err)
	}
	res := readMsg(t, host)
	if res.Type != TypeInviteCreated || res.Invite == nil {
		t.Fatalf("expected invite-created, got %+v", res)
	}
	return res.Invite.InviteID, res.Invite.InviteSecret
}

func knockWithInvite(id, kpHash, inviteID, inviteSecret string) *Message {
	payload, _ := json.Marshal(map[string]string{
		"inviteId":     inviteID,
		"inviteSecret": inviteSecret,
	})
	raw := json.RawMessage(payload)
	return &Message{
		Type: TypeKnock,
		Knock: &Knock{
			ID:     kid(id),
			KPHash: kph(kpHash),
			Proof:  testProof,
			NameCt: testNameCt,
			Invite: &raw,
		},
	}
}

func knockWithRawInvite(id, kpHash string, raw []byte) *Message {
	var rawMsg *json.RawMessage
	if raw != nil {
		r := json.RawMessage(raw)
		rawMsg = &r
	}
	return &Message{
		Type: TypeKnock,
		Knock: &Knock{
			ID:     kid(id),
			KPHash: kph(kpHash),
			Proof:  testProof,
			NameCt: testNameCt,
			Invite: rawMsg,
		},
	}
}

func genValidIDAndSecret() (string, string) {
	var id [16]byte
	var sec [32]byte
	rand.Read(id[:])
	rand.Read(sec[:])
	return base64.RawURLEncoding.EncodeToString(id[:]), base64.RawURLEncoding.EncodeToString(sec[:])
}

// TestInviteCreationAndListing tests F4 host controls: minting and listing without leaking secrets.
func TestInviteCreationAndListing(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)

	invID, invSecret := mintHostInvite(t, h, alice)
	if len(invID) != 22 {
		t.Fatalf("inviteId length = %d, want 22 (16 raw bytes)", len(invID))
	}
	if len(invSecret) != 43 {
		t.Fatalf("inviteSecret length = %d, want 43 (32 raw bytes)", len(invSecret))
	}

	// Host lists invites
	if err := h.handle(alice, &Message{Type: TypeInviteList}); err != nil {
		t.Fatalf("handle invite-list: %v", err)
	}
	listResp := readMsg(t, alice)
	if listResp.Type != TypeInvites || len(listResp.Invites) != 1 {
		t.Fatalf("expected TypeInvites with 1 invite, got %+v", listResp)
	}
	item := listResp.Invites[0]
	if item.InviteID != invID || item.Status != "active" {
		t.Fatalf("unexpected summary: %+v", item)
	}

	// Verify Invariant 4: No secret or hash leaked in message
	raw, _ := json.Marshal(listResp)
	hash := h.rooms["room"].invites[invID].SecretHash
	for name, leak := range map[string]string{
		"secret":           invSecret,
		"hash (base64)":    base64.StdEncoding.EncodeToString(hash[:]),
		"hash (base64url)": base64.RawURLEncoding.EncodeToString(hash[:]),
		"hash (hex)":       hex.EncodeToString(hash[:]),
	} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("%s leaked in invite-list response", name)
		}
	}
}

// nonHostInviteRoom sets up a room where alice is the host, bob is a non-host
// member, and carol is waiting on a real invite alice created.
func nonHostInviteRoom(t *testing.T) (h *Hub, alice, bob, carol *Member, invID, invSec string) {
	t.Helper()
	h = testHub()
	alice, _ = h.register("room", "alice", "")
	bob, _ = h.register("room", "bob", "")
	carol, _ = h.register("room", "carol", "")
	invID, invSec = mintHostInvite(t, h, alice)
	drain(carol)
	if err := h.handle(carol, knockWithInvite("k-carol", "hash-carol", invID, invSec)); err != nil {
		t.Fatalf("carol knock: %v", err)
	}
	if h.rooms["room"].Waiting["carol"] == nil {
		t.Fatal("carol is not waiting")
	}
	drain(alice)
	drain(bob)
	drain(carol)
	return
}

func inviteIDs(r *Room) map[string]bool {
	ids := make(map[string]bool)
	for id := range r.invites {
		ids[id] = true
	}
	return ids
}

func hasType(types []string, want string) bool {
	for _, typ := range types {
		if typ == want {
			return true
		}
	}
	return false
}

// TestNonHostCannotManageInvites pins host-only create, revoke and list by
// their consequence: a non-host request changes no invite, withdraws no knock,
// closes no guest, and returns nothing to the caller.
func TestNonHostCannotManageInvites(t *testing.T) {
	t.Run("create", func(t *testing.T) {
		h, alice, bob, carol, _, _ := nonHostInviteRoom(t)
		room := h.rooms["room"]
		before := inviteIDs(room)

		if err := h.handle(bob, &Message{Type: TypeInviteCreate}); err == nil {
			t.Fatal("non-host invite-create succeeded, want error")
		}
		if got := queued(t, bob, ""); hasType(got, TypeInviteCreated) {
			t.Errorf("non-host got %v, want no invite-created", got)
		}
		after := inviteIDs(room)
		if len(after) != len(before) {
			t.Errorf("room.invites has %d entries after non-host create, want %d", len(after), len(before))
		}
		for id := range after {
			if !before[id] {
				t.Errorf("non-host create added invite %q", id)
			}
		}
		if got := queued(t, alice, ""); len(got) != 0 {
			t.Errorf("host got %v after non-host create, want nothing", got)
		}
		if got := queued(t, carol, ""); len(got) != 0 {
			t.Errorf("waiting guest got %v after non-host create, want nothing", got)
		}
	})

	revokes := []struct {
		name string
		msg  func(invID string) *Message
	}{
		{"revoke by inviteId", func(invID string) *Message {
			return &Message{Type: TypeInviteRevoke, InviteID: invID}
		}},
		{"revoke all", func(string) *Message {
			return &Message{Type: TypeInviteRevoke, All: true}
		}},
	}
	for _, tc := range revokes {
		t.Run(tc.name, func(t *testing.T) {
			h, alice, bob, carol, invID, invSec := nonHostInviteRoom(t)
			room := h.rooms["room"]

			if err := h.handle(bob, tc.msg(invID)); err == nil {
				t.Fatal("non-host invite-revoke succeeded, want error")
			}

			if inv := room.invites[invID]; inv == nil || inv.Revoked {
				t.Errorf("invite gone or revoked after non-host revoke (present=%v)", inv != nil)
			}
			if room.Waiting["carol"] == nil {
				t.Error("non-host revoke deleted carol's waiting entry")
			}
			select {
			case <-carol.done:
				t.Error("non-host revoke closed the waiting guest")
			default:
			}
			if got := queued(t, carol, ""); len(got) != 0 {
				t.Errorf("waiting guest got %v after non-host revoke, want nothing", got)
			}
			for who, m := range map[string]*Member{"host": alice, "non-host": bob} {
				got := queued(t, m, "")
				if hasType(got, TypeKnockWithdrawn) || hasType(got, TypeInviteRevoked) {
					t.Errorf("%s got %v after non-host revoke, want no knock-withdrawn or invite-revoked", who, got)
				}
			}

			// The invite still validates: a fresh knock on it reaches the host.
			dave, _ := h.register("room", "dave", "")
			drain(dave)
			if err := h.handle(dave, knockWithInvite("k-dave", "hash-dave", invID, invSec)); err != nil {
				t.Fatalf("fresh knock after non-host revoke: %v", err)
			}
			if room.Waiting["dave"] == nil {
				t.Error("fresh knock after non-host revoke did not wait")
			}
			relay := readMsg(t, alice)
			if relay.Type != TypeKnock || relay.ClientID != "dave" {
				t.Errorf("host relay = %s for %q, want knock for dave", relay.Type, relay.ClientID)
			}
		})
	}

	t.Run("list", func(t *testing.T) {
		h, _, bob, _, _, _ := nonHostInviteRoom(t)

		if err := h.handle(bob, &Message{Type: TypeInviteList}); err == nil {
			t.Fatal("non-host invite-list succeeded, want error")
		}
		if got := queued(t, bob, ""); hasType(got, TypeInvites) {
			t.Fatalf("non-host got %v, want no invite list", got)
		}
	})
}

// TestValidKnockWithInviteIsRelayedToHost verifies that a knock with active credentials reaches the host.
func TestValidKnockWithInviteIsRelayedToHost(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	drain(bob)

	invID, invSecret := mintHostInvite(t, h, alice)

	knock := knockWithInvite("k1", "hash1", invID, invSecret)
	if err := h.handle(bob, knock); err != nil {
		t.Fatalf("valid knock rejected: %v", err)
	}

	room := h.rooms["room"]
	entry := room.Waiting["bob"]
	if entry == nil {
		t.Fatal("no waiting entry created for bob")
	}
	if entry.InviteID != invID {
		t.Fatalf("entry.InviteID = %q, want %q", entry.InviteID, invID)
	}

	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "bob" {
		t.Fatalf("host relay = %+v, want TypeKnock for bob", relay)
	}
}

// TestInviteInvalidStatesYieldUnifiedOutcome tests Invariant 5 & R2: all invalid invite states return invite-invalid.
func TestInviteInvalidStatesYieldUnifiedOutcome(t *testing.T) {
	validID, validSec := genValidIDAndSecret()

	cases := []struct {
		name    string
		payload []byte
	}{
		{"missing invite", nil},
		{"empty json object", []byte(`{}`)},
		{"missing inviteSecret", []byte(fmt.Sprintf(`{"inviteId":"%s"}`, validID))},
		{"missing inviteId", []byte(fmt.Sprintf(`{"inviteSecret":"%s"}`, validSec))},
		{"numeric inviteId", []byte(fmt.Sprintf(`{"inviteId":12345,"inviteSecret":"%s"}`, validSec))},
		{"numeric inviteSecret", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":12345}`, validID))},
		{"not base64url", []byte(fmt.Sprintf(`{"inviteId":"not_b64!@#$","inviteSecret":"%s"}`, validSec))},
		{"base64 padded id", []byte(fmt.Sprintf(`{"inviteId":"%s==","inviteSecret":"%s"}`, validID[:20], validSec))},
		{"id 15 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 15)), validSec))},
		{"id 17 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, base64.RawURLEncoding.EncodeToString(make([]byte, 17)), validSec))},
		{"secret 31 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString(make([]byte, 31))))},
		{"secret 33 bytes", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, base64.RawURLEncoding.EncodeToString(make([]byte, 33))))},
		{"unknown inviteId", []byte(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, validID, validSec))},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := testHub()
			alice, _ := h.register("room", "alice", "")
			bob, _ := h.register("room", "bob", "")
			drain(alice)
			drain(bob)

			// Alice mints an invite so the room has one active invite
			mintHostInvite(t, h, alice)

			knock := knockWithRawInvite("k1", "hash1", tc.payload)
			if err := h.handle(bob, knock); err != nil {
				t.Fatalf("unexpected error (should return outcome, not error): %v", err)
			}

			out := readMsg(t, bob)
			if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
				t.Fatalf("got outcome %+v, want DecisionInviteInvalid", out)
			}

			// Guest connection closed
			select {
			case <-bob.done:
			default:
				t.Fatal("refused invite did not close guest connection")
			}

			// Consumes 1 failure unit in passwordFails
			room := h.rooms["room"]
			if fails := room.passwordFails; len(fails) != 1 {
				t.Fatalf("passwordFails count = %d, want 1", len(fails))
			}

			// Holds no waiting seat
			if room.Waiting["bob"] != nil {
				t.Fatal("waiting entry created for invalid invite")
			}
		})
	}
}

// TestWrongSecretAndRevokedInviteReturnInviteInvalid verifies wrong secret hash and revoked status.
func TestWrongSecretAndRevokedInviteReturnInviteInvalid(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	// Test wrong secret
	_, wrongSec := genValidIDAndSecret()
	bob, _ := h.register("room", "bob", "")
	drain(bob)
	if err := h.handle(bob, knockWithInvite("k1", "hash1", invID, wrongSec)); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("wrong secret outcome = %+v, want invite-invalid", out)
	}

	// Revoke the invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatalf("handle invite-revoke: %v", err)
	}
	drain(alice)

	// Test revoked invite with correct secret
	carol, _ := h.register("room", "carol", "")
	drain(carol)
	if err := h.handle(carol, knockWithInvite("k2", "hash2", invID, invSec)); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	out2 := readMsg(t, carol)
	if out2.Outcome == nil || out2.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("revoked invite outcome = %+v, want invite-invalid", out2)
	}
}

// TestMalformedInviteDoesNotTakeMalformedPayloadPath pins R2: a malformed invite is treated in Step 4 as invite-invalid, not as Step 1 format error.
func TestMalformedInviteDoesNotTakeMalformedPayloadPath(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	drain(bob)
	mintHostInvite(t, h, alice)

	malformedJSON := []byte(`{"inviteId": false, "inviteSecret": "none"}`)
	knock := knockWithRawInvite("k1", "hash1", malformedJSON)

	// handleKnock must return nil (closing with outcome), NOT return errText("malformed knock payload")
	err := h.handle(bob, knock)
	if err != nil {
		t.Fatalf("handleKnock returned err = %v, want nil with outcome invite-invalid", err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("outcome = %+v, want invite-invalid", out)
	}
}

// TestFailureBudgetPreemptsInviteCheck pins R1: caller with 5 failures in 60s receives password outcome even with valid invite.
func TestFailureBudgetPreemptsInviteCheck(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 26, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	room := h.rooms["room"]

	// Pre-load 5 failures inside the retry window
	for i := 0; i < 5; i++ {
		room.passwordFails = append(room.passwordFails, now.Add(-time.Duration(i)*time.Second))
	}

	bob, _ := h.registerWithSession("room", "bob", "", "")
	drain(bob)

	// Bob presents a VALID invite
	if err := h.handle(bob, knockWithInvite("k1", "hash1", invID, invSec)); err != nil {
		t.Fatalf("handle knock: %v", err)
	}

	out := readMsg(t, bob)
	if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.Decision != DecisionPassword {
		t.Fatalf("outcome = %+v, want DecisionPassword (budget check preempts invite)", out)
	}
}

// TestInviteFailuresThrottled pins R1: 5 invite failures from one caller key causes 6th knock to receive DecisionPassword.
func TestInviteFailuresThrottled(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 26, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	// 5 failed invite attempts
	for i := 0; i < 5; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("g%d", i), "", "")
		drain(g)
		_ = h.handle(g, knockWithInvite("k1", "hash1", "bad-id", "bad-secret"))
		out := readMsg(t, g)
		if out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("attempt %d: got %s, want invite-invalid", i, out.Outcome.Decision)
		}
		h.unregister(g)
	}

	// 6th attempt presents the VALID invite
	g6, _ := h.registerWithSession("room", "g6", "", "")
	drain(g6)
	if err := h.handle(g6, knockWithInvite("k1", "hash1", invID, invSec)); err != nil {
		t.Fatalf("handle knock: %v", err)
	}
	out6 := readMsg(t, g6)
	if out6.Outcome == nil || out6.Outcome.Decision != DecisionPassword {
		t.Fatalf("6th knock outcome = %+v, want DecisionPassword throttled", out6)
	}
}

// TestInviteFailuresAndProofFailuresShareV7Budget pins RR5 / Q13: proof failures and invite failures share one bucket.
func TestInviteFailuresAndProofFailuresShareV7Budget(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 26, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }

	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	// 3 invite failures
	for i := 0; i < 3; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("inv_fail_%d", i), "", "")
		drain(g)
		_ = h.handle(g, knockWithInvite("k1", "hash1", "bad", "bad"))
		readMsg(t, g)
		h.unregister(g)
	}

	// 2 host password outcome decisions (e.g. valid invite, bad proof/S)
	for i := 0; i < 2; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("proof_fail_%d", i), "", "")
		drain(g)
		_ = h.handle(g, knockWithInvite(fmt.Sprintf("k-pf-%d", i), "hash", invID, invSec))
		drain(alice)

		// Host sends password outcome decision
		_ = h.handle(alice, &Message{
			Type:    TypeOutcome,
			Outcome: &Outcome{KnockID: kid(fmt.Sprintf("k-pf-%d", i)), Decision: DecisionPassword},
		})
		drain(g)
		h.unregister(g)
	}

	// 6th knock should be throttled by the shared budget
	g6, _ := h.registerWithSession("room", "g6", "", "")
	drain(g6)
	_ = h.handle(g6, knockWithInvite("k-final", "hash", invID, invSec))
	out := readMsg(t, g6)
	if out.Outcome == nil || out.Outcome.Decision != DecisionPassword {
		t.Fatalf("6th knock outcome = %+v, want DecisionPassword via shared budget", out)
	}
}

// TestRevocationWithdrawsKnocksBeforeAck pins Invariant 8: knock withdrawals must precede revocation ack.
func TestRevocationWithdrawsKnocksBeforeAck(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	// 3 guests knock with this invite
	guests := make([]*Member, 3)
	for i := 0; i < 3; i++ {
		g, _ := h.registerWithSession("room", fmt.Sprintf("guest%d", i), "", "")
		drain(g)
		if err := h.handle(g, knockWithInvite(fmt.Sprintf("k%d", i), "hash", invID, invSec)); err != nil {
			t.Fatal(err)
		}
		guests[i] = g
	}
	drain(alice)

	// Alice revokes the invite
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID}); err != nil {
		t.Fatal(err)
	}

	// Verify order: 3 TypeKnockWithdrawn messages, THEN TypeInviteRevoked
	withdrawnIDs := make(map[string]bool)
	for i := 0; i < 3; i++ {
		msg := readMsg(t, alice)
		if msg.Type != TypeKnockWithdrawn {
			t.Fatalf("message %d: got type %q, want TypeKnockWithdrawn", i, msg.Type)
		}
		withdrawnIDs[msg.ClientID] = true
	}
	if len(withdrawnIDs) != 3 {
		t.Fatalf("expected 3 distinct withdrawals, got %d", len(withdrawnIDs))
	}

	ack := readMsg(t, alice)
	if ack.Type != TypeInviteRevoked || ack.Invite.InviteID != invID {
		t.Fatalf("expected TypeInviteRevoked for %s, got %+v", invID, ack)
	}

	// Verify all 3 guests received invite-invalid and were closed
	for i, g := range guests {
		out := readMsg(t, g)
		if out.Outcome == nil || out.Outcome.Decision != DecisionInviteInvalid {
			t.Fatalf("guest %d outcome = %+v, want invite-invalid", i, out)
		}
		select {
		case <-g.done:
		default:
			t.Fatalf("guest %d was not closed", i)
		}
	}
}

// TestRevocationSendBufferFullClosesHostWithoutAck pins Invariant 8 fail-closed on buffer exhaustion.
func TestRevocationSendBufferFullClosesHostWithoutAck(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)

	// A guest knocks and is waiting
	bob, _ := h.register("room", "bob", "")
	drain(bob)
	if err := h.handle(bob, knockWithInvite("k1", "hash1", invID, invSec)); err != nil {
		t.Fatal(err)
	}

	// Fill Alice's send buffer completely (cap 64)
	for len(alice.send) < cap(alice.send) {
		alice.send <- []byte(`{"type":"dummy"}`)
	}

	// Alice sends invite-revoke while buffer is full
	_ = h.handle(alice, &Message{Type: TypeInviteRevoke, InviteID: invID})

	// Invariant 8 requirement: Host must be stopped and NO acknowledgment queued!
	select {
	case <-alice.done:
		// Passed: host connection was terminated fail-closed
	default:
		t.Fatal("host was not stopped when send buffer was full during revocation")
	}
}

// TestRotateInvalidatesEarlierKnocks verifies Rotate (Revoke All + Create).
func TestRotateInvalidatesEarlierKnocks(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID1, invSec1 := mintHostInvite(t, h, alice)

	// Guest 1 knocks with invite 1
	bob, _ := h.register("room", "bob", "")
	drain(bob)
	_ = h.handle(bob, knockWithInvite("k1", "hash1", invID1, invSec1))
	drain(alice)

	// Rotate: Revoke all, then Create
	_ = h.handle(alice, &Message{Type: TypeInviteRevoke, All: true})
	drain(alice)

	invID2, invSec2 := mintHostInvite(t, h, alice)

	// Bob got withdrawn
	outBob := readMsg(t, bob)
	if outBob.Outcome == nil || outBob.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("bob outcome = %+v, want invite-invalid", outBob)
	}

	// Carol knocks with old invite 1 -> rejected
	carol, _ := h.register("room", "carol", "")
	drain(carol)
	_ = h.handle(carol, knockWithInvite("k2", "hash2", invID1, invSec1))
	outCarol := readMsg(t, carol)
	if outCarol.Outcome == nil || outCarol.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("carol with old invite outcome = %+v, want invite-invalid", outCarol)
	}

	// Dave knocks with new invite 2 -> accepted
	dave, _ := h.register("room", "dave", "")
	drain(dave)
	_ = h.handle(dave, knockWithInvite("k3", "hash3", invID2, invSec2))
	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "dave" {
		t.Fatalf("dave knock not relayed to host: %+v", relay)
	}
}

// TestMaxLiveInvitesLimit pins V3 bound of 64 live invites per room.
func TestMaxLiveInvitesLimit(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)

	for i := 0; i < maxLiveInvitesPerRoom; i++ {
		mintHostInvite(t, h, alice)
	}

	// 65th invite must fail
	err := h.handle(alice, &Message{Type: TypeInviteCreate})
	if err == nil || err.Error() != "too many live invites" {
		t.Fatalf("65th invite create err = %v, want 'too many live invites'", err)
	}
}

// TestConcurrentKnocksUnderRace tests concurrency safety with go test -race.
func TestConcurrentKnocksUnderRace(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	var wg sync.WaitGroup
	workers := 10

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			guestID := fmt.Sprintf("conc_guest_%d", id)
			g, errCode := h.register("room", guestID, "")
			if errCode != "" {
				return
			}
			drain(g)
			_ = h.handle(g, knockWithInvite(fmt.Sprintf("k-conc-%d", id), "hash", invID, invSec))
		}(i)
	}

	wg.Wait()
}

// TestRejectMaxUsesGreaterThanZero pins B1: maxUses > 0 must be rejected fail-closed.
func TestRejectMaxUsesGreaterThanZero(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)

	err := h.handle(alice, &Message{
		Type:    TypeInviteCreate,
		MaxUses: 1,
	})
	if err == nil {
		t.Fatalf("expected error creating invite with maxUses: 1, got nil")
	}

	err = h.handle(alice, &Message{
		Type: TypeInviteCreate,
		Invite: &InvitePayload{
			MaxUses: 5,
		},
	})
	if err == nil {
		t.Fatalf("expected error creating invite with payload MaxUses: 5, got nil")
	}
}

// TestRevokeMultiGuestBufferFullDeletesAllWaiting pins B4a (partial revoke-withdrawal leaves Waiting entries).
// When host send channel is full, all matching waiting entries must still be deleted from room.Waiting.
func TestRevokeMultiGuestBufferFullDeletesAllWaiting(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	bob, _ := h.register("room", "bob", "")
	drain(bob)
	_ = h.handle(bob, knockWithInvite("k-bob", "hash-bob", invID, invSec))

	carol, _ := h.register("room", "carol", "")
	drain(carol)
	_ = h.handle(carol, knockWithInvite("k-carol", "hash-carol", invID, invSec))

	// Fill alice's send buffer so that enqueueing knock-withdrawn fails immediately
	for {
		select {
		case alice.send <- []byte("junk"):
		default:
			goto full
		}
	}
full:
	// Revoke invite while alice's buffer is saturated
	_ = h.handle(alice, &Message{
		Type:     TypeInviteRevoke,
		InviteID: invID,
	})

	// Check room state under lock
	h.mu.Lock()
	room := h.rooms["room"]
	waitingCount := len(room.Waiting)
	h.mu.Unlock()

	if waitingCount != 0 {
		t.Fatalf("expected 0 waiting entries after revoke even on buffer-full, got %d", waitingCount)
	}
}

// TestWelcomeRejectsRevokedOrExpiredInvite pins B4b (Welcome path recheck of Revoked / Expired invite).
func TestWelcomeRejectsRevokedOrExpiredInvite(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	alice.ready = true
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	bob, _ := h.register("room", "bob", "")
	drain(bob)
	_ = h.handle(bob, knockWithInvite("k-bob", "hash-bob", invID, invSec))
	readMsg(t, alice) // knock relay

	// Manually mark invite as Revoked in room state without withdrawing bob from Waiting
	h.mu.Lock()
	room := h.rooms["room"]
	inv := room.invites[invID]
	inv.Revoked = true
	h.mu.Unlock()

	// Alice tries to send MLS Welcome to bob
	welcomeData := base64.StdEncoding.EncodeToString([]byte("fake-welcome-data"))
	err := h.handle(alice, &Message{
		Type: TypeMLSWelcome,
		To:   "bob",
		Data: welcomeData,
	})
	if err == nil {
		t.Fatalf("expected Welcome to be rejected for revoked invite, got nil")
	}

	// Verify bob was not admitted and waiting entry was removed
	h.mu.Lock()
	if room.Waiting["bob"] != nil {
		t.Fatalf("expected bob to be deleted from Waiting after rejected Welcome")
	}
	if bobMember := room.Members["bob"]; bobMember != nil && bobMember.admitted {
		t.Fatalf("expected bob not to be admitted")
	}
	h.mu.Unlock()

	outBob := readMsg(t, bob)
	if outBob.Outcome == nil || outBob.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("bob outcome = %+v, want invite-invalid", outBob)
	}
}

// TestWelcomeRejectsExpiredInvite pins T1: an invite with ExpiresAt in the past (not revoked)
// must be refused at the Welcome boundary with invite_invalid and no Welcome sent.
func TestWelcomeRejectsExpiredInvite(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	alice.ready = true
	invID, invSec := mintHostInvite(t, h, alice)
	drain(alice)

	bob, _ := h.register("room", "bob", "")
	drain(bob)
	_ = h.handle(bob, knockWithInvite("k-bob", "hash-bob", invID, invSec))
	readMsg(t, alice) // knock relay

	// Set ExpiresAt in the past, but keep Revoked = false
	h.mu.Lock()
	room := h.rooms["room"]
	inv := room.invites[invID]
	inv.Revoked = false
	inv.ExpiresAt = h.now().Add(-1 * time.Minute)
	h.mu.Unlock()

	// Alice tries to send MLS Welcome to bob
	welcomeData := base64.StdEncoding.EncodeToString([]byte("fake-welcome-data"))
	err := h.handle(alice, &Message{
		Type: TypeMLSWelcome,
		To:   "bob",
		Data: welcomeData,
	})
	if err == nil {
		t.Fatalf("expected Welcome to be rejected for expired invite, got nil")
	}

	// Verify bob was not admitted, no Welcome was sent to bob, and bob received invite-invalid outcome
	h.mu.Lock()
	if room.Waiting["bob"] != nil {
		t.Fatalf("expected bob to be deleted from Waiting after rejected Welcome")
	}
	if bobMember := room.Members["bob"]; bobMember != nil && bobMember.admitted {
		t.Fatalf("expected bob not to be admitted")
	}
	h.mu.Unlock()

	outBob := readMsg(t, bob)
	if outBob.Outcome == nil || outBob.Outcome.Decision != DecisionInviteInvalid {
		t.Fatalf("bob outcome = %+v, want invite-invalid", outBob)
	}
	if outBob.Type == TypeMLSWelcome {
		t.Fatalf("bob must not receive Welcome message")
	}
}

// TestRejectEmptyInviteIDWithoutAll pins N2: empty inviteID without all:true must be rejected.
func TestRejectEmptyInviteIDWithoutAll(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	invID, _ := mintHostInvite(t, h, alice)
	drain(alice)

	err := h.handle(alice, &Message{
		Type: TypeInviteRevoke,
		// No InviteID, and All is false
	})
	if err == nil {
		t.Fatalf("expected error revoking with empty inviteID when all=false, got nil")
	}

	// Verify the invite was NOT revoked
	h.mu.Lock()
	room := h.rooms["room"]
	inv := room.invites[invID]
	revoked := inv.Revoked
	h.mu.Unlock()

	if revoked {
		t.Fatalf("expected invite to remain active, but was revoked")
	}
}

// TestPurgeRevokedAndExpiredInvites pins N3: expired invites are purged and total map size is strictly bounded.
func TestPurgeRevokedAndExpiredInvites(t *testing.T) {
	h := freshHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)

	now := time.Now()
	h.now = func() time.Time { return now }

	// 1. Expired invite is purged on next create
	room := h.rooms["room"]
	expID := "expired-inv-id-12345"
	room.invites[expID] = &Invite{
		ID:         expID,
		SecretHash: computeInviteHash(room.ID, expID, "secret"),
		CreatedAt:  now.Add(-2 * time.Hour),
		ExpiresAt:  now.Add(-1 * time.Hour), // Expired
	}

	invID, _ := mintHostInvite(t, h, alice)

	h.mu.Lock()
	_, hasExpired := room.invites[expID]
	_, hasNew := room.invites[invID]
	h.mu.Unlock()

	if hasExpired {
		t.Fatalf("expected expired invite to be purged on create")
	}
	if !hasNew {
		t.Fatalf("expected new invite to be stored")
	}

	// 2. Map size never grows unbounded even if many invites are created and revoked
	for i := 0; i < 70; i++ {
		id, _ := mintHostInvite(t, h, alice)
		_ = h.handle(alice, &Message{
			Type:     TypeInviteRevoke,
			InviteID: id,
		})
		drain(alice)
	}

	h.mu.Lock()
	totalCount := len(room.invites)
	h.mu.Unlock()

	if totalCount > maxLiveInvitesPerRoom {
		t.Fatalf("expected room.invites size <= %d, got %d", maxLiveInvitesPerRoom, totalCount)
	}
}
