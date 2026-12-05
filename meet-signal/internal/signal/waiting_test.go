package signal

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// readMsg pops one message off m's queue; it fails the test if none is
// waiting. drain first wherever earlier traffic is expected.
func readMsg(t *testing.T, m *Member) Message {
	t.Helper()
	select {
	case data := <-m.send:
		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			t.Fatal(err)
		}
		return msg
	default:
		t.Fatal("expected a queued message, found none")
		return Message{}
	}
}

const (
	testFixtureInviteID     = "AAAAAAAAAAAAAAAAAAAAAA"
	testFixtureInviteSecret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)

var testFixtureInviteRaw = func() *json.RawMessage {
	raw := json.RawMessage(fmt.Sprintf(`{"inviteId":"%s","inviteSecret":"%s"}`, testFixtureInviteID, testFixtureInviteSecret))
	return &raw
}()

func initTestInvite(r *Room) {
	if r == nil {
		return
	}
	if r.invites == nil {
		r.invites = make(map[string]*Invite)
	}
	hash := computeInviteHash(r.ID, testFixtureInviteID, testFixtureInviteSecret)
	r.invites[testFixtureInviteID] = &Invite{
		ID:         testFixtureInviteID,
		SecretHash: hash,
		CreatedAt:  time.Now(),
	}
}

func knockMsg(id, kpHash string) *Message {
	return &Message{Type: TypeKnock, Knock: &Knock{ID: kid(id), KPHash: kph(kpHash), Proof: testProof, NameCt: testNameCt, Invite: testFixtureInviteRaw}}
}

func TestKnockCreatesWaitingEntryAndRelaysVerbatimToHost(t *testing.T) {
	h := testHub()
	start := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return start }
	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	drain(bob)

	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("knock refused: %v", err)
	}

	room := h.rooms["room"]
	entry := room.Waiting["bob"]
	if entry == nil {
		t.Fatal("no waiting entry for the knocking guest")
	}
	if entry.KnockID != kid("k1") || entry.KPHash != kph("hash1") || entry.Proof != testProof || entry.NameCt != testNameCt {
		t.Fatalf("entry does not match the knock: %+v", entry)
	}
	if !entry.CreatedAt.Equal(start) {
		t.Fatalf("CreatedAt = %v, want the hub clock %v", entry.CreatedAt, start)
	}

	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "bob" {
		t.Fatalf("host relay = %q/%q, want knock/bob", relay.Type, relay.ClientID)
	}
	if relay.Knock == nil || *relay.Knock != (wellFormedKnock()) {
		t.Fatalf("knock not relayed verbatim: %+v", relay.Knock)
	}
	select {
	case data := <-bob.send:
		t.Fatalf("waiting guest received room traffic: %s", data)
	default:
	}
}

func TestKnockWithoutAHostIsClosedNoHost(t *testing.T) {
	h := testHub()
	h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(bob)
	h.rooms["room"].Host = "" // the host has left; nothing to relay to

	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("knock returned an error: %v", err)
	}
	out := readMsg(t, bob)
	if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.KnockID != kid("k1") || out.Outcome.Decision != DecisionNoHost {
		t.Fatalf("guest outcome = %+v, want outcome no-host for k1", out)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("a no-host knock leaves the connection open")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatalf("a refused knock still occupies a waiting slot: %+v", entry)
	}
}

func TestKnockWithoutAKnockIDIsAnError(t *testing.T) {
	h := testHub()
	h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	if err := h.handle(bob, &Message{Type: TypeKnock, Knock: &Knock{KPHash: "hash1"}}); err == nil {
		t.Fatal("a knock without a knockId was accepted")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("an invalid knock created a waiting entry")
	}
}

func TestKnockOverTheRoomCapIsClosedFull(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	drain(alice)
	knock := func(id string) *Member {
		t.Helper()
		m, refusal := h.register("room", id, "")
		if m == nil {
			t.Fatalf("guest %s refused at the door: %q", id, refusal)
		}
		if err := h.handle(m, knockMsg("k-"+id, "hash-"+id)); err != nil {
			t.Fatalf("knock from %s refused: %v", id, err)
		}
		return m
	}
	for _, id := range []string{"g0", "g1", "g2", "g3", "g4", "g5", "g6", "g7"} {
		knock(id)
	}
	if got := len(h.rooms["room"].Waiting); got != 8 {
		t.Fatalf("waiting set = %d, want 8", got)
	}

	ninth := knock // not reached; the 9th knock must close full
	_ = ninth
	g8, refusal := h.register("room", "g8", "")
	if g8 == nil {
		t.Fatalf("the 9th guest was refused at the door (%q); the waiting cap, not the member cap, must answer", refusal)
	}
	drain(g8)
	if err := h.handle(g8, knockMsg("k-g8", "hash-g8")); err != nil {
		t.Fatalf("the cap is an outcome, not an error: %v", err)
	}
	out := readMsg(t, g8)
	if out.Type != TypeOutcome || out.Outcome == nil || out.Outcome.Decision != DecisionFull || out.Outcome.KnockID != kid("k-g8") {
		t.Fatalf("outcome = %+v, want full for k-g8", out)
	}
	select {
	case <-g8.done:
	default:
		t.Fatal("a full knock leaves the connection open")
	}
	if got := len(h.rooms["room"].Waiting); got != 8 {
		t.Fatalf("a refused knock took a slot: waiting set = %d, want 8", got)
	}
	for i := 0; i < 8; i++ {
		if relay := readMsg(t, alice); relay.Type != TypeKnock {
			t.Fatalf("host relay %d = %q, want knock", i, relay.Type)
		}
	}
	select {
	case data := <-alice.send:
		t.Fatalf("the refused knock was relayed to the host: %s", data)
	default:
	}
}

func TestAKnockReusingALiveClientIDIsRefused(t *testing.T) {
	h := testHub()
	alice, _ := h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	drain(alice)
	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(bob, knockMsg("k2", "hash2")); err == nil {
		t.Fatal("a second knock from a waiting clientId was accepted")
	}
	entry := h.rooms["room"].Waiting["bob"]
	if entry == nil || entry.KnockID != kid("k1") || entry.KPHash != kph("hash1") {
		t.Fatalf("the second knock replaced the entry: %+v", entry)
	}
	if relay := readMsg(t, alice); relay.Type != TypeKnock {
		t.Fatalf("host relay = %q, want one knock", relay.Type)
	}
	select {
	case data := <-alice.send:
		t.Fatalf("the refused re-knock was relayed to the host: %s", data)
	default:
	}
}

func TestAnAdmittedMemberCannotKnock(t *testing.T) {
	h := testHub()
	h.register("room", "alice", "")
	bob, _ := h.register("room", "bob", "")
	bob.ready = true
	if err := h.handle(bob, knockMsg("k1", "hash1")); err == nil {
		t.Fatal("a knock from an admitted member was accepted")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("an admitted member occupies a waiting slot")
	}
}

func outcomeMsg(knockID, decision, tag string) *Message {
	return &Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: knockID, Decision: decision, Tag: tag}}
}

// waitingBob returns a room with host alice, guest bob waiting on k1, and a
// key package stored for bob. Alice is host by the first-joiner fallback.
func waitingBob(t *testing.T, h *Hub) (alice, bob *Member) {
	t.Helper()
	return waitingBobSeated(t, h, "")
}

// waitingBobCrowned is waitingBob with alice crowned by the creator token:
// her seat carries the host grace of 3.5.
func waitingBobCrowned(t *testing.T, h *Hub) (alice, bob *Member) {
	t.Helper()
	return waitingBobSeated(t, h, "tok")
}

func waitingBobSeated(t *testing.T, h *Hub, hostToken string) (alice, bob *Member) {
	t.Helper()
	alice, _ = h.register("room", "alice", hostToken)
	bob, _ = h.register("room", "bob", "")
	drain(alice)
	drain(bob)
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	drain(alice) // the knock relay
	return alice, bob
}

func TestOnlyTheHostMayDecide(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)
	carol, _ := h.register("room", "carol", "")

	if err := h.handle(carol, outcomeMsg(kid("k1"), DecisionDenied, "tag")); err == nil {
		t.Fatal("a non-host decision was accepted")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry == nil {
		t.Fatal("a non-host decision freed the waiting slot")
	}
	if got := h.rooms["room"].KeyPackages["bob"]; got != "a2V5" {
		t.Fatal("a non-host decision deleted the key package")
	}
	select {
	case data := <-bob.send:
		t.Fatalf("a non-host decision reached the guest: %s", data)
	default:
	}
	select {
	case <-bob.done:
		t.Fatal("a non-host decision closed the guest connection")
	default:
	}
	_ = alice
}

func TestDeniedClosesTheEntryAndDeletesTheKeyPackage(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), DecisionDenied, "tag-deny")); err != nil {
		t.Fatal(err)
	}
	out := readMsg(t, bob)
	if out.Type != TypeOutcome || out.Outcome == nil {
		t.Fatalf("guest received %+v, want an outcome", out)
	}
	if *out.Outcome != (Outcome{KnockID: kid("k1"), Decision: DecisionDenied, Tag: "tag-deny"}) {
		t.Fatalf("outcome not relayed verbatim: %+v", out.Outcome)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("a denied guest is still connected")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("a denied knock still occupies a waiting slot")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("a denied knock kept its key package")
	}
}

func TestPasswordClosesLikeDenied(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), DecisionPassword, "tag-pw")); err != nil {
		t.Fatal(err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionPassword || out.Outcome.Tag != "tag-pw" {
		t.Fatalf("outcome = %+v, want password with the host's tag", out.Outcome)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("a password-rejected guest is still connected")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("a password-rejected knock still occupies a waiting slot")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("a password-rejected knock kept its key package")
	}
}

func TestIncompatibleClientClosesWithoutSpendingPasswordRetryBudget(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), DecisionIncompatibleClient, "tag-incompatible")); err != nil {
		t.Fatal(err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionIncompatibleClient || out.Outcome.Tag != "tag-incompatible" {
		t.Fatalf("outcome = %+v, want incompatible-client with the host's tag", out.Outcome)
	}
	if got := len(h.rooms["room"].passwordFails); got != 0 {
		t.Fatalf("password failures = %d, want 0", got)
	}
	if h.rooms["room"].Waiting["bob"] != nil {
		t.Fatal("an incompatible client kept its waiting slot")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("an incompatible client kept its key package")
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("an incompatible client is still connected")
	}
}

func TestNotNowKeepsTheGuestWaitingAndHidden(t *testing.T) {
	h := testHub()
	start := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return start }
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), DecisionNotNow, "tag-nn")); err != nil {
		t.Fatal(err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionNotNow || out.Outcome.Tag != "tag-nn" {
		t.Fatalf("outcome = %+v, want not-now with the host's tag", out.Outcome)
	}
	select {
	case <-bob.done:
		t.Fatal("a not-now guest was disconnected")
	default:
	}
	entry := h.rooms["room"].Waiting["bob"]
	if entry == nil {
		t.Fatal("a not-now knock lost its waiting slot")
	}
	if !entry.HiddenUntil.Equal(start.Add(60 * time.Second)) {
		t.Fatalf("HiddenUntil = %v, want 60 s from the decision", entry.HiddenUntil)
	}
}

func TestADecisionForAnUnknownKnockIsIgnored(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k-ghost"), DecisionDenied, "tag")); err != nil {
		t.Fatalf("answering a withdrawn knock is not an error: %v", err)
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry == nil {
		t.Fatal("a decision for another knock freed this slot")
	}
	if got := h.rooms["room"].KeyPackages["bob"]; got != "a2V5" {
		t.Fatal("a decision for another knock deleted this key package")
	}
	select {
	case data := <-bob.send:
		t.Fatalf("the guest was told about another knock's decision: %s", data)
	default:
	}
}

func TestAnInvalidDecisionIsAnError(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), "maybe", "tag")); err == nil {
		t.Fatal("an invalid decision was accepted")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry == nil {
		t.Fatal("an invalid decision freed the slot")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; !ok {
		t.Fatal("an invalid decision deleted the key package")
	}
	select {
	case <-bob.done:
		t.Fatal("an invalid decision closed the guest")
	default:
	}
}

func TestPasswordRetryBudgetIsFivePerMinuteForTheRoom(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, _ := h.register("room", "alice", "")

	knockAs := func(id string) *Member {
		t.Helper()
		m, _ := h.register("room", id, "")
		if err := h.handle(m, knockMsg("k-"+id, "hash-"+id)); err != nil {
			t.Fatalf("knock from %s refused: %v", id, err)
		}
		return m
	}
	// Five password rejections in the room inside the window.
	for i := 0; i < 5; i++ {
		id := "a" + string(rune('0'+i))
		m := knockAs(id)
		if err := h.handle(alice, outcomeMsg(kid("k-"+id), DecisionPassword, "tag")); err != nil {
			t.Fatal(err)
		}
		drain(m) // the password outcome
	}
	drain(alice)

	// The sixth knock is refused server-side: it never reaches the host and
	// no slot is taken.
	a6, _ := h.register("room", "a6", "")
	drain(a6)
	if err := h.handle(a6, knockMsg("k-a6", "hash-a6")); err != nil {
		t.Fatalf("the budget refusal is an outcome, not an error: %v", err)
	}
	out := readMsg(t, a6)
	if out.Outcome == nil || out.Outcome.Decision != DecisionPassword || out.Outcome.Tag != "" {
		t.Fatalf("outcome = %+v, want a server-said (untagged) password", out.Outcome)
	}
	select {
	case <-a6.done:
	default:
		t.Fatal("an over-budget knock leaves the connection open")
	}
	if entry := h.rooms["room"].Waiting["a6"]; entry != nil {
		t.Fatal("an over-budget knock took a waiting slot")
	}
	select {
	case data := <-alice.send:
		t.Fatalf("an over-budget knock was relayed to the host: %s", data)
	default:
	}

	// After the window slides the budget is spent no longer. The budget is the
	// room's: the server cannot tell one caller from another, so it has no
	// per-caller budget to keep.
	now = now.Add(61 * time.Second)
	knockAs("a7")
}

func TestWaitingEntryExpiresAfterTenMinutes(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	_, bob := waitingBob(t, h)

	now = now.Add(10*time.Minute - time.Second)
	h.Sweep()
	if h.rooms["room"].Waiting["bob"] == nil {
		t.Fatal("the entry expired before 10 minutes")
	}

	now = now.Add(time.Second)
	h.Sweep()
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionExpired || out.Outcome.KnockID != kid("k1") || out.Outcome.Tag != "" {
		t.Fatalf("outcome = %+v, want a server-said expired for k1", out.Outcome)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("an expired guest is still connected")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("an expired knock still occupies a waiting slot")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("an expired knock kept its key package")
	}
}

func TestActivitySweepsExpiredEntries(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	_, bob := waitingBob(t, h)

	now = now.Add(10 * time.Minute)
	carol, _ := h.register("room", "carol", "")
	if err := h.handle(carol, knockMsg("k2", "hash2")); err != nil {
		t.Fatal(err)
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionExpired {
		t.Fatalf("outcome = %+v, want expired once the hub next acted", out.Outcome)
	}
	if h.rooms["room"].Waiting["bob"] != nil {
		t.Fatal("the expired entry survived the next knock")
	}
	if h.rooms["room"].Waiting["carol"] == nil {
		t.Fatal("the fresh knock was swept with the expired one")
	}
}

func TestNotNowKnockIsShownAgainAfterSixtySeconds(t *testing.T) {
	h := testHub()
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, bob := waitingBob(t, h)

	if err := h.handle(alice, outcomeMsg(kid("k1"), DecisionNotNow, "tag-nn")); err != nil {
		t.Fatal(err)
	}
	drain(bob) // the not-now outcome

	now = now.Add(59 * time.Second)
	h.Sweep()
	select {
	case data := <-alice.send:
		t.Fatalf("a hidden knock was shown again early: %s", data)
	default:
	}

	now = now.Add(2 * time.Second)
	h.Sweep()
	relay := readMsg(t, alice)
	if relay.Type != TypeKnock || relay.ClientID != "bob" {
		t.Fatalf("re-shown relay = %q/%q, want knock/bob", relay.Type, relay.ClientID)
	}
	if relay.Knock == nil || *relay.Knock != (wellFormedKnock()) {
		t.Fatalf("re-shown knock not verbatim: %+v", relay.Knock)
	}
	entry := h.rooms["room"].Waiting["bob"]
	if entry == nil {
		t.Fatal("a re-shown knock lost its slot")
	}
	if !entry.HiddenUntil.IsZero() {
		t.Fatal("a re-shown knock is still marked hidden")
	}
	select {
	case <-bob.done:
		t.Fatal("the guest was disconnected by the re-show")
	default:
	}

	// A cleared HiddenUntil does not re-show again.
	h.Sweep()
	select {
	case data := <-alice.send:
		t.Fatalf("the knock was shown a third time: %s", data)
	default:
	}
}

func TestAWaitingGuestsDepartureIsNotAnnounced(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	h.unregister(bob)
	// The room hears nothing: only the host, who listed the knock, is told it
	// is withdrawn. The entry goes with the connection; nothing is kept to
	// match a later re-knock to it.
	got := collectMsgs(alice)
	if len(got) != 1 || got[0].Type != TypeKnockWithdrawn || got[0].ClientID != "bob" {
		t.Fatalf("the host got %+v at a waiting guest's departure, want one knock-withdrawn for bob", got)
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("a dropped guest's knock outlived its connection")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("a dropped connection kept its key package")
	}
}

func TestAWaitingGuestCannotBecomeReady(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)

	if err := h.handle(bob, &Message{Type: TypeReady}); err == nil {
		t.Fatal("a waiting guest announced ready")
	}
	if bob.ready {
		t.Fatal("a waiting guest became ready")
	}
	select {
	case data := <-alice.send:
		t.Fatalf("a hidden guest was announced to the room: %s", data)
	default:
	}
}

func TestAWaitingGuestCannotJoinMedia(t *testing.T) {
	h := testHub()
	_, bob := waitingBob(t, h)

	if err := h.handle(bob, &Message{Type: TypeMediaJoin}); err == nil {
		t.Fatal("a waiting guest joined media")
	}
	if bob.endpointID != "" {
		t.Fatal("a waiting guest holds a media endpoint")
	}
}

func TestAWaitingGuestReceivesNoRoomTraffic(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)
	carol, _ := h.register("room", "carol", "")
	drain(carol)
	alice.ready = true
	carol.ready = true

	if err := h.handle(alice, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err != nil {
		t.Fatal(err)
	}
	if msg := readMsg(t, carol); msg.Type != TypeMLSCommit {
		t.Fatalf("admitted member got %q, want the commit", msg.Type)
	}
	select {
	case data := <-bob.send:
		t.Fatalf("MLS traffic reached a waiting guest: %s", data)
	default:
	}

	// Presence does not leak into the waiting set either.
	dave, _ := h.register("room", "dave", "")
	h.rooms["room"].KeyPackages["dave"] = "a2V5"
	if err := h.handle(dave, &Message{Type: TypeReady}); err != nil {
		t.Fatal(err)
	}
	select {
	case data := <-bob.send:
		t.Fatalf("presence reached a waiting guest: %s", data)
	default:
	}
}

func TestAWaitingGuestCannotSendMLSInAHostlessRoom(t *testing.T) {
	h := testHub()
	_, bob := waitingBob(t, h)
	h.rooms["room"].Host = "" // frozen room: any member may commit (owner decision), but a waiting guest is not a member yet

	if err := h.handle(bob, &Message{Type: TypeMLSCommit, Data: "Y29tbWl0"}); err == nil {
		t.Fatal("a waiting guest sent an MLS commit")
	}
	if got := h.rooms["room"].MLSSeq; got != 0 {
		t.Fatalf("a waiting guest's commit was relayed: seq = %d", got)
	}
	if err := h.handle(bob, &Message{Type: TypeMLSWelcome, To: "alice", Data: "d2VsY29tZQ=="}); err == nil {
		t.Fatal("a waiting guest sent a Welcome")
	}
}

func TestAWaitingGuestCannotReadKeyPackages(t *testing.T) {
	h := testHub()
	_, bob := waitingBob(t, h)

	req := httptest.NewRequest("GET", "/api/rooms/room/keypackages", nil)
	req.Header.Set("Authorization", "Bearer "+bob.token)
	rec := httptest.NewRecorder()
	h.ServeKeyPackages(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("key-package read by a waiting guest = %d, want 403", rec.Code)
	}
}

func TestWelcomeAdmitsTheWaitingGuest(t *testing.T) {
	h := testHub()
	alice, bob := waitingBob(t, h)
	alice.ready = true

	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "bob", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatal(err)
	}
	if msg := readMsg(t, bob); msg.Type != TypeMLSWelcome {
		t.Fatalf("guest got %q, want the Welcome", msg.Type)
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("an admitted guest is still in the waiting set")
	}
	// Admission lifts the restrictions: ready now announces the guest.
	drain(alice)
	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("an admitted guest could not announce ready: %v", err)
	}
	if msg := readMsg(t, alice); msg.Type != TypeMemberJoined || msg.ClientID != "bob" {
		t.Fatalf("host got %+v, want member-joined for bob", msg)
	}
}

func TestHostGraceRetainsTheSeatAndReclaimsWithTheSessionToken(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, bob := waitingBobCrowned(t, h)
	session := alice.token // the host session token issued at joined (3.5)

	h.unregister(alice)
	room := h.rooms["room"]
	if room == nil {
		t.Fatal("the room was torn down while the host was in grace")
	}
	if room.Host != "alice" {
		t.Fatalf("Host = %q inside the grace; the seat is retained and never rotates", room.Host)
	}
	select {
	case data := <-bob.send:
		t.Fatalf("waiting guests were told the host left during the grace: %s", data)
	default:
	}

	// A knock during the grace is accepted and held for the returning host.
	carol, _ := h.register("room", "carol", "")
	if err := h.handle(carol, knockMsg("k2", "hash2")); err != nil {
		t.Fatalf("a knock during the host grace was refused: %v", err)
	}

	now = now.Add(30 * time.Second)
	back, refusal := h.registerWithSession("room", "alice", "", session)
	if back == nil {
		t.Fatalf("the host's reclaim inside the grace was refused: %q", refusal)
	}
	if room.Host != "alice" {
		t.Fatalf("Host = %q after the reclaim", room.Host)
	}
	if !room.HostGoneAt.IsZero() {
		t.Fatal("the grace is still running after the reclaim")
	}
	if back.token == session {
		t.Fatal("the reclaim did not issue a fresh session token")
	}
	first := readMsg(t, back)
	if first.Type != TypeJoined || first.Token != back.token {
		t.Fatalf("reclaim snapshot = %+v, want joined with the fresh token", first)
	}
	got := map[string]string{}
	for i := 0; i < 2; i++ {
		relay := readMsg(t, back)
		if relay.Type != TypeKnock || relay.Knock == nil {
			t.Fatalf("relay = %+v, want the held knocks", relay)
		}
		got[relay.Knock.ID] = relay.ClientID
	}
	if got[kid("k1")] != "bob" || got[kid("k2")] != "carol" {
		t.Fatalf("re-relayed knocks = %v, want k1/bob and k2/carol", got)
	}
}

func TestHostReclaimRequiresTheSessionToken(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, _ := h.register("room", "alice", "tok")
	h.unregister(alice)

	if m, _ := h.registerWithSession("room", "alice", "", "wrong-token"); m != nil {
		t.Fatal("a wrong session token took the host seat")
	}
	if m, _ := h.registerWithSession("room", "alice", "", ""); m != nil {
		t.Fatal("a missing session token took the host seat")
	}
	if room := h.rooms["room"]; room.Host != "alice" {
		t.Fatalf("Host = %q after failed reclaims", room.Host)
	}
	// The failed guesses did not spend the seat: the real token still works.
	if m, refusal := h.registerWithSession("room", "alice", "", alice.token); m == nil {
		t.Fatalf("the host's own reclaim was refused: %q", refusal)
	}
}

func TestHostGraceLapseAnswersWaitingGuestsNoHost(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, bob := waitingBobCrowned(t, h)
	h.unregister(alice)

	now = now.Add(44 * time.Second)
	h.Sweep()
	if room := h.rooms["room"]; room.Host != "alice" {
		t.Fatalf("Host = %q before the grace lapsed", room.Host)
	}

	now = now.Add(2 * time.Second)
	h.Sweep()
	room := h.rooms["room"]
	if room.Host != "" {
		t.Fatalf("Host = %q after the grace lapsed", room.Host)
	}
	if room.hostClaimed {
		t.Fatal("hostClaimed must be false after the grace lapses")
	}
	out := readMsg(t, bob)
	if out.Outcome == nil || out.Outcome.Decision != DecisionNoHost || out.Outcome.KnockID != kid("k1") || out.Outcome.Tag != "" {
		t.Fatalf("outcome = %+v, want a server-said no-host for k1", out.Outcome)
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("a waiting guest survived the freeze")
	}
	if entry := room.Waiting["bob"]; entry != nil {
		t.Fatal("a frozen room kept a waiting entry")
	}
	if _, ok := room.KeyPackages["bob"]; ok {
		t.Fatal("a frozen room kept the guest's key package")
	}
}

func TestHostGraceLapseWithNoMembersClosesTheRoom(t *testing.T) {
	h := hostHub(t)
	now := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return now }
	alice, _ := h.register("room", "alice", "tok")
	h.unregister(alice)
	if h.rooms["room"] == nil {
		t.Fatal("the room was torn down while the host was in grace")
	}

	now = now.Add(46 * time.Second)
	h.Sweep()
	if h.rooms["room"] != nil {
		t.Fatal("an empty room outlived the host grace")
	}
}

func TestHostReclaimOverTheWebSocket(t *testing.T) {
	h := testHub()
	h.SetRegistry(&hostRegistry{token: "tok"})
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	dial := func(query string) *websocket.Conn {
		t.Helper()
		c, _ := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=demo&"+query, nil)
		return c
	}

	alice := dial("clientId=alice&creatorToken=tok")
	alice.SetReadDeadline(time.Now().Add(3 * time.Second))
	var joined Message
	if err := alice.ReadJSON(&joined); err != nil {
		t.Fatal(err)
	}
	token := joined.Token
	alice.Close()

	// Wait for the server to notice the drop and start the grace.
	deadline := time.Now().Add(3 * time.Second)
	for {
		h.mu.Lock()
		gone := !h.rooms["demo"].HostGoneAt.IsZero()
		h.mu.Unlock()
		if gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the host grace never started")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// An impostor with the host's clientId but no token is refused.
	if impostor, _, err := dialCore("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=demo&clientId=alice", nil); err == nil {
		impostor.SetReadDeadline(time.Now().Add(3 * time.Second))
		var msg Message
		if err := impostor.ReadJSON(&msg); err == nil && msg.Type == TypeJoined {
			t.Fatal("the host seat was taken without the session token")
		}
		impostor.Close()
	}

	back := dial("clientId=alice&sessionToken=" + token)
	defer back.Close()
	back.SetReadDeadline(time.Now().Add(3 * time.Second))
	var rejoined Message
	if err := back.ReadJSON(&rejoined); err != nil {
		t.Fatalf("the host's reclaim was refused: %v", err)
	}
	if rejoined.Type != TypeJoined {
		t.Fatalf("reclaim got %q, want joined", rejoined.Type)
	}
	h.mu.Lock()
	room := h.rooms["demo"]
	host, grace := room.Host, room.HostGoneAt
	h.mu.Unlock()
	if host != "alice" || !grace.IsZero() {
		t.Fatalf("Host = %q, grace running = %v; want alice back in the seat", host, !grace.IsZero())
	}
}

// Admission reads the hub's Limits.Admit, not a package constant (P-S D1
// item 1): the admitted cap and the connection ceiling are limits values.
func TestAdmittedCapReadsLimitsAdmit(t *testing.T) {
	h := testHub()
	h.limits.Admit = 3
	for _, id := range []string{"alice", "g1", "g2"} {
		m, _ := h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s ready failed: %v", id, err)
		}
	}
	fourth, _ := h.register("room", "g3", "")
	h.rooms["room"].KeyPackages["g3"] = "a2V5"
	if err := h.handle(fourth, &Message{Type: TypeReady}); err == nil {
		t.Fatal("a fourth admission was accepted with Limits.Admit = 3")
	}
	h.unregister(fourth)
	// The connection ceiling reads the same limits value: 3 admitted + 8 waiting.
	for _, id := range []string{"w0", "w1", "w2", "w3", "w4", "w5", "w6", "w7"} {
		if _, refusal := h.register("room", id, ""); refusal != "" {
			t.Fatalf("connection %s under the ceiling refused: %q", id, refusal)
		}
	}
	if m, _ := h.register("room", "over", ""); m != nil {
		t.Fatal("a 12th connection was accepted with Limits.Admit = 3")
	}
}

// readyEight admits eight direct joiners (alice the host plus seven), each
// announced ready. It pins the admitted cap at the pre-P-S value so the
// full-room tests fill the room at eight; the cap is 50 at DefaultLimits.
func readyEight(t *testing.T, h *Hub) (alice *Member) {
	t.Helper()
	h.limits.Admit = 8
	alice, _ = h.register("room", "alice", "")
	ids := []string{"alice", "g1", "g2", "g3", "g4", "g5", "g6", "g7"}
	for _, id := range ids {
		m := alice
		if id != "alice" {
			m, _ = h.register("room", id, "")
		}
		if m == nil {
			t.Fatalf("%s was refused at the door under the admitted cap", id)
		}
		h.rooms["room"].KeyPackages[id] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s could not announce ready: %v", id, err)
		}
	}
	return alice
}

func TestNinthDirectJoinCannotAnnounceReady(t *testing.T) {
	h := testHub()
	readyEight(t, h)

	ninth, refusal := h.register("room", "g9", "")
	if ninth == nil {
		t.Fatalf("the connection itself is under the ceiling; refusal %q must come at admission, not the door", refusal)
	}
	h.rooms["room"].KeyPackages["g9"] = "a2V5"
	if err := h.handle(ninth, &Message{Type: TypeReady}); err == nil {
		t.Fatal("a ninth admission was accepted")
	}
	// Refused with nothing left behind: no member, no slot, no key package.
	h.unregister(ninth) // the closed connection's cleanup
	room := h.rooms["room"]
	if got := len(room.Members); got != 8 {
		t.Fatalf("members = %d, want 8", got)
	}
	if _, ok := room.KeyPackages["g9"]; ok {
		t.Fatal("a refused admission kept its key package")
	}
	for id, m := range room.Members {
		if m.slot < 0 || m.slot >= h.limits.MediaSlots {
			t.Fatalf("member %s holds slot %d, outside the media slots", id, m.slot)
		}
	}
}

func TestFullRoomWelcomeDoesNotAdmit(t *testing.T) {
	h := testHub()
	alice := readyEight(t, h)

	// bob connects under the waiting ceiling and knocks.
	bob, _ := h.register("room", "bob", "")
	h.rooms["room"].KeyPackages["bob"] = "a2V5"
	if err := h.handle(bob, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	drain(alice)
	drain(bob)

	// The host's fetch consumed the KeyPackage before sending the Welcome.
	delete(h.rooms["room"].KeyPackages, "bob")
	// The refusal ends this knock with a server-said full outcome.
	if err := h.handle(alice, &Message{Type: TypeMLSWelcome, To: "bob", Data: "d2VsY29tZQ=="}); err == nil {
		t.Fatal("a Welcome into a full room was accepted")
	}
	if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
		t.Fatal("a refused Welcome left the guest waiting")
	}
	if got := readMsg(t, bob); got.Type != TypeOutcome || got.Outcome == nil || got.Outcome.Decision != DecisionFull || got.Outcome.Tag != "" {
		t.Fatal("the guest did not receive server-said full")
	}
	if _, ok := h.rooms["room"].KeyPackages["bob"]; ok {
		t.Fatal("the consumed KeyPackage reappeared")
	}
	select {
	case <-bob.done:
	default:
		t.Fatal("a refused Welcome did not close the guest")
	}
}

func TestFullRoomStillAcceptsKnocksUpToTheWaitingCap(t *testing.T) {
	h := testHub()
	readyEight(t, h)
	room := h.rooms["room"]

	for _, id := range []string{"w0", "w1", "w2", "w3", "w4", "w5", "w6", "w7"} {
		m, refusal := h.register("room", id, "")
		if m == nil {
			t.Fatalf("waiting connection %s refused at the door: %q", id, refusal)
		}
		if err := h.handle(m, knockMsg("k-"+id, "hash-"+id)); err != nil {
			t.Fatalf("knock from %s refused though the waiting cap is separate: %v", id, err)
		}
	}
	if got := len(room.Waiting); got != 8 {
		t.Fatalf("waiting set = %d, want 8", got)
	}
	// Every waiting connection holds no media slot; every admitted member's
	// slot is unique and inside the media array.
	seen := map[int]string{}
	for id, m := range room.Members {
		if room.Waiting[id] != nil {
			if m.slot != -1 {
				t.Fatalf("waiting member %s holds media slot %d", id, m.slot)
			}
			continue
		}
		if m.slot < 0 || m.slot >= h.limits.MediaSlots {
			t.Fatalf("admitted member %s holds slot %d, outside the media slots", id, m.slot)
		}
		if other, taken := seen[m.slot]; taken {
			t.Fatalf("members %s and %s share slot %d", other, id, m.slot)
		}
		seen[m.slot] = id
	}

	// The waiting ceiling is separate: a 17th connection is refused.
	m, refusal := h.register("room", "w8", "")
	if m != nil {
		t.Fatal("a 17th connection was admitted")
	}
	if refusal == "" {
		t.Fatal("a 17th connection was refused without a reason")
	}
}

func TestIdleNinthDoesNotBlockReadyParticipant(t *testing.T) {
	h := testHub()
	h.limits.Admit = 8 // the pre-P-S cap: this test fills the room at eight
	// Register 8 members but only make 7 ready. The 8th is idle (connected
	// but not ready). The admitted cap is 8.
	_, _ = h.register("room", "alice", "")
	ids := []string{"alice", "g1", "g2", "g3", "g4", "g5", "g6", "g7"}
	for _, id := range ids[1:] {
		m, _ := h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
		if id != "g7" { // g7 stays idle
			if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
				t.Fatalf("%s could not announce ready: %v", id, err)
			}
		}
	}
	// At this point: 7 ready, 1 idle (g7), admittedCount should be 7.

	// Now an idle ninth connection (g8) joins but does NOT ready.
	ninth, _ := h.register("room", "g8", "")
	_ = ninth

	// The earlier ready participant (g1) should still be able to ready
	// (though it's already ready). Let's test that a NEW ready participant
	// (g9) can still ready - the idle g7 and g8 should not count.
	g9, _ := h.register("room", "g9", "")
	h.rooms["room"].KeyPackages["g9"] = "a2V5"
	if err := h.handle(g9, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("g9 should be able to ready (idle g7 and g8 don't count): %v", err)
	}
	// Now g9 is ready. g7 is still idle. Total ready = 8.

	// g7 now tries to ready - this should succeed as it's the 8th ready.
	if err := h.handle(h.rooms["room"].Members["g7"], &Message{Type: TypeReady}); err != nil {
		t.Fatalf("g7 should be able to ready as the 8th: %v", err)
	}

	// Now all 8 admitted slots are used by ready members.
	// A 10th connection that tries to ready should be refused.
	g10, _ := h.register("room", "g10", "")
	h.rooms["room"].KeyPackages["g10"] = "a2V5"
	if err := h.handle(g10, &Message{Type: TypeReady}); err == nil {
		t.Fatal("10th ready participant should be refused")
	}
}

func TestIdleNinthConnectionDoesNotBlockAnEarlierReady(t *testing.T) {
	h := testHub()
	h.limits.Admit = 8 // the pre-P-S cap: this test fills the room at eight
	// Register nine direct connections with key packages. None ready.
	// This is the exact reproduction from the directive.
	for _, id := range []string{"c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"} {
		_, _ = h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
	}
	// First connection's ready must succeed (admitted count = 0).
	if err := h.handle(h.rooms["room"].Members["c1"], &Message{Type: TypeReady}); err != nil {
		t.Fatalf("c1 ready should succeed: %v", err)
	}
	// Connections 2-8 ready.
	for _, id := range []string{"c2", "c3", "c4", "c5", "c6", "c7", "c8"} {
		if err := h.handle(h.rooms["room"].Members[id], &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s ready should succeed: %v", id, err)
		}
	}
	// Ninth connection's ready is refused.
	if err := h.handle(h.rooms["room"].Members["c9"], &Message{Type: TypeReady}); err == nil {
		t.Fatal("c9 ready should be refused")
	}
}

func TestWelcomeAcceptedWithIdleDirectConnections(t *testing.T) {
	h := testHub()
	h.limits.Admit = 8 // the pre-P-S cap: this test fills the room at eight
	// 7 direct connections, all ready.
	for _, id := range []string{"c1", "c2", "c3", "c4", "c5", "c6", "c7"} {
		m, _ := h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s ready failed: %v", id, err)
		}
	}
	// Add 2 more idle direct connections (they don't count toward admitted cap).
	for _, id := range []string{"c8", "c9"} {
		_, _ = h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
	}
	// A waiting guest knocks.
	waiter, _ := h.register("room", "waiter", "")
	h.rooms["room"].KeyPackages["waiter"] = "a2V5"
	if err := h.handle(waiter, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	// Host (c1) sends Welcome to waiter. Should be accepted despite idle c8, c9.
	if err := h.handle(h.rooms["room"].Members["c1"], &Message{Type: TypeMLSWelcome, To: "waiter", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatalf("Welcome to waiter should be accepted: %v", err)
	}
	// Waiter is now admitted (counts as 8th).
	if h.rooms["room"].Waiting["waiter"] != nil {
		t.Fatal("waiter should be admitted by the Welcome")
	}
	if m := h.rooms["room"].Members["waiter"]; !m.admitted {
		t.Fatal("waiter should have admitted=true after Welcome")
	}
	// Now the room is at cap (8 admitted). Another Welcome would be refused.
	waiter2, _ := h.register("room", "waiter2", "")
	h.rooms["room"].KeyPackages["waiter2"] = "a2V5"
	if err := h.handle(waiter2, knockMsg("k2", "hash2")); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(h.rooms["room"].Members["c1"], &Message{Type: TypeMLSWelcome, To: "waiter2", Data: "d2VsY29tZQ=="}); err == nil {
		t.Fatal("second Welcome should be refused when at admitted cap")
	}
	if h.rooms["room"].Waiting["waiter2"] != nil {
		t.Fatal("waiter2 should leave waiting after refused Welcome")
	}
}

// A guest the Welcome admitted already counts against the admitted cap, so
// its own ready must not be refused for filling the seat it holds.
func TestWelcomedGuestFillingLastSeatCanReady(t *testing.T) {
	h := testHub()
	for _, id := range []string{"c1", "c2", "c3", "c4", "c5", "c6", "c7"} {
		m, _ := h.register("room", id, "")
		h.rooms["room"].KeyPackages[id] = "a2V5"
		if err := h.handle(m, &Message{Type: TypeReady}); err != nil {
			t.Fatalf("%s ready failed: %v", id, err)
		}
	}
	waiter, _ := h.register("room", "waiter", "")
	h.rooms["room"].KeyPackages["waiter"] = "a2V5"
	if err := h.handle(waiter, knockMsg("k1", "hash1")); err != nil {
		t.Fatal(err)
	}
	if err := h.handle(h.rooms["room"].Members["c1"], &Message{Type: TypeMLSWelcome, To: "waiter", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatalf("Welcome to waiter should be accepted: %v", err)
	}
	if err := h.handle(waiter, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("welcomed guest in the last seat should ready: %v", err)
	}
	if h.rooms["room"].Members["waiter"] != waiter || !waiter.ready {
		t.Fatal("welcomed guest should be a ready member")
	}
	if waiter.slot < 0 || waiter.slot >= h.limits.MediaSlots {
		t.Fatalf("welcomed guest slot %d outside the media slots", waiter.slot)
	}
}
