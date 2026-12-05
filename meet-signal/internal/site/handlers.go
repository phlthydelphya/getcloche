package site

import (
	"encoding/json"
	"net/http"
	"regexp"
	"sync"
)

var roomIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Meta supplies presentation-only room metadata. It must never grant capabilities.
type Meta interface {
	Tier(roomID string) (Tier, bool)
}

type MemoryMeta struct {
	mu sync.RWMutex
	m  map[string]Tier
}

func NewMemoryMeta() *MemoryMeta { return &MemoryMeta{m: map[string]Tier{}} }

func (s *MemoryMeta) Set(roomID string, t Tier) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[roomID] = t
}

func (s *MemoryMeta) Tier(roomID string) (Tier, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t, ok := s.m[roomID]
	return t, ok
}

type Handlers struct {
	Resolver *Resolver
	Meta     Meta
	Rooms    *Rooms // nil disables POST /api/rooms
}

type customerView struct {
	Name string `json:"name"`
}
type configResponse struct {
	Tier         Tier          `json:"tier"`
	Customer     *customerView `json:"customer,omitempty"`
	Capabilities []string      `json:"capabilities"`
}
type metaResponse struct {
	Tier Tier `json:"tier"`
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func (h *Handlers) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/config", h.ServeConfig)
	mux.HandleFunc("GET /api/rooms/{id}/meta", h.ServeRoomMeta)
	if h.Rooms != nil {
		mux.HandleFunc("POST /api/rooms", h.ServeCreateRoom)
	}
}

// ServeConfig reports the tier the server authorizes for the request host.
// Enterprise SSO/compliance capabilities stay disabled until designed.
func (h *Handlers) ServeConfig(w http.ResponseWriter, r *http.Request) {
	res := h.Resolver.Resolve(r.Host)
	switch res.Kind {
	case HostInvalid:
		http.NotFound(w, r)
	case HostCustomer:
		writeJSON(w, configResponse{Tier: res.Tier(), Customer: &customerView{Name: res.Customer.Name}, Capabilities: []string{}})
	default:
		writeJSON(w, configResponse{Tier: res.Tier(), Capabilities: []string{}})
	}
}

func (h *Handlers) ServeRoomMeta(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !roomIDPattern.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	tier, ok := h.Meta.Tier(id)
	if !ok {
		http.NotFound(w, r) // the registry is authoritative: unknown room, no metadata
		return
	}
	writeJSON(w, metaResponse{Tier: tier})
}

// HostGate answers 404 for every request on an unknown or expired customer
// subdomain (fail closed), except the health probe.
func HostGate(r *Resolver, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/healthz" && r.Resolve(req.Host).Kind == HostInvalid {
			http.NotFound(w, req)
			return
		}
		next.ServeHTTP(w, req)
	})
}
