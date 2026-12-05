package signal

import (
	"crypto/sha256"
	"encoding/base64"
	"testing"
)

// wire returns n deterministic bytes derived from seed, base64-encoded the
// way the browser client sends them (standard alphabet, padded).
func wire(seed string, n int) string {
	sum := sha256.Sum256([]byte(seed))
	out := make([]byte, 0, n+len(sum))
	for len(out) < n {
		out = append(out, sum[:]...)
		sum = sha256.Sum256(sum[:])
	}
	return base64.StdEncoding.EncodeToString(out[:n])
}

func kid(seed string) string { return wire(seed, 16) }
func kph(seed string) string { return wire(seed, 32) }

var (
	testProof  = wire("proof", 32)
	testNameCt = wire("name", 28)
)

const nameCtCapBytes = 1024

func wellFormedKnock() Knock {
	return Knock{ID: kid("k1"), KPHash: kph("hash1"), Proof: testProof, NameCt: testNameCt}
}

func TestMalformedKnockIsRefusedAndNeverRelayed(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Knock)
	}{
		{"knockId not base64", func(k *Knock) { k.ID = "$$$" }},
		{"knockId one byte short", func(k *Knock) { k.ID = wire("x", 15) }},
		{"knockId one byte long", func(k *Knock) { k.ID = wire("x", 17) }},
		{"knockId unpadded", func(k *Knock) { k.ID = kid("k1")[:len(kid("k1"))-2] }},
		{"kpHash empty", func(k *Knock) { k.KPHash = "" }},
		{"kpHash not base64", func(k *Knock) { k.KPHash = "!" }},
		{"kpHash one byte short", func(k *Knock) { k.KPHash = wire("x", 31) }},
		{"kpHash one byte long", func(k *Knock) { k.KPHash = wire("x", 33) }},
		{"proof empty", func(k *Knock) { k.Proof = "" }},
		{"proof not base64", func(k *Knock) { k.Proof = "!" }},
		{"proof one byte short", func(k *Knock) { k.Proof = wire("x", 31) }},
		{"proof one byte long", func(k *Knock) { k.Proof = wire("x", 33) }},
		{"nameCt not base64", func(k *Knock) { k.NameCt = "!!" }},
		{"nameCt one byte over the cap", func(k *Knock) { k.NameCt = wire("x", nameCtCapBytes+1) }},
		{"nameCt 900 KiB", func(k *Knock) { k.NameCt = wire("x", 900*1024) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := testHub()
			alice, _ := h.register("room", "alice", "")
			bob, _ := h.register("room", "bob", "")
			drain(alice)
			knock := wellFormedKnock()
			knock.Invite = testFixtureInviteRaw
			tc.mutate(&knock)
			if err := h.handle(bob, &Message{Type: TypeKnock, Knock: &knock}); err == nil {
				t.Fatal("a malformed knock was accepted")
			}
			if entry := h.rooms["room"].Waiting["bob"]; entry != nil {
				t.Fatalf("a malformed knock created a waiting entry: %+v", entry)
			}
			select {
			case data := <-alice.send:
				t.Fatalf("a malformed knock was relayed to the host: %.80s", data)
			default:
			}
		})
	}
}

func TestWellFormedKnockAtTheNameCapIsRelayed(t *testing.T) {
	for _, nameBytes := range []int{28, nameCtCapBytes} {
		h := testHub()
		alice, _ := h.register("room", "alice", "")
		bob, _ := h.register("room", "bob", "")
		drain(alice)
		knock := wellFormedKnock()
		knock.NameCt = wire("name", nameBytes)
		guestKnock := knock
		guestKnock.Invite = testFixtureInviteRaw
		if err := h.handle(bob, &Message{Type: TypeKnock, Knock: &guestKnock}); err != nil {
			t.Fatalf("a well-formed knock with a %d-byte nameCt was refused: %v", nameBytes, err)
		}
		if relay := readMsg(t, alice); relay.Type != TypeKnock || *relay.Knock != knock {
			t.Fatalf("host relay = %+v, want the knock verbatim", relay)
		}
	}
}
