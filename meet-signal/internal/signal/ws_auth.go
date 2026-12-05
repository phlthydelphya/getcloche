package signal

import (
	"encoding/json"
	"errors"
	"net"
	"time"

	"github.com/gorilla/websocket"
)

// First-message authentication (SEC-TOK-1). A new /ws connection carries no
// room ID, client ID or token in its URL: it is authenticated by the first
// message it sends, before anything can change room state. This file holds
// the message, its checks and the fixed close reasons. It imports no
// crypto/fips140 and holds no WithoutEnforcement wrap.

const (
	typeAuth = "auth"

	// Close reasons of the auth phase. Fixed strings that echo no input.
	closeBadAuth     = "bad-auth"
	closeAuthTimeout = "auth-timeout"

	// authReadLimit bounds the first message. The longest legal auth message
	// is 221 bytes: two 64-character IDs (idPattern) and the longest token the
	// server issues (the 36-character session token of newMeetingID; the
	// creator token of site.newHostToken is 22). 1 KiB leaves room for
	// whitespace or an ignored field and stays far below the 1 MiB the
	// authenticated phase allows (readPump).
	authReadLimit = 1024
)

// authTimeout is how long a new connection has after the upgrade to deliver
// its complete auth message (owner decision OD65, ask 7a: 5 seconds). The
// deadline is absolute: set once after the upgrade and extended by nothing,
// not a ping, a pong or a partial frame, until the first complete message has
// been read. Tests shorten and restore it; none that sets it runs in
// parallel.
var authTimeout = 5 * time.Second

// authMessage is the first message: {type:"auth", room, clientId,
// creatorToken?, sessionToken?}. A token is present when its string is
// non-empty; at most one may be present.
type authMessage struct {
	Type         string `json:"type"`
	Room         string `json:"room"`
	ClientID     string `json:"clientId"`
	CreatorToken string `json:"creatorToken"`
	SessionToken string `json:"sessionToken"`
}

// parseAuth validates one received frame as the auth message. It fails
// closed: anything but a text frame holding a JSON object of the shape above,
// with type "auth", both IDs matching idPattern and at most one non-empty
// token, is refused.
func parseAuth(messageType int, data []byte) (authMessage, bool) {
	if messageType != websocket.TextMessage {
		return authMessage{}, false
	}
	var a authMessage
	if err := json.Unmarshal(data, &a); err != nil {
		return authMessage{}, false
	}
	if a.Type != typeAuth {
		return authMessage{}, false
	}
	if !idPattern.MatchString(a.Room) || !idPattern.MatchString(a.ClientID) {
		return authMessage{}, false
	}
	if a.CreatorToken != "" && a.SessionToken != "" {
		return authMessage{}, false
	}
	return a, true
}

// readAuth runs the auth phase on a freshly upgraded connection: one read
// limit, one absolute deadline, exactly one message. On any failure it closes
// the connection with a fixed reason and reports false; the caller then
// returns without touching the hub. Nothing here logs.
func readAuth(conn *websocket.Conn) (authMessage, bool) {
	conn.SetReadLimit(authReadLimit)
	conn.SetReadDeadline(time.Now().Add(authTimeout))
	messageType, data, err := conn.ReadMessage()
	if err != nil {
		var ne net.Error
		switch {
		case errors.As(err, &ne) && ne.Timeout():
			closeWith(conn, closeAuthTimeout)
		case errors.Is(err, websocket.ErrReadLimit):
			conn.Close() // gorilla has already sent close 1009
		default:
			closeWith(conn, closeBadAuth)
		}
		return authMessage{}, false
	}
	a, ok := parseAuth(messageType, data)
	if !ok {
		closeWith(conn, closeBadAuth)
		return authMessage{}, false
	}
	return a, true
}

// closeWith sends a policy-violation close carrying a fixed reason, then
// closes the connection.
func closeWith(conn *websocket.Conn, reason string) {
	conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, reason), time.Now().Add(time.Second))
	conn.Close()
}
