package signal

// CLIENTID-ORPHAN-WELCOME-FIX-1. A waiting guest's drop keeps its waiting
// entry as an orphan for the guest's one re-knock (3.5), which comes under a
// new clientId.
//   - FB1 (T1-T3): no new connection may register under the orphan's
//     clientId; it is refused exactly as a live duplicate is.
//   - FB2 (T4): while the creator token is required, the host's Welcome for a
//     knockless connection that has no waiting entry is not sent, and the host
//     hears welcome-target-gone, as for a missing target.
//   - T5, T6 and T7 pin the Welcome paths that must not change.
//
// Synthetic ids only: alice is the host, g1 the guest and g2 its re-knock, bob
// and carol direct joiners; keyH, keyG and keyM are the caller keys of the
// host, the guest and a new connection. The helpers are adapted from the
// CLIENTID-ORPHAN-WELCOME-1 probes.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// owHub is the test hub with the creator token "tok", in the given mode, and
// a scheduler that holds every armed callback, so no real timer runs.
func owHub(t *testing.T, require bool) *Hub {
	t.Helper()
	h := hostHub(t)
	h.RequireHostToken = require
	(&lockedScheduler{}).install(h)
	return h
}

// owPostKP uploads a key package for m through the REST handler, as the
// clients do after joined and again after admission.
func owPostKP(t *testing.T, h *Hub, m *Member) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"clientId": m.ID, "keyPackage": "a2V5"})
	req := httptest.NewRequest(http.MethodPost, "/api/rooms/room/keypackages", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+m.token)
	rec := httptest.NewRecorder()
	h.ServeKeyPackages(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("setup: %s key-package upload: status %d", m.ID, rec.Code)
	}
}

// owTypes names frames as type(clientId) for failure messages.
func owTypes(ms []Message) []string {
	out := []string{}
	for _, m := range ms {
		out = append(out, m.Type+"("+m.ClientID+")")
	}
	return out
}

func owHas(ms []Message, typ, clientID string) bool {
	for _, m := range ms {
		if m.Type == typ && m.ClientID == clientID {
			return true
		}
	}
	return false
}

func owSame(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// owReadyHost registers alice with the creator token and readies her.
func owReadyHost(t *testing.T, h *Hub) *Member {
	t.Helper()
	host, refusal := h.registerWithSession("room", "alice", "tok", "")
	if host == nil {
		t.Fatalf("setup: host refused: %q", refusal)
	}
	owPostKP(t, h, host)
	if err := h.handle(host, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("setup: host ready: %v", err)
	}
	messagesOf(t, host)
	return host
}

// owOrphan: g1 (caller key keyG) registers, uploads its key package and
// knocks, and the host is relayed the knock. Then g1's connection drops the
// way readPump ends it (unregister, then stop). It returns g1's entry, which
// the drop leaves orphaned.
func owOrphan(t *testing.T, h *Hub, host *Member) *WaitingEntry {
	t.Helper()
	guest, refusal := h.registerWithSession("room", "g1", "", "")
	if guest == nil {
		t.Fatalf("setup: guest refused: %q", refusal)
	}
	owPostKP(t, h, guest)
	if err := h.handle(guest, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("setup: g1 knock: %v", err)
	}
	if got := messagesOf(t, host); len(got) != 1 || got[0].Type != TypeKnock || got[0].ClientID != "g1" {
		t.Fatalf("setup: host frames %v, want [knock(g1)]", owTypes(got))
	}
	room := h.rooms["room"]
	entry := room.Waiting["g1"]
	if entry == nil {
		t.Fatal("setup: no waiting entry for g1")
	}
	h.unregister(guest)
	guest.stop()
	// The knock ends with its connection: nothing is kept to match a re-knock.
	if room.Members["g1"] != nil || room.Waiting["g1"] != nil {
		t.Fatal("setup: the drop left g1's entry behind")
	}
	if got := messagesOf(t, host); !owSame(owTypes(got), []string{TypeKnockWithdrawn + "(g1)"}) {
		t.Fatalf("setup: host frames %v at the waiting guest's drop, want [knock-withdrawn(g1)]", owTypes(got))
	}
	return entry
}

// owReknock is the guest's automatic re-knock: a new connection g2 from the
// same caller key keyG uploads its key package and knocks. It returns the
// host's frames from the knock.
func owReknock(t *testing.T, h *Hub, host *Member, label string) []Message {
	t.Helper()
	g2, refusal := h.registerWithSession("room", "g2", "", "")
	if g2 == nil {
		t.Fatalf("%s setup: the re-knock's connection g2 was refused: %q", label, refusal)
	}
	owPostKP(t, h, g2)
	if err := h.handle(g2, knockMsg("k2", "hash2")); err != nil {
		t.Fatalf("%s setup: g2 knock: %v", label, err)
	}
	return messagesOf(t, host)
}

// T4, token required: once the guest's re-knock has withdrawn the orphan, a
// knockless connection holding g1 gets nothing from the host's Welcome for g1,
// is not admitted, and the host hears welcome-target-gone.
func TestOrphanWelcomeT4WelcomeToKnocklessHolderIsNotSent(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	owOrphan(t, h, host)
	room := h.rooms["room"]
	if got := owReknock(t, h, host, "T4"); !owSame(owTypes(got), []string{TypeKnock + "(g2)"}) {
		t.Fatalf("T4 setup: host frames %v, want [knock(g2)]", owTypes(got))
	}
	if room.Waiting["g1"] != nil {
		t.Fatal("T4 setup: the re-knock did not withdraw g1's orphan")
	}
	holder, refusal := h.registerWithSession("room", "g1", "", "")
	if holder == nil {
		t.Fatalf("T4 setup: g1 was refused after the withdrawal: %q", refusal)
	}
	if !h.knockless(room, holder) || room.Waiting["g1"] != nil {
		t.Fatal("T4 setup: the holder of g1 is not a knockless connection without a waiting entry")
	}
	messagesOf(t, holder) // its knockless joined

	err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid("k1"), AdmitAuth: "YXV0aA=="}})
	if got := messagesOf(t, holder); len(got) != 0 {
		t.Fatalf("T4 check (holder gets nothing): frames to the knockless holder of g1: %v (members %v)", owTypes(got), got[0].Members)
	}
	if holder.admitted {
		t.Fatal("T4 check (not admitted): the knockless holder of g1 was admitted")
	}
	var he *hubError
	if !errors.As(err, &he) {
		t.Fatalf("T4 check (host error): the host's Welcome returned %v, want the welcome-target-gone coded error", err)
	}
	if msg := errorMessage(err); msg.Type != TypeError || msg.Code != "welcome-target-gone" || msg.ClientID != "g1" || msg.Error != "welcome target not found: g1" {
		t.Fatalf("T4 check (host error): the host is sent %+v, want code welcome-target-gone for g1", msg)
	}
	if got := messagesOf(t, host); len(got) != 0 {
		t.Fatalf("T4 check (host error): host frames %v besides the error", owTypes(got))
	}
	if room.Waiting["g2"] == nil || room.Members["g1"] != holder {
		t.Fatal("T4 check (nothing else changed): g2 is no longer waiting or the holder is gone")
	}
}

// T5, token off (regression): the direct-join Welcome is still sent, with the
// roster, to a member that registered with no knock: before its ready, and in
// the legacy order after it.
func TestOrphanWelcomeT5DirectJoinWelcomeStillSentTokenOff(t *testing.T) {
	h := owHub(t, false)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	bob, refusal := h.registerWithSession("room", "bob", "", "")
	if bob == nil {
		t.Fatalf("T5 setup: bob refused: %q", refusal)
	}
	if h.knockless(room, bob) || room.Waiting["bob"] != nil || bob.admitted || bob.ready {
		t.Fatal("T5 setup: bob is not a fresh direct joiner")
	}
	messagesOf(t, bob)

	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "bob", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatalf("T5 check (host error): the Welcome for bob, before his ready: %v", err)
	}
	got := messagesOf(t, bob)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome {
		t.Fatalf("T5 check (sent): frames to bob before his ready: %v", owTypes(got))
	}
	if w := got[0]; w.From != "alice" || w.Data != "d2VsY29tZQ==" || !owSame(w.Members, []string{"bob", "alice"}) || w.Directives == nil {
		t.Fatalf("T5 check (roster): Welcome to bob from %q data %q members %v directives %v, want from alice, the data, [bob alice] and the directive state", w.From, w.Data, w.Members, w.Directives != nil)
	}
	owPostKP(t, h, bob)
	if err := h.handle(bob, &Message{Type: TypeReady}); err != nil || !bob.admitted {
		t.Fatalf("T5 check (ready): bob's ready after the Welcome: err %v admitted %v", err, bob.admitted)
	}

	carol, refusal := h.registerWithSession("room", "carol", "", "")
	if carol == nil {
		t.Fatalf("T5 setup: carol refused: %q", refusal)
	}
	owPostKP(t, h, carol)
	if err := h.handle(carol, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("T5 setup: carol ready: %v", err)
	}
	messagesOf(t, carol)
	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "carol", Data: "d2VsY29tZQ=="}); err != nil {
		t.Fatalf("T5 check (host error): the Welcome for carol, after her ready: %v", err)
	}
	got = messagesOf(t, carol)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome || !owSame(got[0].Members, []string{"carol", "alice", "bob"}) {
		t.Fatalf("T5 check (sent): frames to carol after her ready: %v, want one Welcome with members [carol alice bob]", owTypes(got))
	}
}

// T6, token required (regression): the normal path. A guest knocks, the host
// sends the Welcome, the guest is admitted and receives it with the roster.
func TestOrphanWelcomeT6KnockedGuestIsWelcomedAndAdmitted(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	guest, refusal := h.registerWithSession("room", "g1", "", "")
	if guest == nil {
		t.Fatalf("T6 setup: guest refused: %q", refusal)
	}
	owPostKP(t, h, guest)
	if err := h.handle(guest, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("T6 setup: g1 knock: %v", err)
	}
	if got := messagesOf(t, host); !owSame(owTypes(got), []string{TypeKnock + "(g1)"}) {
		t.Fatalf("T6 setup: host frames %v, want [knock(g1)]", owTypes(got))
	}
	messagesOf(t, guest)

	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid("k1"), AdmitAuth: "YXV0aA=="}}); err != nil {
		t.Fatalf("T6 check (host error): the host's Welcome for the waiting guest: %v", err)
	}
	got := messagesOf(t, guest)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome {
		t.Fatalf("T6 check (sent): frames to the guest: %v", owTypes(got))
	}
	w := got[0]
	if w.From != "alice" || w.Data != "d2VsY29tZQ==" || w.Admit == nil || w.Admit.KnockID != kid("k1") || w.Admit.AdmitAuth != "YXV0aA==" {
		t.Fatalf("T6 check (payload): Welcome from %q data %q admit %+v", w.From, w.Data, w.Admit)
	}
	if !owSame(w.Members, []string{"g1", "alice"}) || w.Directives == nil {
		t.Fatalf("T6 check (roster): members %v directives %v, want [g1 alice] and the directive state", w.Members, w.Directives != nil)
	}
	if !guest.admitted || room.Waiting["g1"] != nil {
		t.Fatalf("T6 check (admitted): admitted %v, still waiting %v", guest.admitted, room.Waiting["g1"] != nil)
	}
	owPostKP(t, h, guest)
	if err := h.handle(guest, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("T6 check (ready): the admitted guest's ready: %v", err)
	}
	if got := messagesOf(t, host); !owHas(got, TypeMemberJoined, "g1") {
		t.Fatalf("T6 check (ready): host frames %v, want member-joined(g1)", owTypes(got))
	}
}

// T7, token required (regression): a Welcome to a guest the host has already
// admitted, which has no waiting entry and is not knockless, is still sent,
// before its ready and after it, as today. FB2 holds back only a knockless
// target.
func TestOrphanWelcomeT7WelcomeToAdmittedGuestStillSent(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	guest, refusal := h.registerWithSession("room", "g1", "", "")
	if guest == nil {
		t.Fatalf("T7 setup: guest refused: %q", refusal)
	}
	owPostKP(t, h, guest)
	if err := h.handle(guest, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("T7 setup: g1 knock: %v", err)
	}
	welcome := &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: kid("k1"), AdmitAuth: "YXV0aA=="}}
	if err := h.handle(host, welcome); err != nil {
		t.Fatalf("T7 setup: the admitting Welcome: %v", err)
	}
	if room.Waiting["g1"] != nil || !guest.admitted || h.knockless(room, guest) {
		t.Fatal("T7 setup: g1 is not an admitted guest without a waiting entry")
	}
	messagesOf(t, host)
	messagesOf(t, guest)

	if err := h.handle(host, welcome); err != nil {
		t.Fatalf("T7 check (host error): a Welcome to the admitted g1 before its ready: %v", err)
	}
	if got := messagesOf(t, guest); len(got) != 1 || got[0].Type != TypeMLSWelcome || !owSame(got[0].Members, []string{"g1", "alice"}) {
		t.Fatalf("T7 check (sent): frames to the admitted g1 before its ready: %v, want one Welcome with members [g1 alice]", owTypes(got))
	}

	owPostKP(t, h, guest)
	if err := h.handle(guest, &Message{Type: TypeReady}); err != nil {
		t.Fatalf("T7 setup: g1 ready: %v", err)
	}
	messagesOf(t, host)
	messagesOf(t, guest)
	if err := h.handle(host, welcome); err != nil {
		t.Fatalf("T7 check (host error): a Welcome to the ready g1: %v", err)
	}
	if got := messagesOf(t, guest); len(got) != 1 || got[0].Type != TypeMLSWelcome || !owSame(got[0].Members, []string{"g1", "alice"}) {
		t.Fatalf("T7 check (sent): frames to the ready g1: %v, want one Welcome with members [g1 alice]", owTypes(got))
	}
}

// CLIENTID-ORPHAN-WELCOME-FIX-2 (FB3, T8-T15). While the creator token is
// required, a Welcome whose admit names a knock other than the target's
// waiting knock is not sent. The knock ids are compared as the bytes they
// decode to with the strict decoder the knock check uses, and a knock id that
// does not decode to 16 bytes matches nothing. X is a new connection, caller
// key keyM, that takes g1's clientId once the re-knock has withdrawn g1, and
// then knocks with k3.

// fb3XKP is X's own key package, distinct from g1's ("a2V5").
const fb3XKP = "eC1rcA=="

// fb3PostKP uploads the key package kp for m through the REST handler.
func fb3PostKP(t *testing.T, h *Hub, m *Member, kp string) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"clientId": m.ID, "keyPackage": kp})
	req := httptest.NewRequest(http.MethodPost, "/api/rooms/room/keypackages", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+m.token)
	rec := httptest.NewRecorder()
	h.ServeKeyPackages(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("setup: %s key-package upload: status %d", m.ID, rec.Code)
	}
}

// fb3FetchKP is the host's single-use fetch of id's key package through the
// REST handler, as the host client makes it before its Add.
func fb3FetchKP(t *testing.T, h *Hub, host *Member, id string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/rooms/room/keypackages/"+id, nil)
	req.Header.Set("Authorization", "Bearer "+host.token)
	rec := httptest.NewRecorder()
	h.ServeKeyPackages(rec, req)
	var got struct {
		ClientID   string `json:"clientId"`
		KeyPackage string `json:"keyPackage"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.ClientID != id {
		t.Fatalf("setup: the host's fetch of %s's key package: status %d", id, rec.Code)
	}
	return got.KeyPackage
}

// fb3Welcome is the host's Welcome for to, with an admit naming knockID.
func fb3Welcome(to, knockID string) *Message {
	return &Message{Type: TypeMLSWelcome, To: to, Data: "d2VsY29tZQ==", Admit: &Admit{KnockID: knockID, AdmitAuth: "YXV0aA=="}}
}

// fb3Guest registers g1 (caller key keyG), uploads its key package and knocks
// with k1; the host is relayed the knock. Every queue is drained.
func fb3Guest(t *testing.T, h *Hub, host *Member, label string) *Member {
	t.Helper()
	guest, refusal := h.registerWithSession("room", "g1", "", "")
	if guest == nil {
		t.Fatalf("%s setup: guest refused: %q", label, refusal)
	}
	owPostKP(t, h, guest)
	if err := h.handle(guest, knockMsg("k1", "hash1")); err != nil {
		t.Fatalf("%s setup: g1 knock: %v", label, err)
	}
	if got := messagesOf(t, host); !owSame(owTypes(got), []string{TypeKnock + "(g1)"}) {
		t.Fatalf("%s setup: host frames %v, want [knock(g1)]", label, owTypes(got))
	}
	if entry := h.rooms["room"].Waiting["g1"]; entry == nil || entry.KnockID != kid("k1") {
		t.Fatalf("%s setup: g1 is not waiting on knock k1", label)
	}
	messagesOf(t, guest)
	return guest
}

// fb3Stale is the F1 sequence, up to the stale Welcome:
//  1. g1 (keyG) knocks with k1, and the host fetches g1's key package;
//  2. g1 drops, and the re-knock as g2 (keyG) withdraws g1;
//  3. X registers as g1 (keyM), uploads its own key package, and knocks with
//     k3 and the valid invite credential.
//
// It returns the host, X and X's waiting entry, with every queue drained.
func fb3Stale(t *testing.T, h *Hub, label string) (host, x *Member, entry *WaitingEntry) {
	t.Helper()
	host = owReadyHost(t, h)
	room := h.rooms["room"]
	g1 := fb3Guest(t, h, host, label)
	if kp := fb3FetchKP(t, h, host, "g1"); kp != "a2V5" {
		t.Fatalf("%s setup: the host fetched %q for g1, want g1's key package", label, kp)
	}
	h.unregister(g1)
	g1.stop()
	if room.Members["g1"] != nil || room.Waiting["g1"] != nil {
		t.Fatalf("%s setup: the drop left g1's entry behind", label)
	}
	if got := owReknock(t, h, host, label); !owSame(owTypes(got), []string{TypeKnockWithdrawn + "(g1)", TypeKnock + "(g2)"}) {
		t.Fatalf("%s setup: host frames %v, want [knock-withdrawn(g1) knock(g2)]", label, owTypes(got))
	}
	if room.Waiting["g1"] != nil || room.Waiting["g2"] == nil {
		t.Fatalf("%s setup: the re-knock did not withdraw g1 for g2", label)
	}
	x, refusal := h.registerWithSession("room", "g1", "", "")
	if x == nil {
		t.Fatalf("%s setup: X was refused the withdrawn clientId g1: %q", label, refusal)
	}
	messagesOf(t, x) // its knockless joined
	fb3PostKP(t, h, x, fb3XKP)
	if err := h.handle(x, knockMsg("k3", "hash3")); err != nil {
		t.Fatalf("%s setup: X's knock: %v", label, err)
	}
	if got := messagesOf(t, host); len(got) != 1 || got[0].Type != TypeKnock || got[0].ClientID != "g1" || got[0].Knock == nil || got[0].Knock.ID != kid("k3") {
		t.Fatalf("%s setup: host frames %v, want [knock(g1)] naming knock k3", label, owTypes(got))
	}
	entry = room.Waiting["g1"]
	if entry == nil || entry.KnockID != kid("k3") || room.KeyPackages["g1"] != fb3XKP {
		t.Fatalf("%s setup: g1 is not X waiting on knock k3 with X's key package", label)
	}
	if got := messagesOf(t, x); len(got) != 0 {
		t.Fatalf("%s setup: X was sent %v at its knock", label, owTypes(got))
	}
	return host, x, entry
}

// fb3Refused checks a refused Welcome to target: target was sent nothing, is
// not admitted and still connected, its waiting entry (knock wantKnock) and
// key package wantKP are as they were, the host's handle returned the
// welcome-target-gone coded error for target, and the host was sent no frame.
func fb3Refused(t *testing.T, label string, h *Hub, host, target *Member, entry *WaitingEntry, wantKnock, wantKP string, err error) {
	t.Helper()
	room := h.rooms["room"]
	if got := messagesOf(t, target); len(got) != 0 {
		t.Errorf("%s check (target sent nothing): frames to %s: %v", label, target.ID, owTypes(got))
	}
	if target.admitted {
		t.Errorf("%s check (not admitted): %s was admitted", label, target.ID)
	}
	select {
	case <-target.done:
		t.Errorf("%s check (not closed): %s's connection was ended", label, target.ID)
	default:
	}
	if room.Waiting[target.ID] != entry || entry.KnockID != wantKnock {
		t.Errorf("%s check (entry kept): %s's waiting entry is gone or changed, want its knock %s", label, target.ID, wantKnock)
	}
	if kp, ok := room.KeyPackages[target.ID]; !ok || kp != wantKP {
		t.Errorf("%s check (key package kept): %s's key package is %q (stored %v), want %q", label, target.ID, kp, ok, wantKP)
	}
	var he *hubError
	if !errors.As(err, &he) {
		t.Errorf("%s check (host error): the host's Welcome returned %v, want the welcome-target-gone coded error", label, err)
	} else if msg := errorMessage(err); msg.Type != TypeError || msg.Code != "welcome-target-gone" || msg.ClientID != target.ID || msg.Error != "welcome target not found: "+target.ID {
		t.Errorf("%s check (host error): the host is sent %+v, want code welcome-target-gone for %s", label, msg, target.ID)
	}
	if got := messagesOf(t, host); len(got) != 0 {
		t.Errorf("%s check (host told nothing else): host frames %v", label, owTypes(got))
	}
}

// T8, token required: the F1 sequence. The host's Welcome for g1's withdrawn
// knock k1 does not reach X, which took g1 and knocked with k3. X's knock
// still waits, and the host hears welcome-target-gone.
func TestOrphanWelcomeT8StaleWelcomeDoesNotReachANewKnocker(t *testing.T) {
	h := owHub(t, true)
	host, x, entry := fb3Stale(t, h, "T8")
	err := h.handle(host, fb3Welcome("g1", kid("k1")))
	fb3Refused(t, "T8", h, host, x, entry, kid("k3"), fb3XKP, err)
	if h.rooms["room"].Waiting["g2"] == nil {
		t.Error("T8 check (g2 still waiting): g2's waiting entry is gone")
	}
}

// T9, token required (pins FB2 for a Welcome with no admit): once the
// re-knock has withdrawn g1's orphan, a Welcome with no admit to a knockless
// holder of g1 that has no waiting entry is not sent either, and the host
// hears welcome-target-gone.
func TestOrphanWelcomeT9NoAdmitWelcomeToKnocklessHolderIsNotSent(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	owOrphan(t, h, host)
	room := h.rooms["room"]
	if got := owReknock(t, h, host, "T9"); !owSame(owTypes(got), []string{TypeKnock + "(g2)"}) {
		t.Fatalf("T9 setup: host frames %v, want [knock(g2)]", owTypes(got))
	}
	holder, refusal := h.registerWithSession("room", "g1", "", "")
	if holder == nil {
		t.Fatalf("T9 setup: g1 was refused after the withdrawal: %q", refusal)
	}
	if !h.knockless(room, holder) || room.Waiting["g1"] != nil {
		t.Fatal("T9 setup: the holder of g1 is not a knockless connection without a waiting entry")
	}
	messagesOf(t, holder) // its knockless joined

	err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ=="})
	if got := messagesOf(t, holder); len(got) != 0 {
		t.Errorf("T9 check (holder gets nothing): frames to the knockless holder of g1: %v", owTypes(got))
	}
	if holder.admitted {
		t.Error("T9 check (not admitted): the knockless holder of g1 was admitted")
	}
	var he *hubError
	if !errors.As(err, &he) {
		t.Errorf("T9 check (host error): the host's Welcome returned %v, want the welcome-target-gone coded error", err)
	} else if msg := errorMessage(err); msg.Type != TypeError || msg.Code != "welcome-target-gone" || msg.ClientID != "g1" || msg.Error != "welcome target not found: g1" {
		t.Errorf("T9 check (host error): the host is sent %+v, want code welcome-target-gone for g1", msg)
	}
	if got := messagesOf(t, host); len(got) != 0 {
		t.Errorf("T9 check (host told nothing else): host frames %v", owTypes(got))
	}
	if room.Waiting["g2"] == nil || room.Members["g1"] != holder {
		t.Error("T9 check (nothing else changed): g2 is no longer waiting or the holder is gone")
	}
}

// T10, token required (pins the byte comparison): the knock check accepts a
// knock id with an embedded newline, because the strict decoder ignores CR
// and LF. The honest host re-encodes the id it was relayed, so its admit
// carries the canonical encoding of the same 16 bytes. That Welcome is sent,
// and it admits the guest.
func TestOrphanWelcomeT10AdmitMatchesTheKnockByItsBytes(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	guest, refusal := h.registerWithSession("room", "g1", "", "")
	if guest == nil {
		t.Fatalf("T10 setup: guest refused: %q", refusal)
	}
	owPostKP(t, h, guest)
	canonical := kid("k1")
	sent := canonical[:8] + "\n" + canonical[8:]
	knock := &Message{Type: TypeKnock, Knock: &Knock{ID: sent, KPHash: kph("hash1"), Proof: testProof, NameCt: testNameCt, Invite: testFixtureInviteRaw}}
	if err := h.handle(guest, knock); err != nil {
		t.Fatalf("T10 setup: the knock check refused the id with a newline: %v", err)
	}
	if entry := room.Waiting["g1"]; entry == nil || entry.KnockID != sent || entry.KnockID == canonical {
		t.Fatal("T10 setup: g1 is not waiting on the knock id it sent, with its newline")
	}
	if got := messagesOf(t, host); len(got) != 1 || got[0].Type != TypeKnock || got[0].Knock == nil || got[0].Knock.ID != sent {
		t.Fatalf("T10 setup: host frames %v, want the knock relayed as sent", owTypes(got))
	}
	messagesOf(t, guest)

	if err := h.handle(host, fb3Welcome("g1", canonical)); err != nil {
		t.Errorf("T10 check (host error): the host's Welcome naming the canonical knock id: %v", err)
	}
	got := messagesOf(t, guest)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome || got[0].Admit == nil || got[0].Admit.KnockID != canonical {
		t.Errorf("T10 check (sent): frames to the guest: %v, want one Welcome with the host's admit", owTypes(got))
	}
	if !guest.admitted || room.Waiting["g1"] != nil {
		t.Errorf("T10 check (admitted): admitted %v, still waiting %v", guest.admitted, room.Waiting["g1"] != nil)
	}
}

// T11, token required (fails closed): an admit whose knock id is not strict
// base64 of 16 bytes matches no knock. Each such Welcome is refused as in T8,
// and the guest still waits on its knock.
func TestOrphanWelcomeT11MalformedAdmitKnockIDIsRefused(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	guest := fb3Guest(t, h, host, "T11")
	entry := h.rooms["room"].Waiting["g1"]
	canonical := kid("k1")
	// The 22nd character carries the last 2 bits of the 16 bytes and 4 padding
	// bits. Setting a padding bit gives a value the strict decoder refuses and
	// the lenient one decodes to the same 16 bytes.
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	padBits := canonical[:21] + string(alphabet[strings.IndexByte(alphabet, canonical[21])|1]) + canonical[22:]
	want, _ := base64.StdEncoding.DecodeString(canonical)
	if b, err := base64.StdEncoding.DecodeString(padBits); err != nil || !bytes.Equal(b, want) || padBits == canonical {
		t.Fatal("T11 setup: the padding-bits id does not decode leniently to the knock's bytes")
	}
	if _, err := base64.StdEncoding.Strict().DecodeString(padBits); err == nil {
		t.Fatal("T11 setup: the strict decoder accepts the padding-bits id")
	}
	for _, c := range []struct{ name, id string }{
		{"not base64", "k1"},
		{"empty", ""},
		{"15 bytes", wire("k1", 15)},
		{"17 bytes", wire("k1", 17)},
		{"non-zero padding bits", padBits},
	} {
		err := h.handle(host, fb3Welcome("g1", c.id))
		fb3Refused(t, "T11 ("+c.name+")", h, host, guest, entry, canonical, "a2V5", err)
	}
}

// T12, token required (pins the placement): the room is at its admission cap
// when the stale Welcome of T8 arrives. The knock check refuses it before the
// room-full branch could end X's knock: the host hears welcome-target-gone,
// not room-full, X gets no outcome, and X's entry and key package stay.
func TestOrphanWelcomeT12StaleWelcomeAtTheCapIsNotARoomFull(t *testing.T) {
	h := owHub(t, true)
	host, x, entry := fb3Stale(t, h, "T12")
	room := h.rooms["room"]
	h.limits.Admit = admittedCount(room)
	if h.limits.Admit != 1 || !room.Members["alice"].admitted {
		t.Fatalf("T12 setup: admitted count %d, want only the host", h.limits.Admit)
	}
	err := h.handle(host, fb3Welcome("g1", kid("k1")))
	fb3Refused(t, "T12", h, host, x, entry, kid("k3"), fb3XKP, err)
}

// T13, token off (pins the scope): any connection may announce ready without
// a Welcome in this mode, so the knock check would protect nothing and does
// not run. A Welcome whose admit names another knock is sent and admits, as
// before.
func TestOrphanWelcomeT13TokenOffAdmitIsNotChecked(t *testing.T) {
	h := owHub(t, false)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	guest := fb3Guest(t, h, host, "T13")
	if err := h.handle(host, fb3Welcome("g1", kid("k9"))); err != nil {
		t.Errorf("T13 check (host error): the host's Welcome naming another knock: %v", err)
	}
	got := messagesOf(t, guest)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome || got[0].Admit == nil || got[0].Admit.KnockID != kid("k9") {
		t.Errorf("T13 check (sent): frames to the guest: %v, want one Welcome with the admit relayed verbatim", owTypes(got))
	}
	if !guest.admitted || room.Waiting["g1"] != nil {
		t.Errorf("T13 check (admitted): admitted %v, still waiting %v", guest.admitted, room.Waiting["g1"] != nil)
	}
}

// T14, token required (regression): a Welcome with no admit to a waiting
// guest is sent and admits, as before. The knock check reads only an admit
// that is present.
func TestOrphanWelcomeT14NoAdmitWelcomeToAWaitingGuestStillAdmits(t *testing.T) {
	h := owHub(t, true)
	host := owReadyHost(t, h)
	room := h.rooms["room"]
	guest := fb3Guest(t, h, host, "T14")
	if err := h.handle(host, &Message{Type: TypeMLSWelcome, To: "g1", Data: "d2VsY29tZQ=="}); err != nil {
		t.Errorf("T14 check (host error): the host's Welcome with no admit: %v", err)
	}
	got := messagesOf(t, guest)
	if len(got) != 1 || got[0].Type != TypeMLSWelcome || got[0].Admit != nil || !owSame(got[0].Members, []string{"g1", "alice"}) {
		t.Errorf("T14 check (sent): frames to the guest: %v, want one Welcome with no admit and members [g1 alice]", owTypes(got))
	}
	if !guest.admitted || room.Waiting["g1"] != nil {
		t.Errorf("T14 check (admitted): admitted %v, still waiting %v", guest.admitted, room.Waiting["g1"] != nil)
	}
}

// T15, token required (pins the placement before the invite re-check): the
// invite X knocked with has expired while X waits. The knock check refuses
// the stale Welcome of T8 before the invite re-check could end X's knock: the
// host hears welcome-target-gone, not invite_invalid, X gets no outcome, and
// X's entry and key package stay.
func TestOrphanWelcomeT15StaleWelcomeAfterTheInviteExpiredIsNotAnInviteRefusal(t *testing.T) {
	h := owHub(t, true)
	host, x, entry := fb3Stale(t, h, "T15")
	inv := h.rooms["room"].invites[entry.InviteID]
	if entry.InviteID == "" || inv == nil || inv.Revoked {
		t.Fatal("T15 setup: X's knock holds no live invite")
	}
	inv.ExpiresAt = h.now().Add(-time.Second) // it expired while X waited
	err := h.handle(host, fb3Welcome("g1", kid("k1")))
	fb3Refused(t, "T15", h, host, x, entry, kid("k3"), fb3XKP, err)
}
