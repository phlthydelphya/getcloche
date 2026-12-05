package signal

import (
	"crypto/fips140"
	"errors"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// This file holds the package's one server-side WebSocket dial (FIPS-01
// D3(a), Slice 7 kit open decision D1, option (a), owner ruling 2026-11-23).
// It is the only outbound dial a shipped binary makes (since Slice 8).
//
// The /bridge proxy uses it to reach one endpoint's JVB colibri-ws on the
// private compose network. JVB's websocket port is never published, so the
// URL is plain ws:// and no TLS handshake can run inside the wrap.
//
// RFC 6455's handshake checksum is SHA-1: a protocol constant, not a security
// function. Under the test-only GODEBUG=fips140=only gate, gorilla's client
// panics on it, so the Dial call steps outside enforcement. That is a no-op
// unless fips140=only is set. The wrapped function holds the Dial call and
// nothing else: a goroutine started inside a wrap stays outside enforcement
// after the wrap returns.

const bridgeDialTimeout = 10 * time.Second

var errBridgeDial = errors.New("bridge dial: only the configured private colibri-ws is dialed")

// dialBridge opens the colibri-ws at rawURL. It takes ws:// only, uses no
// proxy from the environment and sends no headers.
//
// Single-host bridge guard (BRIDGE-1): the URL's host:port must equal
// bridgeAddr exactly, and bridgeAddr must name a private place: a loopback or
// private IP literal, or a single-label name such as the compose service
// "jvb", which only the Docker network's resolver answers. A dotted name or a
// public IP is refused even when it is configured. The path must be under
// /colibri-ws/, and the URL carries no user info.
func dialBridge(bridgeAddr, rawURL string) (*websocket.Conn, error) {
	if !privateBridgeAddr(bridgeAddr) {
		return nil, errBridgeDial
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "ws" || u.Host != bridgeAddr || u.User != nil || !strings.HasPrefix(u.Path, "/colibri-ws/") {
		return nil, errBridgeDial
	}
	d := websocket.Dialer{HandshakeTimeout: bridgeDialTimeout}
	var c *websocket.Conn
	fips140.WithoutEnforcement(func() { c, _, err = d.Dial(rawURL, nil) })
	return c, err
}

// privateBridgeAddr reports whether addr is host:port with a port and a host
// that is a loopback or private IP literal or a single-label name.
func privateBridgeAddr(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host == "" || port == "" {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate()
	}
	if strings.ContainsAny(host, ".%") || strings.EqualFold(host, "localhost") {
		return false
	}
	for _, r := range host {
		if !(r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			return false
		}
	}
	return true
}
