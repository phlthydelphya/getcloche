package signal

import (
	"encoding/base64"
	"maps"
	"slices"
	"time"
)

// The waiting-set cap (3.2) bounds one room's lobby. There is no per-caller
// cap: the server keeps nothing that tells one caller from another (Core
// Privacy Tenet, owner 2026-11-22), so the room's own limits are the only ones.
const maxWaitingPerRoom = 8

// notNowHide is how long a not-now knock stays hidden from the host (3.4).
const notNowHide = 60 * time.Second

// The password retry budget (3.4): after passwordRetryMax rejections inside
// passwordRetryWindow the server stops relaying the room's knocks until the
// window moves on. It is the room's budget, not a caller's.
const (
	passwordRetryMax    = 5
	passwordRetryWindow = time.Minute
)

// waitingExpiry is how long a knock may go unanswered (3.4).
const waitingExpiry = 10 * time.Minute

// knockDeadline is how long a connection that is neither the host nor
// admitted may stay open without knocking. The guest client knocks right
// after joined and one key-package upload; an idle socket would otherwise
// hold a connection slot forever. The margin is wide because a deadline close
// spends the guest's one automatic re-knock, and a slow network that misses
// the deadline once is likely to miss it again.
const knockDeadline = 30 * time.Second

// hostGrace is the host reconnect window (3.5), chosen inside the FU-1 range
// of 30-60 s. While it runs the host seat is retained; when it lapses the
// host has departed and the room freezes.
const hostGrace = 45 * time.Second

// Knock field shapes. The server never checks the proof's value, but it does
// check that every field is the shape the host client decodes: an unchecked
// field that throws in the host's decoder would end the host session.
const (
	knockIDBytes        = 16
	knockKPHashBytes    = 32
	knockProofBytes     = 32
	maxKnockNameCtBytes = 1024
)

func isBase64Of(s string, n int) bool {
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	return err == nil && len(b) == n
}

func validKnock(k *Knock) bool {
	if !isBase64Of(k.ID, knockIDBytes) || !isBase64Of(k.KPHash, knockKPHashBytes) || !isBase64Of(k.Proof, knockProofBytes) {
		return false
	}
	if len(k.NameCt) > base64.StdEncoding.EncodedLen(maxKnockNameCtBytes) {
		return false
	}
	name, err := base64.StdEncoding.Strict().DecodeString(k.NameCt)
	return err == nil && len(name) <= maxKnockNameCtBytes
}

// The join-rate budget (T9, D4): a join spends one token from the room's
// bucket when its knock is accepted, and a refusal spends none. Approved
// values (owner, 2026-09-22): the burst is Limits.Admit, refilling one join
// every 2 s, so a room can fill at once.
const roomJoinRefill = 2 * time.Second

// joinBudget is a token bucket on the hub clock (h.now; fake in tests). The
// zero value is a full bucket at every horizon.
type joinBudget struct {
	tokens float64
	at     time.Time // last spend; zero means never spent
}

func (b *joinBudget) refill(now time.Time, burst int, interval time.Duration) float64 {
	if b.at.IsZero() {
		return float64(burst)
	}
	tokens := b.tokens + float64(now.Sub(b.at))/float64(interval)
	if tokens > float64(burst) {
		tokens = float64(burst)
	}
	return tokens
}

// allow reports whether a token is available at now, without spending.
func (b *joinBudget) allow(now time.Time, burst int, interval time.Duration) bool {
	return b.refill(now, burst, interval) >= 1
}

// full reports whether every token is present at now: a full bucket carries
// no state and is equivalent to a missing one.
func (b *joinBudget) full(now time.Time, burst int, interval time.Duration) bool {
	return b.refill(now, burst, interval) >= float64(burst)
}

// spend consumes one token at now; the caller must have allowed every budget
// it spends together.
func (b *joinBudget) spend(now time.Time, burst int, interval time.Duration) {
	b.tokens = b.refill(now, burst, interval) - 1
	b.at = now
}

// handleKnock records a waiting entry and relays the knock to the host
// verbatim (3.2). INV-01 enforces a strict pipeline: format checks, room
// sanity, V7 failure budget check, invite credential validation, P-S join
// rate checks/spend, and waiting room caps/relay.
func (h *Hub) handleKnock(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	if room == nil {
		return errText("no such room")
	}

	// STEP 1: Format checks on knock fields except invite
	if msg.Knock == nil || msg.Knock.ID == "" {
		return errText("missing knock payload")
	}
	if !validKnock(msg.Knock) {
		return errText("malformed knock payload")
	}

	// STEP 2: Sweep, host presence check (DecisionNoHost), live clientId reuse check
	h.sweepRoomLocked(room)
	if room.Host == "" {
		h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionNoHost, "")
		return nil
	}
	// A knock reusing a live clientId is refused (3.2): already waiting, or
	// already an admitted member.
	if room.Waiting[m.ID] != nil || m.ready || m.admitted {
		return errText("knock reuses a live clientId")
	}
	// Send to waiting room: a live return pass (directive.go) is spent here.
	// It takes the knock past the lock, the retry budget, the invite and the
	// join rate, because a moderator sent this guest out to come back. The
	// host still decides. Any other pass value changes nothing.
	returning := h.spendReturnPassLocked(room, msg.Knock.ReturnPass)
	// Slice 4: a locked room refuses new knocks at once, before any budget is
	// spent. Knocks already waiting stay for the host to answer.
	if room.Locked && !returning {
		m.refused = true // never joined: its later close announces nothing (T9)
		h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionLocked, "")
		return nil
	}

	// STEP 3: V7 failure budget check (the room's passwordFails >= 5 ->
	// DecisionPassword), checked BEFORE the invite is read.
	if fails := room.passwordFails; !returning && len(fails) > 0 {
		kept := fails[:0]
		for _, at := range fails {
			if h.now().Sub(at) < passwordRetryWindow {
				kept = append(kept, at)
			}
		}
		room.passwordFails = kept
		if len(kept) >= passwordRetryMax {
			h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionPassword, "")
			return nil
		}
	}

	// STEP 4: Invite check (Invariant 5, R2)
	// Validate invite (inviteId, inviteSecret). If missing, malformed, unknown, wrong,
	// expired, or revoked: return invite-invalid, spend 1 failure unit in passwordFails,
	// and return nil without spending P-S tokens.
	inviteValid, inviteID := returning, ""
	if !returning {
		inviteValid, inviteID = h.checkInviteLocked(room, msg.Knock.Invite)
	}
	if !inviteValid {
		room.passwordFails = append(room.passwordFails, h.now())
		h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionInviteInvalid, "")
		return nil
	}

	// STEP 5: P-S join rate check and spend (T9, D4)
	now := h.now()
	if !returning && !room.joinRoom.allow(now, h.limits.Admit, roomJoinRefill) {
		m.refused = true // never joined: its later close announces nothing (T9)
		h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionFull, "")
		return nil
	}

	// STEP 6: Waiting cap, create WaitingEntry (with InviteID), and relay TypeKnock to host.
	// Each live return pass holds a seat for its guest, so only a returning
	// knock may take one of those.
	seats := len(room.Waiting)
	if !returning {
		seats += len(room.returnPasses)
	}
	if seats >= maxWaitingPerRoom {
		m.refused = true // never joined: its later close announces nothing (T9)
		h.closeWithOutcomeLocked(m, msg.Knock.ID, DecisionFull, "")
		return nil
	}

	if !returning {
		room.joinRoom.spend(now, h.limits.Admit, roomJoinRefill)
	}
	room.Waiting[m.ID] = &WaitingEntry{
		ClientID:  m.ID,
		KnockID:   msg.Knock.ID,
		KPHash:    msg.Knock.KPHash,
		Proof:     msg.Knock.Proof,
		NameCt:    msg.Knock.NameCt,
		CreatedAt: now,
		InviteID:  inviteID,
		Returning: returning,
	}
	// Slice 5: co-hosts see the waiting room too, to relay a Let in to the host.
	h.sendToModeratorsLocked(room, &Message{
		Type:     TypeKnock,
		ClientID: m.ID,
		Knock: &Knock{
			ID:        msg.Knock.ID,
			KPHash:    msg.Knock.KPHash,
			Proof:     msg.Knock.Proof,
			NameCt:    msg.Knock.NameCt,
			Returning: returning,
		},
	})
	return nil
}

// sendToModeratorsLocked sends msg to the host and every co-host (Slice 5):
// the people who list the waiting room. The hub lock must be held.
func (h *Hub) sendToModeratorsLocked(room *Room, msg *Message) {
	if room.Host != "" {
		h.sendTo(room, room.Host, msg)
	}
	for _, id := range slices.Sorted(maps.Keys(room.Cohosts)) {
		h.sendTo(room, id, msg)
	}
}

// withdrawFromCohostsLocked tells every co-host a knock left the host's list
// (Slice 5). The host's own client tracks its answers and expiries, so it is
// told nothing new. The hub lock must be held.
func (h *Hub) withdrawFromCohostsLocked(room *Room, entry *WaitingEntry) {
	msg := &Message{Type: TypeKnockWithdrawn, ClientID: entry.ClientID, Knock: &Knock{ID: entry.KnockID}}
	for _, id := range slices.Sorted(maps.Keys(room.Cohosts)) {
		h.sendTo(room, id, msg)
	}
}

// endWaitingLocked removes id's waiting entry: it was admitted, decided,
// refused or expired. Co-hosts drop it from their list (Slice 5). The hub
// lock must be held.
func (h *Hub) endWaitingLocked(room *Room, id string) {
	entry := room.Waiting[id]
	if entry == nil {
		return
	}
	delete(room.Waiting, id)
	h.withdrawFromCohostsLocked(room, entry)
}

// sendWaitingKnocksLocked shows every visible waiting knock to to: a host
// that reclaimed its seat, or a member just made co-host. The hub lock must
// be held.
func (h *Hub) sendWaitingKnocksLocked(room *Room, to *Member) {
	for _, entry := range room.Waiting {
		if !entry.HiddenUntil.IsZero() {
			continue
		}
		to.enqueue(mustMarshal(&Message{Type: TypeKnock, ClientID: entry.ClientID, Knock: &Knock{ID: entry.KnockID, KPHash: entry.KPHash, Proof: entry.Proof, NameCt: entry.NameCt, Returning: entry.Returning}}))
	}
}

// handleOutcome relays the host's decision on a knock (3.3, 3.4). The
// server accepts decisions only from room.Host and never interprets the tag.
func (h *Hub) handleOutcome(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	room := h.rooms[m.roomID]
	if room == nil {
		return errText("no such room")
	}
	if msg.Outcome == nil || msg.Outcome.KnockID == "" {
		return errText("missing outcome payload")
	}
	if room.Host != m.ID {
		return errText("only the host may decide")
	}
	h.sweepRoomLocked(room)
	var id string
	var entry *WaitingEntry
	for clientID, w := range room.Waiting {
		if w.KnockID == msg.Outcome.KnockID {
			id, entry = clientID, w
			break
		}
	}
	if entry == nil {
		return nil // already withdrawn or closed; nothing to answer
	}
	switch msg.Outcome.Decision {
	case DecisionNotNow:
		entry.HiddenUntil = h.now().Add(notNowHide)
		h.withdrawFromCohostsLocked(room, entry) // hidden from co-hosts too, until it re-shows
		// Re-show the knock when the hide ends, not on the next janitor tick
		// (3.4): the scheduler takes the hub lock and sweeps this room.
		h.armRoomTimerLocked(room, notNowHide)
		if guest := room.Members[id]; guest != nil {
			guest.enqueue(mustMarshal(&Message{Type: TypeOutcome, Outcome: msg.Outcome}))
		}
	case DecisionDenied, DecisionPassword, DecisionIncompatibleClient:
		if msg.Outcome.Decision == DecisionPassword {
			room.passwordFails = append(room.passwordFails, h.now())
		}
		h.endWaitingLocked(room, id)
		delete(room.KeyPackages, id)
		if guest := room.Members[id]; guest != nil {
			h.closeWithOutcomeLocked(guest, msg.Outcome.KnockID, msg.Outcome.Decision, msg.Outcome.Tag)
		}
	case "admit":
		// Admission intent: Welcome is the actual admission (3.3)
		return nil
	default:
		return errText("invalid decision: " + msg.Outcome.Decision)
	}
	return nil
}

// admittedCount counts the room's admitted members: those with
// m.admitted == true. The admitted cap is enforced wherever a
// connection becomes admitted -- at ready for a direct join, at the
// Welcome for a waiting guest.
func admittedCount(room *Room) int {
	n := 0
	for _, m := range room.Members {
		if m.admitted {
			n++
		}
	}
	return n
}

// Sweep expires waiting entries and re-shows not-now knocks whose hide has
// elapsed, in every room. Activity inside the hub sweeps the affected room
// on its own; Sweep exists for the periodic janitor and for tests.
func (h *Hub) Sweep() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, room := range h.rooms {
		h.sweepRoomLocked(room)
	}
}

// armRoomTimerLocked schedules a locked sweep of room after d, if the room
// still exists then. This is how a not-now hide ends on time instead of
// waiting for the janitor (3.4). The hub lock must be held.
func (h *Hub) armRoomTimerLocked(room *Room, d time.Duration) {
	if h.afterFunc == nil {
		return
	}
	roomID := room.ID
	h.afterFunc(d, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if current := h.rooms[roomID]; current != nil {
			h.sweepRoomLocked(current)
		}
	})
}

// armKnockDeadlineLocked closes m at the knock deadline unless by then it has
// knocked, been admitted or become the host. The hub lock must be held.
func (h *Hub) armKnockDeadlineLocked(room *Room, m *Member) {
	if h.afterFunc == nil {
		return
	}
	roomID := room.ID
	h.afterFunc(knockDeadline, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		room := h.rooms[roomID]
		if room == nil || room.Waiting[m.ID] != nil || !h.knockless(room, m) {
			return
		}
		m.stop()
	})
}

// hostDepartedLocked ends a claimed host's seat. It clears the seat, tells the
// admitted members the host has departed, answers waiting guests no-host (3.4)
// and ends an empty room. Ruling k: a deliberate `leave` calls it at once; a
// drop calls it when the grace lapses. The hub lock must be held.
// UX-01: host-made directive state ends with the seat, before host-departed.
func (h *Hub) hostDepartedLocked(room *Room) {
	h.endDirectivesLocked(room)
	departed := room.Host
	room.Host = ""
	room.HostSession = ""
	room.HostGoneAt = time.Time{}
	room.hostClaimed = false // the seat is truly gone
	// The admitted members hear it first: the waiting set is still intact, so
	// broadcastLocked skips the guests that are about to be answered no-host.
	h.broadcastLocked(room, &Message{Type: TypeHostDeparted, ClientID: departed})
	for id, entry := range room.Waiting {
		h.endWaitingLocked(room, id)
		delete(room.KeyPackages, id)
		if guest := room.Members[id]; guest != nil {
			h.closeWithOutcomeLocked(guest, entry.KnockID, DecisionNoHost, "")
		}
	}
	if len(room.Members) == 0 {
		delete(h.rooms, room.ID)
		if h.registry != nil {
			h.registry.Delete(room.ID)
		}
		h.expireConference(room.MeetingID)
		return
	}
	h.endIfOnlyPassLocked(room)
}

// sweepRoomLocked applies time to one room. The hub lock must be held.
func (h *Hub) sweepRoomLocked(room *Room) {
	now := h.now()
	if room.Host != "" && !room.HostGoneAt.IsZero() && now.Sub(room.HostGoneAt) >= hostGrace {
		// The host grace lapsed: the host has departed and the room freezes.
		h.hostDepartedLocked(room)
		return
	}
	for id, entry := range room.Waiting {
		if now.Sub(entry.CreatedAt) >= waitingExpiry {
			h.endWaitingLocked(room, id)
			delete(room.KeyPackages, id)
			if guest := room.Members[id]; guest != nil {
				h.closeWithOutcomeLocked(guest, entry.KnockID, DecisionExpired, "")
			}
			continue
		}
		if !entry.HiddenUntil.IsZero() && !now.Before(entry.HiddenUntil) {
			entry.HiddenUntil = time.Time{}
			h.sendToModeratorsLocked(room, &Message{Type: TypeKnock, ClientID: id, Knock: &Knock{ID: entry.KnockID, KPHash: entry.KPHash, Proof: entry.Proof, NameCt: entry.NameCt, Returning: entry.Returning}})
		}
	}
	h.pruneReturnPassesLocked(room)
}

// closeWithOutcomeLocked delivers an outcome and then drops the connection.
// The queue write comes first: stop closes done, and enqueue refuses a
// stopped member.
func (h *Hub) closeWithOutcomeLocked(m *Member, knockID, decision, tag string) {
	m.enqueue(mustMarshal(&Message{Type: TypeOutcome, Outcome: &Outcome{KnockID: knockID, Decision: decision, Tag: tag}}))
	m.stop()
}
