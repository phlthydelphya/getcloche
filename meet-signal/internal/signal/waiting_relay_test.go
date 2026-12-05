package signal

import (
	"fmt"
	"testing"
	"time"
)

// Slice 5 (AGENTS.md §3 E, §4): co-hosts see the waiting room and relay their
// answers to the host, whose client alone admits. Waiting guests hold no media.

func knocksTo(m *Member) (knocks, withdrawn []string) {
	for _, msg := range collectMsgs(m) {
		switch msg.Type {
		case TypeKnock:
			knocks = append(knocks, msg.ClientID)
		case TypeKnockWithdrawn:
			withdrawn = append(withdrawn, msg.ClientID)
		}
	}
	return knocks, withdrawn
}

func TestKnocksReachTheHostAndEveryCohostOnly(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	if err := h.handle(alice, moderate(actionPromoteCohost, "bob")); err != nil {
		t.Fatal(err)
	}
	if k, _ := knocksTo(bob); len(k) != 1 || k[0] != "wendy" {
		t.Fatalf("new co-host bob was shown %v, want wendy's waiting knock", k)
	}
	for _, m := range []*Member{alice, carol, wendy, mallory} {
		drain(m)
	}
	zed, _ := h.register("room", "zed", "")
	if err := h.handle(zed, knockMsg("kz", "hashz")); err != nil {
		t.Fatal(err)
	}
	for _, m := range []*Member{alice, bob} {
		if k, _ := knocksTo(m); len(k) != 1 || k[0] != "zed" {
			t.Fatalf("%s got knocks %v, want zed", m.ID, k)
		}
	}
	for _, m := range []*Member{carol, wendy, mallory} {
		if k, w := knocksTo(m); len(k)+len(w) != 0 {
			t.Fatalf("%s outside moderation heard knocks %v / %v", m.ID, k, w)
		}
	}
}

func TestCohostsHearAKnockLeaveTheList(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	now := time.Date(2026, 11, 18, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	fakeScheduler(h)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	room := h.rooms["room"]

	// Not now hides the knock from co-hosts too, and the re-show reaches both.
	if err := h.handle(alice, &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: kid("kw"), Decision: DecisionNotNow}}); err != nil {
		t.Fatal(err)
	}
	if _, w := knocksTo(bob); len(w) != 1 || w[0] != "wendy" {
		t.Fatalf("bob got withdrawn %v after not-now, want wendy", w)
	}
	now = now.Add(notNowHide)
	h.Sweep()
	for _, m := range []*Member{alice, bob} {
		if k, _ := knocksTo(m); len(k) != 1 || k[0] != "wendy" {
			t.Fatalf("%s got %v at the re-show, want wendy", m.ID, k)
		}
	}
	// A denial ends it for the co-host.
	if err := h.handle(alice, &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: kid("kw"), Decision: DecisionDenied}}); err != nil {
		t.Fatal(err)
	}
	if _, w := knocksTo(bob); len(w) != 1 || w[0] != "wendy" {
		t.Fatalf("bob got withdrawn %v after the denial, want wendy", w)
	}
	if room.Waiting["wendy"] != nil {
		t.Fatal("wendy still waiting")
	}
}

func TestACohostsAnswerIsRelayedToTheHostAndDecidesNothing(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	room := h.rooms["room"]
	for _, action := range []string{actionAdmitGuest, actionDenyGuest, actionAdmitAll} {
		if err := h.handle(carol, moderate(action, "wendy")); codeOf(err) != codeNotModerator {
			t.Fatalf("guest %s: err = %v, want %s", action, err, codeNotModerator)
		}
	}
	if got := directivesTo(alice); len(got) != 0 {
		t.Fatalf("a guest's answer reached the host: %+v", got)
	}
	for _, c := range []struct{ action, target, want string }{
		{actionAdmitGuest, "wendy", "wendy"},
		{actionDenyGuest, "wendy", "wendy"},
		{actionAdmitAll, "", ""},
	} {
		if err := h.handle(bob, moderate(c.action, c.target)); err != nil {
			t.Fatalf("co-host %s: %v", c.action, err)
		}
		got := directivesTo(alice)
		if len(got) != 1 || got[0].From != "bob" || got[0].Directive.Action != c.action || got[0].Directive.Target != c.want {
			t.Fatalf("host got %+v, want one %s of %q from bob", got, c.action, c.want)
		}
	}
	if room.Waiting["wendy"] == nil || wendy.admitted || stopped(wendy) {
		t.Fatal("the server acted on a relayed answer itself")
	}
	for _, target := range []string{"carol", "mallory", "nobody", ""} {
		if err := h.handle(bob, moderate(actionAdmitGuest, target)); codeOf(err) != codeDirectiveTarget {
			t.Fatalf("admit %q: err = %v, want %s", target, err, codeDirectiveTarget)
		}
	}
	// hostAuthority is unchanged: a co-host sends no MLS commit and no Welcome.
	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err == nil || codeOf(err) != "" {
		t.Fatalf("co-host commit: err = %v, want an uncoded refusal", err)
	}
	if err := h.handle(bob, &Message{Type: TypeMLSWelcome, To: "wendy", Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid("kw"), AdmitAuth: "YXV0aA=="}}); err == nil || codeOf(err) != "" {
		t.Fatalf("co-host Welcome: err = %v, want an uncoded refusal", err)
	}
	if room.Waiting["wendy"] == nil || len(collectMsgs(wendy)) != 0 {
		t.Fatal("a co-host's Welcome reached the waiting guest")
	}
}

func TestARelayWhileTheHostIsAwayIsSurvivablyRefused(t *testing.T) {
	h, alice, bob, carol, wendy, mallory := directiveRoom(t)
	fakeScheduler(h)
	promote(t, h, alice, "bob", alice, bob, carol, wendy, mallory)
	h.unregister(alice) // a drop: the seat is held for the grace, with no connection
	if err := h.handle(bob, moderate(actionAdmitAll, "")); codeOf(err) != codeDirectiveTarget {
		t.Fatalf("admit_all with the host away: err = %v, want %s", err, codeDirectiveTarget)
	}
}

// Waiting guests hold no media slot and no JVB endpoint; the Welcome alone
// gives none either. A slot comes only at ready, one per readied guest.
func TestWaitingGuestsHoldNoMediaSlotsOrEndpoints(t *testing.T) {
	h, alice, _ := hostedRoom(t)
	room := h.rooms["room"]
	held := func() (n int) {
		for _, m := range room.Members {
			if m.slot >= 0 {
				n++
			}
		}
		return n
	}
	if held() != 1 || alice.slot < 0 {
		t.Fatalf("setup: %d slots held, want the host's one", held())
	}
	var guests []*Member
	for i := range 6 {
		id := fmt.Sprintf("w%d", i)
		g, refusal := h.registerWithSession("room", id, "", "")
		if g == nil {
			t.Fatalf("%s refused: %q", id, refusal)
		}
		room.KeyPackages[id] = "a2V5"
		if err := h.handle(g, knockMsg("k"+id, "h"+id)); err != nil || room.Waiting[id] == nil {
			t.Fatalf("%s knock: err %v, waiting %v", id, err, room.Waiting[id])
		}
		guests = append(guests, g)
	}
	for _, g := range guests {
		if err := h.handle(g, &Message{Type: TypeMediaJoin}); err == nil {
			t.Fatalf("waiting %s joined media", g.ID)
		}
		if err := h.handle(g, &Message{Type: TypeReady}); err == nil {
			t.Fatalf("waiting %s announced ready", g.ID)
		}
		if g.slot != -1 || g.endpointID != "" || g.shareSlot != -1 {
			t.Fatalf("waiting %s holds slot %d endpoint %q share %d", g.ID, g.slot, g.endpointID, g.shareSlot)
		}
	}
	if held() != 1 {
		t.Fatalf("%d slots held with 6 waiting, want the host's one", held())
	}
	first := guests[0]
	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: first.ID, Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid("k" + first.ID), AdmitAuth: "YXV0aA=="}}); err != nil {
		t.Fatalf("Welcome: %v", err)
	}
	if !first.admitted || room.Waiting[first.ID] != nil || first.slot != -1 || first.endpointID != "" {
		t.Fatalf("after the Welcome: admitted %v waiting %v slot %d endpoint %q", first.admitted, room.Waiting[first.ID] != nil, first.slot, first.endpointID)
	}
	if err := h.handle(first, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("ready: %v", err)
	}
	if first.slot < 0 || held() != 2 {
		t.Fatalf("after ready: slot %d, %d held, want a slot and 2 held", first.slot, held())
	}
	for _, g := range guests[1:] {
		if g.slot != -1 || g.endpointID != "" {
			t.Fatalf("still-waiting %s holds slot %d endpoint %q", g.ID, g.slot, g.endpointID)
		}
	}
}
