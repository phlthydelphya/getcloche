package signal

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"log"
	"sync"
	"time"

	"latch.local/meet-signal/internal/focus"
)

// Hub owns all rooms. A plain mutex is fine at demo scale; every broadcast is
// a non-blocking channel write, and the mutex serializes MLS commit ordering
// (the DS duty) by construction.
type Hub struct {
	mu    sync.Mutex
	rooms map[string]*Room
	focus *focus.Client
	log   *log.Logger

	limits   focus.Limits
	registry RoomRegistry

	// RequireHostToken makes the creator token of 3.1 mandatory: while a room
	// has no host, only a connection presenting the token may join. It stays
	// false until the client knocks (Slice D), so today's direct-join path
	// keeps working while the admission machinery lands underneath it.
	RequireHostToken bool

	// now is the clock seam, as in internal/site/rooms.go: tests substitute a
	// fake clock instead of sleeping.
	now func() time.Time

	// afterFunc schedules a callback after d; the timer seam, as `now` is for
	// the clock. Tests substitute a fake scheduler so a not-now hide (3.4)
	// ends without waiting it out.
	afterFunc func(d time.Duration, f func()) *time.Timer
	// answerHeld, nil outside tests, runs in answerMedia after the reuse
	// check section and before AcceptAnswer (T-G12's :107 hook).
	answerHeld func(*Member)
	// expireHeld, nil outside tests, runs in a queued expire's goroutine
	// before it takes the endpoint lock (T-G11 (e), (g)).
	expireHeld func(endpointID string)
	// failClosedHeld, nil outside tests, runs on syncBridge's third-failure
	// path after it released the endpoint lock and before it takes mu (kit
	// K-1, the T-G11 (h) hook point).
	failClosedHeld func(*Member)
	// epLocks holds the per-endpoint JVB queues (SCREEN-01 2.4 item 2),
	// guarded by mu.
	epLocks map[string]*epLock

	// pongWait and pingPeriod are the WebSocket liveness timers (IR-H1):
	// writePump pings every pingPeriod and readPump drops a connection whose
	// pong stays outstanding past pongWait, so a silently dead member takes
	// the socket-close path (unregister, host grace, admin handover) within
	// about pongWait. Fields, not package constants, so tests can shorten
	// them without mutating shared state and racing under -race.
	pongWait   time.Duration
	pingPeriod time.Duration

	// pool is the pooled-media state (Slice 7 kit, step 4), set by EnablePool;
	// empty in a hub without the bridge (unit tests).
	pool hubPool

	// onRoomCreated is an optional test hook called under h.mu when a new Room is allocated.
	onRoomCreated func(r *Room)
}

// RoomRegistry decides which rooms may be joined. With one set the hub never
// creates a room itself; rooms are created by POST /api/rooms.
type RoomRegistry interface {
	Exists(roomID string) bool
	Joined(roomID string)
	Delete(roomID string)
	// ClaimHost checks the room's creator token, the host pass of 3.1. It
	// reports false for a wrong or absent token, or a room that has ended. The
	// pass is never spent: the hub decides what presenting it again earns.
	ClaimHost(roomID, token string) bool
}

func (h *Hub) SetRegistry(r RoomRegistry) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.registry = r
}

// WaitingEntry is one knock held apart from the admitted members (3.2). It
// occupies a waiting slot until a closing outcome, admission, expiry or the
// close of its connection frees it. Nothing in it says who the caller is
// beyond the knock itself: no address and no key derived from one.
type WaitingEntry struct {
	ClientID    string
	KnockID     string
	KPHash      string
	Proof       string
	NameCt      string
	CreatedAt   time.Time
	HiddenUntil time.Time // not-now: hidden from the host again for 60 s (3.4)
	InviteID    string    // INV-01: records which invite this knock used
	Returning   bool      // send to waiting room: the knock came back from the room with a return pass
}

// Invite represents an in-memory room-wide invite credential (INV-01).
// The server stores only the SHA-256 hash of the secret, never the plaintext.
type Invite struct {
	ID         string
	SecretHash [32]byte
	CreatedAt  time.Time
	Revoked    bool
	ExpiresAt  time.Time
	Uses       int
	MaxUses    int
}

type Room struct {
	ID        string
	MeetingID string
	Members   map[string]*Member
	Waiting   map[string]*WaitingEntry // clientId -> knock (3.2)
	JoinOrder []string
	// Host is the connection crowned by the creator token (3.1). It never
	// rotates among members: a disconnect starts the host grace (3.5), and
	// only its lapse leaves the room host-less until it ends. Inside the grace,
	// with nobody in the group, the host pass seats a new tab (host reclaim).
	Host string
	// HostGoneAt marks a disconnected host inside the grace window; zero
	// means the host is connected (or the seat was never taken).
	HostGoneAt time.Time
	// HostSession is the session token the host reconnects with inside the
	// grace window (3.5). It is issued at joined and re-issued on reclaim.
	HostSession string
	// hostClaimed records how the seat was taken: true only for a host
	// crowned by the creator token (ClaimHost). The grace of 3.5 applies
	// only then; a fallback host's seat clears the moment it departs.
	hostClaimed bool
	// Admin is a routing hint only, kept for the legacy client, which uses it
	// to pick a committer. It carries no authority; see Room.hostAuthority.
	Admin         string
	KeyPackages   map[string]string // clientId -> base64 key package
	MLSSeq        uint64
	MediaRevision uint64
	// passwordFails times the room's recent password rejections, for the
	// 5/min retry budget of 3.4. It is kept for the room as a whole, never
	// per caller: the server holds nothing that tells one caller from another.
	passwordFails []time.Time
	// joinRoom is the room's join-rate token bucket, spent at knock
	// acceptance (T9, D4).
	joinRoom joinBudget
	// invites tracks room invite credentials (INV-01). Bound to max 64 live invites.
	invites map[string]*Invite
	// dummyHash precomputes a synthetic hash to equalize timing (N1).
	dummyHash [32]byte
	// shareBudget is the room's share-start bucket; shareRoundAt and
	// shareRoundArmed pace share-driven re-offer rounds (SCREEN-01 2.3).
	shareBudget     joinBudget
	shareRoundAt    time.Time
	shareRoundArmed bool
	// Host-held directive state (UX-01 pin/spotlight §2, §3), read and written
	// only under h.mu and kept for the room's life like Host. Spotlight is an
	// ordered set of at most spotlightMax admitted clientIds. MultiPinAll is the
	// room-wide toggle (on at creation, owner 18:17) and MultiPin the personal
	// grants. DirectiveSeq sequences every change to any of them; it is separate
	// from MLSSeq, which joined carries in Message.Seq.
	Spotlight    []string
	DirectiveSeq uint64
	MultiPinAll  bool
	MultiPin     map[string]bool
	// Slice 4 roles and moderation. Cohosts are admitted members the host
	// promoted; a co-host may mute and remove guests, never the host. Locked
	// refuses new knocks and direct joins until the host unlocks. Both are
	// host-held state like the spotlight, sequenced by DirectiveSeq.
	Cohosts map[string]bool
	Locked  bool
	// Slice 6: a moderator turned guest screen share or guest chat off.
	// Host-held state like the lock, sequenced by DirectiveSeq.
	GuestShareDisabled bool
	GuestChatDisabled  bool
	chatBudget         joinBudget // UX-04: the room's chat bucket, kept under a receiver's send queue (plan D12, vet F2)
	directBudget       joinBudget // direct chats: the room's bucket for every direct frame (direct.go)
	// returnPasses holds the SHA-256 of each live return pass and its expiry
	// (send to waiting room, directive.go). A pass is spent by one knock. It
	// lives only in memory and goes with the room.
	returnPasses map[[32]byte]time.Time
}

type Member struct {
	ID            string
	send          chan []byte
	roomID        string
	endpointID    string
	ready         bool
	admitted      bool // true when the member counts against the admitted cap: at ready (direct join) or at Welcome acceptance (waiting guest)
	done          chan struct{}
	stopOnce      sync.Once
	token         string
	slot          int        // media slot; -1 until assigned at ready
	shareSlot     int        // screen-share slot (SCREEN-01 2.3); -1 when not sharing
	sharesHeard   bool       // told at its first media-ready which shares were already live
	shareBudget   joinBudget // the member's share-start bucket (2.3)
	chatBudget    joinBudget // UX-04: the member's chat bucket (plan D12)
	directBudget  joinBudget // direct chats: the member's bucket for messages (direct.go)
	setupBudget   joinBudget // direct chats: the member's bucket for pair setup frames (direct.go)
	pendingSSRCs  []uint32   // an in-flight answer's reserved SSRCs, checked with committed answers (2.4, D1)
	answerRejects int        // consecutive rejected answers; an accepted one resets it (2.4, Q8)
	mediaFailed   bool       // terminal: no further offers, answers dropped; never cleared (2.4, GM3)
	bridgeWant    uint64     // bumped by every share-slot grant and free (2.4 item 3)
	bridgeSent    uint64     // the bridgeWant the last successful PATCH was built from
	bridgeAt      time.Time  // when the last sync PATCH was sent (2.3 spacing)
	bridgeArmed   bool       // a paced sync attempt is scheduled
	bridgeClosed  bool       // removed or failed: no sync PATCH is sent or committed (2.4 item 4)
	bridgeFails   int        // consecutive failed calls on the endpoint; a success resets it (item 7)
	transport     *focus.IceUdpTransport
	answer        *focus.AnswerInfo
	pool          memberPool // pooled receive slots; empty in a hub without the bridge
	negotiating   bool
	offerRevision uint64
	offerVersion  uint64
	leaving       bool // true once the member sent `leave` (ruling k): its close is deliberate
	refused       bool // true once the server refused its knock: never joined, so no member-left (T9)
	knocked       bool // true once a Welcome admitted it from the waiting room; only such a member may be sent back there
	// hostPass marks a connection that presented the host pass while people
	// were already in the room's MLS group without the host (host reclaim
	// from a new tab). The group names the old tab's leaf as host (1.10) and
	// no member may add a new one, so it never joins the group: it hears no
	// room traffic, and the one thing it may do is end the meeting.
	hostPass bool
	// closeReason is the close text a moderation ending sends (Slice 4). It is
	// written once, by stopWith, before done closes; writePump reads it only
	// after done has closed.
	closeReason string
}

// Liveness (IR-H1): the hub pings every pingPeriod and drops a connection
// that has answered no pong within pongWait. A silently dead member then
// leaves within about 30 s, inside the 30 s knock deadline and the 45 s host
// grace. Browsers answer pings in the network stack, so a background tab
// that throttles its timers still answers.
const (
	pongWait   = 30 * time.Second
	pingPeriod = 20 * time.Second
)

func NewHub(f *focus.Client, log *log.Logger) *Hub {
	return &Hub{rooms: map[string]*Room{}, focus: f, log: log, limits: focus.DefaultLimits, epLocks: map[string]*epLock{}, now: time.Now, afterFunc: time.AfterFunc, pongWait: pongWait, pingPeriod: pingPeriod}
}

// CapAdmit lowers this server's room admission cap, for hardware that cannot
// carry DefaultLimits.Admit (LATCH_ROOM_CAP; the 2-core beta seats 12). It only
// ever lowers the cap: n <= 0, or n at or above the current cap, changes
// nothing. Media slots, share slots and the offer shape stay as they are. Call
// it before serving.
func (h *Hub) CapAdmit(n int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if n > 0 && n < h.limits.Admit {
		h.limits.Admit = n
	}
}

// enqueue is a non-blocking send; false means the queue is full and the
// caller should drop the member rather than silently lose a message.
func (m *Member) enqueue(b []byte) bool {
	select {
	case <-m.done:
		return false
	default:
	}
	select {
	case m.send <- b:
		return true
	case <-m.done:
		return false
	default:
		return false
	}
}

func (m *Member) stop() { m.stopOnce.Do(func() { close(m.done) }) }

// stopWith stops m and has writePump flush its queue and close the socket with
// reason (Slice 4: removed by host, meeting ended). A member already stopped
// keeps its first ending.
func (m *Member) stopWith(reason string) {
	m.stopOnce.Do(func() {
		m.closeReason = reason
		close(m.done)
	})
}

// hostAuthority reports whether id may take a host action: MLS commits,
// Welcomes and key-package fetches. While a host is present only the host may.
// Once the host has gone there is no host to gate on, so any member may (owner
// decision, 2026-09-22) — the frozen-room removal-only rule of 3.6 lives in
// the clients, because meet-signal never parses MLS and so cannot tell a
// removal from an Add.
func (r *Room) hostAuthority(id string) bool { return r.Host == "" || r.Host == id }

// knockless reports a connection that, while the creator token is required,
// is neither the host nor admitted by the host's Welcome: it has not knocked,
// or its knock was never answered. It may not announce ready, hears no room
// traffic and is never announced (S1b admission). A host pass holder outside
// the group is knockless whether or not the token is required.
func (h *Hub) knockless(room *Room, m *Member) bool {
	return m.hostPass || (h.RequireHostToken && m.ID != room.Host && !m.admitted)
}

// groupMembersLocked counts the connections inside the room's MLS group:
// neither waiting, knockless nor holding only the host pass. The hub lock must
// be held.
func (h *Hub) groupMembersLocked(room *Room) int {
	n := 0
	for id, m := range room.Members {
		if room.Waiting[id] == nil && !h.knockless(room, m) && !m.hostPass {
			n++
		}
	}
	return n
}

// endIfOnlyPassLocked ends a host-less room whose last group member has gone
// while a host pass holder is still connected: there is nobody left to meet,
// and a pass holder never joins the group. It reports whether the room ended.
// The hub lock must be held.
func (h *Hub) endIfOnlyPassLocked(room *Room) bool {
	if room.Host != "" || len(room.Members) == 0 {
		return false
	}
	for _, m := range room.Members {
		if !m.hostPass {
			return false
		}
	}
	h.endMeetingLocked(room)
	return true
}

// Refusal reasons, sent as the WebSocket close text.
const (
	refuseNoHost   = "no-host"
	refuseTaken    = "duplicate clientId or room full"
	refuseHostHere = "host-here" // the host pass was presented while the host is connected

	// Slice 4 moderation endings, sent as the close text after the queue.
	closeRemoved      = "removed-by-host"
	closeMeetingEnded = "meeting-ended"
	// Send to waiting room: the member knocks again with its return pass.
	closeReturned = "returned-to-waiting"
)

// register admits a connection and returns the member, or nil and the reason
// the connection was refused. hostToken is the creator token of 3.1 when the
// connection claims the room's host seat.
func (h *Hub) register(roomID, clientID, hostToken string) (*Member, string) {
	return h.registerWithSession(roomID, clientID, hostToken, "")
}

// registerWithSession is register plus the host's session token of 3.5: a
// disconnected host reconnects with the same clientId inside the grace
// window and keeps the seat. Nothing about the caller's address is read or
// kept: the limits at the door are the room's own.
func (h *Hub) registerWithSession(roomID, clientID, hostToken, sessionToken string) (*Member, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.registry != nil && !h.registry.Exists(roomID) {
		return nil, refuseNoHost // the room ended or expired between the 404 check and now
	}
	// The claim is settled before the room exists in the hub, so a wrong token
	// leaves nothing behind. The registry lock is taken under h.mu here exactly
	// as it is for Exists and Joined, so the lock order is unchanged.
	claimedHost := false
	if hostToken != "" {
		if h.registry == nil || !h.registry.ClaimHost(roomID, hostToken) {
			return nil, refuseNoHost
		}
		claimedHost = true
	}
	room, ok := h.rooms[roomID]
	if ok {
		// A lapsed host grace changes what this join sees: the room may be
		// host-less, or gone entirely.
		h.sweepRoomLocked(room)
		if h.rooms[roomID] == nil {
			room, ok = nil, false
		}
	}
	// Host reclaim: the pass may be presented again while the room lives.
	// It never displaces a connected host. With the host gone and nobody in
	// the group, the new connection takes the seat and starts the group
	// afresh; with people in the group, it gets the host pass powers only.
	hostPass := false
	if claimedHost && ok {
		if room.Host != "" && room.HostGoneAt.IsZero() {
			return nil, refuseHostHere
		}
		if h.groupMembersLocked(room) > 0 {
			claimedHost, hostPass = false, true
		}
	}
	if h.RequireHostToken && !claimedHost && !hostPass && (!ok || room.Host == "") {
		return nil, refuseNoHost
	}
	if !ok {
		room = &Room{
			ID:          roomID,
			MeetingID:   newMeetingID(),
			Members:     map[string]*Member{},
			Waiting:     map[string]*WaitingEntry{},
			KeyPackages: map[string]string{},
			invites:     map[string]*Invite{},
			MultiPinAll: true, // owner 18:17: a fresh room lets everyone pin 9
			MultiPin:    map[string]bool{},
			Cohosts:     map[string]bool{},
			dummyHash:   computeInviteHash(roomID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00"),
		}
		h.rooms[roomID] = room
		if h.onRoomCreated != nil {
			h.onRoomCreated(room)
		}
	}
	if room.Members[clientID] != nil {
		return nil, refuseTaken
	}
	// A clientId with a waiting entry is taken too. A waiting entry ends with
	// its connection (unregisterLocked), so this refuses only a live
	// duplicate of a knocking guest.
	if room.Waiting[clientID] != nil {
		return nil, refuseTaken
	}
	// The host seat is reserved for the whole grace window (3.5): only the
	// disconnected host's session token reclaims it; anything else presenting
	// the host's clientId is a duplicate.
	reclaiming := false
	if room.Host == clientID && !room.HostGoneAt.IsZero() {
		if sessionToken == "" || subtle.ConstantTimeCompare([]byte(sessionToken), []byte(room.HostSession)) != 1 {
			return nil, refuseTaken
		}
		reclaiming = true
	}
	// The connection ceiling is the admitted cap plus the waiting cap (3.2):
	// waiting guests hold no JVB endpoint, so they cost a connection but no
	// media capacity.
	if len(room.Members) >= h.limits.Admit+maxWaitingPerRoom {
		return nil, refuseTaken
	}
	// Media slots are assigned at ready, never at the door: a connection
	// that never becomes admitted never holds one.
	m := &Member{ID: clientID, send: make(chan []byte, 64), roomID: roomID, done: make(chan struct{}), token: newMeetingID(), slot: -1, shareSlot: -1, hostPass: hostPass}
	room.Members[clientID] = m
	if hostPass {
		// Outside the group: no join order, no admin hint, no knock deadline,
		// no roster. It learns only its own id and that it holds the pass.
		m.enqueue(mustMarshal(&Message{Type: TypeJoined, ClientID: clientID, Token: m.token, HostPass: true}))
		return m, ""
	}
	room.JoinOrder = append(room.JoinOrder, clientID)
	if claimedHost {
		if room.Host != "" && room.Host != clientID {
			// The seat passes from the dropped tab to this one: the old
			// tab's key package goes with it.
			delete(room.KeyPackages, room.Host)
		}
		room.Host = clientID
		room.HostSession = m.token
		room.HostGoneAt = time.Time{}
		room.hostClaimed = true
	}
	if room.Admin == "" {
		room.Admin = clientID
		// Until the token is required, the first connection is still the host,
		// so a room created before this change behaves as it always has.
		if room.Host == "" && !h.RequireHostToken {
			room.Host = clientID
			room.HostSession = m.token
		}
	}
	if reclaiming {
		room.HostGoneAt = time.Time{}
		room.HostSession = m.token
	}
	if h.knockless(room, m) {
		// The member list is room traffic: a connection the host has not
		// admitted learns only its own id and token here, and the roster
		// only with the Welcome that admits it (ws.go, TypeMLSWelcome). That
		// Welcome reaches it only while it is waiting on its knock: the host's
		// Welcome for a knockless connection with no waiting entry is not sent,
		// nor is one whose admit names a knock other than the waiting one.
		m.enqueue(mustMarshal(&Message{Type: TypeJoined, ClientID: clientID, Token: m.token}))
		h.armKnockDeadlineLocked(room, m)
	} else {
		joined := &Message{Type: TypeJoined, ClientID: clientID, Admin: room.Admin, Members: rosterLocked(room, clientID), Seq: room.MLSSeq, Token: m.token, Directives: directiveStateLocked(room, clientID)}
		if reclaiming {
			joined.Admitting = admittingLocked(room, clientID)
		}
		m.enqueue(mustMarshal(joined))
	}
	if reclaiming || (claimedHost && len(room.Waiting) > 0) {
		// Knocks held during the grace are shown to the returning host, in
		// the same tab or, by the host pass, a new one.
		h.sendWaitingKnocksLocked(room, m)
	}
	if h.registry != nil {
		h.registry.Joined(roomID)
	}
	return m, ""
}

// rosterLocked lists self first, then the ready members in join order: the
// members already in the group. The hub lock must be held.
func rosterLocked(room *Room, self string) []string {
	members := []string{self}
	for _, id := range room.JoinOrder {
		if id != self && room.Members[id].ready {
			members = append(members, id)
		}
	}
	return members
}

// admittingLocked lists members whose Welcome has admitted them into MLS but
// whose ready has not resolved yet. On reclaim this server-owned state lets the
// host preserve only genuine in-flight leaves.
func admittingLocked(room *Room, self string) []string {
	members := []string{}
	for _, id := range room.JoinOrder {
		member := room.Members[id]
		if id != self && member.admitted && !member.ready {
			members = append(members, id)
		}
	}
	return members
}

// Healthy reports whether the hub lock could be taken within d. A lock that
// stays held has stopped signaling for every room on the process (A10-001),
// and /healthz then answers 503 so a health check can see it.
func (h *Hub) Healthy(d time.Duration) bool {
	deadline := time.Now().Add(d)
	for !h.mu.TryLock() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.mu.Unlock()
	return true
}

func (h *Hub) unregister(m *Member) {
	// The locked section is its own function with a deferred unlock, so a
	// panic under h.mu releases the lock instead of stopping signaling for
	// every room on the process (P-S D1 item 11).
	meetingID, roomClosed := h.unregisterLocked(m)
	if meetingID == "" {
		return // the member was already gone
	}
	if roomClosed {
		h.expireConference(meetingID)
		h.log.Printf("room closed")
		return
	}
	h.log.Printf("member left")
}

// unregisterLocked removes the member under h.mu, queues its endpoint's
// expire (SCREEN-01 2.4 item 2), and reports the conference cleanup to run
// once the lock is released, when the room closed with the departure.
func (h *Hub) unregisterLocked(m *Member) (meetingID string, roomClosed bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	if room == nil || room.Members[m.ID] != m {
		return "", false
	}
	delete(room.Members, m.ID)
	delete(room.KeyPackages, m.ID)
	// A waiting guest's knock ends with its connection, at once: the server
	// keeps nothing to match a later re-knock to it. The host and co-hosts
	// hear it go; the guest's re-knock arrives as a new knock.
	wasWaiting := room.Waiting[m.ID] != nil
	if entry := room.Waiting[m.ID]; entry != nil && !m.admitted {
		delete(room.Waiting, m.ID)
		h.sendToModeratorsLocked(room, &Message{Type: TypeKnockWithdrawn, ClientID: m.ID, Knock: &Knock{ID: entry.KnockID}})
	}
	for i, id := range room.JoinOrder {
		if id == m.ID {
			room.JoinOrder = append(room.JoinOrder[:i], room.JoinOrder[i+1:]...)
			break
		}
	}
	meetingID = room.MeetingID
	// The marker is set in the section that frees the ID, so a rejoin under
	// it waits for this expire (2.4 items 2 and 4).
	m.bridgeClosed = true
	h.queueExpireLocked(meetingID, m.endpointID)

	// Ruling k: a deliberate `leave` ends the claimed host seat at once; only
	// a real drop keeps the grace of 3.5.
	deliberateHost := room.Host == m.ID && room.hostClaimed && m.leaving
	if room.Host == m.ID {
		if room.hostClaimed {
			if !deliberateHost {
				// The token-crowned seat is retained for the grace window (3.5);
				// only its lapse — or a deliberate leave — ends it. It never
				// rotates.
				room.HostGoneAt = h.now()
				h.armRoomTimerLocked(room, hostGrace)
			}
		} else {
			// A fallback host has no grace: the seat clears at once, as at
			// B1, and the direct-join path keeps working.
			h.endDirectivesLocked(room)
			room.Host = ""
			room.HostSession = ""
		}
	}
	if len(room.Members) == 0 && room.Host == "" {
		delete(h.rooms, m.roomID)
		if h.registry != nil {
			h.registry.Delete(m.roomID)
		}
		return meetingID, true
	}
	if h.endIfOnlyPassLocked(room) {
		return meetingID, false // endMeetingLocked expires the conference itself
	}
	if room.Admin == m.ID && len(room.JoinOrder) > 0 {
		// Routing hint only; see Room.Admin. It passes to the first connection
		// that hears room traffic: a waiting guest or knockless connection is
		// outside the group and could not commit the departed leaves. When
		// none does, the hint stays put: a host reclaiming the seat is then
		// still the admin and passes the hint on when leaving.
		for _, id := range room.JoinOrder {
			if other := room.Members[id]; room.Waiting[id] == nil && !h.knockless(room, other) {
				room.Admin = id
				break
			}
		}
	}
	admin := room.Admin
	// A waiting guest was never announced, so its departure is not either:
	// its knock was withdrawn above and nothing is broadcast. A guest whose
	// knock the server refused (waiting caps, the join-rate budgets, T9)
	// never joined either: a refused join sends nothing to the room. An
	// admitted connection is always announced, whatever its refused mark or
	// waiting entry (REFUSED-LEAVE-1).
	if m.admitted || (!m.refused && !wasWaiting && !h.knockless(room, m)) {
		h.broadcastLocked(room, &Message{Type: TypeMemberLeft, ClientID: m.ID, Admin: admin})
		h.memberLeftDirectivesLocked(room, m.ID)
	}
	if deliberateHost {
		// The members already have member-left for the host; the seat ending
		// and its host-departed follow it (ruling k).
		h.hostDepartedLocked(room)
	}
	// Leave, drop and liveness expiry all end here (2.4 item 4).
	h.releaseShareSlotLocked(room, m)
	room.MediaRevision++
	h.refreshOffersLocked(room)
	return meetingID, false
}

func (h *Hub) expireConference(meetingID string) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), focusTimeout)
		defer cancel()
		if err := h.focus.ExpireConference(ctx, meetingID); err != nil {
			h.log.Printf("expire conference failed")
		}
	}()
}

// broadcastLocked fans out to every member. The hub lock is held, which is
// what makes MLS commit ordering total. A member whose queue is full is
// dropped: silently losing an MLS commit would wedge the group.
func (h *Hub) broadcastLocked(room *Room, msg *Message) {
	data := mustMarshal(msg)
	for _, m := range room.Members {
		if room.Waiting[m.ID] != nil || h.knockless(room, m) {
			continue // waiting guests and knockless connections get no room traffic (3.2)
		}
		if !m.enqueue(data) {
			h.log.Printf("send queue full, kicking member")
			m.stop()
		}
	}
}

func (h *Hub) sendTo(room *Room, to string, msg *Message) bool {
	m, ok := room.Members[to]
	if !ok {
		return false
	}
	if !m.enqueue(mustMarshal(msg)) {
		m.stop()
		return false
	}
	return true
}

func newMeetingID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	// RFC 4122 variant/version bits, cheap and only cosmetic here.
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	s := hex.EncodeToString(b[:])
	return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
}
