package signal

import (
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
)

// ServeKeyPackages is the DS key-package store.
//
//	POST /api/rooms/{room}/keypackages           {"clientId": "...", "keyPackage": "<base64>"}
//	GET  /api/rooms/{room}/keypackages           {"keyPackages": [{clientId, keyPackage}, ...]}
//	GET  /api/rooms/{room}/keypackages/{clientId}
func (h *Hub) ServeKeyPackages(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/rooms/")
	parts := strings.SplitN(rest, "/", 3)
	if len(parts) < 2 || !idPattern.MatchString(parts[0]) || parts[1] != "keypackages" {
		http.Error(w, "bad path", http.StatusNotFound)
		return
	}
	roomID := parts[0]
	w.Header().Set("Cache-Control", "no-store")
	// A per-WebSocket capability binds REST requests to a connected member.
	// This prevents key-package replacement/consumption by an unrelated HTTP caller.
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	h.mu.Lock()
	room := h.rooms[roomID]
	caller := ""
	if room != nil {
		for id, m := range room.Members {
			if subtle.ConstantTimeCompare([]byte(token), []byte(m.token)) == 1 {
				caller = id
				break
			}
		}
	}
	h.mu.Unlock()
	if caller == "" {
		http.Error(w, "connected session required", http.StatusUnauthorized)
		return
	}

	switch r.Method {
	case http.MethodPost:
		var req struct {
			ClientID   string `json:"clientId"`
			KeyPackage string `json:"keyPackage"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		if req.ClientID != caller || !idPattern.MatchString(req.ClientID) || req.KeyPackage == "" {
			http.Error(w, "clientId and keyPackage required", http.StatusBadRequest)
			return
		}
		if kp, err := base64.StdEncoding.DecodeString(req.KeyPackage); err != nil || len(kp) == 0 {
			http.Error(w, "invalid key package", http.StatusBadRequest)
			return
		}
		h.mu.Lock()
		room, ok := h.rooms[roomID]
		if ok {
			if member := room.Members[req.ClientID]; member != nil && subtle.ConstantTimeCompare([]byte(token), []byte(member.token)) == 1 {
				room.KeyPackages[req.ClientID] = req.KeyPackage
			} else {
				ok = false
			}
		}
		h.mu.Unlock()
		if !ok {
			http.Error(w, "no such room member", http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)

	case http.MethodGet:
		h.mu.Lock()
		room, ok := h.rooms[roomID]
		if !ok {
			h.mu.Unlock()
			http.Error(w, "no such room", http.StatusNotFound)
			return
		}
		if member := room.Members[caller]; !room.hostAuthority(caller) || member == nil || subtle.ConstantTimeCompare([]byte(token), []byte(member.token)) != 1 {
			h.mu.Unlock()
			http.Error(w, "host required", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if len(parts) == 3 && parts[2] != "" {
			kp, found := room.KeyPackages[parts[2]]
			if found {
				delete(room.KeyPackages, parts[2])
			} // KeyPackages are single-use.
			h.mu.Unlock()
			if !found {
				http.Error(w, "no key package for client", http.StatusNotFound)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"clientId": parts[2], "keyPackage": kp})
			return
		}
		list := make([]map[string]string, 0, len(room.KeyPackages))
		for id, kp := range room.KeyPackages {
			list = append(list, map[string]string{"clientId": id, "keyPackage": kp})
		}
		h.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"keyPackages": list})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}
