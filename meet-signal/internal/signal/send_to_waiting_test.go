package signal

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// Send to waiting room (docs/superpowers/plans/2026-11-25-send-to-waiting-room.md).
// A moderator ends an admitted guest's visit the way Remove does, after
// handing them a one-use return pass. The guest's next knock spends the pass
// and goes back to the waiting room past a lock and a revoked invite.

// admitFromWaiting lets g in from the waiting room the way the host's client
// does: a Welcome naming g's knock, then g readies with a fresh key package.
func admitFromWaiting(t *testing.T, h *Hub, host, g *Member, knock string) {
	t.Helper()
	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: g.ID, Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid(knock), AdmitAuth: "YXV0aA=="}}); err != nil {
		t.Fatalf("Welcome %s: %v", g.ID, err)
	}
	h.rooms["room"].KeyPackages[g.ID] = "a2V5"
	if err := h.handle(g, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("%s ready: %v", g.ID, err)
	}
	if !g.knocked || !g.admitted || g.slot < 0 {
		t.Fatalf("%s after admission: knocked %v admitted %v slot %d", g.ID, g.knocked, g.admitted, g.slot)
	}
}

// returnKnock is a knock that carries a return pass.
func returnKnock(id, kpHash, pass string) *Message {
	msg := knockMsg(id, kpHash)
	msg.Knock.ReturnPass = pass
	return msg
}

// sendWendyOut admits wendy from directiveRoom's waiting room, sends her back
// there as alice, and returns the pass she was handed.
func sendWendyOut(t *testing.T, h *Hub, alice, wendy *Member, all ...*Member) string {
	t.Helper()
	admitFromWaiting(t, h, alice, wendy, "kw")
	for _, m := range all {
		drain(m)
	}
	if err := h.handle(alice, moderate(actionSendToWaiting, "wendy")); err != nil {
		t.Fatalf("send to waiting: %v", err)
	}
	var pass string
	for _, msg := range collectMsgs(wendy) {
		if msg.Type == TypeReturned {
			pass = msg.ReturnPass
		}
	}
	if b, err := base64.StdEncoding.Strict().DecodeString(pass); err != nil || len(b) != returnPassBytes {
		t.Fatalf("wendy's pass %q is not %d base64 bytes", pass, returnPassBytes)
	}
	return pass
}

func TestSendToWaitingHandsAPassThenEndsTheVisitLikeARemoval(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	sendWendyOut(t, h, alice, wendy, alice, bob, carol, wendy, mallory)
	if !stopped(wendy) || wendy.closeReason != closeReturned {
		t.Fatalf("wendy stopped %v reason %q, want stopped with %q", stopped(wendy), wendy.closeReason, closeReturned)
	}
	if room.Members["wendy"] != nil || room.Waiting["wendy"] != nil {
		t.Fatal("wendy's old connection is still registered")
	}
	if len(room.returnPasses) != 1 {
		t.Fatalf("%d return passes held, want 1", len(room.returnPasses))
	}
	for _, m := range []*Member{alice, bob, carol} {
		left := false
		for _, msg := range collectMsgs(m) {
			if msg.Type == TypeMemberLeft && msg.ClientID == "wendy" {
				left = true
			}
			if msg.Type == TypeReturned {
				t.Fatalf("%s was handed wendy's pass", m.ID)
			}
		}
		if !left {
			t.Fatalf("%s heard no member-left for wendy: the host could not commit the Remove", m.ID)
		}
	}
	// Her media seat is free: a new member can take it.
	readyMember(t, h, "erin")
}

func TestAReturnPassKnocksPastALockAndARevokedInviteOnce(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	pass := sendWendyOut(t, h, alice, wendy, alice, bob, carol, mallory)
	if err := h.handle(alice, lockMsg(true)); err != nil {
		t.Fatalf("lock: %v", err)
	}
	room.invites[testFixtureInviteID].Revoked = true
	drain(alice)
	drain(bob)

	back, refusal := h.register("room", "wendy2", "")
	if back == nil {
		t.Fatalf("wendy2 refused at the door: %q", refusal)
	}
	if err := h.handle(back, returnKnock("kw2", "hashw2", pass)); err != nil {
		t.Fatalf("return knock: %v", err)
	}
	entry := room.Waiting["wendy2"]
	if entry == nil || !entry.Returning || stopped(back) {
		t.Fatalf("return knock: entry %+v stopped %v, want a returning entry", entry, stopped(back))
	}
	if len(room.returnPasses) != 0 {
		t.Fatal("the pass was not spent")
	}
	for _, m := range []*Member{alice, bob} {
		shown := false
		for _, msg := range collectMsgs(m) {
			if msg.Type == TypeKnock && msg.ClientID == "wendy2" {
				shown = msg.Knock.Returning && msg.Knock.ReturnPass == ""
			}
		}
		if !shown {
			t.Fatalf("%s was not shown wendy2's knock as returning (or saw the pass)", m.ID)
		}
	}

	// The pass is spent: a second knock with it is an ordinary knock, and the
	// room is locked.
	again, _ := h.register("room", "wendy3", "")
	if err := h.handle(again, returnKnock("kw3", "hashw3", pass)); err != nil {
		t.Fatalf("second knock: %v", err)
	}
	msgs := collectMsgs(again)
	if last := msgs[len(msgs)-1]; last.Type != TypeOutcome || last.Outcome.Decision != DecisionLocked || room.Waiting["wendy3"] != nil {
		t.Fatalf("second knock got %+v, want a locked outcome", msgs)
	}
}

func TestAnExpiredReturnPassIsAnOrdinaryKnock(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	pass := sendWendyOut(t, h, alice, wendy, alice, bob, carol, mallory)
	room.invites[testFixtureInviteID].Revoked = true
	start := time.Now()
	h.now = func() time.Time { return start.Add(waitingExpiry) }

	back, _ := h.register("room", "wendy2", "")
	if err := h.handle(back, returnKnock("kw2", "hashw2", pass)); err != nil {
		t.Fatalf("knock: %v", err)
	}
	msgs := collectMsgs(back)
	if last := msgs[len(msgs)-1]; last.Type != TypeOutcome || last.Outcome.Decision != DecisionInviteInvalid || room.Waiting["wendy2"] != nil {
		t.Fatalf("knock with an expired pass got %+v, want invite-invalid", msgs)
	}
	if len(room.returnPasses) != 0 {
		t.Fatal("the expired pass is still held")
	}
}

func TestOnlyAModeratorSendsAKnockedGuestToWaiting(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	admitFromWaiting(t, h, alice, wendy, "kw")
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		drain(m)
	}
	if err := h.handle(carol, moderate(actionSendToWaiting, "wendy")); codeOf(err) != codeNotModerator {
		t.Fatalf("a guest sent wendy out: err = %v", err)
	}
	if stopped(wendy) {
		t.Fatal("a guest's send reached wendy")
	}
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	cases := []struct {
		actor       *Member
		target, why string
	}{
		{bob, "alice", "the host"},
		{bob, "bob", "itself"},
		{bob, "carol", "a member who never knocked"},
		{bob, "mallory", "a knockless connection"},
		{bob, "nobody", "nobody"},
		{alice, "alice", "the host itself"},
	}
	for _, c := range cases {
		if err := h.handle(c.actor, moderate(actionSendToWaiting, c.target)); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("%s sending %s: err = %v, want %s", c.actor.ID, c.why, err, codeDirectiveTarget)
		}
	}
	for _, m := range []*Member{alice, bob, carol} {
		if stopped(m) {
			t.Fatalf("%s was stopped by a refused send", m.ID)
		}
	}
	// A co-host may send a knocked guest out.
	if err := h.handle(bob, moderate(actionSendToWaiting, "wendy")); err != nil {
		t.Fatalf("co-host send: %v", err)
	}
	if !stopped(wendy) || wendy.closeReason != closeReturned {
		t.Fatalf("wendy stopped %v reason %q after the co-host's send", stopped(wendy), wendy.closeReason)
	}
}

func TestAPassHoldsAWaitingSeatAndAFullWaitingRoomRefusesTheSend(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	admitFromWaiting(t, h, alice, wendy, "kw")
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		drain(m)
	}
	for i := 0; len(room.Waiting) < maxWaitingPerRoom; i++ {
		id := fmt.Sprintf("held%d", i)
		room.Waiting[id] = &WaitingEntry{ClientID: id, KnockID: kid("k" + id), CreatedAt: h.now()}
	}
	if err := h.handle(alice, moderate(actionSendToWaiting, "wendy")); codeOf(err) != codeWaitingFull {
		t.Fatalf("send into a full waiting room: err = %v, want %s", err, codeWaitingFull)
	}
	if stopped(wendy) || room.Members["wendy"] != wendy || len(room.returnPasses) != 0 {
		t.Fatal("a refused send touched wendy or minted a pass")
	}
	delete(room.Waiting, "held0")
	if err := h.handle(alice, moderate(actionSendToWaiting, "wendy")); err != nil {
		t.Fatalf("send with one seat free: %v", err)
	}
	// Wendy's pass holds the free seat: an ordinary knock finds the room full.
	zed, _ := h.register("room", "zed", "")
	if err := h.handle(zed, knockMsg("kz", "hashz")); err != nil {
		t.Fatalf("zed's knock: %v", err)
	}
	msgs := collectMsgs(zed)
	if last := msgs[len(msgs)-1]; last.Type != TypeOutcome || last.Outcome.Decision != DecisionFull || room.Waiting["zed"] != nil {
		t.Fatalf("zed got %+v, want full: wendy's seat is held", msgs)
	}
}

func TestEndMeetingDropsEveryReturnPass(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	sendWendyOut(t, h, alice, wendy, alice, bob, carol, mallory)
	if err := h.handle(alice, moderate(actionEndMeeting, "")); err != nil {
		t.Fatalf("end meeting: %v", err)
	}
	if len(room.returnPasses) != 0 || h.rooms["room"] != nil {
		t.Fatalf("after end meeting: %d passes held, room present %v", len(room.returnPasses), h.rooms["room"] != nil)
	}
}

func TestReturnedSocketGetsThePassThenClosesWithTheReason(t *testing.T) {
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
	h.rooms["room"].Members["bob"].knocked = true
	h.mu.Unlock()
	if err := alice.WriteJSON(moderate(actionSendToWaiting, "bob")); err != nil {
		t.Fatal(err)
	}
	bob.SetReadDeadline(time.Now().Add(5 * time.Second))
	var pass string
	var closeErr *websocket.CloseError
	for {
		var msg Message
		err := bob.ReadJSON(&msg)
		if err == nil {
			if msg.Type == TypeReturned {
				pass = msg.ReturnPass
			}
			continue
		}
		if !errors.As(err, &closeErr) || closeErr.Text != closeReturned {
			t.Fatalf("bob's read ended with %v, want a close with %q", err, closeReturned)
		}
		break
	}
	if pass == "" {
		t.Fatal("bob's socket closed before the pass arrived")
	}
}
