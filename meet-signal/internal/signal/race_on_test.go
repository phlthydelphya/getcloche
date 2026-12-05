//go:build race

package signal

// raceEnabled reports a -race build. Test K (ws_auth_hold_test.go) logs its
// memory figures in every build and asserts its caps only when this is false:
// the race detector inflates memory, so the caps mean nothing under it.
const raceEnabled = true
