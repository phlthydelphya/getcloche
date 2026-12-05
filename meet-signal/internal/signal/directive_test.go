package signal

import (
	"fmt"
	"slices"
	"sync"
	"testing"
)

// UX-01 pin/spotlight rev 2.2 §6 (S1–S24). Every test asserts the consequence:
// which sockets got a directive, and what Room holds afterwards.

// readyMember admits and readies id the way admittedGuest admits bob.
func readyMember(t *testing.T, h *Hub, id string) *Member {
	t.Helper()
	m, refusal := h.register("room", id, "")
	if m == nil {
		t.Fatalf("%s refused: %q", id, refusal)
	}
	h.rooms["room"].KeyPackages[id] = "a2V5"
	m.admitted = true // what the host's Welcome does (ws.go, TypeMLSWelcome)
	if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("%s ready: %v", id, err)
	}
	return m
}

// directiveRoom is a hosted room: the host alice, the admitted members bob and
// carol, the waiting guest wendy and the knockless connection mallory.
func directiveRoom(t *testing.T) (h *Hub, alice, bob, carol, wendy, mallory *Member) {
	t.Helper()
	h, alice, mallory = hostedRoom(t)
	bob = readyMember(t, h, "bob")
	carol = readyMember(t, h, "carol")
	wendy, refusal := h.register("room", "wendy", "")
	if wendy == nil {
		t.Fatalf("wendy refused: %q", refusal)
	}
	h.rooms["room"].KeyPackages["wendy"] = "a2V5"
	if err := h.handle(wendy, knockMsg("kw", "hashw")); err != nil {
		t.Fatalf("wendy's knock: %v", err)
	}
	if h.rooms["room"].Waiting["wendy"] == nil {
		t.Fatal("wendy is not waiting")
	}
	for _, m := range []*Member{alice, bob, carol, wendy, mallory} {
		drain(m)
	}
	return h, alice, bob, carol, wendy, mallory
}

func spot(op, target string) *Message {
	return &Message{Type: TypeHostDirective, Directive: &Directive{Action: directiveSpotlight, Op: op, Target: target}}
}

func pinGrant(target string, on bool) *Message {
	return &Message{Type: TypeHostDirective, Directive: &Directive{Action: directiveMultiPin, Target: target, Enabled: &on}}
}

// directivesTo returns the host-directive messages in m's queue and empties it.
func directivesTo(m *Member) []Message {
	var out []Message
	for _, msg := range collectMsgs(m) {
		if msg.Type == TypeHostDirective {
			out = append(out, msg)
		}
	}
	return out
}

func mustAdd(t *testing.T, h *Hub, host *Member, ids ...string) {
	t.Helper()
	for _, id := range ids {
		if err := h.handle(host, spot(opAdd, id)); err != nil {
			t.Fatalf("add %s: %v", id, err)
		}
	}
}

// assertNoDirectiveChange: Room is as a fresh room holds it, and no member got
// a directive.
func assertNoDirectiveChange(t *testing.T, h *Hub, members ...*Member) {
	t.Helper()
	room := h.rooms["room"]
	if len(room.Spotlight) != 0 || room.DirectiveSeq != 0 || !room.MultiPinAll || len(room.MultiPin) != 0 {
		t.Fatalf("room changed: spotlight %v seq %d toggle %v grants %v", room.Spotlight, room.DirectiveSeq, room.MultiPinAll, room.MultiPin)
	}
	for _, m := range members {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s got %d directives after a refusal", m.ID, len(got))
		}
	}
}

func TestHostDirectiveFromANonHostIsRefused(t *testing.T) { // S1 (kit 1): M1
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	for _, sender := range []*Member{bob, wendy, mallory} { // an admitted member, a waiting guest, a knockless connection
		err := h.handle(sender, spot(opAdd, "carol"))
		if err == nil || codeOf(err) != "" {
			t.Fatalf("%s: err = %v (code %q), want an uncoded refusal", sender.ID, err, codeOf(err))
		}
	}
	assertNoDirectiveChange(t, h, alice, bob, carol, wendy, mallory)
}

// sec rev C-1 (finding F1): Message.From is client-controlled. A non-host that
// puts the host's id in From is still a non-host: the gate reads the connection's
// own member, never the body. Kills sec rev's mutant SA2.
func TestAMemberCannotBorrowTheHostsIdentityFromTheMessageBody(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	off := false
	forgeries := map[string]*Message{
		"spotlight add":           {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveSpotlight, Op: opAdd, Target: "carol"}},
		"spotlight add of self":   {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveSpotlight, Op: opAdd, Target: "bob"}},
		"spotlight clear":         {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveSpotlight, Op: opClear}},
		"multipin grant":          {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveMultiPin, Target: "bob", Enabled: new(bool)}},
		"multipin grant on":       {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveMultiPin, Target: "bob", Enabled: &[]bool{true}[0]}},
		"multipin toggle (no id)": {Type: TypeHostDirective, From: "alice", Directive: &Directive{Action: directiveMultiPin, Enabled: &off}},
	}
	for name, forged := range forgeries {
		for _, sender := range []*Member{bob, wendy, mallory} { // an admitted member, a waiting guest, a knockless connection
			if err := h.handle(sender, forged); err == nil {
				t.Fatalf("%s from %s with From=alice was accepted", name, sender.ID)
			}
		}
	}
	assertNoDirectiveChange(t, h, alice, bob, carol, wendy, mallory)
}

func TestUnknownDirectiveActionsAndOpsAreRefused(t *testing.T) { // S2 (kit 2)
	h, alice, bob, carol, _, _ := directiveRoom(t)
	for _, msg := range []*Message{
		{Type: TypeHostDirective, Directive: &Directive{Action: "mute"}},
		spot("replace", "bob"),
		{Type: TypeHostDirective},
		{Type: TypeHostDirective, Directive: &Directive{Action: directiveMultiPin, Target: "bob"}},
	} {
		if err := h.handle(alice, msg); err == nil || codeOf(err) != "" {
			t.Fatalf("%+v: err %v, want an uncoded refusal", msg.Directive, err)
		}
	}
	assertNoDirectiveChange(t, h, alice, bob, carol)
}

func TestSpotlightReachesEveryAdmittedMemberAndNoOneElse(t *testing.T) { // S3 (kit 3): M2, M3
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	mustAdd(t, h, alice, "bob")
	for _, m := range []*Member{alice, bob, carol} {
		got := directivesTo(m)
		if len(got) != 1 || !slices.Equal(got[0].Directive.Spotlight, []string{"bob"}) {
			t.Fatalf("%s got %d directives, want one with the set [bob]", m.ID, len(got))
		}
	}
	for _, m := range []*Member{wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s is outside the room and got %d directives", m.ID, len(got))
		}
	}
}

func TestTheServerSetsFromAndSeqAndTheTargetArrivesUnchanged(t *testing.T) { // S4 (kit 4), S11: M14, M15
	h, alice, bob, _, _, _ := directiveRoom(t)
	forged := &Message{Type: TypeHostDirective, From: "x", Seq: 999, Directive: &Directive{
		Action: directiveSpotlight, Op: opAdd, Target: "carol", Seq: 999, Spotlight: []string{"bob", "x"}}}
	if err := h.handle(alice, forged); err != nil {
		t.Fatal(err)
	}
	got := directivesTo(bob)
	if len(got) != 1 {
		t.Fatalf("bob got %d directives", len(got))
	}
	d := got[0]
	if d.From != "alice" || d.Seq != 0 || d.Directive.Seq != 1 || !slices.Equal(d.Directive.Spotlight, []string{"carol"}) {
		t.Fatalf("from %q seq %d directive %+v; want from alice, the room's seq 1 and the set [carol]", d.From, d.Seq, *d.Directive)
	}
}

func TestAHostlessRoomGivesNobodyTheSpotlight(t *testing.T) { // S5: M7
	h, alice, bob, carol, _, _ := directiveRoom(t)
	alice.leaving = true
	h.unregister(alice) // a deliberate leave ends the seat at once (ruling k)
	if h.rooms["room"].Host != "" {
		t.Fatal("the seat did not end")
	}
	drain(bob)
	drain(carol)
	if err := h.handle(bob, spot(opAdd, "carol")); err == nil {
		t.Fatal("a member of a host-less room changed the spotlight")
	}
	assertNoDirectiveChange(t, h, bob, carol)
}

func TestAHostWhoIsNotReadyCannotDirect(t *testing.T) { // S6: M8
	h := hostHub(t)
	h.RequireHostToken = true
	alice, refusal := h.register("room", "alice", "tok")
	if alice == nil {
		t.Fatalf("host refused: %q", refusal)
	}
	drain(alice)
	for _, msg := range []*Message{spot(opClear, ""), pinGrant("", false)} {
		if err := h.handle(alice, msg); err == nil {
			t.Fatalf("%+v from a host that has not announced ready was accepted", msg.Directive)
		}
	}
	assertNoDirectiveChange(t, h, alice)
}

func TestASpotlightTargetMustBeAnAdmittedMember(t *testing.T) { // S7: M9
	h, alice, bob, carol, _, _ := directiveRoom(t)
	for _, target := range []string{"wendy", "mallory", "ghost", ""} {
		if err := h.handle(alice, spot(opAdd, target)); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("add %q: err %v, want code %s", target, err, codeDirectiveTarget)
		}
	}
	assertNoDirectiveChange(t, h, alice, bob, carol)
}

func TestTheSpotlightHoldsNineAtMost(t *testing.T) { // S8: M10
	h, alice, bob, carol, _, _ := directiveRoom(t)
	ids := []string{"bob", "carol"}
	for i := 3; i <= 10; i++ {
		ids = append(ids, readyMember(t, h, fmt.Sprintf("m%d", i)).ID)
	}
	mustAdd(t, h, alice, ids[:9]...)
	drain(alice)
	drain(bob)
	drain(carol)
	if err := h.handle(alice, spot(opAdd, ids[9])); codeOf(err) != codeSpotlightFull {
		t.Fatalf("10th add: err %v, want %s", err, codeSpotlightFull)
	}
	if room := h.rooms["room"]; !slices.Equal(room.Spotlight, ids[:9]) || room.DirectiveSeq != 9 {
		t.Fatalf("spotlight %v seq %d, want the first 9 at seq 9", room.Spotlight, room.DirectiveSeq)
	}
	for _, m := range []*Member{alice, bob, carol} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s got %d directives for a refused add", m.ID, len(got))
		}
	}
}

func TestADuplicateAddIsRefused(t *testing.T) { // S9: M11
	h, alice, bob, carol, _, _ := directiveRoom(t)
	mustAdd(t, h, alice, "bob")
	drain(alice)
	drain(bob)
	drain(carol)
	if err := h.handle(alice, spot(opAdd, "bob")); codeOf(err) != codeDirectiveTarget {
		t.Fatalf("second add: err %v, want %s", err, codeDirectiveTarget)
	}
	if room := h.rooms["room"]; !slices.Equal(room.Spotlight, []string{"bob"}) || room.DirectiveSeq != 1 {
		t.Fatalf("spotlight %v seq %d", room.Spotlight, room.DirectiveSeq)
	}
	if got := directivesTo(bob); len(got) != 0 {
		t.Fatalf("bob got %d directives for a refused add", len(got))
	}
}

func TestRemoveKeepsTheOrderAndClearEmpties(t *testing.T) { // S10: M12, M13
	h, alice, bob, _, _, _ := directiveRoom(t)
	readyMember(t, h, "dave")
	readyMember(t, h, "erin")
	mustAdd(t, h, alice, "bob", "carol", "dave", "erin")
	drain(bob)
	if err := h.handle(alice, spot(opRemove, "carol")); err != nil {
		t.Fatal(err)
	}
	got := directivesTo(bob)
	if len(got) != 1 || !slices.Equal(got[0].Directive.Spotlight, []string{"bob", "dave", "erin"}) || got[0].Directive.Seq != 5 {
		t.Fatalf("after remove carol bob got %+v, want [bob dave erin] at seq 5", got)
	}
	if err := h.handle(alice, spot(opRemove, "carol")); codeOf(err) != codeDirectiveTarget {
		t.Fatalf("removing someone not spotlit: err %v, want %s", err, codeDirectiveTarget)
	}
	if err := h.handle(alice, spot(opClear, "")); err != nil {
		t.Fatal(err)
	}
	got = directivesTo(bob)
	if len(got) != 1 || len(got[0].Directive.Spotlight) != 0 || got[0].Directive.Seq != 6 || len(h.rooms["room"].Spotlight) != 0 {
		t.Fatalf("after clear bob got %+v, want an empty set at seq 6", got)
	}
}

func TestANonHostCannotGrantOrToggle(t *testing.T) { // S18: M23
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	for _, sender := range []*Member{bob, wendy, mallory} { // builder F5: admitted, waiting and knockless senders
		for _, msg := range []*Message{pinGrant("carol", true), pinGrant("", false)} {
			if err := h.handle(sender, msg); err == nil || codeOf(err) != "" {
				t.Fatalf("%+v from %s: err %v, want an uncoded refusal", msg.Directive, sender.ID, err)
			}
		}
	}
	assertNoDirectiveChange(t, h, alice, bob, carol, wendy, mallory)
}

func pinMsg(msgs []Message, target string, on bool) bool {
	for _, m := range msgs {
		d := m.Directive
		if d != nil && d.Action == directiveMultiPin && d.Target == target && d.Enabled != nil && *d.Enabled == on {
			return true
		}
	}
	return false
}

func TestAGrantReachesOnlyTheGranteeAndTheHost(t *testing.T) { // S19: M24
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	if err := h.handle(alice, pinGrant("bob", true)); err != nil {
		t.Fatal(err)
	}
	for _, m := range []*Member{alice, bob} {
		got := directivesTo(m)
		if len(got) != 1 || !pinMsg(got, "bob", true) || got[0].Directive.Seq != 1 || got[0].From != "alice" {
			t.Fatalf("%s got %+v, want one grant for bob at seq 1 from alice", m.ID, got)
		}
	}
	for _, m := range []*Member{carol, wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s got someone else's grant", m.ID)
		}
	}
	if !h.rooms["room"].MultiPin["bob"] {
		t.Fatal("the grant is not held")
	}
	if err := h.handle(alice, pinGrant("wendy", true)); codeOf(err) != codeDirectiveTarget {
		t.Fatalf("a grant to a waiting guest: err %v, want %s", err, codeDirectiveTarget)
	}
}

func TestTheToggleReachesEveryAdmittedMember(t *testing.T) { // S20: M25
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	if err := h.handle(alice, pinGrant("", false)); err != nil {
		t.Fatal(err)
	}
	for _, m := range []*Member{alice, bob, carol} {
		if got := directivesTo(m); len(got) != 1 || !pinMsg(got, "", false) {
			t.Fatalf("%s got %+v, want the toggle off", m.ID, got)
		}
	}
	for _, m := range []*Member{wendy, mallory} {
		if got := directivesTo(m); len(got) != 0 {
			t.Fatalf("%s is outside the room and got the toggle", m.ID)
		}
	}
	if h.rooms["room"].MultiPinAll {
		t.Fatal("the toggle is still on")
	}
}

// fallbackRoom has RequireHostToken off, so alice is the first connection and
// the fallback host, and later connections join directly.
func fallbackRoom(t *testing.T) (*Hub, *Member) {
	t.Helper()
	h := testHub()
	alice, refusal := h.register("room", "alice", "")
	if alice == nil {
		t.Fatalf("alice refused: %q", refusal)
	}
	h.rooms["room"].KeyPackages["alice"] = "a2V5"
	if err := h.handle(alice, &Message{Type: TypeReady}); err != nil {
		t.Fatal(err)
	}
	if h.rooms["room"].Host != "alice" {
		t.Fatal("alice did not take the fallback seat")
	}
	return h, alice
}

func TestALateDirectJoinerGetsTheSetInJoined(t *testing.T) { // S12, S23 (joined half): M16, M41
	h, alice := fallbackRoom(t)
	if !h.rooms["room"].MultiPinAll {
		t.Fatal("a fresh room's toggle is off")
	}
	readyMember(t, h, "bob")
	mustAdd(t, h, alice, "bob")
	carol, _ := h.register("room", "carol", "")
	j := firstOfType(t, carol, TypeJoined)
	want := DirectiveState{Host: "alice", Spotlight: []string{"bob"}, Seq: 1, MultiPinAll: true}
	if j.Directives == nil || j.Directives.Host != want.Host || !slices.Equal(j.Directives.Spotlight, want.Spotlight) ||
		j.Directives.Seq != want.Seq || j.Directives.MultiPinAll != want.MultiPinAll || j.Directives.MultiPin {
		t.Fatalf("joined directives = %+v, want %+v", j.Directives, want)
	}
}

func TestAKnocklessJoinedCarriesNoRoomState(t *testing.T) { // S12b (review F5a): M45
	h, alice, _, _, _, _ := directiveRoom(t)
	mustAdd(t, h, alice, "bob")
	nora, _ := h.register("room", "nora", "") // a hosted room: nora is knockless until admitted
	if j := firstOfType(t, nora, TypeJoined); j.Directives != nil || len(j.Members) != 0 {
		t.Fatalf("a knockless joined carried room state: directives %+v members %v", j.Directives, j.Members)
	}
}

func TestAGuestTheHostLetsInGetsTheSetInTheWelcome(t *testing.T) { // S13, S23 (Welcome half): M17, M41, M50
	h, alice, _, _, wendy, _ := directiveRoom(t)
	mustAdd(t, h, alice, "bob")
	if err := h.handle(alice, pinGrant("bob", true)); err != nil { // N3: a grant the host's list would show
		t.Fatal(err)
	}
	drain(wendy)
	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "wendy", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatal(err)
	}
	w := firstOfType(t, wendy, TypeMLSWelcome)
	if w.Directives == nil || w.Directives.Host != "alice" || !slices.Equal(w.Directives.Spotlight, []string{"bob"}) ||
		w.Directives.Seq != 2 || !w.Directives.MultiPinAll || w.Directives.MultiPin || w.Directives.Grants != nil {
		t.Fatalf("Welcome directives = %+v, want wendy's own snapshot: no grant and no grant list", w.Directives)
	}
}

func TestNewMembersHearTheToggleAndOnlyTheirOwnGrant(t *testing.T) { // S21: M26, M37, M49
	h, alice := fallbackRoom(t)
	readyMember(t, h, "bob")
	for _, msg := range []*Message{pinGrant("bob", true), pinGrant("", false)} {
		if err := h.handle(alice, msg); err != nil {
			t.Fatal(err)
		}
	}
	carol, _ := h.register("room", "carol", "")
	if d := firstOfType(t, carol, TypeJoined).Directives; d == nil || d.MultiPinAll || d.MultiPin || d.Seq != 2 || d.Grants != nil {
		t.Fatalf("carol's joined directives = %+v, want the toggle off, no grant, no grant list (N3), seq 2", d)
	}
	h.mu.Lock()
	bobs := directiveStateLocked(h.rooms["room"], "bob")
	h.mu.Unlock()
	if !bobs.MultiPin {
		t.Fatal("bob's own grant is missing from their own snapshot")
	}
	if err := h.handle(alice, pinGrant("", true)); err != nil {
		t.Fatal(err)
	}
	dave, _ := h.register("room", "dave", "")
	if d := firstOfType(t, dave, TypeJoined).Directives; d == nil || !d.MultiPinAll || d.MultiPin {
		t.Fatalf("dave's joined directives = %+v, want the toggle on and no grant", d)
	}
}

func TestOnlyTheHostsSnapshotListsTheGrants(t *testing.T) { // S21b (6b, G-1): MSG1, MSG2
	h, alice, _, _, _, _ := directiveRoom(t)
	for _, msg := range []*Message{pinGrant("carol", true), pinGrant("bob", true), pinGrant("carol", false), pinGrant("carol", true)} {
		if err := h.handle(alice, msg); err != nil {
			t.Fatal(err)
		}
	}
	h.mu.Lock()
	host, bobs := directiveStateLocked(h.rooms["room"], "alice"), directiveStateLocked(h.rooms["room"], "bob")
	h.mu.Unlock()
	if !slices.Equal(host.Grants, []string{"bob", "carol"}) {
		t.Fatalf("the host's snapshot lists %v, want [bob carol]", host.Grants)
	}
	if bobs.Grants != nil || !bobs.MultiPin {
		t.Fatalf("bob's snapshot = %+v, want his own grant and no list", bobs)
	}
}

// assertOnlyOutcome: the guest's queue holds exactly the one outcome, and no
// message carrying room state.
func assertOnlyOutcome(t *testing.T, guest *Member, decision string) {
	t.Helper()
	msgs := collectMsgs(guest)
	if len(msgs) != 1 || msgs[0].Type != TypeOutcome || msgs[0].Outcome == nil || msgs[0].Outcome.Decision != decision {
		t.Fatalf("guest got %+v, want only the %s outcome", msgs, decision)
	}
}

func TestARefusedGuestGetsNoRoomState(t *testing.T) { // S24: M42, M43
	t.Run("invite revoked", func(t *testing.T) {
		h, alice, _, _, _, _ := directiveRoom(t)
		mustAdd(t, h, alice, "bob")
		vera, _ := h.register("room", "vera", "")
		h.rooms["room"].KeyPackages["vera"] = "a2V5"
		if err := h.handle(vera, knockWithInvite("kv", "hashv", testFixtureInviteID, testFixtureInviteSecret)); err != nil {
			t.Fatal(err)
		}
		h.rooms["room"].invites[testFixtureInviteID].Revoked = true
		drain(vera)
		err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "vera", Data: "d2VsY29tZQ=="})
		if codeOf(err) != "invite_invalid" {
			t.Fatalf("err %v, want invite_invalid", err)
		}
		assertOnlyOutcome(t, vera, DecisionInviteInvalid)
	})
	t.Run("room full", func(t *testing.T) {
		h, alice, _, _, wendy, _ := directiveRoom(t)
		mustAdd(t, h, alice, "bob")
		h.limits.Admit = admittedCount(h.rooms["room"])
		drain(wendy)
		err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "wendy", Data: "d2VsY29tZQ=="})
		if codeOf(err) != codeRoomFull {
			t.Fatalf("err %v, want %s", err, codeRoomFull)
		}
		assertOnlyOutcome(t, wendy, DecisionFull)
	})
}

func TestASpotlitMemberWhoLeavesIsTakenOut(t *testing.T) { // S14: M18, M21
	h, alice, bob, carol, _, _ := directiveRoom(t)
	mustAdd(t, h, alice, "bob", "carol")
	drain(bob)
	h.unregister(carol)
	got := directivesTo(bob)
	if len(got) != 1 || !slices.Equal(got[0].Directive.Spotlight, []string{"bob"}) || got[0].Directive.Seq != 3 || got[0].From != "alice" {
		t.Fatalf("bob got %+v, want [bob] at seq 3 from alice", got)
	}
	h.mu.Lock()
	later := directiveStateLocked(h.rooms["room"], "x")
	h.mu.Unlock()
	if !slices.Equal(later.Spotlight, []string{"bob"}) || later.Seq != 3 {
		t.Fatalf("a later joiner would get %+v", later)
	}
}

func TestTheSetClearsWhenTheHostSeatEnds(t *testing.T) { // S15: M19
	h, alice, bob, _, _, _ := directiveRoom(t)
	mustAdd(t, h, alice, "bob")
	drain(bob)
	alice.leaving = true
	h.unregister(alice)
	clearAt, departedAt := -1, -1
	for i, m := range collectMsgs(bob) {
		if m.Type == TypeHostDirective && m.Directive.Action == directiveSpotlight && len(m.Directive.Spotlight) == 0 && m.From == "alice" && m.Directive.Seq == 2 {
			clearAt = i
		}
		if m.Type == TypeHostDeparted {
			departedAt = i
		}
	}
	if clearAt < 0 || departedAt < 0 || clearAt > departedAt {
		t.Fatalf("clear at %d, host-departed at %d: want the empty set from alice at seq 2, before host-departed", clearAt, departedAt)
	}
	if room := h.rooms["room"]; len(room.Spotlight) != 0 {
		t.Fatalf("spotlight %v after the seat ended", room.Spotlight)
	}
}

func TestAHostWhoReclaimsInsideTheGraceKeepsTheSet(t *testing.T) { // S16 (review F7: the host spotlit too): M20
	h, alice, bob, _, _, _ := directiveRoom(t)
	fakeScheduler(h) // the grace timer never fires during the test
	mustAdd(t, h, alice, "alice", "bob")
	drain(bob)
	session := alice.token
	h.unregister(alice) // a drop, not a leave: the grace holds the seat
	// The host's own entry leaves with its member-left, like anyone's; the rest
	// of the set stays (Review focus 4).
	got := directivesTo(bob)
	if len(got) != 1 || !slices.Equal(got[0].Directive.Spotlight, []string{"bob"}) || got[0].Directive.Seq != 3 {
		t.Fatalf("after the host's drop bob got %+v, want only alice taken out: [bob] at seq 3", got)
	}
	back, refusal := h.registerWithSession("room", "alice", "", session)
	if back == nil {
		t.Fatalf("reclaim refused: %q", refusal)
	}
	j := firstOfType(t, back, TypeJoined)
	if j.Directives == nil || !slices.Equal(j.Directives.Spotlight, []string{"bob"}) || j.Directives.Seq != 3 || j.Directives.Host != "alice" {
		t.Fatalf("the reclaim's joined directives = %+v, want [bob] at seq 3 with alice as host", j.Directives)
	}
}

func TestAGranteeWhoLeavesLosesTheGrant(t *testing.T) { // S14b (review F5b): M46
	h, alice, bob, carol, _, _ := directiveRoom(t)
	if err := h.handle(alice, pinGrant("carol", true)); err != nil {
		t.Fatal(err)
	}
	drain(bob)
	h.unregister(carol)
	if h.rooms["room"].MultiPin["carol"] {
		t.Fatal("carol's grant outlived her")
	}
	if got := directivesTo(bob); len(got) != 0 {
		t.Fatalf("a grantee's leave sent bob %d directives", len(got))
	}
}

func TestAFallbackSeatEndClearsTheSet(t *testing.T) { // S15b (review F5c): M47
	h, alice := fallbackRoom(t)
	bob := readyMember(t, h, "bob")
	mustAdd(t, h, alice, "bob")
	if err := h.handle(alice, pinGrant("", false)); err != nil {
		t.Fatal(err)
	}
	drain(bob)
	h.unregister(alice) // a fallback seat clears at once (hub.go:500-503), with no hostDepartedLocked
	room := h.rooms["room"]
	if room.Host != "" || len(room.Spotlight) != 0 || !room.MultiPinAll {
		t.Fatalf("host %q spotlight %v toggle %v after the fallback seat ended", room.Host, room.Spotlight, room.MultiPinAll)
	}
	got := directivesTo(bob)
	if len(got) != 2 || len(got[0].Directive.Spotlight) != 0 || !pinMsg(got, "", true) || got[0].From != "alice" {
		t.Fatalf("bob got %+v, want the empty set and the toggle on, from alice", got)
	}
}

func TestDirectiveSeqIsOrderedUnderConcurrency(t *testing.T) { // S17: M21, M22; run with -race -count=20
	h, alice, bob, _, _, _ := directiveRoom(t)
	leavers := make([]*Member, 6)
	for i := range leavers {
		leavers[i] = readyMember(t, h, fmt.Sprintf("l%d", i))
	}
	for _, l := range leavers {
		mustAdd(t, h, alice, l.ID)
	}
	drain(alice)
	drain(bob)
	var wg sync.WaitGroup
	for _, l := range leavers {
		wg.Add(1)
		go func(l *Member) { defer wg.Done(); h.unregister(l) }(l)
	}
	for _, op := range []*Message{spot(opAdd, "bob"), spot(opRemove, "bob"), spot(opAdd, "carol"), pinGrant("", false), pinGrant("", true)} {
		wg.Add(1)
		go func(op *Message) { defer wg.Done(); _ = h.handle(alice, op) }(op)
	}
	wg.Wait()
	var last uint64
	var lastSet []string
	for _, m := range directivesTo(bob) {
		if m.Directive.Seq <= last {
			t.Fatalf("seq %d after %d", m.Directive.Seq, last)
		}
		last = m.Directive.Seq
		if m.Directive.Action == directiveSpotlight {
			lastSet = m.Directive.Spotlight
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms["room"]
	if last != room.DirectiveSeq || !slices.Equal(room.Spotlight, lastSet) {
		t.Fatalf("final room seq %d set %v, last message seq %d set %v", room.DirectiveSeq, room.Spotlight, last, lastSet)
	}
}

func TestGrantsAndTheToggleResetWhenTheHostSeatEnds(t *testing.T) { // S22: M27, M40
	h, alice, bob, carol, _, _ := directiveRoom(t)
	for _, msg := range []*Message{pinGrant("bob", true), pinGrant("", false)} {
		if err := h.handle(alice, msg); err != nil {
			t.Fatal(err)
		}
	}
	drain(bob)
	drain(carol)
	alice.leaving = true
	h.unregister(alice)
	room := h.rooms["room"]
	if len(room.MultiPin) != 0 || !room.MultiPinAll {
		t.Fatalf("grants %v toggle %v after the seat ended", room.MultiPin, room.MultiPinAll)
	}
	bobs := directivesTo(bob)
	if !pinMsg(bobs, "bob", false) || !pinMsg(bobs, "", true) {
		t.Fatalf("bob got %+v, want their grant revoked and the toggle on", bobs)
	}
	carols := directivesTo(carol)
	if len(carols) != 1 || !pinMsg(carols, "", true) {
		t.Fatalf("carol got %+v, want only the toggle on", carols)
	}
}
