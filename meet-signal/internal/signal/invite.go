package signal

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"time"
)

const maxLiveInvitesPerRoom = 64

// lp returns length-prefixed bytes: uint32be(len(b)) || b
func lp(b []byte) []byte {
	out := make([]byte, 4+len(b))
	binary.BigEndian.PutUint32(out[:4], uint32(len(b)))
	copy(out[4:], b)
	return out
}

// computeInviteHash calculates SHA-256("latch/invite/v1" ‖ LP(roomId) ‖ LP(inviteId) ‖ LP(inviteSecret))
func computeInviteHash(roomID, inviteID, inviteSecret string) [32]byte {
	h := sha256.New()
	h.Write([]byte("latch/invite/v1"))
	h.Write(lp([]byte(roomID)))
	h.Write(lp([]byte(inviteID)))
	h.Write(lp([]byte(inviteSecret)))
	var sum [32]byte
	copy(sum[:], h.Sum(nil))
	return sum
}

// dummyInviteHash computes a synthetic hash to equalize timing when inviteId is unknown or invalid.
func dummyInviteHash(roomID string) [32]byte {
	return computeInviteHash(roomID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00")
}

func (r *Room) getDummyHash() [32]byte {
	if r.dummyHash == [32]byte{} {
		r.dummyHash = computeInviteHash(r.ID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00")
	}
	return r.dummyHash
}

// checkInviteLocked validates the invite credentials presented in a knock.
// Returns true and the inviteID if valid; returns false and "" on any failure.
// Constant-time execution is enforced for all paths after Step 3.
func (h *Hub) checkInviteLocked(room *Room, rawInvite *json.RawMessage) (bool, string) {
	if rawInvite == nil || len(*rawInvite) == 0 {
		dummyTarget := room.getDummyHash()
		dummyComputed := computeInviteHash(room.ID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00")
		subtle.ConstantTimeCompare(dummyTarget[:], dummyComputed[:])
		return false, ""
	}

	var payload struct {
		ID     *string `json:"inviteId"`
		Secret *string `json:"inviteSecret"`
	}
	dec := json.NewDecoder(bytes.NewReader(*rawInvite))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil || payload.ID == nil || payload.Secret == nil {
		dummyTarget := room.getDummyHash()
		dummyComputed := computeInviteHash(room.ID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00")
		subtle.ConstantTimeCompare(dummyTarget[:], dummyComputed[:])
		return false, ""
	}

	idBytes, err1 := base64.RawURLEncoding.Strict().DecodeString(*payload.ID)
	secBytes, err2 := base64.RawURLEncoding.Strict().DecodeString(*payload.Secret)
	if err1 != nil || err2 != nil || len(idBytes) != 16 || len(secBytes) != 32 {
		dummyTarget := room.getDummyHash()
		dummyComputed := computeInviteHash(room.ID, "dummy-id-16byte-00", "dummy-secret-32byte-dummy-secret-00")
		subtle.ConstantTimeCompare(dummyTarget[:], dummyComputed[:])
		return false, ""
	}

	inv := room.invites[*payload.ID]
	computed := computeInviteHash(room.ID, *payload.ID, *payload.Secret)

	var target [32]byte
	if inv != nil {
		target = inv.SecretHash
	} else {
		target = room.getDummyHash()
	}

	matches := subtle.ConstantTimeCompare(target[:], computed[:]) == 1
	if inv == nil || !matches || inv.Revoked {
		return false, ""
	}
	if !inv.ExpiresAt.IsZero() && h.now().After(inv.ExpiresAt) {
		delete(room.invites, inv.ID)
		return false, ""
	}
	if inv.MaxUses > 0 && inv.Uses >= inv.MaxUses {
		return false, ""
	}

	return true, inv.ID
}

// handleInviteCreate creates a fresh room-wide invite credential for the host.
func (h *Hub) handleInviteCreate(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()

	room := h.rooms[m.roomID]
	if room == nil {
		return errText("no such room")
	}
	if room.Host != m.ID {
		return errText("only the host may create invites")
	}

	// B1: Spending uses descoped from RC-1; reject maxUses > 0 fail-closed
	if msg.MaxUses > 0 || (msg.Invite != nil && msg.Invite.MaxUses > 0) {
		return errText("single-use / maxUses invites not supported in RC-1")
	}

	now := h.now()
	pruneInvitesLocked(room, now)

	liveCount := 0
	for _, inv := range room.invites {
		if !inv.Revoked && (inv.ExpiresAt.IsZero() || now.Before(inv.ExpiresAt)) {
			liveCount++
		}
	}
	if liveCount >= maxLiveInvitesPerRoom {
		return errText("too many live invites")
	}

	var expiresAt time.Time
	if msg.ExpiresAt > 0 {
		if msg.ExpiresAt > 1e11 {
			expiresAt = time.UnixMilli(msg.ExpiresAt)
		} else {
			expiresAt = time.Unix(msg.ExpiresAt, 0)
		}
	}
	if msg.Invite != nil {
		if msg.Invite.ExpiresAt > 0 {
			if msg.Invite.ExpiresAt > 1e11 {
				expiresAt = time.UnixMilli(msg.Invite.ExpiresAt)
			} else {
				expiresAt = time.Unix(msg.Invite.ExpiresAt, 0)
			}
		}
	}

	inviteID, inviteSecret, err := mintInviteLocked(room, now, expiresAt)
	if err != nil {
		return err
	}

	res := mustMarshal(&Message{
		Type: TypeInviteCreated,
		Invite: &InvitePayload{
			InviteID:     inviteID,
			InviteSecret: inviteSecret,
			ExpiresAt:    msg.ExpiresAt,
			MaxUses:      0,
		},
	})
	if !m.enqueue(res) {
		m.stop()
	}
	return nil
}

// pruneInvitesLocked purges room's expired invites, and prunes revoked ones
// once the total reaches the capacity bound (N3). The hub lock must be held.
func pruneInvitesLocked(room *Room, now time.Time) {
	for id, inv := range room.invites {
		if !inv.ExpiresAt.IsZero() && now.After(inv.ExpiresAt) {
			delete(room.invites, id)
		}
	}
	if len(room.invites) >= maxLiveInvitesPerRoom {
		for id, inv := range room.invites {
			if inv.Revoked {
				delete(room.invites, id)
				if len(room.invites) < maxLiveInvitesPerRoom {
					break
				}
			}
		}
	}
}

// mintInviteLocked stores a fresh invite for room and returns its id and
// secret. The server keeps only the secret's hash. The hub lock must be held.
func mintInviteLocked(room *Room, now, expiresAt time.Time) (inviteID, inviteSecret string, err error) {
	var idRaw [16]byte
	var secRaw [32]byte
	if _, err := rand.Read(idRaw[:]); err != nil {
		return "", "", err
	}
	if _, err := rand.Read(secRaw[:]); err != nil {
		return "", "", err
	}
	inviteID = base64.RawURLEncoding.EncodeToString(idRaw[:])
	inviteSecret = base64.RawURLEncoding.EncodeToString(secRaw[:])
	if room.invites == nil {
		room.invites = make(map[string]*Invite)
	}
	room.invites[inviteID] = &Invite{
		ID:         inviteID,
		SecretHash: computeInviteHash(room.ID, inviteID, inviteSecret),
		CreatedAt:  now,
		ExpiresAt:  expiresAt,
		MaxUses:    0,
	}
	return inviteID, inviteSecret, nil
}

// rotateKeepWaitingLocked runs when a moderator removes a member, who still
// holds the room's invite link. It retires every live invite for new knocks
// and mints one fresh invite in their place, with the latest expiry among
// them. Unlike the host's Rotate (handleInviteRevoke), knocks already waiting
// keep their place: each passed the invite check when it came, so it is
// released from the retired invite, as a returning knock is never tied to
// one, and a moderator still decides. A room with no live invite (the host
// revoked them all) gets none. The host and the co-hosts hear the fresh
// invite. Nothing about the removed member is kept. The hub lock must be
// held, and the removed member must already be stopped, so it hears nothing.
func (h *Hub) rotateKeepWaitingLocked(room *Room) {
	now := h.now()
	pruneInvitesLocked(room, now)
	retired := map[string]bool{}
	var expiresAt time.Time
	never := false
	for id, inv := range room.invites {
		if inv.Revoked {
			continue
		}
		inv.Revoked = true
		retired[id] = true
		if inv.ExpiresAt.IsZero() {
			never = true
		} else if inv.ExpiresAt.After(expiresAt) {
			expiresAt = inv.ExpiresAt
		}
	}
	if len(retired) == 0 {
		return
	}
	if never {
		expiresAt = time.Time{}
	}
	for _, w := range room.Waiting {
		if retired[w.InviteID] {
			w.InviteID = ""
		}
	}
	inviteID, inviteSecret, err := mintInviteLocked(room, now, expiresAt)
	if err != nil {
		return // fail closed: the old link is retired, and the host's Rotate mints a new one
	}
	payload := &InvitePayload{InviteID: inviteID, InviteSecret: inviteSecret}
	if !expiresAt.IsZero() {
		payload.ExpiresAt = expiresAt.UnixMilli()
	}
	h.sendToModeratorsLocked(room, &Message{Type: TypeInviteRotated, Invite: payload})
}

// handleInviteRevoke revokes one or all room invites, enforcing Invariant 8.
func (h *Hub) handleInviteRevoke(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()

	room := h.rooms[m.roomID]
	if room == nil {
		return errText("no such room")
	}
	if room.Host != m.ID {
		return errText("only the host may revoke invites")
	}

	targetInviteID := ""
	if msg.Invite != nil && msg.Invite.InviteID != "" {
		targetInviteID = msg.Invite.InviteID
	} else if msg.InviteID != "" {
		targetInviteID = msg.InviteID
	}

	// N2: reject empty inviteId when all is false
	if !msg.All && targetInviteID == "" {
		return errText("inviteId is required when all is false")
	}

	revokeAll := msg.All || targetInviteID == "*" || targetInviteID == "all"
	if revokeAll {
		targetInviteID = "*"
	}

	revokedIDs := make(map[string]bool)
	for id, inv := range room.invites {
		if revokeAll || id == targetInviteID {
			if !inv.Revoked {
				inv.Revoked = true
				revokedIDs[id] = true
			}
		}
	}

	type withdrawal struct {
		clientID string
		knockID  string
	}
	var withdrawals []withdrawal
	for clientID, w := range room.Waiting {
		if revokeAll || revokedIDs[w.InviteID] || (targetInviteID != "" && w.InviteID == targetInviteID) {
			withdrawals = append(withdrawals, withdrawal{clientID: clientID, knockID: w.KnockID})
		}
	}

	// Invariant 8 & B4: Enqueue all knock-withdrawn messages to host before acknowledging.
	// If any enqueue fails, stop host immediately and DO NOT acknowledge.
	// Regardless of host enqueue success, all matching Waiting entries must be deleted
	// and guest connections closed with DecisionInviteInvalid.
	enqueueFailed := false
	for _, w := range withdrawals {
		withdrawnMsg := mustMarshal(&Message{
			Type:     TypeKnockWithdrawn,
			ClientID: w.clientID,
			Knock:    &Knock{ID: w.knockID},
		})
		if !enqueueFailed {
			if !m.enqueue(withdrawnMsg) {
				enqueueFailed = true
				m.stop()
			}
		}

		h.endWaitingLocked(room, w.clientID)
		delete(room.KeyPackages, w.clientID)

		if guest := room.Members[w.clientID]; guest != nil {
			h.closeWithOutcomeLocked(guest, w.knockID, DecisionInviteInvalid, "")
		}
	}

	if enqueueFailed {
		return nil
	}

	ackMsg := mustMarshal(&Message{
		Type:     TypeInviteRevoked,
		Invite:   &InvitePayload{InviteID: targetInviteID},
		InviteID: targetInviteID,
	})
	if !m.enqueue(ackMsg) {
		m.stop()
		return nil
	}

	return nil
}

// handleInviteList returns a list of invite summaries without secrets or hashes.
func (h *Hub) handleInviteList(m *Member, msg *Message) error {
	h.mu.Lock()
	defer h.mu.Unlock()

	room := h.rooms[m.roomID]
	if room == nil {
		return errText("no such room")
	}
	if room.Host != m.ID {
		return errText("only the host may list invites")
	}

	now := h.now()
	var summaries []InviteSummary
	for _, inv := range room.invites {
		status := "active"
		if inv.Revoked {
			status = "revoked"
		} else if !inv.ExpiresAt.IsZero() && now.After(inv.ExpiresAt) {
			status = "expired"
		} else if inv.MaxUses > 0 && inv.Uses >= inv.MaxUses {
			status = "spent"
		}
		var exp int64
		if !inv.ExpiresAt.IsZero() {
			exp = inv.ExpiresAt.UnixMilli()
		}
		summaries = append(summaries, InviteSummary{
			InviteID:  inv.ID,
			Status:    status,
			CreatedAt: inv.CreatedAt.Unix(),
			ExpiresAt: exp,
			Uses:      inv.Uses,
			MaxUses:   inv.MaxUses,
		})
	}

	res := mustMarshal(&Message{
		Type:    TypeInvites,
		Invites: summaries,
	})
	if !m.enqueue(res) {
		m.stop()
	}
	return nil
}
