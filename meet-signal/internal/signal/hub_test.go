package signal

import (
	"encoding/json"
	"io"
	"log"
	"testing"

	"latch.local/meet-signal/internal/focus"
)

func testHub() *Hub {
	h := NewHub(focus.NewClient("http://127.0.0.1:1"), log.New(io.Discard, "", 0))
	h.onRoomCreated = func(r *Room) {
		initTestInvite(r)
	}
	return h
}
func drain(m *Member) {
	for len(m.send) > 0 {
		<-m.send
	}
}

func TestDuplicateClientCannotReplaceExistingMember(t *testing.T) {
	h := testHub()
	first, _ := h.register("room", "alice", "")
	second, _ := h.register("room", "alice", "")
	if second != nil {
		t.Fatal("duplicate identity accepted")
	}
	if h.rooms["room"].Members["alice"] != first {
		t.Fatal("existing member replaced")
	}
}
func TestRepeatedReadyIsIdempotent(t *testing.T) {
	h := testHub()
	a, _ := h.register("room", "alice", "")
	b, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages[b.ID] = "a2V5"
	drain(a)
	drain(b)
	for i := 0; i < 2; i++ {
		if err := h.handle(b, &Message{Type: TypeReady}); err != nil {
			t.Fatal(err)
		}
	}
	if len(a.send) != 1 {
		t.Fatalf("got %d join announcements", len(a.send))
	}
}
func TestQueueOverflowAndRepeatedBroadcastDoNotPanic(t *testing.T) {
	h := testHub()
	a, _ := h.register("room", "alice", "")
	drain(a)
	for i := 0; i < cap(a.send)+3; i++ {
		h.broadcastLocked(h.rooms["room"], &Message{Type: TypeMLSCommit})
	}
	select {
	case <-a.done:
	default:
		t.Fatal("slow member not disconnected")
	}
}
func TestWelcomeCarriesCommitSequence(t *testing.T) {
	h := testHub()
	a, _ := h.register("room", "alice", "")
	b, _ := h.register("room", "bob", "")
	drain(a)
	drain(b)
	a.ready = true
	b.ready = true
	if err := h.handle(a, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(a, &Message{Type: TypeMLSWelcome, To: b.ID, Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatal(err)
	}
	var commit, welcome Message
	json.Unmarshal(<-b.send, &commit)
	json.Unmarshal(<-b.send, &welcome)
	if commit.Seq != 1 || welcome.Seq != commit.Seq {
		t.Fatalf("commit=%d welcome=%d", commit.Seq, welcome.Seq)
	}
}
func TestOnlyAdminMayCommit(t *testing.T) {
	h := testHub()
	h.register("room", "alice", "")
	b, _ := h.register("room", "bob", "")
	b.ready = true
	if h.handle(b, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}) == nil {
		t.Fatal("non-admin commit accepted")
	}
	if h.rooms["room"].MLSSeq != 0 {
		t.Fatal("rejected commit advanced sequence")
	}
}

// panicDeleteRegistry fails its Delete: the fault-injection seam for the
// unregister hardening (P-S D1 item 11).
type panicDeleteRegistry struct{}

func (panicDeleteRegistry) Exists(string) bool            { return true }
func (panicDeleteRegistry) Joined(string)                 {}
func (panicDeleteRegistry) Delete(string)                 { panic("registry delete failed") }
func (panicDeleteRegistry) ClaimHost(string, string) bool { return false }

// A panic under h.mu in unregister must not keep the hub lock: with the lock
// held, signaling stops for every room on the process (P-S D1 item 11).
func TestUnregisterPanicReleasesTheHubLock(t *testing.T) {
	h := testHub()
	h.SetRegistry(panicDeleteRegistry{})
	m, refusal := h.register("room", "alice", "")
	if m == nil {
		t.Fatalf("register refused: %q", refusal)
	}
	func() {
		defer func() { _ = recover() }()
		h.unregister(m) // the last member: the room closes and Delete panics
	}()
	if !h.mu.TryLock() {
		t.Fatal("the hub lock is still held after a panic in unregister")
	}
	h.mu.Unlock()
}

// CapAdmit only ever lowers the admission cap, and leaves media and share
// slots alone, so LATCH_ROOM_CAP cannot change the offer shape.
func TestCapAdmitOnlyLowers(t *testing.T) {
	h := testHub()
	before := h.limits
	h.CapAdmit(0)
	h.CapAdmit(-1)
	h.CapAdmit(before.Admit + 20)
	if h.limits != before {
		t.Fatalf("limits changed by a cap that does not lower: %+v, want %+v", h.limits, before)
	}
	h.CapAdmit(12)
	want := before
	want.Admit = 12
	if h.limits != want {
		t.Fatalf("limits after CapAdmit(12) = %+v, want %+v", h.limits, want)
	}
	h.CapAdmit(30)
	if h.limits.Admit != 12 {
		t.Fatalf("CapAdmit(30) raised the cap to %d", h.limits.Admit)
	}
}
