package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const admin = int64(1000)

func newStore(t *testing.T) *Store {
	t.Helper()
	s, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func newBot(s *Store) *Bot { return &Bot{Store: s, AdminID: admin, Domain: "beta.example"} }

// passFrom pulls the token out of an /invite reply.
func passFrom(t *testing.T, reply string) string {
	t.Helper()
	i := strings.Index(reply, "/?beta_pass=")
	if i < 0 {
		t.Fatalf("no pass link in reply %q", reply)
	}
	return reply[i+len("/?beta_pass="):]
}

func mintOne(t *testing.T, b *Bot, wave string) string {
	t.Helper()
	r := b.Respond(admin, "/mint "+wave+" 1")
	lines := strings.Split(r, "\n")
	return lines[len(lines)-1]
}

func verify(g *Gate, uri, cookie string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/verify", nil)
	req.Header.Set("X-Forwarded-Method", "GET")
	req.Header.Set("X-Forwarded-Uri", uri)
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
	}
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, req)
	return rec
}

func TestMintedCodeIsSingleClaim(t *testing.T) {
	b := newBot(newStore(t))
	code := mintOne(t, b, "wave1")
	if len(code) != 16 {
		t.Fatalf("code %q: want 16 characters", code)
	}
	tok := passFrom(t, b.Respond(1, "/invite "+code))
	if len(tok) != 43 {
		t.Fatalf("token %q: want 43 base64url characters (256 bits)", tok)
	}
	if got := b.Respond(2, "/invite "+code); !strings.Contains(got, "already been used") {
		t.Fatalf("second claim of one code: got %q", got)
	}
	if got := b.Respond(3, "/invite"); strings.Contains(got, "beta_pass") {
		t.Fatalf("no code, not admin: got a pass: %q", got)
	}
}

func TestOnePassPerAccount(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	c1, c2 := mintOne(t, b, "wave1"), mintOne(t, b, "wave2")
	first := passFrom(t, b.Respond(1, "/invite "+c1))
	if again := passFrom(t, b.Respond(1, "/invite")); again != first {
		t.Fatal("re-running /invite minted a different pass")
	}
	if again := passFrom(t, b.Respond(1, "/start "+c2)); again != first {
		t.Fatal("a second code minted a second pass for the same account")
	}
	if got := b.Respond(2, "/invite "+c2); !strings.Contains(got, "beta_pass") {
		t.Fatalf("the unused second code was consumed: %q", got)
	}
	if n := len(s.st.Passes); n != 2 {
		t.Fatalf("want 2 pass records, got %d", n)
	}
	// Admin is allowlisted without a code.
	if got := b.Respond(admin, "/invite"); !strings.Contains(got, "beta_pass") {
		t.Fatalf("admin got no pass: %q", got)
	}
}

func TestPassSurvivesRestartWithoutPlaintext(t *testing.T) {
	dir := t.TempDir()
	s, _ := OpenStore(dir)
	b := newBot(s)
	tok := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	raw, _ := os.ReadFile(filepath.Join(dir, "passes.json"))
	if strings.Contains(string(raw), tok) {
		t.Fatal("plaintext token on disk")
	}
	fi, _ := os.Stat(filepath.Join(dir, "passes.json"))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("passes.json mode %v, want 0600", fi.Mode().Perm())
	}
	// Only the four ruled fields.
	var st struct{ Passes []map[string]any }
	_ = json.Unmarshal(raw, &st)
	for k := range st.Passes[0] {
		switch k {
		case "telegram_user_id", "token_hash", "status", "wave":
		default:
			t.Fatalf("unexpected stored field %q", k)
		}
	}
	s2, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !s2.Active(tok) {
		t.Fatal("pass not active after reopen")
	}
	if again := passFrom(t, newBot(s2).Respond(1, "/invite")); again != tok {
		t.Fatal("pass changed across restart")
	}
}

func TestMagicLinkSetsCookieAndRedirects(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	tok := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	g := &Gate{Store: s}

	rec := verify(g, "/?beta_pass="+url.QueryEscape(tok)+"&x=1", "")
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("got %d Location %q, want 302 to /", rec.Code, rec.Header().Get("Location"))
	}
	sc := rec.Header().Get("Set-Cookie")
	for _, want := range []string{cookieName + "=" + tok, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"} {
		if !strings.Contains(sc, want) {
			t.Fatalf("Set-Cookie %q lacks %q", sc, want)
		}
	}
	// Open redirect: the pass on any path still lands on "/".
	if rec := verify(g, "//evil.example/?beta_pass="+tok, ""); rec.Header().Get("Location") != "/" {
		t.Fatalf("redirect followed the request path: %q", rec.Header().Get("Location"))
	}
	// The cookie now opens gated paths.
	if rec := verify(g, "/api/rooms", tok); rec.Code != http.StatusOK {
		t.Fatalf("active cookie: got %d", rec.Code)
	}
}

func TestBetaPassNeverPassesThrough(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	tok := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	g := &Gate{Store: s}
	// Even with a valid cookie, a URL carrying beta_pass is never a 2xx (it would reach meet-signal).
	for _, uri := range []string{"/?beta_pass=" + tok, "/?beta_pass=bogus", "/?beta_pass=", "/abc?beta%5Fpass=" + tok} {
		if rec := verify(g, uri, tok); rec.Code < 300 {
			t.Fatalf("%s: got %d", uri, rec.Code)
		}
	}
}

func TestDenyShowsGatePage(t *testing.T) {
	s := newStore(t)
	g := &Gate{Store: s, BotUsername: func() string { return "ClocheBetaBot" }}
	for _, c := range []string{"", "not-a-pass"} {
		rec := verify(g, "/", c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("cookie %q: got %d", c, rec.Code)
		}
		body := rec.Body.String()
		if !strings.Contains(body, "https://t.me/ClocheBetaBot") || strings.Contains(body, "<script") {
			t.Fatalf("gate page: %s", body)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("gate page is cacheable")
		}
	}
	if rec := verify(g, "", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("missing X-Forwarded-Uri: got %d", rec.Code)
	}
}

func TestRevokeIsImmediate(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	tok := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	g := &Gate{Store: s}
	if rec := verify(g, "/", tok); rec.Code != http.StatusOK {
		t.Fatalf("before revoke: %d", rec.Code)
	}
	if got := b.Respond(admin, "/revoke 1"); !strings.HasPrefix(got, "Revoked") {
		t.Fatalf("revoke reply %q", got)
	}
	rec := verify(g, "/", tok)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("after revoke: got %d", rec.Code)
	}
	if sc := rec.Header().Get("Set-Cookie"); !strings.Contains(sc, "Max-Age=0") {
		t.Fatalf("revoked cookie not cleared: %q", sc)
	}
	if rec := verify(g, "/?beta_pass="+tok, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("revoked magic link: got %d", rec.Code)
	}
	if got := b.Respond(1, "/invite "+mintOne(t, b, "w2")); !strings.Contains(got, "revoked") {
		t.Fatalf("revoked account redeemed a new code: %q", got)
	}
	// Pre-emptive revoke blocks a later redemption.
	b.Respond(admin, "/revoke 7")
	if got := b.Respond(7, "/invite "+mintOne(t, b, "w2")); strings.Contains(got, "beta_pass") {
		t.Fatalf("pre-revoked account got a pass: %q", got)
	}
}

func TestAdminCommandsAreAdminOnly(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	for _, cmd := range []string{"/mint w 5", "/revoke 1", "/list"} {
		if got := b.Respond(42, cmd); got != helpText {
			t.Fatalf("non-admin %q: got %q", cmd, got)
		}
	}
	if len(s.st.Codes) != 0 {
		t.Fatal("non-admin minted codes")
	}
	for _, bad := range []string{"/mint", "/mint w", "/mint w 0", "/mint w 51", "/mint bad/wave 1", "/revoke @someone", "/revoke"} {
		if got := b.Respond(admin, bad); !strings.HasPrefix(got, "Usage:") {
			t.Fatalf("%q: got %q", bad, got)
		}
	}
	passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w1")))
	mintOne(t, b, "w1")
	b.Respond(admin, "/revoke 1")
	if got := b.Respond(admin, "/list@ClocheBetaBot"); got != "w1: 0 active, 1 revoked, 1 unclaimed codes" {
		t.Fatalf("/list: %q", got)
	}
}

// The bot answers private chats only and disables link previews on every reply.
func TestBotPrivateOnlyNoPreview(t *testing.T) {
	var mu sync.Mutex
	var sent []map[string]any
	tg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.HasSuffix(r.URL.Path, "/sendMessage") {
			var m map[string]any
			_ = json.Unmarshal(body, &m)
			mu.Lock()
			sent = append(sent, m)
			mu.Unlock()
		}
		_, _ = io.WriteString(w, `{"ok":true,"result":{}}`)
	}))
	defer tg.Close()
	s := newStore(t)
	b := &Bot{API: tg.URL + "/botTOKEN", Client: tg.Client(), Store: s, AdminID: admin, Domain: "beta.example"}
	msg := func(chatType string) *tgMessage {
		m := &tgMessage{Text: "/invite"}
		m.From = &tgUser{ID: admin}
		m.Chat.ID, m.Chat.Type = 5, chatType
		return m
	}
	b.handle(context.Background(), msg("group"))
	b.handle(context.Background(), msg("supergroup"))
	b.handle(context.Background(), msg("private"))
	if len(sent) != 1 {
		t.Fatalf("want exactly one reply (private chat), got %d", len(sent))
	}
	lp, _ := sent[0]["link_preview_options"].(map[string]any)
	if lp["is_disabled"] != true {
		t.Fatalf("link preview not disabled: %v", sent[0])
	}
}

// A transport error must not carry the request URL, which contains the bot token.
func TestTelegramErrorHidesToken(t *testing.T) {
	b := &Bot{API: "http://127.0.0.1:1/botSECRET-TOKEN", Client: &http.Client{}}
	err := b.call(context.Background(), "getMe", struct{}{}, nil)
	if err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("error %v", err)
	}
}

func openNotice(g *Gate, cookie string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, noticePath, nil)
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: cookieName, Value: cookie})
	}
	rec := httptest.NewRecorder()
	g.ServeHTTP(rec, req)
	return rec
}

// Pull up a chair opens the notice after a refused create. Without a pass it is the gate page
// with a way back home; a pass holder who lands there is sent home; a dead cookie is cleared.
func TestNoticeShowsGatePageUnlessPassHeld(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	tok := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	g := &Gate{Store: s, BotUsername: func() string { return "cloche_beta_bot" }}

	rec := openNotice(g, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("no pass: got %d", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{"Cloche is in private beta", "https://t.me/cloche_beta_bot", `<a href="/">Back to Cloche</a>`, "Request a pass on Telegram", `<a href="/look-inside">Look inside a room</a>`, "Joining one never does."} {
		if !strings.Contains(body, want) {
			t.Fatalf("notice lacks %q", want)
		}
	}
	// A guest with a room link reads that they need nothing before any talk of passes.
	if strings.Index(body, "Open the link your host sent") > strings.Index(body, "Request a pass on Telegram") {
		t.Fatal("the guests' line must come before the pass button")
	}
	if got := rec.Header().Get(denyHeader); got != "pass-required" {
		t.Fatalf("notice not marked: %q", got)
	}
	if sc := rec.Header().Get("Set-Cookie"); sc != "" {
		t.Fatalf("no cookie was sent, yet one was set: %q", sc)
	}

	rec = openNotice(g, tok)
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
		t.Fatalf("pass holder: got %d to %q", rec.Code, rec.Header().Get("Location"))
	}

	rec = openNotice(g, "not-a-pass")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("dead cookie: got %d", rec.Code)
	}
	if sc := rec.Header().Get("Set-Cookie"); !strings.Contains(sc, "Max-Age=0") {
		t.Fatalf("dead cookie not cleared: %q", sc)
	}
}

// createRoom tells a gate refusal from any other failed create by this mark.
func TestEveryDenialIsMarked(t *testing.T) {
	g := &Gate{Store: newStore(t)}
	for _, uri := range []string{"/api/rooms", "/?beta_pass=nope", ""} {
		rec := verify(g, uri, "")
		if rec.Code != http.StatusForbidden || rec.Header().Get(denyHeader) != "pass-required" {
			t.Fatalf("%q: got %d, mark %q", uri, rec.Code, rec.Header().Get(denyHeader))
		}
	}
}

func TestOnlyVerifyAndNoticeAreServed(t *testing.T) {
	g := &Gate{Store: newStore(t)}
	for _, p := range []string{"/", "/beta", "/beta/notice/x", "/verify/x"} {
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%q: got %d, want 404", p, rec.Code)
		}
	}
}

// Telegram's Start button sends a bare /start. From someone with no pass and no code it is a
// request: the admin hears of it once, with the /grant to answer it.
func TestRequestReachesAdminOnce(t *testing.T) {
	b := newBot(newStore(t))
	reply, notes := b.respond(42, "ann", "/start")
	if reply != requestedText || len(notes) != 1 || notes[0].To != admin {
		t.Fatalf("reply %q, notes %v", reply, notes)
	}
	if !strings.Contains(notes[0].Text, "42 (@ann)") || !strings.Contains(notes[0].Text, "/grant 42") {
		t.Fatalf("admin note %q", notes[0].Text)
	}
	if reply, notes = b.respond(42, "ann", "/request"); reply != requestedText || len(notes) != 0 {
		t.Fatalf("second request: reply %q, notes %v", reply, notes)
	}
	if _, notes = b.respond(43, "", "/request"); len(notes) != 1 || strings.Contains(notes[0].Text, "(@") {
		t.Fatalf("request without a username: %v", notes)
	}
	if reply, notes = b.respond(44, "", "/invite"); reply != helpText || len(notes) != 0 {
		t.Fatalf("a bare /invite still asks for the code: %q %v", reply, notes)
	}
	if !strings.Contains(helpText, "/request") {
		t.Fatal("the help text must say how to ask without a code")
	}
}

func TestGrantSendsThePassToTheAsker(t *testing.T) {
	s := newStore(t)
	b := newBot(s)
	b.respond(42, "", "/start")
	reply, notes := b.respond(admin, "", "/grant 42")
	if reply != "Sent 42 a pass." || len(notes) != 1 || notes[0].To != 42 {
		t.Fatalf("reply %q, notes %v", reply, notes)
	}
	tok := passFrom(t, notes[0].Text)
	if !s.Active(tok) {
		t.Fatal("granted pass is not active")
	}
	if again := passFrom(t, b.Respond(42, "/start")); again != tok {
		t.Fatal("a granted account must get the same pass back")
	}
	if _, notes = b.respond(admin, "", "/grant 42"); passFrom(t, notes[0].Text) != tok {
		t.Fatal("a second grant must resend the same pass")
	}
	if got := b.Respond(42, "/grant 42"); got != helpText {
		t.Fatalf("only the admin may grant: %q", got)
	}
	if got := b.Respond(admin, "/grant nope"); !strings.HasPrefix(got, "Usage: /grant") {
		t.Fatalf("bad grant: %q", got)
	}
}

func TestGrantNeverUndoesARevoke(t *testing.T) {
	b := newBot(newStore(t))
	b.Respond(admin, "/revoke 43")
	reply, notes := b.respond(admin, "", "/grant 43")
	if !strings.Contains(reply, "revoked") || len(notes) != 0 {
		t.Fatalf("reply %q, notes %v", reply, notes)
	}
	if reply, notes = b.respond(43, "", "/start"); !strings.Contains(reply, "revoked") || len(notes) != 0 {
		t.Fatalf("a revoked account's request must not reach the admin: %q %v", reply, notes)
	}
}

func TestHandleSendsTheRequestToTheAdmin(t *testing.T) {
	var mu sync.Mutex
	var sent []map[string]any
	tg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		mu.Lock()
		sent = append(sent, m)
		mu.Unlock()
		_, _ = io.WriteString(w, `{"ok":true,"result":{}}`)
	}))
	defer tg.Close()
	b := &Bot{API: tg.URL + "/botTOKEN", Client: tg.Client(), Store: newStore(t), AdminID: admin, Domain: "beta.example"}
	m := &tgMessage{Text: "/start", From: &tgUser{ID: 42, Username: "ann"}}
	m.Chat.ID, m.Chat.Type = 42, "private"
	b.handle(context.Background(), m)
	if len(sent) != 2 || sent[0]["chat_id"] != float64(admin) || sent[1]["chat_id"] != float64(42) {
		t.Fatalf("want the note to the admin, then the reply to 42; got %v", sent)
	}
}

func TestHandleCanRetryFailedRequestAndGrantDeliveries(t *testing.T) {
	type delivery struct {
		ChatID int64  `json:"chat_id"`
		Text   string `json:"text"`
	}
	var mu sync.Mutex
	var sent []delivery
	failures := map[int64]bool{}
	tg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msg delivery
		if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
			http.Error(w, "invalid message", http.StatusBadRequest)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		sent = append(sent, msg)
		if failures[msg.ChatID] {
			_, _ = io.WriteString(w, `{"ok":false}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"result":{}}`)
	}))
	defer tg.Close()
	b := newBot(newStore(t))
	b.API, b.Client = tg.URL, tg.Client()
	handle := func(uid int64, text string, reject int64) []delivery {
		mu.Lock()
		clear(failures)
		failures[reject] = true
		sent = nil
		mu.Unlock()
		msg := &tgMessage{Text: text, From: &tgUser{ID: uid}}
		msg.Chat.ID, msg.Chat.Type = uid, "private"
		b.handle(context.Background(), msg)
		mu.Lock()
		defer mu.Unlock()
		return sent
	}
	if got := handle(42, "/start", admin); len(got) != 2 || got[1].ChatID != 42 || !strings.Contains(got[1].Text, "try /request again") {
		t.Fatalf("failed admin notification reported incorrect status: %v", got)
	}
	if got := handle(42, "/request", 0); len(got) != 2 || got[0].ChatID != admin || got[1].Text != requestedText {
		t.Fatalf("failed admin notification could not be retried: %v", got)
	}
	if got := handle(42, "/request", 0); len(got) != 1 || got[0].ChatID != 42 {
		t.Fatalf("a delivered request should still be deduplicated: %v", got)
	}
	got := handle(admin, "/grant 42", 42)
	if len(got) != 2 || got[0].ChatID != 42 || got[1].ChatID != admin || !strings.Contains(got[1].Text, "couldn’t deliver") {
		t.Fatalf("failed pass delivery reported incorrect status: %v", got)
	}
	token := passFrom(t, got[0].Text)
	got = handle(admin, "/grant 42", 0)
	if len(got) != 2 || got[0].ChatID != 42 || passFrom(t, got[0].Text) != token || got[1].Text != "Sent 42 a pass." {
		t.Fatalf("grant retry did not send the same pass: %v", got)
	}
}

// After the secret changes (a restore or a rotation), /start and /grant must still hand a holder a
// link that works: the store takes the re-made token's hash instead of keeping one no link matches.
func TestPassResentAfterSecretChangeStillWorks(t *testing.T) {
	dir := t.TempDir()
	s, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	b := newBot(s)
	old := passFrom(t, b.Respond(1, "/invite "+mintOne(t, b, "w")))
	b.respond(2, "", "/request")
	_, notes := b.respond(admin, "", "/grant 2")
	oldGrant := passFrom(t, notes[0].Text)
	if err := os.WriteFile(filepath.Join(dir, "secret"), []byte(strings.Repeat("k", 32)), 0o600); err != nil {
		t.Fatal(err)
	}
	s2, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	b2 := newBot(s2)
	tok := passFrom(t, b2.Respond(1, "/start"))
	if tok == old || !s2.Active(tok) {
		t.Fatal("after a secret change, /start must resend a pass that works")
	}
	if s2.Active(old) {
		t.Fatal("the pass made with the old secret must stop working")
	}
	_, notes = b2.respond(admin, "", "/grant 2")
	if granted := passFrom(t, notes[0].Text); granted == oldGrant || !s2.Active(granted) {
		t.Fatal("after a secret change, /grant must resend a pass that works")
	}
	s3, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !s3.Active(tok) {
		t.Fatal("the new pass must survive a restart")
	}
}
