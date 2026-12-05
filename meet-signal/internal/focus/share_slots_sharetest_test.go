//go:build latch_sharetest

package focus

import "testing"

// The latch_sharetest build is the 19a test image only (docker-compose.sharetest.yml):
// exactly the two share slots the two-sharer smoke needs.
func TestShareTestBuildShareSlots(t *testing.T) {
	if got := DefaultLimits.ShareSlots; got != 2 {
		t.Fatalf("DefaultLimits.ShareSlots = %d in the latch_sharetest build, want 2", got)
	}
}
