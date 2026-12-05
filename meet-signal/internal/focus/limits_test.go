package focus

import "testing"

// Cap-model invariants (framework §3.5, board row 50P-01). Written failing-first
// in Slice 2 behind the fiftyp build tag; turned GREEN by the P-L scaffold in
// Slice 3 with the Slice 1 golden offer byte-unchanged.

func TestLimitsVideoSlotsClampAndStage(t *testing.T) {
	l := DefaultLimits
	for pageSize := 1; pageSize <= l.MaxPageSize; pageSize++ {
		if got := l.VideoSlots(pageSize); got != pageSize+1 {
			t.Errorf("VideoSlots(%d) = %d, want %d (page + stage)", pageSize, got, pageSize+1)
		}
	}
	if got := l.VideoSlots(0); got != l.VideoSlots(1) {
		t.Errorf("VideoSlots(0) = %d, want clamp to VideoSlots(1) = %d", got, l.VideoSlots(1))
	}
	if got := l.VideoSlots(1000); got != l.MaxPageSize+1 {
		t.Errorf("VideoSlots(1000) = %d, want clamp to MaxPageSize+1 = %d", got, l.MaxPageSize+1)
	}
}

func TestLimitsAdmitFitsSlots(t *testing.T) {
	// P-S D1: Admit may exceed the media slots; the bounded allocator in
	// package signal keeps slot holders within MediaSlots (runtime-tested
	// there). What must not happen is a raised Admit growing the offer.
	l := Limits{Waiting: 0, Admit: 50, MediaSlots: 8, MaxPageSize: 25}
	if got := l.AudioSlots(); got != 8 {
		t.Errorf("AudioSlots() = %d with Admit = %d, want the media slot count 8: a raised Admit grew the offer", got, l.Admit)
	}
	if got := l.VideoSlots(DefaultPageSize); got != 8 {
		t.Errorf("VideoSlots(DefaultPageSize) = %d with Admit = %d, want 8", got, l.Admit)
	}
}

func TestLimitsAudioSlotsKeepsSpare(t *testing.T) {
	// Audio slots follow MediaSlots, not Admit (P-S D1 item 2). At
	// DefaultLimits both are 60, so the plain assertion cannot tell them
	// apart; the divergent case (G-D1-5) pins AudioSlots() to MediaSlots
	// wherever a regression to Admit would pass the plain one.
	l := DefaultLimits
	if l.AudioSlots() != l.MediaSlots {
		t.Errorf("AudioSlots() = %d, want MediaSlots = %d", l.AudioSlots(), l.MediaSlots)
	}
	divergent := Limits{Waiting: 0, Admit: 50, MediaSlots: 8, MaxPageSize: 25}
	if got := divergent.AudioSlots(); got != divergent.MediaSlots {
		t.Errorf("AudioSlots() = %d, want MediaSlots = %d even when Admit = %d", got, divergent.MediaSlots, divergent.Admit)
	}
}

func TestLimitsWaitingIndependentOfAdmit(t *testing.T) {
	a := DefaultLimits
	b := a
	b.Waiting = a.Waiting + 5
	if a.AudioSlots() != b.AudioSlots() || a.VideoSlots(7) != b.VideoSlots(7) || a.Admit != b.Admit {
		t.Error("waiting occupancy changed Admit or the media slots")
	}
}

func TestLimitsAdmitIndependentOfMediaSlots(t *testing.T) {
	a := DefaultLimits
	b := a
	b.MaxPageSize = a.MaxPageSize + 10
	if b.Admit != a.Admit {
		t.Error("changing MaxPageSize changed Admit")
	}
	if b.VideoSlots(b.MaxPageSize) == a.VideoSlots(a.MaxPageSize) {
		t.Error("changing MaxPageSize did not change VideoSlots")
	}
}

func TestDefaultLimitsSeatSixtyWithMedia(t *testing.T) {
	// Slice 8 (owner, 2026-11-30): 60 admitted, every one with a media slot,
	// after three passes in a row at 60 on the pooled path (load qualification
	// kit, section 19). Was Admit 50 / MediaSlots 8 from P-S D1 item 8. The T9
	// room burst reads Admit, so a room can fill at once (framework §4).
	l := DefaultLimits
	if l.Admit != 60 || l.MediaSlots != 60 || l.ShareSlots != 2 {
		t.Errorf("DefaultLimits = Admit %d, MediaSlots %d, ShareSlots %d; want 60, 60, 2", l.Admit, l.MediaSlots, l.ShareSlots)
	}
}

func TestLimitsMatchesTodayShape(t *testing.T) {
	// The media-slot offer must keep its shape: 8 audio + 8 video receive
	// slots at the default pageSize of 7 (framework §3.1), pinned by the
	// Slice 1 golden at mediaSlotLimits.
	l := mediaSlotLimits()
	if a, v := l.AudioSlots(), l.VideoSlots(DefaultPageSize); a != 8 || v != 8 {
		t.Errorf("today's shape is 8 audio + 8 video slots, got %d + %d", a, v)
	}
}
