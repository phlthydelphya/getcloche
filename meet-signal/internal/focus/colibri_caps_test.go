package focus

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Slice 7 kit step 3. The Colibri2 endpoint requests, byte for byte, as main
// sent them before the slice (captured 2026-11-23 from b67a0c90). Only the
// capabilities list may differ: it adds ssrc-rewriting (shipped since Slice 8).
const (
	goldenCreatePOST  = `{"meeting-id":"meeting","name":"meeting@latch.local","create":true,"endpoints":[{"id":"alice","create":true,"medias":[{"type":"audio","payload-types":[{"name":"opus","id":"111","clockrate":"48000","channels":"2","parameters":{"minptime":"10","useinbandfec":"1"},"rtcp-fbs":[{"type":"transport-cc"}]}],"rtp-hdrexts":[{"uri":"urn:ietf:params:rtp-hdrext:ssrc-audio-level","id":1},{"uri":"http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01","id":5}],"extmap-allow-mixed":true},{"type":"video","payload-types":[{"name":"VP8","id":"100","clockrate":"90000","parameters":{"x-google-start-bitrate":"800"},"rtcp-fbs":[{"type":"ccm","subtype":"fir"},{"type":"nack"},{"type":"nack","subtype":"pli"},{"type":"transport-cc"}]}],"rtp-hdrexts":[{"uri":"http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time","id":3},{"uri":"http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01","id":5}],"extmap-allow-mixed":true}],"transport":{"ice-controlling":true},"capabilities":["source-names"]}]}`
	goldenCreatePATCH = `{"meeting-id":"meeting","name":"meeting@latch.local","endpoints":[{"id":"bob","create":true,"medias":[{"type":"audio","payload-types":[{"name":"opus","id":"111","clockrate":"48000","channels":"2","parameters":{"minptime":"10","useinbandfec":"1"},"rtcp-fbs":[{"type":"transport-cc"}]}],"rtp-hdrexts":[{"uri":"urn:ietf:params:rtp-hdrext:ssrc-audio-level","id":1},{"uri":"http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01","id":5}],"extmap-allow-mixed":true},{"type":"video","payload-types":[{"name":"VP8","id":"100","clockrate":"90000","parameters":{"x-google-start-bitrate":"800"},"rtcp-fbs":[{"type":"ccm","subtype":"fir"},{"type":"nack"},{"type":"nack","subtype":"pli"},{"type":"transport-cc"}]}],"rtp-hdrexts":[{"uri":"http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time","id":3},{"uri":"http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01","id":5}],"extmap-allow-mixed":true}],"transport":{"ice-controlling":true},"capabilities":["source-names"]}]}`
	goldenCaps        = `"capabilities":["source-names"]`
)

func captureCreateEndpoint(t *testing.T) []string {
	t.Helper()
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, r.Method+" "+r.URL.Path+"\n"+strings.TrimRight(string(b), "\n"))
		var req ConferenceModify
		json.Unmarshal(b, &req)
		json.NewEncoder(w).Encode(map[string]any{"endpoints": []any{map[string]any{"id": req.Endpoints[0].ID, "transport": map[string]any{"transport": map[string]any{"ufrag": "test"}}}}})
	}))
	defer srv.Close()
	c := NewClient(srv.URL)
	for _, id := range []string{"alice", "bob"} {
		if _, _, err := c.CreateEndpoint(context.Background(), "meeting", id); err != nil {
			t.Fatal(err)
		}
	}
	return got
}

func TestCreateEndpointRequestMatchesMainExceptCapabilities(t *testing.T) {
	caps, _ := json.Marshal(endpointCapabilities())
	swap := func(golden string) string {
		return strings.Replace(golden, goldenCaps, `"capabilities":`+string(caps), 1)
	}
	want := []string{
		"POST " + colibriBase + "\n" + swap(goldenCreatePOST),
		"PATCH " + colibriBase + "/meeting\n" + swap(goldenCreatePATCH),
	}
	got := captureCreateEndpoint(t)
	if len(got) != len(want) {
		t.Fatalf("%d requests, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("request %d:\n got %s\nwant %s", i, got[i], want[i])
		}
	}
}
