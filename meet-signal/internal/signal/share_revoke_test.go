package signal

import (
	"encoding/base64"
	"testing"
)

// SCREEN-01 step 9, T-G7 [s3-revocation] (design 2.3, "Invite revocation"):
// a guest admitted through an invite starts sharing; the host sends
// revoke-all; the guest stays connected, keeps its share slot, and no share
// free or member-left follows.
func TestRevokeAllNeverEndsAnAdmittedGuestsShare(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	h.onRoomCreated = nil
	h.limits.ShareSlots = 1
	alice := answered(t, h, "room", "alice", 11, 12)
	invID, invSec := mintHostInvite(t, h, alice)

	bob, _ := h.register("room", "bob", "")
	drain(bob)
	if err := h.handle(bob, knockWithInvite("k-bob", "hash-bob", invID, invSec)); err != nil {
		t.Fatalf("knock with invite: %v", err)
	}
	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "bob", Data: base64.StdEncoding.EncodeToString([]byte("welcome"))}); err != nil {
		t.Fatalf("welcome: %v", err)
	}
	h.mu.Lock()
	admitted := bob.admitted && h.rooms["room"].Waiting["bob"] == nil
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	h.mu.Unlock()
	if !admitted {
		t.Fatal("setup: bob was not admitted through the invite")
	}
	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("bob ready: %v", err)
	}
	if err := h.handle(bob, &Message{Type: TypeMediaJoin}); err != nil {
		t.Fatalf("bob media-join: %v", err)
	}
	if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 23, 24)}); err != nil {
		t.Fatalf("bob answer: %v", err)
	}
	if err := h.handle(bob, &Message{Type: TypeShareStart}); err != nil || bob.shareSlot != 0 {
		t.Fatalf("bob share-start: %v, slot %d", err, bob.shareSlot)
	}
	quiet(t, h)
	h.mu.Lock()
	drain(alice)
	drain(bob)
	h.mu.Unlock()

	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, All: true}); err != nil {
		t.Fatalf("revoke-all: %v", err)
	}
	quiet(t, h)
	h.mu.Lock()
	defer h.mu.Unlock()
	select {
	case <-bob.done:
		t.Fatal("revoke-all closed a guest admitted through the revoked invite")
	default:
	}
	if h.rooms["room"].Members["bob"] != bob || bob.shareSlot != 0 {
		t.Fatalf("after revoke-all: bob in room %v, share slot %d; want kept", h.rooms["room"].Members["bob"] == bob, bob.shareSlot)
	}
	msgs := messagesOf(t, alice)
	if got := shareStates(msgs); len(got) != 0 {
		t.Fatalf("share-state after revoke-all: %v", got)
	}
	if countType(msgs, TypeMemberLeft) != 0 {
		t.Fatal("member-left after revoke-all")
	}
}
