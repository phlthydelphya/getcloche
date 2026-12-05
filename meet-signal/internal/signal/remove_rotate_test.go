package signal

import (
	"encoding/json"
	"fmt"
	"testing"
)

// A removed guest still holds the room's invite link. Each removal rotates
// the invite under the hub lock (rotateKeepWaitingLocked): the old link is
// refused for new knocks, the people already waiting keep their place, and
// the host and the co-hosts hear the fresh invite.

// rotatedTo returns the invite-rotated payloads in m's queue and empties it.
func rotatedTo(m *Member) []*InvitePayload {
	var out []*InvitePayload
	for _, msg := range collectMsgs(m) {
		if msg.Type == TypeInviteRotated {
			out = append(out, msg.Invite)
		}
	}
	return out
}

// inviteRaw is the invite part of a knock carrying id and secret.
func inviteRaw(id, secret string) *json.RawMessage {
	raw := json.RawMessage(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, id, secret))
	return &raw
}

// lastOutcome returns the decision of the last outcome in m's queue, or "".
func lastOutcome(m *Member) string {
	decision := ""
	for _, msg := range collectMsgs(m) {
		if msg.Type == TypeOutcome && msg.Outcome != nil {
			decision = msg.Outcome.Decision
		}
	}
	return decision
}

func TestAHostRemovalRetiresTheOldLinkAndKeepsTheWaitingRoom(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	// A guest sent back to the waiting room knocks again with her pass.
	pass := sendWendyOut(t, h, alice, wendy, alice, bob, carol, mallory)
	wendy2, _ := h.register("room", "wendy2", "")
	room.KeyPackages["wendy2"] = "a2V5"
	if err := h.handle(wendy2, returnKnock("kw2", "hashw2", pass)); err != nil {
		t.Fatalf("return knock: %v", err)
	}
	// An innocent guest knocks with the link everyone was given.
	ivy, _ := h.register("room", "ivy", "")
	room.KeyPackages["ivy"] = "a2V5"
	if err := h.handle(ivy, knockMsg("ki", "hashi")); err != nil {
		t.Fatalf("ivy's knock: %v", err)
	}
	if room.Waiting["wendy2"] == nil || room.Waiting["ivy"] == nil {
		t.Fatal("wendy2 and ivy are not both waiting")
	}
	for _, m := range []*Member{alice, bob, carol, wendy2, ivy, mallory} {
		drain(m)
	}

	if err := h.handle(alice, moderate(actionKickParticipant, "carol")); err != nil {
		t.Fatalf("kick: %v", err)
	}
	if inv := room.invites[testFixtureInviteID]; inv == nil || !inv.Revoked {
		t.Fatalf("the old invite is %+v, want revoked", inv)
	}
	fresh := rotatedTo(alice)
	if len(fresh) != 1 || fresh[0].InviteID == "" || fresh[0].InviteID == testFixtureInviteID || fresh[0].InviteSecret == "" {
		t.Fatalf("the host heard %+v, want one fresh invite", fresh)
	}
	if got := rotatedTo(carol); len(got) != 0 {
		t.Fatalf("the removed guest heard the fresh invite: %+v", got)
	}
	for _, m := range []*Member{bob, wendy2, ivy, mallory} {
		if got := rotatedTo(m); len(got) != 0 {
			t.Fatalf("%s heard the fresh invite, but is no moderator", m.ID)
		}
	}

	// The removed guest's saved link no longer opens the door.
	back, _ := h.register("room", "carol2", "")
	room.KeyPackages["carol2"] = "a2V5"
	if err := h.handle(back, knockMsg("kc2", "hashc2")); err != nil {
		t.Fatalf("carol2's knock: %v", err)
	}
	if d := lastOutcome(back); d != DecisionInviteInvalid || room.Waiting["carol2"] != nil {
		t.Fatalf("the old link got %q, want %q and no waiting entry", d, DecisionInviteInvalid)
	}

	// The people already at the door are still there, and can be let in.
	for _, g := range []*Member{wendy2, ivy} {
		if room.Waiting[g.ID] == nil || stopped(g) {
			t.Fatalf("%s lost its place in the waiting room", g.ID)
		}
	}
	admitFromWaiting(t, h, alice, ivy, "ki")
	admitFromWaiting(t, h, alice, wendy2, "kw2")

	// The fresh link opens the door.
	erin, _ := h.register("room", "erin", "")
	room.KeyPackages["erin"] = "a2V5"
	knock := knockMsg("ke", "hashe")
	knock.Knock.Invite = inviteRaw(fresh[0].InviteID, fresh[0].InviteSecret)
	if err := h.handle(erin, knock); err != nil {
		t.Fatalf("erin's knock: %v", err)
	}
	if room.Waiting["erin"] == nil {
		t.Fatal("a knock with the fresh link is not waiting")
	}
}

func TestACohostRemovalRotatesTheInviteForEveryModerator(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	room := h.rooms["room"]
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	if err := h.handle(bob, moderate(actionKickParticipant, "carol")); err != nil {
		t.Fatalf("co-host kick: %v", err)
	}
	if inv := room.invites[testFixtureInviteID]; inv == nil || !inv.Revoked {
		t.Fatalf("the old invite is %+v, want revoked", inv)
	}
	toHost, toCohost := rotatedTo(alice), rotatedTo(bob)
	if len(toHost) != 1 || len(toCohost) != 1 || *toHost[0] != *toCohost[0] {
		t.Fatalf("host heard %+v, co-host heard %+v, want the same one fresh invite", toHost, toCohost)
	}
	h.mu.Lock()
	ok, id := h.checkInviteLocked(room, inviteRaw(toHost[0].InviteID, toHost[0].InviteSecret))
	h.mu.Unlock()
	if !ok || id != toHost[0].InviteID {
		t.Fatal("the fresh invite does not open the door")
	}
	if room.Waiting["wendy"] == nil || stopped(wendy) {
		t.Fatal("the co-host's removal emptied the waiting room")
	}
	if len(rotatedTo(wendy)) != 0 || len(rotatedTo(mallory)) != 0 {
		t.Fatal("a guest outside the room heard the fresh invite")
	}
}

func TestARemovedCohostHearsNoFreshInvite(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	if err := h.handle(alice, moderate(actionKickParticipant, "bob")); err != nil {
		t.Fatalf("kick: %v", err)
	}
	if len(rotatedTo(alice)) != 1 {
		t.Fatal("the host did not hear the fresh invite")
	}
	if got := rotatedTo(bob); len(got) != 0 {
		t.Fatalf("the removed co-host heard the fresh invite: %+v", got)
	}
}

func TestARemovalLeavesAClosedDoorClosed(t *testing.T) {
	h, alice, _, _, _, _ := directiveRoom(t)
	room := h.rooms["room"]
	room.invites[testFixtureInviteID].Revoked = true // the host revoked every invite
	if err := h.handle(alice, moderate(actionKickParticipant, "carol")); err != nil {
		t.Fatalf("kick: %v", err)
	}
	if got := rotatedTo(alice); len(got) != 0 {
		t.Fatalf("the host heard %+v, want no invite while the door is closed", got)
	}
	for id, inv := range room.invites {
		if !inv.Revoked {
			t.Fatalf("invite %s is live after a removal in a closed room", id)
		}
	}
}

func TestTheHostsRotateStillClearsTheWaitingRoom(t *testing.T) {
	h, alice, _, _, wendy, _ := directiveRoom(t)
	room := h.rooms["room"]
	if err := h.handle(alice, &Message{Type: TypeInviteRevoke, All: true}); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if room.Waiting["wendy"] != nil || !stopped(wendy) {
		t.Fatal("the host's Rotate kept wendy waiting")
	}
	if d := lastOutcome(wendy); d != DecisionInviteInvalid {
		t.Fatalf("wendy got %q, want %q", d, DecisionInviteInvalid)
	}
	if err := h.handle(alice, &Message{Type: TypeInviteCreate}); err != nil {
		t.Fatalf("create: %v", err)
	}
	created := false
	for _, msg := range collectMsgs(alice) {
		if msg.Type == TypeInviteRotated {
			t.Fatal("the host's Rotate sent invite-rotated")
		}
		created = created || msg.Type == TypeInviteCreated
	}
	if !created {
		t.Fatal("the host's Rotate minted no invite")
	}
}
