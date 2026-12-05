package main

import (
	"crypto/fips140"
	"crypto/tls"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"latch.local/meet-signal/internal/focus"
	"latch.local/meet-signal/internal/site"
)

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// parseRoomCap reads LATCH_ROOM_CAP: empty means the shipped cap
// (DefaultLimits.Admit, returned as 0); otherwise a whole number from 2 to that
// cap. It can only lower the cap: a server on smaller hardware than Slice 8
// qualified (8 cores for 60) seats fewer people per room.
func parseRoomCap(s string) (int, error) {
	if s == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 2 || n > focus.DefaultLimits.Admit {
		return 0, fmt.Errorf("LATCH_ROOM_CAP must be a whole number from 2 to %d, got %q", focus.DefaultLimits.Admit, s)
	}
	return n, nil
}

func main() {
	// First, before anything waits on the network: a FIPS build never runs in
	// non-FIPS mode or on another module by accident.
	if err := checkFIPS(fipsBuild == "1", fips140.Enabled(), fips140.Version()); err != nil {
		log.Fatal(err)
	}
	certFile, keyFile := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")
	useTLS, err := tlsEnabled(certFile, keyFile)
	if err != nil {
		log.Fatal(err)
	}

	addr := envOr("ADDR", ":8080")
	jvbURL := envOr("JVB_URL", "http://localhost:18080")
	staticDir := envOr("STATIC_DIR", "../client/dist")

	logger := log.New(os.Stdout, "meet-signal ", log.LstdFlags|log.Lmicroseconds)

	customers, err := site.ParseCustomers(os.Getenv("LATCH_CUSTOMERS"))
	if err != nil {
		log.Fatal(err)
	}
	resolver := site.NewResolver(envOr("BASE_DOMAIN", "latch.app"), customers)

	roomCap, err := parseRoomCap(os.Getenv("LATCH_ROOM_CAP"))
	if err != nil {
		log.Fatal(err)
	}

	waitForJVB(jvbURL, logger)

	handler := buildHandler(resolver, jvbURL, staticDir, logger, roomCap)

	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	// The hub always takes DefaultLimits (signal.NewHub), so this names the build:
	// share slots are 0 everywhere except the latch_sharetest test image.
	logger.Printf("listening on %s (JVB at %s, static %s, share slots %d, tls %t, fips140 enabled %t module %s)",
		addr, jvbURL, staticDir, focus.DefaultLimits.ShareSlots, useTLS, fips140.Enabled(), fips140.Version())
	if useTLS {
		// Load the pair before listening so a bad path or key fails here, and
		// serve with the TLS 1.3 config. A proxy may still front this server.
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			log.Fatal(err)
		}
		srv.TLSConfig = serverTLSConfig()
		srv.TLSConfig.Certificates = []tls.Certificate{cert}
		log.Fatal(srv.ListenAndServeTLS("", ""))
	}
	log.Fatal(srv.ListenAndServe())
}

// waitForJVB blocks until JVB's private REST API answers health checks, so a
// docker compose startup race doesn't fail the first media-join.
func waitForJVB(jvbURL string, logger *log.Logger) {
	client := &http.Client{Timeout: 3 * time.Second}
	deadline := time.Now().Add(90 * time.Second)
	for {
		resp, err := client.Get(jvbURL + "/about/health")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				logger.Printf("JVB healthy at %s", jvbURL)
				return
			}
		}
		if time.Now().After(deadline) {
			logger.Printf("warning: JVB not healthy after 90s, starting anyway")
			return
		}
		logger.Printf("waiting for JVB at %s ...", jvbURL)
		time.Sleep(2 * time.Second)
	}
}
