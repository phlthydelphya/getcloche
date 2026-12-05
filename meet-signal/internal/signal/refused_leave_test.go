package signal

// REFUSED-LEAVE-1: a connection the host's Welcome has admitted can never
// again have a knock accepted into the knock pipeline (B1, B3), and its
// departure is always announced with exactly one member-left (B2). The
// never-admitted refusal stays silent and the ordinary flow is unchanged (B4).
//
// Every checked assertion's failure message starts with its label (T1-ERR and
// so on); every setup failure starts with SETUP-. The refusal form ruled for an
// admitted connection's knock is an error with the connection left open (D1).

import (
	"fmt"
	"testing"
	"time"
)

// rlKey is the caller key of the connection under test: documentation range
// (RFC 5737), a synthetic identity.
const rlKey = "192.0.2.1"

type rlWorld struct {
	t    *testing.T
	h    *Hub
	now  time.Time
	host *Member
	obs  *Member
}

// newRLWorld builds a room with a ready host and a ready observer.
func newRLWorld(t *testing.T, requireHostToken bool) *rlWorld {
	t.Helper()
	h := hostHub(t)
	h.RequireHostToken = requireHostToken
	fakeScheduler(h)
	w := &rlWorld{t: t, h: h, now: time.Date(2026, 10, 19, 12, 0, 0, 0, time.UTC)}
	h.now = func() time.Time { return w.now }
	host, refusal := h.registerWithSession("room", "host", "tok", "")
	if host == nil {
		t.Fatalf("SETUP-HOST: the host was refused at the door: %q", refusal)
	}
	w.host = host
	w.ready(host)
	w.obs = w.enter("obs", "192.0.2.9")
	w.knock(w.obs)
	w.welcome(w.obs)
	w.ready(w.obs)
	return w
}

func (w *rlWorld) room() *Room { return w.h.rooms["room"] }

func (w *rlWorld) enter(id, key string) *Member {
	w.t.Helper()
	m, refusal := w.h.registerWithSession("room", id, "", "")
	if m == nil {
		w.t.Fatalf("SETUP-ENTER: %s was refused at the door: %q", id, refusal)
	}
	return m
}

func (w *rlWorld) ready(m *Member) {
	w.t.Helper()
	w.room().KeyPackages[m.ID] = "a2V5"
	if err := w.h.handle(m, &Message{Type: TypeReady}); err != nil {
		w.t.Fatalf("SETUP-READY: %s ready was refused: %v", m.ID, err)
	}
}

// knock advances the fake clock by one room refill, so the join budget does
// not interfere, and sends an ordinary valid knock.
func (w *rlWorld) knock(m *Member) {
	w.t.Helper()
	w.now = w.now.Add(roomJoinRefill)
	if err := w.h.handle(m, knockMsg("k-"+m.ID, "hash-"+m.ID)); err != nil {
		w.t.Fatalf("SETUP-KNOCK: %s knock was refused: %v", m.ID, err)
	}
}

// welcome has the host admit a waiting guest.
func (w *rlWorld) welcome(m *Member) {
	w.t.Helper()
	if err := w.h.handle(w.host, &Message{Type: TypeMLSWelcome, To: m.ID, Data: "d2VsY29tZQ=="}); err != nil {
		w.t.Fatalf("SETUP-WELCOME: the welcome to %s was refused: %v", m.ID, err)
	}
	if !m.admitted || w.room().Waiting[m.ID] != nil {
		w.t.Fatalf("SETUP-WELCOME: %s is not admitted by the Welcome (admitted=%v)", m.ID, m.admitted)
	}
}

// admitGuest enters, knocks and is Welcomed; the guest has not sent ready.
func (w *rlWorld) admitGuest(id, key string) *Member {
	w.t.Helper()
	g := w.enter(id, key)
	w.knock(g)
	w.welcome(g)
	return g
}

func (w *rlWorld) stopped(m *Member) bool {
	select {
	case <-m.done:
		return true
	default:
		return false
	}
}

// msgs drains and decodes m's queue; a nil member is a setup error.
func (w *rlWorld) msgs(m *Member) []Message {
	w.t.Helper()
	if m == nil {
		w.t.Fatalf("SETUP-NILMEMBER: msgs called with a nil member")
	}
	return messagesOf(w.t, m)
}

func (w *rlWorld) drainAll() {
	w.t.Helper()
	w.msgs(w.host)
	w.msgs(w.obs)
}

func rlCount(msgs []Message, typ, id string) int {
	n := 0
	for _, msg := range msgs {
		if msg.Type == typ && msg.ClientID == id {
			n++
		}
	}
	return n
}

func rlAny(msgs []Message, typ string) bool {
	for _, msg := range msgs {
		if msg.Type == typ {
			return true
		}
	}
	return false
}

// rlCounts is what a refused or ignored knock must leave untouched.
type rlCounts struct {
	admitted int
	fails    int
	room     joinBudget
}

// snapshot copies the door and join-budget state of the caller key; it copies
// the bucket values, not the pointers.
func (w *rlWorld) snapshot() rlCounts {
	w.h.mu.Lock()
	defer w.h.mu.Unlock()
	room := w.room()
	return rlCounts{
		admitted: admittedCount(room),
		fails:    len(room.passwordFails),
		room:     room.joinRoom,
	}
}

// spendJoinBudget empties the room's join bucket at the current time.
func (w *rlWorld) spendJoinBudget() {
	w.h.mu.Lock()
	defer w.h.mu.Unlock()
	for i := 0; i < w.h.limits.Admit; i++ {
		w.room().joinRoom.spend(w.now, w.h.limits.Admit, roomJoinRefill)
	}
}

// fillLobby fills the room's waiting set to its cap with entries of their own.
func (w *rlWorld) fillLobby() {
	w.h.mu.Lock()
	defer w.h.mu.Unlock()
	for i := len(w.room().Waiting); i < maxWaitingPerRoom; i++ {
		id := fmt.Sprintf("lobby%d", i)
		w.room().Waiting[id] = &WaitingEntry{ClientID: id, KnockID: kid("kl" + id), CreatedAt: w.now}
	}
}

func TestRefusedLeaveReKnockAfterWelcomeHasNoEffect(t *testing.T) {
	for _, sub := range []string{"a_join_budget", "b_lobby_cap", "c_invalid_invite", "d_password_failures_at_limit"} {
		t.Run(sub, func(t *testing.T) {
			w := newRLWorld(t, true)
			g := w.admitGuest("g", rlKey)
			again := knockMsg("k2-g", "hash-g")
			switch sub {
			case "a_join_budget":
				w.spendJoinBudget() // clock not advanced: the join step refuses at the base
			case "b_lobby_cap":
				w.fillLobby()
				w.now = w.now.Add(roomJoinRefill)
			case "c_invalid_invite":
				again.Knock.Invite = nil
				w.now = w.now.Add(roomJoinRefill)
			case "d_password_failures_at_limit":
				w.h.mu.Lock()
				fails := make([]time.Time, passwordRetryMax)
				for i := range fails {
					fails[i] = w.now
				}
				w.room().passwordFails = fails
				w.h.mu.Unlock() // clock not advanced: step 3 closes at the base
			}
			w.drainAll()
			before := w.snapshot()
			waitingBefore := len(w.room().Waiting)

			err := w.h.handle(g, again)
			hostMsgs := w.msgs(w.host)

			if err == nil {
				t.Errorf("T1-ERR: the re-knock of an admitted connection returned no error")
			}
			if g.refused {
				t.Errorf("T1-REFUSED-FALSE: the re-knock marked the admitted connection refused")
			}
			if w.stopped(g) {
				t.Errorf("T1-OPEN: the re-knock stopped the admitted connection")
			}
			if rlAny(hostMsgs, TypeKnockWithdrawn) {
				t.Errorf("T1-NO-WITHDRAWN: the host was sent a knock-withdrawn")
			}
			if rlCount(hostMsgs, TypeKnock, "g") != 0 {
				t.Errorf("T1-HOST-QUIET: the host was sent a knock for g")
			}
			if w.room().Waiting["g"] != nil {
				t.Errorf("T1-NO-WAITING: the re-knock created a waiting entry")
			}
			if sub == "b_lobby_cap_with_orphan" && w.room().Waiting["orphan"] == nil {
				t.Errorf("T1-ORPHAN-KEPT: the orphan entry was evicted")
			}
			if got := len(w.room().Waiting); got != waitingBefore {
				t.Errorf("T1-WAITING-COUNT: waiting entries = %d, want %d", got, waitingBefore)
			}
			if after := w.snapshot(); after != before {
				t.Errorf("T1-COUNTS: door, admitted, password-failure or join-budget state changed:\nbefore %+v\nafter  %+v", before, after)
			}

			w.drainAll()
			w.h.unregister(g)
			if n := rlCount(w.msgs(w.host), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T1-LEFT-HOST: member-left for g at the host = %d, want 1", n)
			}
			if n := rlCount(w.msgs(w.obs), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T1-LEFT-OBS: member-left for g at the observer = %d, want 1", n)
			}
		})
	}
}

func TestRefusedLeaveAcceptedReKnockIsRefused(t *testing.T) {
	for _, sub := range []string{"a_then_ready", "b_then_close"} {
		t.Run(sub, func(t *testing.T) {
			w := newRLWorld(t, true)
			g := w.admitGuest("g", rlKey)
			w.drainAll()
			before := w.snapshot() // before the clock moves for the knock
			w.now = w.now.Add(roomJoinRefill)

			err := w.h.handle(g, knockMsg("k2-g", "hash-g"))
			hostMsgs := w.msgs(w.host)

			if err == nil {
				t.Errorf("T2-ERR: the re-knock of a Welcomed connection returned no error")
			}
			if w.room().Waiting["g"] != nil {
				t.Errorf("T2-NO-WAITING: the re-knock created a waiting entry")
			}
			if rlCount(hostMsgs, TypeKnock, "g") != 0 {
				t.Errorf("T2-HOST-QUIET: the host was sent a knock for g")
			}
			if after := w.snapshot(); after != before {
				t.Errorf("T2-COUNTS: door, admitted or join-budget state changed:\nbefore %+v\nafter  %+v", before, after)
			}

			if sub == "a_then_ready" {
				w.ready(g)
				if n := rlCount(w.msgs(w.host), TypeMemberJoined, "g"); n != 1 {
					t.Errorf("T2-JOINED-ONCE: member-joined for g at the host = %d, want 1", n)
				}
				if n := rlCount(w.msgs(w.obs), TypeMemberJoined, "g"); n != 1 {
					t.Errorf("T2-JOINED-ONCE: member-joined for g at the observer = %d, want 1", n)
				}
			}
			w.drainAll()
			w.h.unregister(g)
			if n := rlCount(w.msgs(w.host), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T2-LEFT-ONCE: member-left for g at the host = %d, want 1", n)
			}
			if n := rlCount(w.msgs(w.obs), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T2-LEFT-ONCE: member-left for g at the observer = %d, want 1", n)
			}
		})
	}
}

func TestRefusedLeaveAdmittedDepartureIsAlwaysAnnounced(t *testing.T) {
	for _, sub := range []string{"a_refused_mark", "b_waiting_entry", "c_both"} {
		t.Run(sub, func(t *testing.T) {
			w := newRLWorld(t, true)
			g := w.admitGuest("g", rlKey)
			if sub != "b_waiting_entry" {
				g.refused = true
			}
			if sub != "a_refused_mark" {
				w.h.mu.Lock()
				w.room().Waiting["g"] = &WaitingEntry{ClientID: "g", KnockID: kid("kw"), CreatedAt: w.now}
				w.h.mu.Unlock()
			}
			w.drainAll()
			w.h.unregister(g)
			if n := rlCount(w.msgs(w.host), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T3-LEFT-HOST: member-left for g at the host = %d, want 1", n)
			}
			if n := rlCount(w.msgs(w.obs), TypeMemberLeft, "g"); n != 1 {
				t.Errorf("T3-LEFT-OBS: member-left for g at the observer = %d, want 1", n)
			}
		})
	}
}

func TestRefusedLeaveNeverJoinedRefusalStaysSilent(t *testing.T) {
	for _, token := range []bool{true, false} {
		for _, step := range []string{"step6_join_budget", "step7_lobby_cap"} {
			name := step + "_token_required"
			if !token {
				name = step + "_token_not_required"
			}
			t.Run(name, func(t *testing.T) {
				w := newRLWorld(t, token)
				if step == "step7_lobby_cap" {
					w.fillLobby()
				}
				n := w.enter("n", rlKey)
				if step == "step6_join_budget" {
					w.spendJoinBudget() // clock not advanced
				} else {
					w.now = w.now.Add(roomJoinRefill)
				}
				if err := w.h.handle(n, knockMsg("k-n", "hash-n")); err != nil {
					t.Fatalf("SETUP-REFUSED: the knock returned an error: %v", err)
				}
				if !n.refused || !w.stopped(n) {
					t.Fatalf("SETUP-REFUSED: the knock was not refused (refused=%v stopped=%v)", n.refused, w.stopped(n))
				}
				w.drainAll()
				w.h.unregister(n)
				if c := rlCount(w.msgs(w.host), TypeMemberLeft, "n"); c != 0 {
					t.Errorf("T4-SILENT: member-left for n at the host = %d, want 0", c)
				}
				if c := rlCount(w.msgs(w.obs), TypeMemberLeft, "n"); c != 0 {
					t.Errorf("T4-SILENT: member-left for n at the observer = %d, want 0", c)
				}
			})
		}
	}
}

func TestRefusedLeaveOrdinaryFlowUnchanged(t *testing.T) {
	w := newRLWorld(t, true)
	g := w.enter("g", rlKey)
	w.drainAll()
	w.knock(g)
	if n := rlCount(w.msgs(w.host), TypeKnock, "g"); n != 1 {
		t.Errorf("T5-KNOCK-ONCE: knocks for g at the host = %d, want 1", n)
	}
	w.welcome(g)
	w.ready(g)
	if n := rlCount(w.msgs(w.host), TypeMemberJoined, "g"); n != 1 {
		t.Errorf("T5-JOINED-ONCE: member-joined for g at the host = %d, want 1", n)
	}
	if n := rlCount(w.msgs(w.obs), TypeMemberJoined, "g"); n != 1 {
		t.Errorf("T5-JOINED-ONCE: member-joined for g at the observer = %d, want 1", n)
	}
	w.h.unregister(g)
	if n := rlCount(w.msgs(w.host), TypeMemberLeft, "g"); n != 1 {
		t.Errorf("T5-LEFT-ONCE: member-left for g at the host = %d, want 1", n)
	}
	if n := rlCount(w.msgs(w.obs), TypeMemberLeft, "g"); n != 1 {
		t.Errorf("T5-LEFT-ONCE: member-left for g at the observer = %d, want 1", n)
	}
}
