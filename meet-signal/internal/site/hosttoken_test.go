package site

import (
	"encoding/json"
	"testing"
	"time"
)

// The creator token is what crowns the host (spec 3.1). It is minted with the
// room and handed to the creating tab once. It is the host pass in the host
// link, so it stays good for as long as the room lives (host reclaim).

func TestCreateMintsAHostPassThatLastsAsLongAsTheRoom(t *testing.T) {
	now := time.Unix(1000, 0)
	r := NewRooms(10*time.Minute, 10)
	r.now = func() time.Time { return now }

	token, err := r.CreateFor("a", Consumer)
	if err != nil {
		t.Fatal(err)
	}
	if len(token) < 22 {
		t.Fatalf("host token %q is too short to carry 128 bits", token)
	}
	if !r.ClaimHost("a", token) {
		t.Fatal("the creator's own token must crown the host")
	}
	if !r.ClaimHost("a", token) {
		t.Fatal("the host pass must still be good while the room lives")
	}
	r.Delete("a")
	if r.ClaimHost("a", token) {
		t.Fatal("an ended room has no host to claim")
	}

	token2, _ := r.CreateFor("b", Consumer)
	if token2 == token {
		t.Fatal("two rooms must not share a host token")
	}
	now = now.Add(11 * time.Minute) // b was never joined, so it has expired
	if r.ClaimHost("b", token2) {
		t.Fatal("an expired room has no host to claim")
	}
}

func TestClaimHostRejectsAWrongTokenWithoutSpendingTheRealOne(t *testing.T) {
	r := NewRooms(time.Minute, 10)
	token, err := r.CreateFor("a", Consumer)
	if err != nil {
		t.Fatal(err)
	}
	if r.ClaimHost("a", token+"x") {
		t.Fatal("a wrong token claimed host")
	}
	if r.ClaimHost("a", "") {
		t.Fatal("an absent token claimed host")
	}
	if r.ClaimHost("nosuchroom", token) {
		t.Fatal("a token claimed host in a room that does not exist")
	}
	if !r.ClaimHost("a", token) {
		t.Fatal("a wrong guess must not consume the real token")
	}
}

func TestCreateRoomResponseCarriesTheCreatorToken(t *testing.T) {
	rooms, h := createServer()
	rec := post(h, "latch.app", "application/json", `{"roomId":"tok1"}`)
	if rec.Code != 201 {
		t.Fatalf("create = %d %s", rec.Code, rec.Body)
	}
	var body struct {
		CreatorToken string `json:"creatorToken"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.CreatorToken == "" {
		t.Fatal("the creating tab gets no token, so nothing can crown the host")
	}
	if !rooms.ClaimHost("tok1", body.CreatorToken) {
		t.Fatal("the token in the response is not the room's token")
	}
}
