package main

import (
	"testing"

	"latch.local/meet-signal/internal/focus"
)

// LATCH_ROOM_CAP: empty keeps the shipped cap; only 2 to DefaultLimits.Admit is
// accepted, so a typo stops the server at startup instead of seating 0 or 600.
func TestParseRoomCap(t *testing.T) {
	for in, want := range map[string]int{"": 0, "2": 2, "12": 12, "60": focus.DefaultLimits.Admit} {
		got, err := parseRoomCap(in)
		if err != nil || got != want {
			t.Errorf("parseRoomCap(%q) = %d, %v; want %d, nil", in, got, err, want)
		}
	}
	for _, in := range []string{"0", "1", "-12", "61", "600", "12 ", " 12", "twelve", "12.5"} {
		if got, err := parseRoomCap(in); err == nil {
			t.Errorf("parseRoomCap(%q) = %d, nil; want an error", in, got)
		}
	}
}
