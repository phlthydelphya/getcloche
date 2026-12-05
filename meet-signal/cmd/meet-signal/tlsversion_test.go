package main

import (
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http"
	"testing"
	"time"
)

// dialTLSVersion dials addr with a client pinned to exactly one TLS version
// and completes the handshake. The caller closes the connection when the
// returned error is nil.
func dialTLSVersion(addr string, pool *x509.CertPool, version uint16) (*tls.Conn, error) {
	cfg := &tls.Config{
		RootCAs:    pool,
		ServerName: "127.0.0.1",
		MinVersion: version,
		MaxVersion: version,
	}
	d := &net.Dialer{Timeout: 5 * time.Second}
	return tls.DialWithDialer(d, "tcp", addr, cfg)
}

// TestServerTLSConfigRefusesTLS12 pins the minimum version the listener
// serves: a TLS 1.2 client must fail the handshake (FIPS-01 M-FIPS-1).
func TestServerTLSConfigRefusesTLS12(t *testing.T) {
	cert, pool := testCert(t)
	srv, _ := startTLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), cert)
	conn, err := dialTLSVersion(srv.Listener.Addr().String(), pool, tls.VersionTLS12)
	if err == nil {
		v := conn.ConnectionState().Version
		conn.Close()
		t.Fatalf("TLS 1.2 refusal: a TLS 1.2-only client completed the handshake (negotiated version 0x%04x); serverTLSConfig must refuse it", v)
	}
}

// TestServerTLSConfigServesTLS13 pins that the listener still serves TLS 1.3.
func TestServerTLSConfigServesTLS13(t *testing.T) {
	cert, pool := testCert(t)
	srv, _ := startTLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}), cert)
	conn, err := dialTLSVersion(srv.Listener.Addr().String(), pool, tls.VersionTLS13)
	if err != nil {
		t.Fatalf("TLS 1.3 service: a TLS 1.3-only client failed the handshake: %v", err)
	}
	defer conn.Close()
	if got := conn.ConnectionState().Version; got != tls.VersionTLS13 {
		t.Fatalf("TLS 1.3 version: negotiated 0x%04x, want 0x%04x", got, tls.VersionTLS13)
	}
}
