// Package signal is meet-signal's core: WebSocket signaling, the MLS
// Delivery Service (key package store + totally ordered commit broadcast +
// welcome routing), and the JVB focus glue.
package signal

import "encoding/json"

// Knock is a waiting guest's admission request (3.2). The server relays it
// to the host verbatim; it never checks the proof.
type Knock struct {
	ID     string           `json:"knockId"`
	KPHash string           `json:"kpHash"`
	Proof  string           `json:"proof"`
	NameCt string           `json:"nameCt"`
	Invite *json.RawMessage `json:"invite,omitempty"`
	// Send to waiting room: from the guest, the one-use pass the server gave
	// it on returned; to moderators, that this knock came back from the room.
	ReturnPass string `json:"returnPass,omitempty"`
	Returning  bool   `json:"returning,omitempty"`
}

// Outcome is a decision about a knock (3.3, 3.4). From the host it carries
// the decision tag; from the server the tag is empty and the client shows
// the outcome as "server said".
type Outcome struct {
	KnockID  string `json:"knockId"`
	Decision string `json:"decision"`
	Tag      string `json:"tag,omitempty"`
}

// Admit is the guest's admission authenticator, relayed verbatim beside the
// Welcome (1.6). The server never checks AdmitAuth and cannot produce it: it
// is an HMAC under `K_admit`, which only an S-holder has. While the creator
// token is required, the server does check that KnockID decodes to the bytes
// of the target's waiting knock id (ws.go, TypeMLSWelcome).
type Admit struct {
	KnockID   string `json:"knockId"`
	AdmitAuth string `json:"admitAuth"`
}

// InvitePayload carries host-minted invite credentials or revoke target.
type InvitePayload struct {
	InviteID     string `json:"inviteId,omitempty"`
	InviteSecret string `json:"inviteSecret,omitempty"`
	ExpiresAt    int64  `json:"expiresAt,omitempty"`
	MaxUses      int    `json:"maxUses,omitempty"`
}

// InviteSummary is returned by invite-list without exposing secrets or hashes.
type InviteSummary struct {
	InviteID  string `json:"inviteId"`
	Status    string `json:"status"` // active, revoked, expired, spent
	CreatedAt int64  `json:"createdAt"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Uses      int    `json:"uses"`
	MaxUses   int    `json:"maxUses,omitempty"`
}

// Message is the single envelope used in both directions.
// Binary MLS payloads travel base64-encoded in Data.
type Message struct {
	Type       string          `json:"type"`
	From       string          `json:"from,omitempty"`
	To         string          `json:"to,omitempty"`
	Data       string          `json:"data,omitempty"`
	SDP        string          `json:"sdp,omitempty"`
	Seq        uint64          `json:"seq,omitempty"`
	Admin      string          `json:"admin,omitempty"`
	ClientID   string          `json:"clientId,omitempty"`
	Members    []string        `json:"members,omitempty"`
	Admitting  []string        `json:"admitting,omitempty"`
	Error      string          `json:"error,omitempty"`
	Code       string          `json:"code,omitempty"`
	Token      string          `json:"token,omitempty"`
	HostPass   bool            `json:"hostPass,omitempty"` // on joined: host reclaim outside the group (end meeting only)
	Knock      *Knock          `json:"knock,omitempty"`
	Outcome    *Outcome        `json:"outcome,omitempty"`
	Admit      *Admit          `json:"admit,omitempty"`
	Invite     *InvitePayload  `json:"invite,omitempty"`
	Invites    []InviteSummary `json:"invites,omitempty"`
	InviteID   string          `json:"inviteId,omitempty"`
	All        bool            `json:"all,omitempty"`
	ExpiresAt  int64           `json:"expiresAt,omitempty"`
	MaxUses    int             `json:"maxUses,omitempty"`
	ShareSlots int             `json:"shareSlots,omitempty"` // on media-ready: Limits.ShareSlots (SCREEN-01 2.3)
	Sharing    *bool           `json:"sharing,omitempty"`    // on share-state; a pointer so false is sent
	Directive  *Directive      `json:"directive,omitempty"`  // on host-directive (UX-01 pin/spotlight §2, §3)
	Directives *DirectiveState `json:"directives,omitempty"` // on joined and the Welcome: the host-held state, once

	// UX-04 chat-refused (plan 2026-10-03-ux04-chat-wiring.md, Task 2).
	Reason       string `json:"reason,omitempty"`       // "size" | "rate"
	RetryAfterMs int64  `json:"retryAfterMs,omitempty"` // wait this long before the next frame

	// Direct chats (direct.go): the frame's kind, and the sender's own number
	// for it, echoed only on direct-refused.
	Kind string `json:"kind,omitempty"`
	Ref  uint64 `json:"ref,omitempty"`

	// Send to waiting room: on returned, the one-use pass the guest knocks
	// with next (waiting.go).
	ReturnPass string `json:"returnPass,omitempty"`

	// Slice 7 kit, step 4: on page, the client's declared page size.
	PageSize int `json:"pageSize,omitempty"`
}

// Client -> server
const (
	TypeReady         = "ready"      // presence announce; server then broadcasts member-joined
	TypeMediaJoin     = "media-join" // request a JVB endpoint; server replies "offer"
	TypeAnswer        = "answer"     // SDP answer for the offer
	TypeMLSCommit     = "mls-commit"
	TypeMLSWelcome    = "mls-welcome" // Data -> To
	TypeLeave         = "leave"       // polite leave
	TypeInviteCreate  = "invite-create"
	TypeInviteRevoke  = "invite-revoke"
	TypeInviteList    = "invite-list"
	TypeShareStart    = "share-start"    // SCREEN-01 2.3: ask for a share slot
	TypeShareStop     = "share-stop"     // never refused
	TypeHostDirective = "host-directive" // UX-01 §2–§3; the server sends the same type back with From and seq set
	TypeChat          = "chat"           // UX-04: {data}, one MLS application message; the server relays the same type back with no From or Seq
	TypeDirect        = "direct"         // {to, kind, data, ref}; the server relays {from, kind, data} to `to` only (direct.go)
)

// Server -> client
const (
	TypeJoined         = "joined"        // {clientId, admin, members, seq}
	TypeMemberJoined   = "member-joined" // {clientId}
	TypeMemberLeft     = "member-left"   // {clientId, admin}
	TypeOffer          = "offer"         // {sdp}
	TypeMediaReady     = "media-ready"
	TypeError          = "error"
	TypeKnock          = "knock"           // {clientId, knock:{knockId, kpHash, proof, nameCt}}
	TypeOutcome        = "outcome"         // {outcome:{knockId, decision, tag}}
	TypeKnockWithdrawn = "knock-withdrawn" // {clientId, knock:{knockId}}; a re-knock replaced it (3.5)
	TypeHostDeparted   = "host-departed"   // {clientId}; the claimed host's seat ended (ruling k)
	TypeInviteCreated  = "invite-created"
	TypeInviteRevoked  = "invite-revoked"
	TypeInviteRotated  = "invite-rotated" // {invite:{inviteId, inviteSecret}}; to moderators after a removal (invite.go)
	TypeInvites        = "invite-list-resp"
	TypeShareState     = "share-state" // {clientId, sharing}; every grant and every free

	TypeChatRefused   = "chat-refused"   // UX-04: {reason, retryAfterMs}, to the sender only (amendment §3.6)
	TypeDirectRefused = "direct-refused" // {ref, reason, retryAfterMs}, to the sender only (direct.go)

	TypeMeetingEnded = "meeting_ended" // Slice 4: {from}; the host ended the meeting for all, and the socket closes next
	TypeReturned     = "returned"      // {returnPass}; a moderator sent this member to the waiting room, and the socket closes next
)

// Waiting-set decisions (3.4). not-now, denied, password and
// incompatible-client come from the host; expired, no-host and full are
// server-said.
const (
	DecisionNotNow             = "not-now"
	DecisionDenied             = "denied"
	DecisionPassword           = "password"
	DecisionIncompatibleClient = "incompatible-client"
	DecisionExpired            = "expired"
	DecisionNoHost             = "no-host"
	DecisionFull               = "full"
	DecisionInviteInvalid      = "invite-invalid"
	DecisionLocked             = "locked" // Slice 4: the host locked the room; server-said
)
