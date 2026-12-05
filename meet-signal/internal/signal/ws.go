package signal

import (
	"bytes"
	"crypto/fips140"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/gorilla/websocket"
)

const focusTimeout = 10 * time.Second

var (
	upgrader = websocket.Upgrader{
		ReadBufferSize:  16 << 10,
		WriteBufferSize: 64 << 10,
	}
	idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

func mustMarshal(m *Message) []byte {
	data, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return data
}

// upgradeWS is the package's one server-side WebSocket upgrade. /ws uses it,
// and so does the /bridge proxy, so the upgrade stays one site.
func upgradeWS(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	// RFC 6455's handshake checksum is SHA-1. It is a protocol constant, not
	// a security function, and it runs outside the validated module. Under
	// the test-only GODEBUG=fips140=only gate it would panic, so this one
	// statement steps outside enforcement. It is a no-op unless fips140=only
	// is set, so production and fips140=on are unchanged. The function holds
	// only the Upgrade call: a goroutine started inside a wrap stays outside
	// enforcement after it returns, so nothing else may go in here.
	var conn *websocket.Conn
	var err error
	fips140.WithoutEnforcement(func() { conn, err = upgrader.Upgrade(w, r, nil) })
	return conn, err
}

// ServeWS handles /ws. The URL carries no room ID, client ID or token
// (SEC-TOK-1): the connection is authenticated by its first message after
// the upgrade (ws_auth.go), and nothing is read from the query string.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := upgradeWS(w, r)
	if err != nil {
		h.log.Printf("upgrade: %v", err)
		return
	}

	// The auth phase: one message under an absolute deadline, before any hub
	// call. A failure has closed the connection with a fixed reason that
	// echoes nothing, and no log line carries a field of the message. The
	// creator token (3.1) and the session token of a host reconnect (3.5)
	// arrive inside that message, never in the URL. The caller key is
	// computed before registration so it is set under h.mu, inside register.
	a, ok := readAuth(conn)
	if !ok {
		return
	}
	m, refusal := h.registerWithSession(a.Room, a.ClientID, a.CreatorToken, a.SessionToken)
	if m == nil {
		closeWith(conn, refusal)
		return
	}

	go h.writePump(m, conn)
	h.readPump(m, conn)
}

func (h *Hub) readPump(m *Member, conn *websocket.Conn) {
	defer func() {
		h.unregister(m)
		m.stop()
		conn.Close()
	}()
	conn.SetReadLimit(1 << 20)
	// Liveness (IR-H1): a connection that answers no pong within pongWait is
	// dead to us. The deadline is set before the loop and pushed out by every
	// pong, so a silent client ages out and takes the socket-close path above:
	// unregister, then the host grace or admin handover. A client that is
	// merely quiet but alive keeps the deadline fresh with its pongs. The
	// deadline is also refreshed after each message handler returns, because a
	// slow JVB call blocks the reader goroutine and delays pong processing even
	// though the client is alive (IR-H1-F1).
	conn.SetReadDeadline(time.Now().Add(h.pongWait))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(h.pongWait))
	})
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			conn.SetReadDeadline(time.Now().Add(h.pongWait))
			continue
		}
		if msg.Type == typeAuth {
			// A second auth message ends the connection (SEC-TOK-1, design
			// flow step 6). It never reaches handle, whose default branch
			// would answer with an error and keep the socket open.
			closeWith(conn, closeBadAuth)
			return
		}
		if err := h.handle(m, &msg); err != nil {
			h.log.Printf("message rejected")
			m.enqueue(mustMarshal(errorMessage(err)))
		}
		conn.SetReadDeadline(time.Now().Add(h.pongWait))
	}
}

func (h *Hub) writePump(m *Member, conn *websocket.Conn) {
	defer conn.Close()
	defer m.stop()
	// Liveness (IR-H1): writePump is the connection's only writer, so the
	// keepalive pings come from here, under the same 10 s write deadline as
	// everything else. A failed write or ping ends the pump; readPump then
	// takes the socket-close path.
	ticker := time.NewTicker(h.pingPeriod)
	defer ticker.Stop()
	for {
		select {
		case data := <-m.send:
			conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}
		case <-ticker.C:
			conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-m.done:
			if m.closeReason != "" {
				flushAndClose(m, conn)
			}
			return
		}
	}
}

// flushAndClose writes what was queued before a moderation stop, then a close
// frame carrying m.closeReason (Slice 4), so the client learns why it ended.
func flushAndClose(m *Member, conn *websocket.Conn) {
	for {
		select {
		case data := <-m.send:
			conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}
		default:
			conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, m.closeReason), time.Now().Add(time.Second))
			return
		}
	}
}

var errText = func(s string) error { return &hubError{s: s} }

// Operational refusals the host client survives (F-2): the Add commit is
// already out, so the message names the guest for the host to clean up. Any
// error without a code is an integrity or authority failure and stays fatal.
const (
	codeRoomFull          = "room-full"
	codeWelcomeTargetGone = "welcome-target-gone"
	codeNoMediaSlot       = "no-media-slot"
)

func codedError(code, text, clientID string) error {
	return &hubError{s: text, code: code, clientID: clientID}
}

func errorMessage(err error) *Message {
	msg := &Message{Type: TypeError, Error: err.Error()}
	var he *hubError
	if errors.As(err, &he) {
		msg.Code, msg.ClientID = he.code, he.clientID
	}
	return msg
}

type hubError struct{ s, code, clientID string }

func (e *hubError) Error() string { return e.s }

// sameKnockID reports whether a and b each decode, with the strict decoder
// the knock check uses (isBase64Of), to knockIDBytes bytes, and to the same
// bytes. Bytes, not strings: the strict decoder ignores CR and LF, so a knock
// id the server accepted can differ in its text from the host's canonical
// re-encoding of it. A value that does not decode to knockIDBytes bytes
// matches nothing.
func sameKnockID(a, b string) bool {
	x, err := base64.StdEncoding.Strict().DecodeString(a)
	if err != nil || len(x) != knockIDBytes {
		return false
	}
	y, err := base64.StdEncoding.Strict().DecodeString(b)
	if err != nil || len(y) != knockIDBytes {
		return false
	}
	return bytes.Equal(x, y)
}

// memberRoomLocked is m's room while m is still one of its members, or nil.
// end_meeting removes the room from the hub while each member's socket is
// still open, so readPump can still hand the hub a frame it read before the
// close (A10-001). A handler that finds no room refuses the frame. h.mu must
// be held.
func (h *Hub) memberRoomLocked(m *Member) *Room {
	if room := h.rooms[m.roomID]; room != nil && room.Members[m.ID] == m {
		return room
	}
	return nil
}

func (h *Hub) handle(m *Member, msg *Message) error {
	switch msg.Type {
	case TypeReady:
		h.mu.Lock()
		defer h.mu.Unlock()
		room := h.memberRoomLocked(m)
		if m.ready {
			return nil
		}
		if room == nil {
			return errText("no such room")
		}
		if room.Waiting[m.ID] != nil {
			return errText("waiting guests cannot announce ready")
		}
		if h.knockless(room, m) {
			return errText("ready before admission: knock and wait for the host")
		}
		// Slice 4: a locked room takes no new direct join. The host's own
		// ready (first join or reclaim) is never refused by its own lock.
		if !m.admitted && room.Locked && m.ID != room.Host {
			m.stop()
			return errText("room is locked")
		}
		// The admitted cap: a direct join is admitted here, so refuse when
		// the room is already at cap. A guest the Welcome admitted already
		// holds its seat and is not checked again. A refused admission
		// closes the connection; its unregister leaves no member, slot or
		// key package behind.
		if !m.admitted && admittedCount(room) >= h.limits.Admit {
			m.stop()
			return errText("room is full")
		}
		if room.KeyPackages[m.ID] == "" {
			return errText("ready before key-package upload")
		}
		m.ready = true
		m.admitted = true // direct join admission
		// Media slots come from the bounded allocator: ready succeeds even
		// when every slot is taken, leaving the member admitted without media
		// until a slot frees (P-S D1).
		h.assignSlotLocked(room, m)
		// Tell everyone else; the newcomer already has the roster from "joined".
		for _, other := range room.Members {
			if other.ID != m.ID && room.Waiting[other.ID] == nil && !h.knockless(room, other) {
				if !other.enqueue(mustMarshal(&Message{Type: TypeMemberJoined, ClientID: m.ID, Admin: room.Admin})) {
					other.stop()
				}
			}
		}
		return nil

	case TypeMediaJoin:
		return h.joinMedia(m)

	case TypeAnswer:
		return h.answerMedia(m, msg.SDP)

	case TypeMLSCommit, "mls-proposal":
		// DS duty: assign a total order, then fan out to everyone including the
		// sender (senders skip their own but use the seq to track ordering).
		h.mu.Lock()
		defer h.mu.Unlock()
		room := h.memberRoomLocked(m)
		if room == nil || !m.ready || !room.hostAuthority(m.ID) {
			return errText("only the ready host may send MLS commits")
		}
		if data, err := base64.StdEncoding.DecodeString(msg.Data); err != nil || len(data) == 0 {
			return errText("invalid MLS data")
		}
		room.MLSSeq++
		out := &Message{Type: TypeMLSCommit, From: m.ID, Seq: room.MLSSeq, Data: msg.Data}
		h.broadcastLocked(room, out)
		return nil

	case TypeMLSWelcome:
		h.mu.Lock()
		defer h.mu.Unlock()
		room := h.memberRoomLocked(m)
		if room == nil || !m.ready || !room.hostAuthority(m.ID) {
			return errText("only the ready host may send Welcomes")
		}
		if data, err := base64.StdEncoding.DecodeString(msg.Data); err != nil || len(data) == 0 {
			return errText("invalid Welcome data")
		}
		// While the creator token is required, a Welcome to a waiting target
		// whose admit does not name the target's waiting knock is refused. A
		// clientId outlives its knock: once a re-knock withdraws an orphan, a
		// new connection may take its clientId and knock, and the host's
		// Welcome for the withdrawn knock must not admit it. The Welcome is not
		// sent, and the host hears that the target is gone, as for a missing
		// one. The entry and its key package stay, because the target's own
		// knock still waits on the host; so this runs before the invite
		// re-check and the room-full branch, which end that knock. The knock
		// ids are compared as bytes (sameKnockID). A Welcome with no admit is
		// not checked here, and the server never checks admitAuth. While the
		// token is off, any connection may announce ready without a Welcome,
		// so the check would protect nothing.
		if h.RequireHostToken && msg.Admit != nil {
			if entry := room.Waiting[msg.To]; entry != nil && !sameKnockID(msg.Admit.KnockID, entry.KnockID) {
				return codedError(codeWelcomeTargetGone, "welcome target not found: "+msg.To, msg.To)
			}
		}

		// Recheck invite validity at Welcome/admission boundary (B4)
		if entry := room.Waiting[msg.To]; entry != nil && entry.InviteID != "" {
			inv := room.invites[entry.InviteID]
			now := h.now()
			if inv == nil || inv.Revoked || (!inv.ExpiresAt.IsZero() && now.After(inv.ExpiresAt)) {
				guest := room.Members[msg.To]
				if guest != nil {
					h.closeWithOutcomeLocked(guest, entry.KnockID, DecisionInviteInvalid, "")
				}
				h.endWaitingLocked(room, msg.To)
				delete(room.KeyPackages, msg.To)
				return codedError("invite_invalid", "invite has been revoked or expired", msg.To)
			}
		}

		if entry := room.Waiting[msg.To]; entry != nil && admittedCount(room) >= h.limits.Admit {
			guest := room.Members[msg.To]
			if guest == nil {
				h.endWaitingLocked(room, msg.To)
				delete(room.KeyPackages, msg.To)
				return codedError(codeWelcomeTargetGone, "welcome target not found: "+msg.To, msg.To)
			}
			select {
			case <-guest.done:
				h.endWaitingLocked(room, msg.To)
				delete(room.KeyPackages, msg.To)
				return codedError(codeWelcomeTargetGone, "welcome target not found: "+msg.To, msg.To)
			default:
			}
			// The consumed KeyPackage cannot be reused. End this knock and
			// let the guest return to the gate with a server-said outcome.
			h.closeWithOutcomeLocked(guest, entry.KnockID, DecisionFull, "")
			h.endWaitingLocked(room, msg.To)
			delete(room.KeyPackages, msg.To)
			return codedError(codeRoomFull, "room is full", msg.To)
		}
		// While the creator token is required, a knockless connection with no
		// waiting entry is not a Welcome's target: no knock of its own waits on
		// the host (it never knocked, or its knock ended). It is sent nothing,
		// and the host hears that the target is gone, as for a missing one. A
		// connection that took the clientId of a withdrawn knock is such a
		// connection until it knocks; while its own knock waits, the knock
		// check above refuses a Welcome whose admit names another knock.
		if target := room.Members[msg.To]; target != nil && room.Waiting[msg.To] == nil && h.knockless(room, target) {
			return codedError(codeWelcomeTargetGone, "welcome target not found: "+msg.To, msg.To)
		}
		// The Welcome carries the roster a knockless connection was not told
		// at "joined" (hub.go, register).
		ok := h.sendTo(room, msg.To, &Message{Type: TypeMLSWelcome, From: m.ID, Data: msg.Data, Seq: room.MLSSeq, Admit: msg.Admit, Members: rosterLocked(room, msg.To), Directives: directiveStateLocked(room, msg.To)})
		if ok && room.Waiting[msg.To] != nil {
			// The Welcome is the admission (3.3): there is no separate admit
			// message. The guest leaves the waiting set and may announce ready.
			// The guest counts as admitted from now until they ready or leave.
			if guest := room.Members[msg.To]; guest != nil {
				guest.admitted = true
				guest.knocked = true
			}
			h.endWaitingLocked(room, msg.To)
		}
		if !ok && room.Waiting[msg.To] != nil {
			h.endWaitingLocked(room, msg.To)
			delete(room.KeyPackages, msg.To)
		}
		if !ok {
			return codedError(codeWelcomeTargetGone, "welcome target not found: "+msg.To, msg.To)
		}
		return nil

	case TypeLeave:
		// A deliberate leave ends the host seat at once (ruling k). The flag is
		// read by unregister when the socket finally closes; a guest's leave
		// changes nothing but its own departure.
		m.leaving = true
		m.stop()
		return nil

	case TypeKnock:
		return h.handleKnock(m, msg)

	case TypeOutcome:
		return h.handleOutcome(m, msg)

	case TypeInviteCreate:
		return h.handleInviteCreate(m, msg)

	case TypeInviteRevoke:
		return h.handleInviteRevoke(m, msg)

	case TypeInviteList:
		return h.handleInviteList(m, msg)

	case TypeShareStart:
		return h.handleShareStart(m)

	case TypeShareStop:
		return h.handleShareStop(m)

	case TypeHostDirective:
		return h.handleHostDirective(m, msg)

	case TypeChat:
		return h.handleChat(m, msg)

	case TypeDirect:
		return h.handleDirect(m, msg)

	default:
		// page and bridge-token (Slice 7 kit, step 4).
		if handled, err := h.handlePooled(m, msg); handled {
			return err
		}
		return errText("unknown message type: " + msg.Type)
	}
}
