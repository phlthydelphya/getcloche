package signal

import "testing"

// Failing-first gate for the admission path the T3, T7 and T9 gates join
// through (framework §4): a guest that skips the knock gets no seat. With the
// creator token required, the host's Welcome is a guest's only admission (S1b
// 3.3), so a ready from a guest that never knocked is refused: no admission,
// no seat, no media slot, and the host is not told it joined. RED on this
// branch until the knockless check of feat/s1b-slice-d (5e7c134) reaches this
// lane:
//
//	go test -run SkipsTheKnock ./internal/signal/

func TestAGuestThatSkipsTheKnockGetsNoSeat(t *testing.T) {
	h := hostHub(t)
	h.RequireHostToken = true
	a := newAdmitHarness(t, h)
	a.hostToken = "tok"
	a.seatHost("room", "192.0.2.10:40000")
	guest := a.dial("room", "198.51.100.10:40000", "mallory")
	if guest == nil {
		t.Fatal("the guest was refused at the door; the gate needs it to reach ready")
	}

	guest.c.WriteJSON(Message{Type: TypeReady}) // no knock, no Welcome
	a.flush(guest)                              // the server has handled the ready
	for _, m := range a.flush(a.hosts["room"]) {
		if m.Type == TypeMemberJoined && m.ClientID == "mallory" {
			t.Error("the host was told a guest that skipped the knock joined")
		}
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.rooms["room"].Members["mallory"]
	if m == nil {
		return // refused and gone: nothing held
	}
	if m.admitted {
		t.Error("a guest that skipped the knock was admitted")
	}
	if m.ready {
		t.Error("a guest that skipped the knock holds a seat")
	}
	if m.slot >= 0 {
		t.Errorf("a guest that skipped the knock holds media slot %d", m.slot)
	}
}
