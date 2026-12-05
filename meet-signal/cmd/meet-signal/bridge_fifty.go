package main

import (
	"crypto/rand"
	"net/http"

	"latch.local/meet-signal/internal/signal"
)

// mountBridge mounts the /bridge proxy and turns pooled receive slots on
// (Slice 7 kit, step 4; shipped since Slice 8 qualified 60 people).
//
// The bridge-token key is 32 random bytes drawn at start and held in memory
// only: this one process mints and checks every token, so there is nothing to
// configure, store or share. BRIDGE_ADDR is JVB's colibri-ws on the private
// compose network; dialBridge refuses any address that is not private.
// The room limits are focus.DefaultLimits; nothing here changes them.
func mountBridge(mux *http.ServeMux, hub *signal.Hub) {
	secret := make([]byte, 32)
	rand.Read(secret)
	proxy := &signal.BridgeProxy{Secret: secret, BridgeAddr: envOr("BRIDGE_ADDR", "jvb:9090")}
	hub.EnablePool(proxy)
	mux.Handle("/bridge", proxy)
}
