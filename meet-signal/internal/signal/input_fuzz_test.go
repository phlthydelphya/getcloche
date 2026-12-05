package signal

import (
	"encoding/base64"
	"testing"

	"github.com/gorilla/websocket"
)

// FuzzValidKnock: a knock is relayed to the host only if every field has the shape the host's
// decoder expects, since a field that throws there would end the host's session. Whatever a guest
// sends, validKnock must not panic, and a knock it passes must decode to exactly those shapes.
func FuzzValidKnock(f *testing.F) {
	b := func(n int) string { return base64.StdEncoding.EncodeToString(make([]byte, n)) }
	f.Add(b(16), b(32), b(32), b(40))
	f.Add("$$$", "", "!", "AAAA")
	f.Add(b(16), b(32), b(32), b(1025))
	f.Add(b(16)+"=", b(32), b(32), "A===")
	f.Fuzz(func(t *testing.T, id, kpHash, proof, nameCt string) {
		k := &Knock{ID: id, KPHash: kpHash, Proof: proof, NameCt: nameCt}
		if !validKnock(k) {
			return
		}
		strict := base64.StdEncoding.Strict()
		for _, field := range []struct {
			v string
			n int
		}{{id, knockIDBytes}, {kpHash, knockKPHashBytes}, {proof, knockProofBytes}} {
			if raw, err := strict.DecodeString(field.v); err != nil || len(raw) != field.n {
				t.Fatalf("passed a field that is not %d bytes of strict base64: %q", field.n, field.v)
			}
		}
		if raw, err := strict.DecodeString(nameCt); err != nil || len(raw) > maxKnockNameCtBytes {
			t.Fatalf("passed a name that is not at most %d bytes of strict base64", maxKnockNameCtBytes)
		}
	})
}

// FuzzParseAuth: the first frame of every connection. It must fail closed: whatever arrives,
// parseAuth must not panic, and a frame it accepts is a text frame of type auth, with both IDs in
// the ID alphabet and at most one token.
func FuzzParseAuth(f *testing.F) {
	f.Add(websocket.TextMessage, []byte(`{"type":"auth","room":"r1","clientId":"c1"}`))
	f.Add(websocket.TextMessage, []byte(`{"type":"auth","room":"r1","clientId":"c1","creatorToken":"a","sessionToken":"b"}`))
	f.Add(websocket.BinaryMessage, []byte(`{"type":"auth","room":"r1","clientId":"c1"}`))
	f.Add(websocket.TextMessage, []byte(`{"type":"auth","room":"../x","clientId":"c1"}`))
	f.Add(websocket.TextMessage, []byte(`[1,2,3]`))
	f.Fuzz(func(t *testing.T, messageType int, data []byte) {
		a, ok := parseAuth(messageType, data)
		if !ok {
			return
		}
		if messageType != websocket.TextMessage || a.Type != typeAuth {
			t.Fatalf("accepted type %d frame of type %q", messageType, a.Type)
		}
		if !idPattern.MatchString(a.Room) || !idPattern.MatchString(a.ClientID) {
			t.Fatalf("accepted IDs %q %q", a.Room, a.ClientID)
		}
		if a.CreatorToken != "" && a.SessionToken != "" {
			t.Fatal("accepted both tokens")
		}
	})
}
