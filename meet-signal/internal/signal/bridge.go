package signal

import (
	"context"
	"sync"
	"time"
)

// Bridge sources follow the share slot (SCREEN-01 design 2.4, items 1 to 7).
// A member's JVB endpoint carries <id>-a1/<id>-v1 only while the member holds
// a share slot. Every grant and free bumps bridgeWant; a PATCH records the
// bridgeWant it was built from, and syncBridge sends until bridgeSent catches
// up, so a PATCH that went stale in flight is always corrected.

// epLock is one endpoint's JVB queue (2.4 item 2): every JVB call for the
// endpoint runs under mu, so calls reach JVB one at a time, in the hub's
// order. refs and the pending-expire marker (expiring, expired) are guarded
// by h.mu. The lock order is the endpoint lock, then h.mu.
type epLock struct {
	mu       sync.Mutex
	refs     int
	expiring int           // queued expires: the counted marker (rev 7.9)
	expired  chan struct{} // closed when expiring falls back to 0
}

func epKey(meetingID, endpointID string) string { return meetingID + "/" + endpointID }

// epRefLocked takes a reference on the endpoint's queue, creating it. h.mu
// must be held.
func (h *Hub) epRefLocked(key string) *epLock {
	e := h.epLocks[key]
	if e == nil {
		e = &epLock{}
		h.epLocks[key] = e
	}
	e.refs++
	return e
}

// epUnrefLocked drops a reference and deletes the entry at zero. h.mu must
// be held.
func (h *Hub) epUnrefLocked(key string, e *epLock) {
	e.refs--
	if e.refs == 0 {
		delete(h.epLocks, key)
	}
}

// lockEndpoint takes the endpoint's queue and returns its release. h.mu must
// not be held: code under h.mu never waits for an endpoint lock.
func (h *Hub) lockEndpoint(meetingID, endpointID string) func() {
	key := epKey(meetingID, endpointID)
	h.mu.Lock()
	e := h.epRefLocked(key)
	h.mu.Unlock()
	e.mu.Lock()
	return func() {
		e.mu.Unlock()
		h.mu.Lock()
		h.epUnrefLocked(key, e)
		h.mu.Unlock()
	}
}

// startBridgeSyncLocked records a share-slot grant or free for the bridge
// and starts its sync (2.4 item 3). h.mu must be held.
func (h *Hub) startBridgeSyncLocked(room *Room, m *Member) {
	m.bridgeWant++
	h.syncBridgeLocked(m, room.MeetingID)
}

// syncBridgeLocked starts a sync for m. It takes the endpoint reference here,
// under h.mu (2.4 item 2), so the queue entry exists from the moment a sync
// is due; the goroutine then waits for the endpoint lock holding no other
// lock. h.mu must be held.
func (h *Hub) syncBridgeLocked(m *Member, meetingID string) {
	key := epKey(meetingID, m.ID)
	e := h.epRefLocked(key)
	go func() {
		e.mu.Lock()
		failed := h.syncBridgeHeld(m, meetingID, true)
		e.mu.Unlock()
		h.mu.Lock()
		h.epUnrefLocked(key, e)
		h.mu.Unlock()
		if failed {
			h.failClosedFromBridge(m)
		}
	}()
}

// Bounded sync retries (2.4 item 7): after a failed PATCH the next attempt
// waits 500 ms, after a second 1 s; the third consecutive failure fails
// closed. Both gaps are at or above 2.3's 500 ms spacing.
const (
	bridgeRetryFirst  = 500 * time.Millisecond
	bridgeRetrySecond = time.Second
	bridgeFailCap     = 3
)

// syncBridgeHeld is the sync loop; the caller holds m's endpoint lock. Each
// PATCH is built from the committed answer and the slot as they are at send
// time, and its success sets bridgeSent to the bridgeWant it read, never to
// the current one. paced keeps the spacing; the re-check at answerMedia's
// commit sends at once. A wait (spacing or retry gap) is a timer that
// starts a new sync, so no lock is held while waiting and bridgeClosed
// and the generation are re-checked before every attempt. It reports the
// third consecutive failure; the caller fails closed after releasing the
// endpoint lock.
func (h *Hub) syncBridgeHeld(m *Member, meetingID string, paced bool) bool {
	for {
		h.mu.Lock()
		// bridgeClosed first, before anything reads the room (item 4, n2).
		if m.bridgeClosed || m.answer == nil || m.bridgeSent == m.bridgeWant || m.bridgeArmed {
			h.mu.Unlock()
			return false
		}
		gap := time.Duration(0)
		switch {
		case m.bridgeFails == 1:
			gap = bridgeRetryFirst
		case m.bridgeFails >= 2:
			gap = bridgeRetrySecond
		case paced:
			gap = shareRoundSpacing
		}
		if wait := m.bridgeAt.Add(gap).Sub(h.now()); gap > 0 && !m.bridgeAt.IsZero() && wait > 0 {
			m.bridgeArmed = true
			h.afterFunc(wait, func() {
				h.mu.Lock()
				m.bridgeArmed = false
				h.syncBridgeLocked(m, meetingID)
				h.mu.Unlock()
			})
			h.mu.Unlock()
			return false
		}
		want, withShare, answer := m.bridgeWant, m.shareSlot >= 0, m.answer
		m.bridgeAt = h.now()
		h.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), focusTimeout)
		err := h.focus.AcceptAnswer(ctx, meetingID, m.ID, answer, withShare)
		cancel()
		h.mu.Lock()
		if err != nil {
			// A third failure goes to the fail-closed section even after a
			// removal: that section's own re-check decides (n13, K-1).
			m.bridgeFails++
			failed := m.bridgeFails >= bridgeFailCap
			h.mu.Unlock()
			if failed {
				return true
			}
			continue
		}
		if m.bridgeClosed {
			h.mu.Unlock()
			return false // removed or failed while the PATCH was out: nothing is committed
		}
		m.bridgeFails = 0
		m.bridgeSent = want
		h.mu.Unlock()
	}
}

// failClosedFromBridge is item 7's fail-closed section. It re-checks
// bridgeClosed under h.mu first (rev 7.10, n13): a removal or the third
// rejection that got there first already queued the expire, and this
// section then does nothing. Only after that check does it read the room
// (n2). h.mu must not be held.
func (h *Hub) failClosedFromBridge(m *Member) {
	if h.failClosedHeld != nil {
		h.failClosedHeld(m)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if m.bridgeClosed {
		return
	}
	h.failClosedLocked(h.rooms[m.roomID], m)
}

// queueExpireLocked sets the endpoint's pending-expire marker, or counts one
// more on it (2.4 item 2, rev 7.1 and 7.9), and queues the expire through
// the endpoint's queue. The marker is set before the caller frees anything,
// so a rejoin's joinMedia sees it and waits; each expire holds its own
// reference, and only the last to finish clears the marker. h.mu must be
// held; the goroutine does the waiting.
func (h *Hub) queueExpireLocked(meetingID, endpointID string) {
	if endpointID == "" {
		return
	}
	key := epKey(meetingID, endpointID)
	e := h.epRefLocked(key)
	if e.expiring == 0 {
		e.expired = make(chan struct{})
	}
	e.expiring++
	held := h.expireHeld
	go func() {
		if held != nil {
			held(endpointID)
		}
		e.mu.Lock()
		ctx, cancel := context.WithTimeout(context.Background(), focusTimeout)
		err := h.focus.ExpireEndpoint(ctx, meetingID, endpointID)
		cancel()
		e.mu.Unlock()
		if err != nil {
			h.log.Printf("expire endpoint failed")
		}
		h.mu.Lock()
		if e.expiring--; e.expiring == 0 {
			close(e.expired)
			e.expired = nil
		}
		h.epUnrefLocked(key, e)
		h.mu.Unlock()
	}()
}

// expirePendingLocked returns the channel a joiner waits on while an expire
// for its endpoint is queued, or nil. h.mu must be held.
func (h *Hub) expirePendingLocked(meetingID, endpointID string) chan struct{} {
	if e := h.epLocks[epKey(meetingID, endpointID)]; e != nil && e.expiring > 0 {
		return e.expired
	}
	return nil
}
