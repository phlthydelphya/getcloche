//go:build latch_sharetest

package focus

// defaultShareSlots under the latch_sharetest tag gives the SCREEN-01 19a test
// image (docker-compose.sharetest.yml, never the shipped image) the two share
// slots its two-sharer smoke needs.
const defaultShareSlots = 2
