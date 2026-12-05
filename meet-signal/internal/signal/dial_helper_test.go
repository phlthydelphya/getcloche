package signal

import (
	"crypto/fips140"
	"errors"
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
// unless fips140=only is set. The wrapped function holds the Dial call and
// nothing else: a goroutine started inside a wrap stays outside enforcement
// after the wrap returns. This helper takes ws:// only, so no TLS handshake
// can run inside the wrap.
//
// Callers pass a URL and headers. They never pass a websocket.Dialer or a
// dial function.

// dialRaw is the helper's core: the one WithoutEnforcement call. It dials and
// nothing more: no auth message is sent, so the tests of the auth phase
// itself (ws_auth_test.go) start from a bare upgraded socket. Every refusal
// is a returned error.
func dialRaw(rawURL string, header http.Header) (*websocket.Conn, *http.Response, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, nil, err
	}
	if u.Scheme != "ws" {
		return nil, nil, errors.New("dial helper: only ws:// URLs are dialed in this package")
	}
	d := *websocket.DefaultDialer
	var c *websocket.Conn
	var resp *http.Response
	fips140.WithoutEnforcement(func() { c, resp, err = d.Dial(rawURL, header) })
	return c, resp, err
}

// dialCore dials through dialRaw and, on a /ws path, then sends the auth
// message built from the URL's room, clientId, creatorToken and sessionToken
// query values (SEC-TOK-1): the tests that dial with a query keep working
// while the server reads nothing from it. The URL is dialed as given. No auth
// message is sent on any other path (the bridge tests dial
// /bridge?token=). It is a drop-in for DefaultDialer.Dial, which the tests
// that expect a refusal still need.
func dialCore(rawURL string, header http.Header) (*websocket.Conn, *http.Response, error) {
	c, resp, err := dialRaw(rawURL, header)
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
	c, resp, err := dialCore(rawURL, header)
	if err != nil {
		tb.Fatalf("dial %s: %v", rawURL, err)
	}
	return c, resp
}
