package site

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
)

var (
	ErrExists = errors.New("room exists")
	ErrFull   = errors.New("too many pending rooms")
	ErrBusy   = errors.New("too many rooms opened just now")
)

// The room-creation budget: one token bucket for the whole server, never one
// per caller. Nothing about who asked is kept, not even their address
// (Core Privacy Tenet); the cost is that a flood from anyone slows creation
// for everyone, inside the maxPending cap.
const (
	createBurst  = 60
	createRefill = time.Second
)

type roomEntry struct {
	tier      Tier
	expires   time.Time
	joined    bool
	hostToken string // creator token: the host pass, kept for as long as the room lives
}

// newHostToken mints the 128-bit creator token of spec 3.1. It goes to the
// creating tab once and is never shown again.
func newHostToken() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// Rooms is the single authoritative source of a room's tier. It holds only
// roomId -> tier, in memory, for the room's lifetime.
type Rooms struct {
	mu         sync.Mutex
	m          map[string]roomEntry
	ttl        time.Duration
	maxPending int
	pending    int // unjoined entries in m, including expired ones not yet dropped
	// created is the server-wide creation budget: tokens left at createdAt.
	created   float64
	createdAt time.Time
	now       func() time.Time
}

func NewRooms(unjoinedTTL time.Duration, maxPending int) *Rooms {
	return &Rooms{m: map[string]roomEntry{}, ttl: unjoinedTTL, maxPending: maxPending, now: time.Now}
}

// unpend removes e from the pending count. Caller holds r.mu; e is unjoined.
func (r *Rooms) unpend(roomEntry) { r.pending-- }

// takeCreateToken spends one token of the server-wide creation budget, or
// reports that none is left. Caller holds r.mu.
func (r *Rooms) takeCreateToken() bool {
	now := r.now()
	tokens := float64(createBurst)
	if !r.createdAt.IsZero() {
		tokens = r.created + float64(now.Sub(r.createdAt))/float64(createRefill)
		if tokens > createBurst {
			tokens = createBurst
		}
	}
	if tokens < 1 {
		return false
	}
	r.created, r.createdAt = tokens-1, now
	return true
}

// live drops an expired unjoined entry. Caller holds r.mu.
func (r *Rooms) live(id string) (roomEntry, bool) {
	e, ok := r.m[id]
	if ok && !e.joined && !r.now().Before(e.expires) {
		delete(r.m, id)
		r.unpend(e)
		return roomEntry{}, false
	}
	return e, ok
}

func (r *Rooms) Create(id string, t Tier) error {
	_, err := r.CreateFor(id, t)
	return err
}

// CreateFor registers id and returns the room's creator token, the host pass. It
// knows nothing about who asked: the only limits are the pending cap and the
// server-wide creation budget.
func (r *Rooms) CreateFor(id string, t Tier) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.live(id); ok {
		return "", ErrExists
	}
	if r.pending >= r.maxPending {
		for k := range r.m { // drop expired entries only when the cap is reached
			r.live(k)
		}
		if r.pending >= r.maxPending {
			return "", ErrFull
		}
	}
	if !r.takeCreateToken() {
		return "", ErrBusy
	}
	token := newHostToken()
	r.m[id] = roomEntry{tier: t, expires: r.now().Add(r.ttl), hostToken: token}
	r.pending++
	return token, nil
}

// ClaimHost checks the room's creator token, the host pass of 3.1. It is never
// spent: the creator keeps it in their host link's #fragment and may present
// it again while the room lives (host reclaim). The hub decides what a second
// presentation earns: a host already connected refuses it. A wrong guess or a
// room that has ended is rejected.
func (r *Rooms) ClaimHost(id, token string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.live(id)
	if !ok || token == "" || e.hostToken == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(e.hostToken)) == 1
}

func (r *Rooms) Tier(id string) (Tier, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.live(id)
	return e.tier, ok
}

func (r *Rooms) Exists(id string) bool { _, ok := r.Tier(id); return ok }

func (r *Rooms) Joined(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e, ok := r.live(id); ok && !e.joined {
		r.unpend(e)
		e.joined = true
		r.m[id] = e
	}
}

func (r *Rooms) Delete(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e, ok := r.m[id]; ok && !e.joined {
		r.unpend(e)
	}
	delete(r.m, id)
}

type createRequest struct {
	RoomID string `json:"roomId"`
}
type createResponse struct {
	RoomID string `json:"roomId"`
	Tier   Tier   `json:"tier"`
	// CreatorToken is shown once, to the creating tab only. It is what makes
	// that tab the host (3.1), and the tab keeps it in memory only.
	CreatorToken string `json:"creatorToken"`
}

// ServeCreateRoom registers a room. The tier is derived from the request host
// and nothing in the body can change it (unknown fields are rejected).
// Requiring application/json forces a CORS preflight on cross-site callers.
func (h *Handlers) ServeCreateRoom(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		http.Error(w, "content type must be application/json", http.StatusUnsupportedMediaType)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 256)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req createRequest
	if err := dec.Decode(&req); err != nil || !roomIDPattern.MatchString(req.RoomID) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	tier := h.Resolver.Resolve(r.Host).Tier()
	token, err := h.Rooms.CreateFor(req.RoomID, tier)
	switch err {
	case nil:
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(createResponse{RoomID: req.RoomID, Tier: tier, CreatorToken: token})
	case ErrExists:
		http.Error(w, "room exists", http.StatusConflict)
	case ErrBusy:
		http.Error(w, "too many rooms opened just now", http.StatusTooManyRequests)
	default:
		http.Error(w, "try again later", http.StatusServiceUnavailable)
	}
}
