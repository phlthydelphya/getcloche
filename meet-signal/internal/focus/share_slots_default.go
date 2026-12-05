//go:build !latch_sharetest

package focus

// defaultShareSlots is DefaultLimits.ShareSlots in every build without the
// latch_sharetest tag, which is every shipped build. The owner signed off 2
// concurrent shares for shipped builds (Slice 6), measured by T-B1: two
// audio+video sharers on MediaSlots = 8.
const defaultShareSlots = 2
