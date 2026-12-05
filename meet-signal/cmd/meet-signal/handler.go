package main

import (
	"log"
	"net/http"
	"time"

	"latch.local/meet-signal/internal/focus"
	"latch.local/meet-signal/internal/signal"
	"latch.local/meet-signal/internal/site"
)

// buildHandler assembles the full HTTP surface. The room registry is shared by
// the hub (/ws refuses unregistered rooms) and the site handlers (POST
// /api/rooms creates them); dropping hub.SetRegistry would make /ws fail open.
func buildHandler(resolver *site.Resolver, jvbURL, staticDir string, logger *log.Logger, roomCap int) http.Handler {
	hub := signal.NewHub(focus.NewClient(jvbURL), logger)
	hub.RequireHostToken = true
	hub.CapAdmit(roomCap) // 0: DefaultLimits.Admit
	rooms := site.NewRooms(10*time.Minute, 10000)
	hub.SetRegistry(rooms)
	siteHandlers := &site.Handlers{Resolver: resolver, Meta: rooms, Rooms: rooms}

	// The waiting-set janitor: expiry, not-now re-shows and host-grace
	// lapses also happen between knocks. Activity inside the hub sweeps on
	// its own; this covers the quiet gaps.
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			hub.Sweep()
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", hub.ServeWS)
	mountBridge(mux, hub) // /bridge and pooled receive slots (bridge_fifty.go)
	siteHandlers.Register(mux)
	mux.HandleFunc("/api/rooms/", hub.ServeKeyPackages)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		if !hub.Healthy(time.Second) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.Handle("/", site.SPA(staticDir))

	return site.HostGate(resolver, mux)
}
