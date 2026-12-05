//go:build !latch_sharetest

package focus

import "testing"

// A build without the latch_sharetest tag is what ships: the owner signed off
// 2 concurrent shares (Slice 6), backed by T-B1 on MediaSlots = 8.
func TestDefaultShareSlotsOff(t *testing.T) {
	if got := DefaultLimits.ShareSlots; got != 2 {
		t.Fatalf("DefaultLimits.ShareSlots = %d in the default build, want 2 (signed-off shipped value)", got)
	}
}
