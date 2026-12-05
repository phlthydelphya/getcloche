package signal

import (
	"reflect"
	"testing"
)

func TestReclaimJoinedSignalsOnlyAdmittedUnreadyMembers(t *testing.T) {
	h := hostHub(t)
	h.RequireHostToken = true
	alice, refusal := h.register("room", "alice", "tok")
	if alice == nil {
		t.Fatalf("host refused: %q", refusal)
	}
	alice.admitted = true
	alice.ready = true

	bob, _ := h.register("room", "bob", "")
	bob.admitted = true
	bob.ready = true
	carol, _ := h.register("room", "carol", "")
	carol.admitted = true
	mallory, _ := h.register("room", "mallory", "")
	dave, _ := h.register("room", "dave", "")
	dave.admitted = true

	token := h.rooms["room"].HostSession
	for _, member := range []*Member{alice, bob, carol, mallory, dave} {
		drain(member)
	}
	h.unregister(alice)
	h.unregister(dave)

	reclaimed, refusal := h.registerWithSession("room", "alice", "", token)
	if reclaimed == nil {
		t.Fatalf("host reclaim refused: %q", refusal)
	}
	messages := collectMsgs(reclaimed)
	if len(messages) == 0 || messages[0].Type != TypeJoined {
		t.Fatalf("reclaim messages = %+v, want joined first", messages)
	}
	joined := messages[0]
	if want := []string{"alice", "bob"}; !reflect.DeepEqual(joined.Members, want) {
		t.Fatalf("joined members = %v, want %v", joined.Members, want)
	}
	if want := []string{"carol"}; !reflect.DeepEqual(joined.Admitting, want) {
		t.Fatalf("joined admitting = %v, want %v", joined.Admitting, want)
	}
}
