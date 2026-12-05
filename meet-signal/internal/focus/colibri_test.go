package focus

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCreateConferenceOnceThenAddEndpoints(t *testing.T) {
	var requests int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req ConferenceModify
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		requests++
		if requests == 1 {
			if r.Method != "POST" || !req.Create {
				t.Error("first endpoint must create conference")
			}
		} else {
			if r.Method != "PATCH" || req.Create || r.URL.Path != colibriBase+"/meeting" {
				t.Errorf("subsequent endpoint recreates conference: %s %s create=%v", r.Method, r.URL.Path, req.Create)
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"endpoints": []any{map[string]any{"id": req.Endpoints[0].ID, "transport": map[string]any{"transport": map[string]any{"ufrag": "test"}}}}})
	}))
	defer srv.Close()
	c := NewClient(srv.URL)
	for _, id := range []string{"alice", "bob"} {
		if _, _, err := c.CreateEndpoint(context.Background(), "meeting", id); err != nil {
			t.Fatal(err)
		}
	}
}
