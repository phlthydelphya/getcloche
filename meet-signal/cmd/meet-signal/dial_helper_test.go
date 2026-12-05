package main

import (
	"context"
	"crypto/fips140"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"testing"

	"github.com/gorilla/websocket"
)

// This file holds the package's one test dial helper (FIPS-01 D3(a)). Every
// WebSocket client dial in this package's tests goes through it.
//
// RFC 6455's handshake checksum is SHA-1: a protocol constant, not a security
// function. Under the test-only GODEBUG=fips140=only gate, gorilla's client
// panics on it, so the Dial call steps outside enforcement. That is a no-op
// unless fips140=only is set. Two rules keep the exception small:
//
//   - The wrapped function holds the Dial call and nothing else. A goroutine
//     started inside a wrap stays outside enforcement after the wrap returns.
//   - No TLS handshake runs inside the wrap. A wss:// dial is accepted only
//     with a *tls.Conn whose handshake is already complete, supplied to gorilla
//     through Dialer.NetDialTLSContext, so gorilla never handshakes itself.
//
// Callers pass a URL, headers and, for wss://, a *tls.Conn. They never pass a
// websocket.Dialer or a dial function.

// dialRaw is the helper's core: the one WithoutEnforcement call. It dials and
// nothing more: no auth message is sent. Every refusal is a returned error.
func dialRaw(rawURL string, header http.Header, conn *tls.Conn) (*websocket.Conn, *http.Response, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, nil, err
	}
	d := *websocket.DefaultDialer
	switch u.Scheme {
	case "ws":
		if conn != nil {
			return nil, nil, errors.New("dial helper: a TLS connection was supplied with a ws:// URL")
		}
	case "wss":
		if conn == nil {
			return nil, nil, errors.New("dial helper: a wss:// URL needs a handshaken *tls.Conn")
		}
		if !conn.ConnectionState().HandshakeComplete {
			return nil, nil, errors.New("dial helper: the TLS handshake is not complete")
		}
		d.NetDialTLSContext = func(context.Context, string, string) (net.Conn, error) { return conn, nil }
	default:
		return nil, nil, errors.New("dial helper: unsupported scheme " + u.Scheme)
	}
	var c *websocket.Conn
	var resp *http.Response
	fips140.WithoutEnforcement(func() { c, resp, err = d.Dial(rawURL, header) })
	return c, resp, err
}

// dialCore dials through dialRaw and, on a /ws path, then sends the auth
// message built from the URL's room, clientId, creatorToken and sessionToken
// query values (SEC-TOK-1): the tests that dial with a query keep working
// while the server reads nothing from it. The URL is dialed as given. No auth
// message is sent on any other path.
func dialCore(rawURL string, header http.Header, conn *tls.Conn) (*websocket.Conn, *http.Response, error) {
	c, resp, err := dialRaw(rawURL, header, conn)
	if err != nil {
		return c, resp, err
	}
	if err := sendQueryAuth(c, rawURL); err != nil {
		c.Close()
		return nil, resp, err
	}
	return c, resp, nil
}

// sendQueryAuth writes the auth message a /ws dial's query describes. Only
// the token the query names is sent, so a query without one sends none.
func sendQueryAuth(c *websocket.Conn, rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	if u.Path != "/ws" {
		return nil
	}
	q := u.Query()
	msg := map[string]string{"type": "auth", "room": q.Get("room"), "clientId": q.Get("clientId")}
	for _, k := range []string{"creatorToken", "sessionToken"} {
		if v := q.Get(k); v != "" {
			msg[k] = v
		}
	}
	return c.WriteJSON(msg)
}

// dialWS dials a ws:// URL and fails the test on any error.
func dialWS(tb testing.TB, rawURL string, header http.Header) (*websocket.Conn, *http.Response) {
	tb.Helper()
	c, resp, err := dialCore(rawURL, header, nil)
	if err != nil {
		tb.Fatalf("dial %s: %v", rawURL, err)
	}
	return c, resp
}

// dialWSS dials a wss:// URL over a *tls.Conn that has already handshaken and
// fails the test on any error.
func dialWSS(tb testing.TB, rawURL string, header http.Header, conn *tls.Conn) (*websocket.Conn, *http.Response) {
	tb.Helper()
	c, resp, err := dialCore(rawURL, header, conn)
	if err != nil {
		tb.Fatalf("dial %s: %v", rawURL, err)
	}
	return c, resp
}
