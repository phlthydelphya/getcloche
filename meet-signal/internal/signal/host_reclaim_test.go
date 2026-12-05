package signal

import (
	"testing"
	"time"
)

// Host reclaim: the creator token is the host pass in the host link's
// #fragment. It is never spent, so the creator may present it again while the
// room lives. It never displaces a connected host. With the host gone and
// nobody in the group, a new tab takes the seat; with people in the group, a
// new tab holds the pass outside the group and may only end the meeting.

// reclaimRegistry checks the pass "tok" and forgets the room once the hub
// deletes it, as site.Rooms does.
type reclaimRegistry struct{ deleted bool }

func (r *reclaimRegistry) Exists(string) bool { return !r.deleted }
func (r *reclaimRegistry) Joined(string)      {}
func (r *reclaimRegistry) Delete(string)      { r.deleted = true }
func (r *reclaimRegistry) ClaimHost(_, token string) bool {
	return !r.deleted && token == "tok"
}

// reclaimRoom seats the host "host" with the pass "tok" and, when withGuest,
// admits "g1" into the group by the host's Welcome.
func reclaimRoom(t *testing.T, withGuest bool) (*Hub, *Member, *Member, *time.Time) {
	t.Helper()
	h := testHub()
	h.SetRegistry(&reclaimRegistry{})
	h.RequireHostToken = true
	now := time.Date(2026, 11, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	host, refusal := h.registerWithSession("room", "host", "tok", "")
	if host == nil {
		t.Fatalf("the host was refused at the door: %q", refusal)
	}
	h.rooms["room"].KeyPackages["host"] = "a2V5"
	if err := h.handle(host, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("host ready refused: %v", err)
	}
	drain(host)
	if !withGuest {
		return h, host, nil, &now
	}
	g1, refusal := h.registerWithSession("room", "g1", "", "")
	if g1 == nil {
		t.Fatalf("the guest was refused at the door: %q", refusal)
	}
	drain(g1)
	if err := h.handle(g1, knockMsg("k-g1", "hash-g1")); err != nil {
		t.Fatalf("knock refused: %v", err)
	}
	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatalf("welcome refused: %v", err)
	}
	h.rooms["room"].KeyPackages["g1"] = "a2V5"
	if err := h.handle(g1, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("guest ready refused: %v", err)
	}
	drain(host)
	drain(g1)
	return h, host, g1, &now
}

func TestHostPassIsRefusedWhileTheHostIsConnected(t *testing.T) {
	h, _, _, _ := reclaimRoom(t, false)
	m, refusal := h.registerWithSession("room", "host-2", "tok", "")
	if m != nil || refusal != refuseHostHere {
		t.Fatalf("second tab = %v %q, want refused %q", m, refusal, refuseHostHere)
	}
	if got := h.rooms["room"].Host; got != "host" {
		t.Fatalf("Host = %q, want the connected host kept", got)
	}
}

func TestHostPassInANewTabTakesTheSeatOfALoneDroppedHost(t *testing.T) {
	h, host, _, _ := reclaimRoom(t, false)
	h.unregister(host) // a drop: the grace starts and the empty room stays
	if h.rooms["room"] == nil {
		t.Fatal("a dropped host's room must wait out the grace")
	}
	fresh, refusal := h.registerWithSession("room", "host-2", "tok", "")
	if fresh == nil {
		t.Fatalf("the host pass was refused in a new tab: %q", refusal)
	}
	room := h.rooms["room"]
	if room.Host != "host-2" || !room.HostGoneAt.IsZero() || room.HostSession != fresh.token {
		t.Fatalf("seat = %q gone=%v, want host-2 seated with its own session", room.Host, room.HostGoneAt)
	}
	if _, ok := room.KeyPackages["host"]; ok {
		t.Fatal("the dropped tab's key package must go with its seat")
	}
	if fresh.hostPass {
		t.Fatal("a seated host is not a pass holder")
	}
	joined := readMsg(t, fresh)
	if joined.Type != TypeJoined || joined.HostPass {
		t.Fatalf("joined = %+v, want a plain joined for the seated host", joined)
	}
}

func TestHostPassWithPeopleInTheGroupMayOnlyEndTheMeeting(t *testing.T) {
	h, host, g1, _ := reclaimRoom(t, true)
	h.unregister(host) // the drop
	drain(g1)

	pass, refusal := h.registerWithSession("room", "host-2", "tok", "")
	if pass == nil {
		t.Fatalf("the host pass was refused with people in the room: %q", refusal)
	}
	room := h.rooms["room"]
	if !pass.hostPass || room.Host != "host" {
		t.Fatalf("pass=%v Host=%q: the group's host seat must stay with the old tab", pass.hostPass, room.Host)
	}
	joined := readMsg(t, pass)
	if joined.Type != TypeJoined || !joined.HostPass || len(joined.Members) != 0 {
		t.Fatalf("joined = %+v, want hostPass and no roster", joined)
	}
	for _, id := range room.JoinOrder {
		if id == "host-2" {
			t.Fatal("a pass holder is outside the group and has no join order")
		}
	}
	if msgs := collectMsgs(g1); len(msgs) != 0 {
		t.Fatalf("the guest heard about the pass holder: %+v", msgs)
	}
	on := true
	room.KeyPackages["host-2"] = "a2V5"
	if err := h.handle(pass, &Message{Type: TypeReady}); err == nil {
		t.Fatal("a pass holder announced ready into the group")
	}
	if err := h.handle(pass, &Message{Type: TypeHostDirective, Directive: &Directive{Action: actionLockRoom, Enabled: &on}}); err == nil {
		t.Fatal("a pass holder locked the room")
	}
	if err := h.handle(pass, &Message{Type: TypeHostDirective, Directive: &Directive{Action: actionEndMeeting}}); err != nil {
		t.Fatalf("a pass holder could not end the meeting: %v", err)
	}
	if h.rooms["room"] != nil {
		t.Fatal("End meeting by the pass left the room in the hub")
	}
	if got := readMsg(t, g1); got.Type != TypeMeetingEnded {
		t.Fatalf("the guest got %+v, want meeting_ended", got)
	}
}

func TestAPassHolderLeftAloneEndsTheRoom(t *testing.T) {
	h, host, g1, now := reclaimRoom(t, true)
	h.unregister(host)
	pass, _ := h.registerWithSession("room", "host-2", "tok", "")
	if pass == nil {
		t.Fatal("the host pass was refused")
	}
	*now = now.Add(hostGrace)
	h.mu.Lock()
	h.sweepRoomLocked(h.rooms["room"]) // the grace lapses: the room freezes, the guest stays
	h.mu.Unlock()
	if h.rooms["room"] == nil {
		t.Fatal("the frozen room ended while a guest was still in it")
	}
	g1.leaving = true
	h.unregister(g1)
	if h.rooms["room"] != nil {
		t.Fatal("a room holding only a pass holder must end")
	}
	select {
	case <-pass.done:
	default:
		t.Fatal("the pass holder's connection stayed open in an ended room")
	}
	if pass.closeReason != closeMeetingEnded {
		t.Fatalf("close = %q, want %q", pass.closeReason, closeMeetingEnded)
	}
}

func TestADeliberateLoneHostLeaveEndsTheRoomAndThePass(t *testing.T) {
	h, host, _, _ := reclaimRoom(t, false)
	host.leaving = true
	h.unregister(host)
	if h.rooms["room"] != nil {
		t.Fatal("a lone host's Step out must delete the room at once")
	}
	if m, refusal := h.registerWithSession("room", "host-2", "tok", ""); m != nil || refusal != refuseNoHost {
		t.Fatalf("the pass after the room ended = %v %q, want no-host", m, refusal)
	}
}
