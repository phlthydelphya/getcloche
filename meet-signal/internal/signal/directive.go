package signal

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"maps"
	"slices"
	"time"
)

// Host-held room state for UX-01 pin and spotlight (docs/design/
// 2026-09-27-ux01-pin-spotlight.md rev 2.2): the spotlight set (§2) and the
// multi-pin grants (§3). The server holds it for the room's life, sequences
// every change with Room.DirectiveSeq, and tells each new member once, in
// joined or in the Welcome that admits them. It changes a view, never keys or
// media: meet-signal is outside the E2EE boundary, and an honest server is what
// refuses anyone who isn't the host (§1).

const (
	spotlightMax = 9

	directiveSpotlight = "spotlight"
	directiveMultiPin  = "multipin"

	opAdd    = "add"
	opRemove = "remove"
	opClear  = "clear"

	// Slice 4 roles and moderation (AGENTS.md §3 E). The host alone promotes
	// and demotes co-hosts, locks the room and ends the meeting; the host and
	// co-hosts mute and remove. Nobody mutes or removes the host.
	actionPromoteCohost   = "promote_cohost"
	actionDemoteCohost    = "demote_cohost"
	actionLockRoom        = "lock_room"
	actionEndMeeting      = "end_meeting"
	actionMuteParticipant = "mute_participant"
	actionMuteAll         = "mute_all"
	actionKickParticipant = "kick_participant"
	// Slice 5: a co-host's answers to a knock, relayed to the host, whose client
	// alone sends the MLS Add, the Welcome and the tagged decision.
	actionAdmitGuest = "admit_guest"
	actionDenyGuest  = "deny_guest"
	actionAdmitAll   = "admit_all"
	// Slice 6: the host or a co-host turns guest screen share or guest chat
	// off (enabled true) or back on. Share is refused here at share-start; the
	// server can't read chat, so every receiving client drops a guest's text
	// while chat is off (hands and reactions still go through).
	actionDisableGuestShare = "disable_guest_share"
	actionDisableGuestChat  = "disable_guest_chat"
	// Send to waiting room (plan 2026-11-25): the host or a co-host moves an
	// admitted guest back to the waiting room until a moderator lets them in.
	actionSendToWaiting = "send_to_waiting"

	// The host's own operational refusals, which its client survives (F-2).
	codeSpotlightFull   = "spotlight-full"
	codeDirectiveTarget = "directive-target"
	// codeNotModerator refuses a mute or removal from an admitted member who
	// is no longer a co-host: a demotion can cross the click, and the client
	// survives it.
	codeNotModerator = "not-moderator"
	// codeGuestShareDisabled refuses a guest's share-start while a moderator
	// has guest share off (Slice 6).
	codeGuestShareDisabled = "guest-share-disabled"
	// codeWaitingFull refuses a send to the waiting room while every waiting
	// seat is taken or held for someone already sent there.
	codeWaitingFull = "waiting-full"
)

// returnPassBytes is the size of a send-to-waiting return pass.
const returnPassBytes = 16

// Directive is a host-directive's payload. From the client the server reads
// only Action, Op, Target and Enabled. Spotlight and Seq are the server's, and
// so is Message.From (§1, N4).
type Directive struct {
	Action    string   `json:"action"`
	Op        string   `json:"op,omitempty"`
	Target    string   `json:"target,omitempty"`
	Enabled   *bool    `json:"enabled,omitempty"`
	Spotlight []string `json:"spotlight,omitempty"` // server -> client, on spotlight: the whole set; absent means empty
	Seq       uint64   `json:"seq,omitempty"`       // server -> client: Room.DirectiveSeq after this change
}

// DirectiveState is what a new member is told once (§2, §3 "New members"): who
// the host is, the set and its seq, the room-wide toggle, and the member's own
// grant, never anyone else's. The host alone also gets Grants, every personal
// grant, as it is told of each one live (§3 :172; 6b, G-1).
type DirectiveState struct {
	Host        string   `json:"host,omitempty"`
	Spotlight   []string `json:"spotlight,omitempty"`
	Seq         uint64   `json:"seq"`
	MultiPinAll bool     `json:"multiPinAll"`
	MultiPin    bool     `json:"multiPin"`
	Grants      []string `json:"grants,omitempty"`
	Cohosts     []string `json:"cohosts,omitempty"` // Slice 4: every co-host, sorted; roles are room-visible
	Locked      bool     `json:"locked,omitempty"`  // Slice 4: the room takes no new knocks
	// Slice 6: a moderator turned guest screen share or guest chat off.
	GuestShareDisabled bool `json:"guestShareDisabled,omitempty"`
	GuestChatDisabled  bool `json:"guestChatDisabled,omitempty"`
}

// directiveAuthority reports whether id may change host-held room state: the
// seated host. Unlike hostAuthority, a host-less room gives nobody this power
// (§1). Co-hosts join it in a later kit (§7 step 3; amendment §6.1 (c)).
func (r *Room) directiveAuthority(id string) bool { return r.Host != "" && r.Host == id }

// moderatorAuthority reports whether id may mute or remove: the seated host or
// a co-host the host promoted (Slice 4). A host-less room has no moderators.
func (r *Room) moderatorAuthority(id string) bool {
	return r.directiveAuthority(id) || (r.Host != "" && r.Cohosts[id])
}

// moderationAction reports the actions a co-host may take as well as the host.
func moderationAction(action string) bool {
	switch action {
	case actionMuteParticipant, actionMuteAll, actionKickParticipant, actionAdmitGuest, actionDenyGuest, actionAdmitAll,
		actionDisableGuestShare, actionDisableGuestChat, actionSendToWaiting:
		return true
	}
	return false
}

// admittedLocked reports whether id is a current admitted member: connected,
// admitted, and neither waiting nor knockless. The hub lock must be held.
func (h *Hub) admittedLocked(room *Room, id string) bool {
	m := room.Members[id]
	return m != nil && m.admitted && room.Waiting[id] == nil && !h.knockless(room, m)
}

func (h *Hub) handleHostDirective(m *Member, msg *Message) error {
	// A removal unregisters its target once the hub lock is released: this
	// deferred call runs after the deferred Unlock below.
	var removed *Member
	defer func() {
		if removed != nil {
			h.unregister(removed)
		}
	}()
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	d := msg.Directive
	if room != nil && m.hostPass {
		// Host reclaim outside the group: the pass ends the meeting, and
		// nothing else.
		if d == nil || d.Action != actionEndMeeting {
			return errText("the host pass may only end the meeting")
		}
		h.endMeetingLocked(room)
		return nil
	}
	if room != nil && m.ready && d != nil && moderationAction(d.Action) {
		if !room.moderatorAuthority(m.ID) {
			if h.admittedLocked(room, m.ID) {
				return codedError(codeNotModerator, "only the host or a co-host may moderate", m.ID)
			}
			return errText("only the ready host may send host directives")
		}
		switch d.Action {
		case actionKickParticipant:
			target, err := h.kickLocked(room, m.ID, d.Target)
			removed = target
			return err
		case actionSendToWaiting:
			target, err := h.sendToWaitingLocked(room, m.ID, d.Target)
			removed = target
			return err
		case actionAdmitGuest, actionDenyGuest, actionAdmitAll:
			return h.relayAnswerLocked(room, m.ID, d)
		case actionDisableGuestShare, actionDisableGuestChat:
			if d.Enabled == nil {
				return errText(d.Action + " without enabled")
			}
			h.guestToggleLocked(room, m.ID, d.Action, *d.Enabled)
			return nil
		}
		return h.muteLocked(room, m.ID, d)
	}
	if room == nil || !m.ready || !room.directiveAuthority(m.ID) {
		return errText("only the ready host may send host directives")
	}
	if d == nil {
		return errText("host-directive without a directive")
	}
	switch d.Action {
	case actionPromoteCohost, actionDemoteCohost:
		return h.cohostLocked(room, d.Target, d.Action == actionPromoteCohost)
	case actionLockRoom:
		if d.Enabled == nil {
			return errText("lock_room without enabled")
		}
		h.lockLocked(room, *d.Enabled)
		return nil
	case actionEndMeeting:
		h.endMeetingLocked(room)
		return nil
	case directiveSpotlight:
		return h.spotlightOpLocked(room, d.Op, d.Target)
	case directiveMultiPin:
		if d.Enabled == nil {
			return errText("multipin without enabled")
		}
		return h.multiPinLocked(room, d.Target, *d.Enabled)
	default:
		return errText("unknown host-directive action: " + d.Action)
	}
}

// spotlightOpLocked applies one op (§2). Add and remove name one person, so a
// host and a co-host editing at once can't wipe each other's change; clear is
// never refused. The hub lock must be held.
func (h *Hub) spotlightOpLocked(room *Room, op, target string) error {
	next := slices.Clone(room.Spotlight)
	switch op {
	case opAdd:
		if slices.Contains(next, target) {
			return codedError(codeDirectiveTarget, "already spotlit: "+target, target)
		}
		if !h.admittedLocked(room, target) {
			return codedError(codeDirectiveTarget, "not an admitted member: "+target, target)
		}
		if len(next) >= spotlightMax {
			return codedError(codeSpotlightFull, "the spotlight already holds 9", target)
		}
		next = append(next, target)
	case opRemove:
		i := slices.Index(next, target)
		if i < 0 {
			return codedError(codeDirectiveTarget, "not spotlit: "+target, target)
		}
		next = slices.Delete(next, i, i+1)
	case opClear:
		next = nil
	default:
		return errText("unknown spotlight op: " + op)
	}
	h.applySpotlightLocked(room, next)
	return nil
}

// applySpotlightLocked installs the set, bumps DirectiveSeq and sends the whole
// set to every admitted member, with the seq and the seated host as From (§2).
// Every change to the set goes through here: the host's ops and the changes
// the server makes itself. The hub lock must be held.
func (h *Hub) applySpotlightLocked(room *Room, next []string) {
	room.Spotlight = next
	room.DirectiveSeq++
	h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
		Action: directiveSpotlight, Spotlight: slices.Clone(next), Seq: room.DirectiveSeq}})
}

// multiPinLocked sets the room-wide toggle (empty target) or one member's
// personal grant (§3). The toggle goes to every admitted member; a grant only
// to the grantee and the host, never the rest of the room. The hub lock must
// be held.
func (h *Hub) multiPinLocked(room *Room, target string, enabled bool) error {
	if target == "" {
		room.MultiPinAll = enabled
		room.DirectiveSeq++
		h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
			Action: directiveMultiPin, Enabled: &enabled, Seq: room.DirectiveSeq}})
		return nil
	}
	if !h.admittedLocked(room, target) {
		return codedError(codeDirectiveTarget, "not an admitted member: "+target, target)
	}
	if room.MultiPin == nil {
		room.MultiPin = map[string]bool{}
	}
	if enabled {
		room.MultiPin[target] = true
	} else {
		delete(room.MultiPin, target)
	}
	h.sendGrantLocked(room, target, enabled)
	return nil
}

// sendGrantLocked bumps DirectiveSeq and tells the grantee, and the host if the
// host is someone else, about one personal grant. The hub lock must be held.
func (h *Hub) sendGrantLocked(room *Room, target string, enabled bool) {
	room.DirectiveSeq++
	grant := &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
		Action: directiveMultiPin, Target: target, Enabled: &enabled, Seq: room.DirectiveSeq}}
	h.sendTo(room, target, grant)
	if room.Host != "" && room.Host != target {
		h.sendTo(room, room.Host, grant)
	}
}

// moderationTargetLocked refuses a mute or removal aimed at the host, at the
// sender itself, or at anyone who is not an admitted member. The hub lock must
// be held.
func (h *Hub) moderationTargetLocked(room *Room, actor, target string) error {
	switch {
	case target != "" && target == room.Host:
		return codedError(codeDirectiveTarget, "the host cannot be muted or removed", target)
	case target == actor:
		return codedError(codeDirectiveTarget, "a moderator cannot target itself", target)
	case !h.admittedLocked(room, target):
		return codedError(codeDirectiveTarget, "not an admitted member: "+target, target)
	}
	return nil
}

// muteLocked tells one member, or every admitted member but the host and the
// sender, to mute its own mic (Slice 4). The server holds no mute state: the
// mic is the member's, and its client turns it off. From is the sender. The
// hub lock must be held.
func (h *Hub) muteLocked(room *Room, actor string, d *Directive) error {
	if d.Action == actionMuteAll {
		for _, id := range room.JoinOrder {
			if id == room.Host || id == actor || !h.admittedLocked(room, id) {
				continue
			}
			h.sendTo(room, id, &Message{Type: TypeHostDirective, From: actor, Directive: &Directive{Action: actionMuteAll}})
		}
		return nil
	}
	if err := h.moderationTargetLocked(room, actor, d.Target); err != nil {
		return err
	}
	h.sendTo(room, d.Target, &Message{Type: TypeHostDirective, From: actor, Directive: &Directive{Action: actionMuteParticipant, Target: d.Target}})
	return nil
}

// guestToggleLocked sets guest share or guest chat off (on true) or back on,
// and tells every admitted member, From the moderator who changed it. A repeat
// of the current value changes nothing. Turning guest share off ends every
// live guest share at once. The hub lock must be held.
func (h *Hub) guestToggleLocked(room *Room, actor, action string, on bool) {
	flag := &room.GuestChatDisabled
	if action == actionDisableGuestShare {
		flag = &room.GuestShareDisabled
	}
	if *flag == on {
		return
	}
	*flag = on
	room.DirectiveSeq++
	h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: actor, Directive: &Directive{
		Action: action, Enabled: &on, Seq: room.DirectiveSeq}})
	if action == actionDisableGuestShare && on {
		h.endGuestSharesLocked(room)
	}
}

// endGuestSharesLocked frees the share slot of every member who is neither the
// host nor a co-host, with one re-offer round for them all. The hub lock must
// be held.
func (h *Hub) endGuestSharesLocked(room *Room) {
	freed := false
	for _, id := range room.JoinOrder {
		if m := room.Members[id]; m != nil && !room.moderatorAuthority(id) && h.releaseShareSlotLocked(room, m) {
			freed = true
		}
	}
	if freed {
		room.MediaRevision++
		h.shareRoundLocked(room)
	}
}

// relayAnswerLocked passes a moderator's answer to a knock to the host's
// connection (Slice 5), From the sender. The server decides nothing here: the
// host's client runs its own Let in or Not today, so MLS commits and Welcomes
// stay the host's alone (hostAuthority). admit_guest and deny_guest name a
// guest whose knock is waiting and visible. The hub lock must be held.
func (h *Hub) relayAnswerLocked(room *Room, actor string, d *Directive) error {
	relay := &Directive{Action: d.Action}
	if d.Action != actionAdmitAll {
		entry := room.Waiting[d.Target]
		if entry == nil || !entry.HiddenUntil.IsZero() {
			return codedError(codeDirectiveTarget, "no knock waiting from: "+d.Target, d.Target)
		}
		relay.Target = d.Target
	}
	if !h.sendTo(room, room.Host, &Message{Type: TypeHostDirective, From: actor, Directive: relay}) {
		return codedError(codeDirectiveTarget, "the host is not connected", d.Target)
	}
	return nil
}

// kickLocked stops the target with the removed-by-host close (Slice 4) and
// returns it for the caller to unregister once the hub lock is released. The
// unregister frees its slot and endpoint and sends member-left, on which the
// host commits the MLS Remove. The target still holds the invite link, so the
// invite rotates under the same lock, keeping the waiting room. The hub lock
// must be held.
func (h *Hub) kickLocked(room *Room, actor, target string) (*Member, error) {
	if err := h.moderationTargetLocked(room, actor, target); err != nil {
		return nil, err
	}
	t := room.Members[target]
	t.stopWith(closeRemoved)
	h.rotateKeepWaitingLocked(room) // after stopWith: the target hears no fresh invite
	return t, nil
}

// sendToWaitingLocked sends an admitted guest back to the waiting room (plan
// 2026-11-25). The visit ends as a removal does, so the host's client commits
// the MLS Remove and the media slot is freed the same way. First the guest is
// handed a one-use return pass, and its client knocks again with it: the pass
// takes that knock past a lock, a revoked invite and the join rate
// (waiting.go). A moderator still has to let them in. Each live pass holds a
// waiting seat, so a guest sent out always finds one. The hub lock must be
// held.
func (h *Hub) sendToWaitingLocked(room *Room, actor, target string) (*Member, error) {
	if err := h.moderationTargetLocked(room, actor, target); err != nil {
		return nil, err
	}
	t := room.Members[target]
	if !t.knocked {
		return nil, codedError(codeDirectiveTarget, "not admitted from the waiting room: "+target, target)
	}
	h.pruneReturnPassesLocked(room) // only live passes hold seats
	if len(room.Waiting)+len(room.returnPasses) >= maxWaitingPerRoom {
		return nil, codedError(codeWaitingFull, "the waiting room is full", target)
	}
	var b [returnPassBytes]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	pass := base64.StdEncoding.EncodeToString(b[:])
	if room.returnPasses == nil {
		room.returnPasses = map[[32]byte]time.Time{}
	}
	room.returnPasses[sha256.Sum256([]byte(pass))] = h.now().Add(waitingExpiry)
	// The queue write comes first: stopWith closes done, and enqueue refuses
	// a stopped member.
	t.enqueue(mustMarshal(&Message{Type: TypeReturned, ReturnPass: pass}))
	t.stopWith(closeReturned)
	return t, nil
}

// pruneReturnPassesLocked drops room's expired return passes. The hub lock
// must be held.
func (h *Hub) pruneReturnPassesLocked(room *Room) {
	now := h.now()
	for key, expires := range room.returnPasses {
		if !now.Before(expires) {
			delete(room.returnPasses, key)
		}
	}
}

// spendReturnPassLocked reports whether pass is a live return pass of room,
// and spends it: a pass admits one knock to the waiting room. An empty,
// malformed, unknown or expired pass reports false. The hub lock must be
// held.
func (h *Hub) spendReturnPassLocked(room *Room, pass string) bool {
	if !isBase64Of(pass, returnPassBytes) {
		return false
	}
	key := sha256.Sum256([]byte(pass))
	expires, ok := room.returnPasses[key]
	if !ok {
		return false
	}
	delete(room.returnPasses, key)
	return h.now().Before(expires)
}

// cohostLocked promotes or demotes one admitted member other than the host,
// and tells the room. A repeat of the current role changes nothing. The hub
// lock must be held.
func (h *Hub) cohostLocked(room *Room, target string, on bool) error {
	if target == "" || target == room.Host || !h.admittedLocked(room, target) {
		return codedError(codeDirectiveTarget, "not an admitted guest: "+target, target)
	}
	if room.Cohosts[target] == on {
		return nil
	}
	if on {
		room.Cohosts[target] = true
	} else {
		delete(room.Cohosts, target)
	}
	h.sendCohostLocked(room, target, on)
	if !on && room.GuestShareDisabled {
		// Slice 6: a demoted co-host is a guest, and guest share is off.
		h.endGuestSharesLocked(room)
	}
	if on {
		// Slice 5: after the promotion, so the new co-host decodes these as one.
		h.sendWaitingKnocksLocked(room, room.Members[target])
	}
	return nil
}

// sendCohostLocked bumps DirectiveSeq and tells every admitted member about
// one role change, From the seated host. The hub lock must be held.
func (h *Hub) sendCohostLocked(room *Room, target string, on bool) {
	action := actionDemoteCohost
	if on {
		action = actionPromoteCohost
	}
	room.DirectiveSeq++
	h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
		Action: action, Target: target, Seq: room.DirectiveSeq}})
}

// lockLocked sets the room lock and tells every admitted member. The hub lock
// must be held.
func (h *Hub) lockLocked(room *Room, on bool) {
	room.Locked = on
	room.DirectiveSeq++
	h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
		Action: actionLockRoom, Enabled: &on, Seq: room.DirectiveSeq}})
}

// endMeetingLocked ends the meeting for everyone (Slice 4). Admitted members
// hear meeting_ended, waiting guests are answered no-host, and every
// connection closes with the meeting-ended close once its queue is written.
// The room leaves the hub and the registry at once, its key packages, waiting
// set, invites and host-held state are cleared, and the conference expires.
// Each member's later unregister finds no room and does nothing. The hub lock
// must be held.
func (h *Hub) endMeetingLocked(room *Room) {
	ended := mustMarshal(&Message{Type: TypeMeetingEnded, From: room.Host})
	for _, m := range room.Members {
		if entry := room.Waiting[m.ID]; entry != nil {
			m.enqueue(mustMarshal(&Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: entry.KnockID, Decision: DecisionNoHost}}))
		} else if !h.knockless(room, m) {
			m.enqueue(ended)
		}
		m.bridgeClosed = true
		h.queueExpireLocked(room.MeetingID, m.endpointID)
		m.stopWith(closeMeetingEnded)
	}
	clear(room.Members)
	clear(room.Waiting)
	clear(room.KeyPackages)
	clear(room.invites)
	clear(room.MultiPin)
	clear(room.Cohosts)
	clear(room.returnPasses)
	room.JoinOrder, room.Spotlight = nil, nil
	room.Host, room.HostSession, room.HostGoneAt = "", "", time.Time{}
	delete(h.rooms, room.ID)
	if h.registry != nil {
		h.registry.Delete(room.ID)
	}
	h.expireConference(room.MeetingID)
}

// directiveStateLocked is what member id is told when it joins (§2, §3): the
// host, the set and its seq, the toggle, and id's own grant only. The seated
// host also gets the list of grants, sorted (6b, G-1). The hub lock must be held.
func directiveStateLocked(room *Room, id string) *DirectiveState {
	s := &DirectiveState{Host: room.Host, Spotlight: slices.Clone(room.Spotlight), Seq: room.DirectiveSeq,
		MultiPinAll: room.MultiPinAll, MultiPin: room.MultiPin[id], Locked: room.Locked,
		GuestShareDisabled: room.GuestShareDisabled, GuestChatDisabled: room.GuestChatDisabled}
	if len(room.Cohosts) > 0 {
		s.Cohosts = slices.Sorted(maps.Keys(room.Cohosts))
	}
	if id != "" && id == room.Host {
		for grantee := range room.MultiPin {
			s.Grants = append(s.Grants, grantee)
		}
		slices.Sort(s.Grants)
	}
	return s
}

// memberLeftDirectivesLocked takes a departing member out of the set, with a
// new seq sent to everyone, and deletes their grant (§2, §3). It is called next
// to the member-left broadcast. The hub lock must be held.
func (h *Hub) memberLeftDirectivesLocked(room *Room, id string) {
	delete(room.MultiPin, id)
	delete(room.Cohosts, id) // the role ends with the seat; member-left tells the room
	if i := slices.Index(room.Spotlight, id); i >= 0 {
		h.applySpotlightLocked(room, slices.Delete(slices.Clone(room.Spotlight), i, i+1))
	}
}

// endDirectivesLocked puts host-made state back to how a fresh room starts
// when the host seat ends (§2, §3, Q6). The set clears, every personal grant
// clears, and the toggle is on again. Each change is sent From the departing
// host, before host-departed, so clients still trust the sender. The hub lock
// must be held, with room.Host still set. A BACKUP-01 takeover never gets here:
// it carries the state over (D-T).
func (h *Hub) endDirectivesLocked(room *Room) {
	if len(room.Spotlight) > 0 {
		h.applySpotlightLocked(room, nil)
	}
	for id := range room.MultiPin {
		delete(room.MultiPin, id)
		h.sendGrantLocked(room, id, false)
	}
	for _, id := range slices.Sorted(maps.Keys(room.Cohosts)) {
		delete(room.Cohosts, id)
		h.sendCohostLocked(room, id, false)
	}
	if room.Locked {
		h.lockLocked(room, false)
	}
	// Slice 6: guest share and chat come back on, as in a fresh room.
	h.guestToggleLocked(room, room.Host, actionDisableGuestShare, false)
	h.guestToggleLocked(room, room.Host, actionDisableGuestChat, false)
	if !room.MultiPinAll {
		on := true
		room.MultiPinAll = true
		room.DirectiveSeq++
		h.broadcastLocked(room, &Message{Type: TypeHostDirective, From: room.Host, Directive: &Directive{
			Action: directiveMultiPin, Enabled: &on, Seq: room.DirectiveSeq}})
	}
}
