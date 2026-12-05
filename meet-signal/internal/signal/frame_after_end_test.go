package signal

import (
	"fmt"
	"testing"
	"time"
)

// A10-001 (OWASP audit 2026-11-26): end_meeting deletes the room from the hub
// while each member's socket is still open, so readPump can still hand the
// hub a frame that was already buffered. Every handler must refuse that frame
// without panicking, and must leave the hub lock free: a panic under h.mu
// with a hand-written Unlock leaves the lock held, and every room on the
// process then blocks on it.
func TestFrameAfterEndMeeting(t *testing.T) {
	cases := []struct {
		name  string
		who   func(alice, bob, wendy *Member) *Member
		setup func(m *Member)
		msg   *Message
	}{
		{name: "host mls-commit", who: func(a, _, _ *Member) *Member { return a }, msg: &Message{Type: TypeMLSCommit, Data: "AA=="}},
		{name: "guest mls-commit", who: func(_, b, _ *Member) *Member { return b }, msg: &Message{Type: TypeMLSCommit, Data: "AA=="}},
		{name: "host mls-welcome", who: func(a, _, _ *Member) *Member { return a }, msg: &Message{Type: TypeMLSWelcome, To: "bob", Data: "AA=="}},
		{name: "host media-join", who: func(a, _, _ *Member) *Member { return a }, msg: &Message{Type: TypeMediaJoin}},
		{
			name:  "guest answer",
			who:   func(_, b, _ *Member) *Member { return b },
			setup: func(m *Member) { m.endpointID, m.negotiating = m.ID, true },
			msg:   &Message{Type: TypeAnswer, SDP: "v=0"},
		},
		{name: "waiting guest ready", who: func(_, _, w *Member) *Member { return w }, msg: &Message{Type: TypeReady}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, alice, bob, _, wendy, _ := directiveRoom(t)
			if err := h.handle(alice, moderate(actionEndMeeting, "")); err != nil {
				t.Fatalf("end: %v", err)
			}
			if h.rooms["room"] != nil {
				t.Fatal("setup: the room is still in the hub")
			}
			m := tc.who(alice, bob, wendy)
			if tc.setup != nil {
				tc.setup(m)
			}

			panicked := func() (p any) {
				defer func() { p = recover() }()
				_ = h.handle(m, tc.msg)
				return nil
			}()
			if panicked != nil {
				t.Errorf("%s from %s after end_meeting panicked: %v", tc.msg.Type, m.ID, fmt.Sprint(panicked))
			}
			if !h.mu.TryLock() {
				t.Fatalf("hub lock still held after %s from %s: every room on the process is now stuck", tc.msg.Type, m.ID)
			}
			h.mu.Unlock()
		})
	}
}

// Healthy is what /healthz reports: false while the hub lock stays held past
// the wait, true once it is free.
func TestHealthyReportsStuckLock(t *testing.T) {
	h, _, _, _, _, _ := directiveRoom(t)
	if !h.Healthy(50 * time.Millisecond) {
		t.Fatal("free hub lock reported unhealthy")
	}
	h.mu.Lock()
	stuck := !h.Healthy(50 * time.Millisecond)
	h.mu.Unlock()
	if !stuck {
		t.Fatal("held hub lock reported healthy")
	}
}
