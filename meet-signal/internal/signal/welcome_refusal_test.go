package signal

import (
	"encoding/json"
	"testing"
)

// The host client treats an uncoded server error as fatal and a coded
// operational refusal as survivable, so the codes are wire contract.
func TestWelcomeRefusedForCapacityIsACodedError(t *testing.T) {
	h := testHub()
	alice := readyEight(t, h)
	bob, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "bob", Data: "d2VsY29tZQ=="})
	if err == nil {
		t.Fatal("a Welcome into a full room was accepted")
	}
	got := errorMessage(err)
	if got.Type != TypeError || got.Code != "room-full" || got.ClientID != "bob" {
		t.Fatalf("error message = %+v, want type error, code room-full, clientId bob", got)
	}
	var wire map[string]any
	if err := json.Unmarshal(mustMarshal(got), &wire); err != nil {
		t.Fatal(err)
	}
	if wire["code"] != "room-full" || wire["clientId"] != "bob" {
		t.Fatalf("wire form = %v, want code and clientId on the wire", wire)
	}
	var outcomes []Message
	for len(bob.send) > 0 {
		var sent Message
		if err := json.Unmarshal(<-bob.send, &sent); err != nil {
			t.Fatal(err)
		}
		if sent.Type == TypeOutcome {
			outcomes = append(outcomes, sent)
		}
	}
	if len(outcomes) != 1 || outcomes[0].Outcome == nil || outcomes[0].Outcome.KnockID != kid("k1") || outcomes[0].Outcome.Decision != DecisionFull || outcomes[0].Outcome.Tag != "" {
		t.Fatalf("guest outcomes = %+v, want one server-said full for k1", outcomes)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("room-full did not close the guest")
	}
	h.unregister(bob)
	if h.rooms["room"].Waiting["bob"] != nil {
		t.Fatal("guest remains waiting after close")
	}
	if got := admittedCount(h.rooms["room"]); got != h.limits.Admit {
		t.Fatalf("admitted count = %d", got)
	}
}

func TestWelcomeToAGoneTargetIsACodedError(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	h.rooms["room"].KeyPackages["alice"] = "a2V5"
	if err := h.handle(alice, &Message{Type: TypeReady}); err != nil {
		t.Fatal(err)
	}
	err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "ghost", Data: "d2VsY29tZQ=="})
	if err == nil {
		t.Fatal("a Welcome to a connection that is gone was accepted")
	}
	got := errorMessage(err)
	if got.Code != "welcome-target-gone" || got.ClientID != "ghost" {
		t.Fatalf("error message = %+v, want code welcome-target-gone, clientId ghost", got)
	}
	for len(alice.send) > 0 {
		var sent Message
		if err := json.Unmarshal(<-alice.send, &sent); err != nil {
			t.Fatal(err)
		}
		if sent.Type == TypeOutcome {
			t.Fatal("gone target produced an outcome")
		}
	}
	// A disconnected waiting guest leaves nothing behind. Even at capacity, a
	// Welcome for it is a gone target with no connection to receive an outcome.
	full := testHub()
	host := readyEight(t, full)
	guest, _ := full.register("room", "guest", "")
	full.rooms["room"].KeyPackages["guest"] = "a2V5"
	if err := full.handle(guest, knockMsg("k2", "hash2")); err != nil {
		t.Fatal(err)
	}
	drain(guest)
	full.unregister(guest)
	if full.rooms["room"].Waiting["guest"] != nil {
		t.Fatal("the dropped guest's waiting entry outlived its connection")
	}
	err = full.handle(host, &Message{Type: TypeMLSWelcome, To: "guest", Data: "d2VsY29tZQ=="})
	if got := errorMessage(err); got.Code != codeWelcomeTargetGone {
		t.Fatalf("dropped target code = %q, want %q", got.Code, codeWelcomeTargetGone)
	}
	for len(guest.send) > 0 {
		var sent Message
		if err := json.Unmarshal(<-guest.send, &sent); err != nil {
			t.Fatal(err)
		}
		if sent.Type == TypeOutcome {
			t.Fatal("gone guest received an outcome")
		}
	}
}

func TestIntegrityAndAuthorityErrorsStayUncoded(t *testing.T) {
	h := testHub()
	h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	err := h.handle(bob, &Message{Type: TypeMLSWelcome, To: "alice", Data: "d2VsY29tZQ=="})
	if err == nil {
		t.Fatal("a non-host Welcome was accepted")
	}
	if got := errorMessage(err); got.Code != "" || got.ClientID != "" {
		t.Fatalf("an authority error carries a code: %+v", got)
	}
}
