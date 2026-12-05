package signal

import (
	"bytes"
	"log"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// SCREEN-01 step 7: rejection recovery, the retry cap, the terminal path and
// its flag, the :107 branch, and the rejection log line (design 2.4; T-G9,
// T-G12).

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// errorCodes lists the error frames among msgs by code ("" for uncoded).
func errorCodes(msgs []Message) []string {
	var out []string
	for _, msg := range msgs {
		if msg.Type == TypeError {
			out = append(out, msg.Code)
		}
	}
	return out
}

func countType(msgs []Message, typ string) int {
	n := 0
	for _, msg := range msgs {
		if msg.Type == typ {
			n++
		}
	}
	return n
}

// badAnswer is rejected by the cap check (two SSRCs on sa).
var badAnswer = answerOf(sec{"audio", []uint32{21}}, sec{"video", []uint32{22}}, sec{"sa", []uint32{23, 24}})

// T-G9 [R2-2]: each rejection path (parse error, cap, reuse, AcceptAnswer
// error) counts one rejection, logs it without the SDP, and re-offers that
// member alone; a valid answer is then accepted and resets the count.
func TestEachRejectionPathCountsLogsAndRecovers(t *testing.T) {
	for _, tc := range []struct {
		name, reason, sdp string
		failAccept        bool
	}{
		{"parse", "parse", "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:audio\r\n", false},
		{"cap", "parse", badAnswer, false},
		{"reuse", "ssrc-reuse", shareSDP(11, 22, 0, 0), false},
		{"AcceptAnswer error", "bridge", shareSDP(21, 22, 0, 0), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			logs := &syncBuffer{}
			h.log = log.New(logs, "", 0)
			alice := answered(t, h, "room", "alice", 11, 12)
			bob := mediaMember(t, h, "room", "bob")
			alice.negotiating = false
			drain(alice)
			drain(bob)
			if tc.failAccept {
				f.fail = func(c jvbCall) bool { return slices.Contains(f.kindsOf(c, "bob"), "accept") }
			}
			version, rev := bob.offerVersion, h.rooms["room"].MediaRevision
			err := h.handle(bob, &Message{Type: TypeAnswer, SDP: tc.sdp})
			if tc.failAccept {
				// The failed call reached the bridge; everything else is a retry.
				if err != nil || bob.offerVersion != version+1 || h.rooms["room"].MediaRevision != rev {
					t.Fatalf("AcceptAnswer error: err %v, version +%d, revision +%d", err, bob.offerVersion-version, h.rooms["room"].MediaRevision-rev)
				}
				if msgs := messagesOf(t, bob); len(msgs) != 1 || msgs[0].Type != TypeOffer {
					t.Fatalf("bob got %v, want one re-offer", msgs)
				}
				if countType(messagesOf(t, alice), TypeOffer) != 0 {
					t.Fatal("alice was offered because of bob's rejection")
				}
				f.fail = nil
			} else {
				assertRetried(t, h, f, bob, err, version, rev, alice)
			}
			if bob.answerRejects != 1 {
				t.Fatalf("answerRejects = %d, want 1", bob.answerRejects)
			}
			line := logs.String()
			for _, want := range []string{"reason=" + tc.reason, "count=1"} {
				if !strings.Contains(line, want) {
					t.Fatalf("rejection log %q lacks %q", line, want)
				}
			}
			for _, leak := range []string{"v=0", "a=", "pwpw", "11:22"} {
				if strings.Contains(line, leak) {
					t.Fatalf("rejection log %q carries SDP (%q)", line, leak)
				}
			}
			if strings.Contains(line, "bob") {
				t.Fatalf("rejection log %q carries the member id", line)
			}
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 0, 0)}); err != nil || bob.answer == nil {
				t.Fatalf("valid answer after the retry: %v", err)
			}
			if bob.answerRejects != 0 {
				t.Fatalf("an accepted answer left answerRejects at %d", bob.answerRejects)
			}
		})
	}
}

// kindsOf is kinds() for one call.
func (f *fakeJVB) kindsOf(c jvbCall, id string) []string {
	var out []string
	for _, ep := range c.Body.Endpoints {
		if ep.ID == id && !ep.Create && !ep.Expire {
			out = append(out, "accept")
		}
	}
	return out
}

// sharing makes bob a share slot holder; with committed, bob's committed
// answer carries share SSRCs, so alice already receives its sources.
func sharing(t *testing.T, h *Hub, alice, bob *Member, committed bool) {
	t.Helper()
	if err := h.handle(bob, &Message{Type: TypeShareStart}); err != nil {
		t.Fatalf("share-start: %v", err)
	}
	settle(t, h, bob, 21, 22)
	if committed {
		bob.negotiating = true
		for i := 0; bob.negotiating; i++ {
			if i == 5 {
				t.Fatal("bob still negotiating after 5 share answers")
			}
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 23, 24)}); err != nil {
				t.Fatalf("bob's share answer: %v", err)
			}
		}
		if !shareCommitted(bob) {
			t.Fatal("bob's share answer was not committed")
		}
	}
	settle(t, h, alice, 11, 12)
	bob.negotiating = true // bob's next answer is in flight
	drain(alice)
	drain(bob)
}

// T-G9 [D3, Q8]: a rejected share answer frees the slot and broadcasts
// share-state false. With no committed share answer it does not bump and
// re-offers bob alone; when alice already receives the slot's sources it
// bumps once and the room is re-offered.
func TestRejectedShareAnswerFreesTheSlot(t *testing.T) {
	for _, committed := range []bool{false, true} {
		name := map[bool]string{false: "no committed share", true: "committed share"}[committed]
		t.Run(name, func(t *testing.T) {
			h := shareHub(t, newFakeJVB(t))
			useFakeTimers(h)
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			bob := answered(t, h, "room", "bob", 21, 22)
			sharing(t, h, alice, bob, committed)
			rev := h.rooms["room"].MediaRevision
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: badAnswer}); err != nil {
				t.Fatalf("rejection returned %v", err)
			}
			if bob.shareSlot != -1 {
				t.Fatal("a rejected share answer kept its share slot")
			}
			aliceMsgs := messagesOf(t, alice)
			if got := shareStates(aliceMsgs); len(got) != 1 || got[0] != "bob:false" {
				t.Fatalf("alice share-state = %v, want [bob:false]", got)
			}
			bump, offered := h.rooms["room"].MediaRevision-rev, countType(aliceMsgs, TypeOffer)
			if !committed && (bump != 0 || offered != 0) {
				t.Fatalf("no committed share: bump %d, alice offers %d; want 0 and 0", bump, offered)
			}
			if committed && (bump != 1 || offered != 1) {
				t.Fatalf("committed share: bump %d, alice offers %d; want 1 and 1", bump, offered)
			}
			if n := countType(messagesOf(t, bob), TypeOffer); n != 1 {
				t.Fatalf("bob got %d offers after the rejection, want 1", n)
			}
		})
	}
}

// T-G9, T-G12 [Q8, GM3, n12]: rejections 1 and 2 retry with no error frame;
// the third sends media-failed once and no other error frame, frees the share
// slot, re-offers only the others (when they received the share), expires
// bob's endpoint once with nothing after, and bob gets no further offer. A
// later joiner's answer re-offers the room but not bob; an answer bob sends
// anyway is dropped; a second media-join is refused.
func TestThirdRejectionIsTerminal(t *testing.T) {
	for _, committed := range []bool{false, true} {
		name := map[bool]string{false: "no share", true: "committed share"}[committed]
		t.Run(name, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			ft := useFakeTimers(h)
			h.limits.ShareSlots = 1
			alice := answered(t, h, "room", "alice", 11, 12)
			bob := answered(t, h, "room", "bob", 21, 22)
			if committed {
				sharing(t, h, alice, bob, true)
			} else {
				settle(t, h, alice, 11, 12)
				settle(t, h, bob, 21, 22)
				bob.negotiating = true
				drain(alice)
				drain(bob)
			}
			for i := 1; i <= 2; i++ {
				if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: badAnswer}); err != nil {
					t.Fatalf("rejection %d returned %v", i, err)
				}
				if codes := errorCodes(messagesOf(t, bob)); len(codes) != 0 {
					t.Fatalf("rejection %d sent error frames %v", i, codes)
				}
			}
			if committed {
				// Rejection 1 freed the slot; bob takes it again. His committed
				// answer still carries share SSRCs, so alice receives them.
				if err := h.handle(bob, &Message{Type: TypeShareStart}); err != nil {
					t.Fatalf("share-start again: %v", err)
				}
				ft.advance(shareRoundSpacing)
			}
			settle(t, h, alice, 11, 12)
			drain(alice)
			rev := h.rooms["room"].MediaRevision
			// Every sync PATCH the hub started so far must have reached the fake
			// JVB before the count is taken. In the committed run, share-start
			// and the timer that advance(shareRoundSpacing) fires each start a
			// sync goroutine; one still in flight when the count is taken lands
			// after it, and "after" below would hold [accept expire] although
			// nothing was sent after the terminal rejection (GO-FLAKE-1).
			quiet(t, h)
			before := len(f.kinds("bob"))
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: badAnswer}); err != nil {
				t.Fatalf("rejection 3 returned %v", err)
			}
			bobMsgs := messagesOf(t, bob)
			if codes := errorCodes(bobMsgs); !slices.Equal(codes, []string{"media-failed"}) {
				t.Fatalf("third rejection error frames %v, want [media-failed]", codes)
			}
			if countType(bobMsgs, TypeOffer) != 0 {
				t.Fatal("bob was offered on the terminal rejection")
			}
			if !bob.mediaFailed || bob.shareSlot != -1 {
				t.Fatalf("terminal: mediaFailed %v, shareSlot %d", bob.mediaFailed, bob.shareSlot)
			}
			aliceMsgs := messagesOf(t, alice)
			wantOffers, wantBump := 0, uint64(0)
			if committed {
				wantOffers, wantBump = 1, 1
				if got := shareStates(aliceMsgs); len(got) != 1 || got[0] != "bob:false" {
					t.Fatalf("alice share-state = %v, want [bob:false]", got)
				}
			}
			if countType(aliceMsgs, TypeOffer) != wantOffers || h.rooms["room"].MediaRevision-rev != wantBump {
				t.Fatalf("alice offers %d, bump %d; want %d and %d", countType(aliceMsgs, TypeOffer), h.rooms["room"].MediaRevision-rev, wantOffers, wantBump)
			}
			waitFor(t, "bob's expire at the fake JVB", func() bool { return slices.Contains(f.kinds("bob")[before:], "expire") })

			// A later joiner's accepted answer bumps: alice is re-offered, bob is not.
			settle(t, h, alice, 11, 12)
			drain(alice)
			carol := answered(t, h, "room", "carol", 31, 32)
			drain(carol)
			if countType(messagesOf(t, alice), TypeOffer) != 1 || countType(messagesOf(t, bob), TypeOffer) != 0 {
				t.Fatal("after the terminal rejection: want alice re-offered once and bob not at all")
			}
			// An answer bob sends anyway is dropped, and so is a second media-join.
			accepts, rejects := f.accepts("bob"), bob.answerRejects
			if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 0, 0)}); err != nil {
				t.Fatalf("a failed member's answer returned %v", err)
			}
			if f.accepts("bob") != accepts || bob.answerRejects != rejects || countType(messagesOf(t, bob), TypeMediaReady) != 0 {
				t.Fatal("a failed member's answer reached AcceptAnswer, counted, or got media-ready")
			}
			if err := h.handle(bob, &Message{Type: TypeMediaJoin}); err == nil {
				t.Fatal("a second media-join on the failed connection was accepted")
			}
			ft.advance(time.Second) // any paced sync the terminal section started would fire now
			quiet(t, h)
			after := f.kinds("bob")[before:]
			if !slices.Equal(after, []string{"expire"}) {
				t.Fatalf("fake JVB calls for bob after the third rejection: %v, want [expire]", after)
			}
		})
	}
}

// T-G9: an accepted answer between rejections resets the count, so two
// rejections, an accept, and two more never reach the cap.
func TestAcceptedAnswerBetweenRejectionsResetsTheCount(t *testing.T) {
	h := shareHub(t, newFakeJVB(t))
	answered(t, h, "room", "alice", 11, 12)
	bob := mediaMember(t, h, "room", "bob")
	for _, sdp := range []string{badAnswer, badAnswer, shareSDP(21, 22, 0, 0), badAnswer, badAnswer} {
		if err := h.handle(bob, &Message{Type: TypeAnswer, SDP: sdp}); err != nil {
			t.Fatal(err)
		}
		bob.negotiating = true
	}
	if bob.mediaFailed || bob.answerRejects != 2 {
		t.Fatalf("mediaFailed %v, answerRejects %d; want false and 2", bob.mediaFailed, bob.answerRejects)
	}
}

// T-G12 [rev 7.9 :107, rev 7.10 f1]: the terminal path is set while bob's
// answer is past its check section. (1) bob's PATCH reaches the fake JVB
// before the fail-closed expire; (2) the fail-closed expire lands first and
// the PATCH after it; (3) as (2) with the PATCH failing. In each, the last
// call for bob's endpoint is an expire, bob gets no media-ready, no second
// media-failed and no error frame, no answer is committed, answerRejects is
// unchanged and the reservation is cleared.
func TestAnswerInFlightWhenTheTerminalPathRunsEndsInAnExpire(t *testing.T) {
	for _, order := range []string{"(1) PATCH first", "(2) expire first", "(3) expire first, PATCH fails"} {
		t.Run(order, func(t *testing.T) {
			f := newFakeJVB(t)
			h := shareHub(t, f)
			answered(t, h, "room", "alice", 11, 12)
			bob := answered(t, h, "room", "bob", 21, 22)
			settle(t, h, bob, 21, 22)
			bob.negotiating = true
			drain(bob)
			committed := bob.answer
			release := make(chan struct{})
			var once sync.Once
			t.Cleanup(func() { once.Do(func() { close(release) }) })
			reached := make(chan struct{}, 1)
			hold := func() { reached <- struct{}{}; <-release }
			if order == "(1) PATCH first" {
				f.hold = func(c jvbCall) {
					if len(f.kindsOf(c, "bob")) > 0 {
						hold()
					}
				}
			} else {
				h.answerHeld = func(m *Member) {
					if m == bob {
						hold()
					}
				}
			}
			if order == "(3) expire first, PATCH fails" {
				f.fail = func(c jvbCall) bool { return len(f.kindsOf(c, "bob")) > 0 }
			}
			done := make(chan error, 1)
			go func() { done <- h.handle(bob, &Message{Type: TypeAnswer, SDP: shareSDP(21, 22, 0, 0)}) }()
			select {
			case <-reached:
			case <-time.After(5 * time.Second): // a failure detector, never a settle
				t.Fatal("bob's answer never reached the hold point")
			}
			expires := func() int {
				n := 0
				for _, k := range f.kinds("bob") {
					if k == "expire" {
						n++
					}
				}
				return n
			}
			h.mu.Lock()
			h.failClosedLocked(h.rooms["room"], bob) // the bridge's fail-closed section, 2.4 item 7
			h.mu.Unlock()
			if order != "(1) PATCH first" {
				waitFor(t, "the fail-closed expire", func() bool { return expires() == 1 })
			}
			// In (1) the fail-closed expire queues behind the held PATCH: one
			// call per endpoint is in flight (2.4 item 2).
			once.Do(func() { close(release) })
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("the in-flight answer returned %v (an error frame)", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the in-flight answer never returned")
			}
			waitFor(t, "the answer's own expire", func() bool { return expires() == 2 })
			if k := f.kinds("bob"); k[len(k)-1] != "expire" {
				t.Fatalf("last fake JVB call for bob: %v, want an expire", k)
			}
			if f.overlapped("bob") != 0 {
				t.Fatal("bob's endpoint had two JVB calls in flight at once")
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			msgs := messagesOf(t, bob)
			if countType(msgs, TypeMediaReady) != 0 || !slices.Equal(errorCodes(msgs), []string{"media-failed"}) {
				t.Fatalf("bob got media-ready %d, error frames %v; want 0 and [media-failed]", countType(msgs, TypeMediaReady), errorCodes(msgs))
			}
			if bob.answer != committed || bob.answerRejects != 0 || bob.pendingSSRCs != nil {
				t.Fatalf("answer committed %v, answerRejects %d, reservation %v", bob.answer != committed, bob.answerRejects, bob.pendingSSRCs)
			}
		})
	}
}
