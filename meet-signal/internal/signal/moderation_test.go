package signal

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Slice 4 (AGENTS.md §3 E, §4): roles and host moderation. Each test asserts
// the consequence: who heard what, what Room holds, and which sockets ended.

func moderate(action, target string) *Message {
	return &Message{Type: TypeHostDirective, Directive: &Directive{Action: action, Target: target}}
}

func lockMsg(on bool) *Message {
	return &Message{Type: TypeHostDirective, Directive: &Directive{Action: actionLockRoom, Enabled: &on}}
}

func stopped(m *Member) bool {
	select {
	case <-m.done:
		return true
	default:
		return false
	}
}

// promote makes id a co-host and empties every queue.
func promote(t *testing.T, h *Hub, host *Member, id string, all ...*Member) {
	t.Helper()
	if err := h.handle(host, moderate(actionPromoteCohost, id)); err != nil {
		t.Fatalf("promote %s: %v", id, err)
	}
	for _, m := range all {
		drain(m)
	}
}

func TestOnlyTheHostPromotesAndDemotesCohosts(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	if err := h.handle(bob, moderate(actionPromoteCohost, "carol")); err == nil || codeOf(err) != "" {
		t.Fatalf("a guest's promote: err = %v (code %q), want an uncoded refusal", err, codeOf(err))
	}
	if err := h.handle(alice, moderate(actionPromoteCohost, "bob")); err != nil {
		t.Fatalf("host promote: %v", err)
	}
	if !room.Cohosts["bob"] || room.DirectiveSeq != 1 {
		t.Fatalf("Cohosts %v seq %d, want bob at seq 1", room.Cohosts, room.DirectiveSeq)
	}
	for _, m := range []*Member{alice, bob, carol} {
		got := directivesTo(m)
		if len(got) != 1 || got[0].From != "alice" || got[0].Directive.Action != actionPromoteCohost || got[0].Directive.Target != "bob" || got[0].Directive.Seq != 1 {
			t.Fatalf("%s got %+v, want one promote of bob from alice at seq 1", m.ID, got)
		}
	}
	for _, m := range []*Member{wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s outside the room heard %+v", m.ID, got)
		}
	}
	// A co-host may not promote, lock or end.
	for name, msg := range map[string]*Message{
		"promote": moderate(actionPromoteCohost, "carol"),
		"demote":  moderate(actionDemoteCohost, "bob"),
		"lock":    lockMsg(true),
		"end":     moderate(actionEndMeeting, ""),
	} {
		if err := h.handle(bob, msg); err == nil || codeOf(err) != "" {
			t.Fatalf("co-host %s: err = %v (code %q), want an uncoded refusal", name, err, codeOf(err))
		}
	}
	if room.Cohosts["carol"] || room.Locked || h.rooms["room"] == nil {
		t.Fatal("a co-host changed host-only state")
	}
	for _, target := range []string{"alice", "wendy", "mallory", "nobody", ""} {
		if err := h.handle(alice, moderate(actionPromoteCohost, target)); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("promote %q: err = %v, want %s", target, err, codeDirectiveTarget)
		}
	}
	if err := h.handle(alice, moderate(actionDemoteCohost, "bob")); err != nil {
		t.Fatalf("demote: %v", err)
	}
	if len(room.Cohosts) != 0 {
		t.Fatalf("Cohosts %v after demote", room.Cohosts)
	}
	if got := directivesTo(carol); len(got) != 1 || got[0].Directive.Action != actionDemoteCohost || got[0].Directive.Seq != 2 {
		t.Fatalf("carol got %+v, want one demote at seq 2", got)
	}
}

func TestACohostMutesAndRemovesGuestsButNeverTheHost(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	room := h.rooms["room"]
	for _, action := range []string{actionMuteParticipant, actionKickParticipant} {
		if err := h.handle(bob, moderate(action, "alice")); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("co-host %s of the host: err = %v, want %s", action, err, codeDirectiveTarget)
		}
		if err := h.handle(bob, moderate(action, "bob")); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("co-host %s of itself: err = %v, want %s", action, err, codeDirectiveTarget)
		}
		for _, target := range []string{"wendy", "mallory", "nobody"} {
			if err := h.handle(bob, moderate(action, target)); codeOf(err) != codeDirectiveTarget {
				t.Fatalf("%s of %s: err = %v, want %s", action, target, err, codeDirectiveTarget)
			}
		}
	}
	if room.Members["alice"] != alice || stopped(alice) || len(directivesTo(alice)) != 0 {
		t.Fatal("the host was muted or removed")
	}
	if err := h.handle(bob, moderate(actionMuteParticipant, "carol")); err != nil {
		t.Fatalf("co-host mute: %v", err)
	}
	got := directivesTo(carol)
	if len(got) != 1 || got[0].From != "bob" || got[0].Directive.Action != actionMuteParticipant || got[0].Directive.Target != "carol" {
		t.Fatalf("carol got %+v, want one mute from bob", got)
	}
	if n := len(directivesTo(alice)) + len(directivesTo(wendy)) + len(directivesTo(mallory)); n != 0 {
		t.Fatalf("a mute reached %d others", n)
	}
}

func TestAGuestCannotModerate(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	for _, action := range []string{actionMuteParticipant, actionMuteAll, actionKickParticipant} {
		// An admitted guest gets the survivable code: a demotion can cross its click.
		if err := h.handle(carol, moderate(action, "bob")); codeOf(err) != codeNotModerator {
			t.Fatalf("guest %s: err = %v (code %q), want %s", action, err, codeOf(err), codeNotModerator)
		}
		for _, outsider := range []*Member{wendy, mallory} {
			if err := h.handle(outsider, moderate(action, "bob")); err == nil || codeOf(err) != "" {
				t.Fatalf("%s %s: err = %v (code %q), want an uncoded refusal", outsider.ID, action, err, codeOf(err))
			}
		}
	}
	if stopped(bob) || h.rooms["room"].Members["bob"] != bob {
		t.Fatal("a guest removed bob")
	}
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s got %+v after refusals", m.ID, got)
		}
	}
}

func TestMuteAllSkipsTheHostAndTheSender(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	dave := readyMember(t, h, "dave")
	promote(t, h, alice, "bob", alice, bob, carol, dave, wendy, mallory)
	if err := h.handle(bob, moderate(actionMuteAll, "")); err != nil {
		t.Fatalf("mute all: %v", err)
	}
	for _, m := range []*Member{carol, dave} {
		got := directivesTo(m)
		if len(got) != 1 || got[0].From != "bob" || got[0].Directive.Action != actionMuteAll {
			t.Fatalf("%s got %+v, want one mute_all from bob", m.ID, got)
		}
	}
	for _, m := range []*Member{alice, bob, wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s got %+v, want nothing", m.ID, got)
		}
	}
}

func TestKickRemovesTheTargetAndFreesItsSeat(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	promote(t, h, alice, "carol", alice, bob, carol, wendy, mallory)
	if err := h.handle(alice, moderate(actionKickParticipant, "carol")); err != nil {
		t.Fatalf("kick: %v", err)
	}
	if !stopped(carol) || carol.closeReason != closeRemoved {
		t.Fatalf("carol stopped %v reason %q, want stopped with %q", stopped(carol), carol.closeReason, closeRemoved)
	}
	if room.Members["carol"] != nil || room.KeyPackages["carol"] != "" || slices.Contains(room.JoinOrder, "carol") || room.Cohosts["carol"] {
		t.Fatal("carol is still registered")
	}
	for _, m := range []*Member{alice, bob} {
		left := false
		for _, msg := range collectMsgs(m) {
			if msg.Type == TypeMemberLeft && msg.ClientID == "carol" {
				left = true
			}
		}
		if !left {
			t.Fatalf("%s heard no member-left for carol: the host could not commit the Remove", m.ID)
		}
	}
	h.unregister(carol) // the socket's own close later: a no-op
	if len(room.Members) != 4 {
		t.Fatalf("members = %d, want alice, bob, wendy and mallory", len(room.Members))
	}
	// The seat is free: a new member can be admitted.
	readyMember(t, h, "erin")
}

func TestALockedRoomRefusesNewKnocksAndUnlockReopensIt(t *testing.T) {
	h, alice, bob, carol, _, _ := directiveRoom(t)
	room := h.rooms["room"]
	if err := h.handle(alice, lockMsg(true)); err != nil {
		t.Fatalf("lock: %v", err)
	}
	for _, m := range []*Member{alice, bob, carol} {
		got := directivesTo(m)
		if len(got) != 1 || got[0].Directive.Action != actionLockRoom || got[0].Directive.Enabled == nil || !*got[0].Directive.Enabled {
			t.Fatalf("%s got %+v, want one lock_room on", m.ID, got)
		}
	}
	zed, refusal := h.register("room", "zed", "")
	if zed == nil {
		t.Fatalf("zed refused at the door: %q", refusal)
	}
	if err := h.handle(zed, knockMsg("kz", "hashz")); err != nil {
		t.Fatalf("knock: %v", err)
	}
	msgs := collectMsgs(zed)
	last := msgs[len(msgs)-1]
	if last.Type != TypeOutcome || last.Outcome.Decision != DecisionLocked || !stopped(zed) {
		t.Fatalf("zed got %+v stopped %v, want a locked outcome and a close", msgs, stopped(zed))
	}
	if room.Waiting["zed"] != nil {
		t.Fatal("a knock on a locked room was queued")
	}
	for _, msg := range collectMsgs(alice) {
		if msg.Type == TypeKnock {
			t.Fatal("the host was shown a knock on a locked room")
		}
	}
	if room.Waiting["wendy"] == nil {
		t.Fatal("locking dropped a knock already waiting")
	}
	h.unregister(zed)
	if err := h.handle(alice, lockMsg(false)); err != nil {
		t.Fatalf("unlock: %v", err)
	}
	yan, _ := h.register("room", "yan", "")
	if err := h.handle(yan, knockMsg("ky", "hashy")); err != nil || room.Waiting["yan"] == nil {
		t.Fatalf("knock after unlock: err %v, waiting %v", err, room.Waiting["yan"])
	}
}

func TestALockedRoomRefusesADirectJoinButNotTheHost(t *testing.T) {
	h := testHub()
	alice := readyMember(t, h, "alice") // the fallback host while the token is off
	if h.rooms["room"].Host != "alice" {
		t.Fatal("setup: alice is not host")
	}
	if err := h.handle(alice, lockMsg(true)); err != nil {
		t.Fatalf("lock: %v", err)
	}
	bob, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	if err := h.handle(bob, &Message{Type: TypeReady}); err == nil || !stopped(bob) || bob.ready {
		t.Fatalf("ready on a locked room: err %v stopped %v", err, stopped(bob))
	}
}

func TestEndMeetingClosesEveryoneAndTearsDownTheRoom(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	room := h.rooms["room"]
	if err := h.handle(bob, moderate(actionEndMeeting, "")); err == nil || h.rooms["room"] == nil {
		t.Fatalf("a co-host ended the meeting: err %v", err)
	}
	if err := h.handle(alice, moderate(actionEndMeeting, "")); err != nil {
		t.Fatalf("end: %v", err)
	}
	for _, m := range []*Member{alice, bob, carol} {
		msgs := collectMsgs(m)
		if len(msgs) != 1 || msgs[0].Type != TypeMeetingEnded {
			t.Fatalf("%s got %+v, want meeting_ended", m.ID, msgs)
		}
	}
	if msgs := collectMsgs(wendy); len(msgs) != 1 || msgs[0].Type != TypeOutcome || msgs[0].Outcome.Decision != DecisionNoHost {
		t.Fatalf("wendy got %+v, want a no-host outcome", msgs)
	}
	if msgs := collectMsgs(mallory); len(msgs) != 0 {
		t.Fatalf("knockless mallory heard room traffic: %+v", msgs)
	}
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		if !stopped(m) || m.closeReason != closeMeetingEnded {
			t.Fatalf("%s stopped %v reason %q", m.ID, stopped(m), m.closeReason)
		}
	}
	if h.rooms["room"] != nil {
		t.Fatal("the room is still in the hub")
	}
	if len(room.Members)+len(room.Waiting)+len(room.KeyPackages)+len(room.invites)+len(room.Cohosts) != 0 || room.Host != "" {
		t.Fatal("room state survived the end")
	}
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		h.unregister(m) // each socket's own close: nothing left to do
	}
}

func TestJoinStateCarriesCohostsAndTheLock(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	promote(t, h, alice, "carol", alice, bob, carol, wendy, mallory)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	if err := h.handle(alice, lockMsg(true)); err != nil {
		t.Fatal(err)
	}
	s := directiveStateLocked(h.rooms["room"], "dave")
	if !slices.Equal(s.Cohosts, []string{"bob", "carol"}) || !s.Locked || s.Seq != 3 {
		t.Fatalf("state %+v, want cohosts [bob carol], locked, seq 3", s)
	}
}

func TestCohostRoleEndsWithItsSeatAndWithTheHosts(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	h.unregister(bob)
	if room.Cohosts["bob"] {
		t.Fatal("bob's role outlived his seat")
	}
	promote(t, h, alice, "carol", alice, carol, wendy, mallory)
	if err := h.handle(alice, lockMsg(true)); err != nil {
		t.Fatal(err)
	}
	drain(carol)
	alice.leaving = true
	h.unregister(alice) // a deliberate leave ends the seat at once (ruling k)
	var order []string
	for _, msg := range collectMsgs(carol) {
		switch {
		case msg.Type == TypeHostDirective:
			order = append(order, msg.Directive.Action)
		case msg.Type == TypeHostDeparted:
			order = append(order, msg.Type)
		}
	}
	if want := []string{actionDemoteCohost, actionLockRoom, TypeHostDeparted}; !slices.Equal(order, want) {
		t.Fatalf("carol heard %v, want %v", order, want)
	}
	if len(room.Cohosts) != 0 || room.Locked {
		t.Fatalf("cohosts %v locked %v after the host's seat ended", room.Cohosts, room.Locked)
	}
}

// End to end over real sockets: the removed member reads what was queued, then
// a close whose text says why, and the host hears member-left.
func TestRemovedSocketClosesWithTheReason(t *testing.T) {
	h := testHub()
	srv := httptest.NewServer(http.HandlerFunc(h.ServeWS))
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?room=room&clientId="
	dial := func(id string) *websocket.Conn {
		c, _ := dialWS(t, base+id, nil)
		var joined Message
		if err := c.ReadJSON(&joined); err != nil || joined.Type != TypeJoined {
			t.Fatalf("%s joined: %+v %v", id, joined, err)
		}
		return c
	}
	alice := dial("alice")
	defer alice.Close()
	bob := dial("bob")
	defer bob.Close()
	h.mu.Lock()
	for _, m := range h.rooms["room"].Members {
		m.ready, m.admitted = true, true
	}
	h.mu.Unlock()
	if err := alice.WriteJSON(moderate(actionKickParticipant, "bob")); err != nil {
		t.Fatal(err)
	}
	bob.SetReadDeadline(time.Now().Add(5 * time.Second))
	var closeErr *websocket.CloseError
	for {
		var msg Message
		err := bob.ReadJSON(&msg)
		if err == nil {
			continue
		}
		if !errors.As(err, &closeErr) || closeErr.Text != closeRemoved {
			t.Fatalf("bob's read ended with %v, want a close with %q", err, closeRemoved)
		}
		break
	}
	alice.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		var msg Message
		if err := alice.ReadJSON(&msg); err != nil {
			t.Fatalf("alice: %v before member-left", err)
		}
		if msg.Type == TypeMemberLeft && msg.ClientID == "bob" {
			break
		}
	}
}
