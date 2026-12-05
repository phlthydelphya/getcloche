package signal

import (
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// Failing-first gates for threat T9 (framework §4, 50P-03a): join/leave churn
// forces an epoch rotation, and a commit to every member, per cycle. Control: a
// join-rate token bucket per room. A refused join holds no seat, fans nothing
// out, and spends no budget. The per-key budget went with every per-address
// limit (6b024ca9): the server keeps nothing keyed to a caller's address.
//
//	go test -run JoinRate ./internal/signal/
//
// A join is the knock -> admit grant (admit_fifty_test.go). The harness host
// commits the add as soon as it is shown a knock, as the real client does, so a
// join refused only after the knock reached the host has already fanned out.

// The 50P-03a control values (framework §4 T9), approved by the owner 2026-09-22.
const (
	// The per-room burst is Limits.Admit, so a room can fill at once.
	specPerRoomJoinRefill = 2 * time.Second
)

type joinRateHarness struct {
	*admitHarness
	elapsed  atomic.Int64 // the hub clock, driven by advance
	observer *admitConn   // a member seated for the whole test
}

func newJoinRateHarness(t *testing.T) *joinRateHarness {
	h := testHub()
	j := &joinRateHarness{}
	start := time.Date(2026, 9, 22, 12, 0, 0, 0, time.UTC)
	h.now = func() time.Time { return start.Add(time.Duration(j.elapsed.Load())) }
	j.admitHarness = newAdmitHarness(t, h)
	return j
}

func (j *joinRateHarness) advance(d time.Duration) { j.elapsed.Add(int64(d)) }

// churn joins and leaves at once, the T9 pattern: each admitted cycle costs the
// room an add and a remove. Reports whether the join was admitted.
func (j *joinRateHarness) churn(room, peer, id string) bool {
	j.t.Helper()
	c, ok := j.admit(room, peer, id)
	j.leave(room, id, c)
	return ok
}

// observe seats a member for the whole test, one join of the room's burst,
// whose inbox is what the room is sent. The host keeps the room open.
func (j *joinRateHarness) observe(room, peer string) {
	j.t.Helper()
	c, ok := j.admit(room, peer, "observer")
	if !ok {
		j.t.Fatal("observer refused")
	}
	j.observer = c
}

// assertNoFanOut checks that refused joins reached no one: the observer was
// never sent an add commit for them, nor told they joined or left, as it would
// be if a join were seated and then dropped. A sentinel join, once both budgets
// have refilled, ends the observer's stream.
func (j *joinRateHarness) assertNoFanOut(room string, refused []string) {
	j.t.Helper()
	j.advance(time.Hour)
	if !j.churn(room, "203.0.113.99:40000", "sentinel") {
		j.t.Fatal("sentinel join refused after both budgets refilled")
	}
	reached := map[string][]string{} // clientId -> what the observer was sent about it
	for timeout, left := time.After(answerWait), false; !left; {
		select {
		case m, open := <-j.observer.in:
			if !open {
				j.t.Fatal("the observer's connection ended")
			}
			switch m.Type {
			case TypeMemberJoined, TypeMemberLeft:
				reached[m.ClientID] = append(reached[m.ClientID], m.Type)
				left = m.Type == TypeMemberLeft && m.ClientID == "sentinel"
			case TypeMLSCommit:
				for _, id := range refused {
					if m.Data == addCommit(id) {
						reached[id] = append(reached[id], "add commit")
					}
				}
			}
		case <-timeout:
			j.t.Fatal("the observer never saw the sentinel leave")
		}
	}
	for _, id := range refused {
		if what := reached[id]; len(what) > 0 {
			j.t.Errorf("refused join %s fanned out to the room: %v", id, what)
		}
	}
}

func TestJoinRatePerRoomRefusesChurnAcrossKeys(t *testing.T) {
	j := newJoinRateHarness(t)
	j.seatHost("demo", "203.0.113.30:40000")
	j.seatHost("other", "203.0.113.30:40001")
	burst := j.h.limits.Admit
	j.observe("demo", "203.0.113.31:40000") // one join of the burst
	// One join per key, and each seat is freed before the next join: no key
	// budget and no Admit cap binds, so a refusal here is the room's rate.
	key := func(n int) string { return fmt.Sprintf("198.51.100.%d:40000", n) }
	for i := 2; i <= burst; i++ {
		if !j.churn("demo", key(i), fmt.Sprintf("k%d", i)) {
			t.Fatalf("join %d refused; a room's burst is Admit (%d)", i, burst)
		}
	}
	if j.churn("demo", key(burst+1), "over1") {
		t.Errorf("join %d admitted within one room burst of %d", burst+1, burst)
	}
	if !j.churn("other", key(burst+2), "elsewhere") {
		t.Error("another room refused: the limit must be per room, not global")
	}

	j.advance(specPerRoomJoinRefill)
	if !j.churn("demo", key(burst+3), "refill") {
		t.Errorf("join refused %v after the burst; one join per room refills per interval", specPerRoomJoinRefill)
	}
	if j.churn("demo", key(burst+4), "over2") {
		t.Error("a second join admitted on one refill")
	}
	j.assertNoFanOut("demo", []string{"over1", "over2"})
}
