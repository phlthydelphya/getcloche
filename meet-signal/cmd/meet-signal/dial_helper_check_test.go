package main

import (
	"crypto/fips140"
	"crypto/tls"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// fipsOnly reports whether the run is the fips140=only gate.
func fipsOnly() bool { return strings.Contains(os.Getenv("GODEBUG"), "fips140=only") }

// Test 5, helper arm: under fips140=only, enforcement is back on right after
// the helper returns (the wrap did not leak). The helper dials the real handler.
func TestDialHelperLeavesEnforcementOn(t *testing.T) {
	handler := testHandler(t)
	srv, _ := startPlainServer(t, handler)
	echoRoom(t, handler, "enforced1")
	c, _ := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws?room=enforced1&clientId=c1", http.Header{"Host": {"latch.app"}})
	defer c.Close()
	if got := fips140.Enforced(); got != fipsOnly() {
		t.Fatalf("fips140.Enforced() = %v right after the helper returned, want %v (GODEBUG fips140=only: %v)", got, fipsOnly(), fipsOnly())
	}
}

// pipeConn returns a tls.Client over one end of an in-memory pipe, no
// handshake run, and a reader that reports every byte the other end saw.
func pipeConn(t *testing.T) (*tls.Conn, chan int) {
	t.Helper()
	a, b := net.Pipe()
	seen := make(chan int, 1)
	go func() {
		// The first byte means a dial happened. Hang up then, so a helper that
		// dials anyway fails fast instead of waiting out a handshake timeout.
		n, _ := b.Read(make([]byte, 4096))
		if n > 0 {
			b.Close()
		}
		seen <- n
	}()
	t.Cleanup(func() { a.Close(); b.Close() })
	return tls.Client(a, &tls.Config{InsecureSkipVerify: true}), seen
}

// Test 5c. The wss:// helper refuses a connection that has not handshaken,
// and refuses mismatched URL and connection arguments, without dialing. The
// test calls the core, so each refusal is a returned error.
func TestDialCoreRefusals(t *testing.T) {
	cert, pool := testCert(t)

	t.Run("no handshake", func(t *testing.T) {
		conn, seen := pipeConn(t)
		if conn.ConnectionState().HandshakeComplete {
			t.Fatal("setup: the pipe connection has handshaken")
		}
		c, _, err := dialCore("wss://127.0.0.1:1/ws", nil, conn)
		if err == nil {
			c.Close()
			t.Fatal("the helper dialed over a connection that had not handshaken")
		}
		if !strings.Contains(err.Error(), "handshake") {
			t.Fatalf("refusal does not name the handshake: %v", err)
		}
		conn.Close()
		select {
		case n := <-seen:
			if n != 0 {
				t.Fatalf("the helper wrote %d bytes to the unhandshaken connection", n)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the pipe reader did not finish")
		}
	})

	t.Run("wss with a nil connection", func(t *testing.T) {
		srv, ln := startTLSServer(t, testHandler(t), cert)
		c, _, err := dialCore("wss://"+strings.TrimPrefix(srv.URL, "https://")+"/ws?room=r&clientId=c1", http.Header{"Host": {"latch.app"}}, nil)
		if err == nil {
			c.Close()
			t.Fatal("a wss:// URL with no connection was dialed")
		}
		if n := ln.accepted.Load(); n != 0 {
			t.Fatalf("the TLS server accepted %d connections, want 0", n)
		}
	})

	t.Run("ws with a TLS connection", func(t *testing.T) {
		tlsSrv, _ := startTLSServer(t, testHandler(t), cert)
		plain, ln := startPlainServer(t, testHandler(t))
		conn, err := tls.Dial("tcp", strings.TrimPrefix(tlsSrv.URL, "https://"), &tls.Config{RootCAs: pool})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		c, _, err := dialCore("ws"+strings.TrimPrefix(plain.URL, "http")+"/ws?room=r&clientId=c1", http.Header{"Host": {"latch.app"}}, conn)
		if err == nil {
			c.Close()
			t.Fatal("a ws:// URL with a TLS connection was dialed")
		}
		if n := ln.accepted.Load(); n != 0 {
			t.Fatalf("the plain server accepted %d connections, want 0", n)
		}
	})
}

// Test 5d. The wss:// helper dials through the supplied connection and
// nowhere else: after tls.Dial, the core and one echoed message, the TLS test
// server has accepted exactly one connection. One server, read after the echo.
func TestDialCoreUsesOnlyTheSuppliedConnection(t *testing.T) {
	cert, pool := testCert(t)
	handler := testHandler(t)
	srv, ln := startTLSServer(t, handler, cert)
	token := echoRoom(t, handler, "echo5d")
	addr := strings.TrimPrefix(srv.URL, "https://")

	conn, err := tls.Dial("tcp", addr, &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13})
	if err != nil {
		t.Fatal(err)
	}
	c, _, err := dialCore("wss://"+addr+"/ws?room=echo5d&clientId=host1&creatorToken="+token, http.Header{"Host": {"latch.app"}}, conn)
	if err != nil {
		t.Fatalf("dial over the supplied connection: %v", err)
	}
	defer c.Close()
	if got := fips140.Enforced(); got != fipsOnly() {
		t.Fatalf("fips140.Enforced() = %v after the core returned, want %v", got, fipsOnly())
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	var joined struct {
		Type string `json:"type"`
	}
	if err := c.ReadJSON(&joined); err != nil || joined.Type != "joined" {
		t.Fatalf("first message = %+v, %v; want joined", joined, err)
	}
	// One echoed message: an unknown type comes straight back as an error.
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"type":"echo-probe"}`)); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Type  string `json:"type"`
		Error string `json:"error"`
	}
	if err := c.ReadJSON(&reply); err != nil || reply.Type != "error" || !strings.Contains(reply.Error, "echo-probe") {
		t.Fatalf("reply = %+v, %v; want the server's error naming echo-probe", reply, err)
	}
	if n := ln.accepted.Load(); n != 1 {
		t.Fatalf("the TLS server accepted %d connections, want exactly 1", n)
	}
}
