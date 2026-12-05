package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Bot long-polls the Telegram Bot API. It never logs: an http.Client error string
// contains the request URL, and that URL contains the bot token.
type Bot struct {
	API      string // "https://api.telegram.org/bot<token>"
	Client   *http.Client
	Store    *Store
	AdminID  int64
	Domain   string
	username atomic.Value // string

	// asked holds who has sent /request since this process started, in memory only, so a
	// repeated request reaches the admin once rather than flooding their chat.
	mu    sync.Mutex
	asked map[int64]bool
}

// note is a message to someone other than the sender: a pass request to the admin, or a
// granted pass to the person who asked.
type note struct {
	To      int64
	Text    string
	Request bool
}

var (
	errTelegram = errors.New("telegram call failed")
	waveRe      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,16}$`)
)

const maxMint = 50

func (b *Bot) Username() string {
	v, _ := b.username.Load().(string)
	return v
}

type tgUpdate struct {
	UpdateID int64      `json:"update_id"`
	Message  *tgMessage `json:"message"`
}

type tgUser struct {
	ID       int64  `json:"id"`
	IsBot    bool   `json:"is_bot"`
	Username string `json:"username"`
}

type tgMessage struct {
	From *tgUser `json:"from"`
	Chat struct {
		ID   int64  `json:"id"`
		Type string `json:"type"`
	} `json:"chat"`
	Text string `json:"text"`
}

// call POSTs params to method and decodes result into out. Errors carry no URL.
func (b *Bot) call(ctx context.Context, method string, params, out any) error {
	body, err := json.Marshal(params)
	if err != nil {
		return errTelegram
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.API+"/"+method, bytes.NewReader(body))
	if err != nil {
		return errTelegram
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := b.Client.Do(req)
	if err != nil {
		return errTelegram
	}
	defer res.Body.Close()
	var env struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
	}
	if err := json.NewDecoder(res.Body).Decode(&env); err != nil || !env.OK {
		return errTelegram
	}
	if out != nil && json.Unmarshal(env.Result, out) != nil {
		return errTelegram
	}
	return nil
}

// Run polls until ctx ends. Updates are confirmed by the next getUpdates offset.
func (b *Bot) Run(ctx context.Context) {
	var offset int64
	for ctx.Err() == nil {
		if b.Username() == "" {
			var me struct {
				Username string `json:"username"`
			}
			if b.call(ctx, "getMe", struct{}{}, &me) == nil {
				b.username.Store(me.Username)
			}
		}
		var ups []tgUpdate
		err := b.call(ctx, "getUpdates", map[string]any{
			"offset": offset, "timeout": 50, "allowed_updates": []string{"message"},
		}, &ups)
		if err != nil {
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
			continue
		}
		for _, u := range ups {
			offset = u.UpdateID + 1
			b.handle(ctx, u.Message)
		}
	}
}

func (b *Bot) handle(ctx context.Context, m *tgMessage) {
	// Private chats only: a pass link must never be posted into a group.
	if m == nil || m.From == nil || m.From.IsBot || m.Chat.Type != "private" {
		return
	}
	reply, notes := b.respond(m.From.ID, m.From.Username, m.Text)
	// In a private chat the chat ID is the user's ID, so a note can go straight to a user.
	for _, n := range notes {
		if err := b.send(ctx, n.To, n.Text); err != nil {
			if n.Request {
				b.mu.Lock()
				delete(b.asked, m.From.ID)
				b.mu.Unlock()
				reply = "Your request couldn’t reach the beta admin. Please try /request again."
			} else {
				reply = "Granted, but Telegram couldn’t deliver the pass. Retry /grant or ask them to send /start."
			}
		}
	}
	if reply != "" {
		_ = b.send(ctx, m.Chat.ID, reply)
	}
}

func (b *Bot) send(ctx context.Context, chatID int64, text string) error {
	return b.call(ctx, "sendMessage", map[string]any{
		"chat_id": chatID,
		"text":    text,
		// Telegram's preview fetcher would otherwise open the pass link itself.
		"link_preview_options": map[string]bool{"is_disabled": true},
	}, nil)
}

const helpText = "Send /invite <code> with the invite code you were given to get your Cloche beta pass. No code? Send /request and the person running the beta will get back to you. /whoami shows your Telegram user ID."

const requestedText = "Thanks, your request is with the person running the Cloche beta. If they say yes, your pass arrives here. Got an invite code after all? Send /invite <code>."

func passText(domain, tok string) string {
	return "Your Cloche beta pass. Open this link to start rooms (keep it private):\nhttps://" + domain + "/?beta_pass=" + tok
}

// Respond maps one message to the reply text, for callers that need only the reply.
func (b *Bot) Respond(uid int64, text string) string {
	reply, _ := b.respond(uid, "", text)
	return reply
}

// respond maps one message to the reply and any notes for other chats. It holds all command
// logic. username is the sender's public Telegram handle, if any; it is relayed in a request
// note so the admin knows who is asking, and never stored.
func (b *Bot) respond(uid int64, username, text string) (string, []note) {
	f := strings.Fields(text)
	if len(f) == 0 {
		return helpText, nil
	}
	cmd := strings.ToLower(f[0])
	if i := strings.IndexByte(cmd, '@'); i > 0 {
		cmd = cmd[:i] // "/invite@SomeBot"
	}
	args := f[1:]
	admin := uid == b.AdminID
	switch cmd {
	case "/start", "/invite", "/request":
		code := ""
		if len(args) > 0 && cmd != "/request" {
			code = args[0]
		}
		tok, err := b.Store.Invite(uid, code, admin)
		switch {
		case errors.Is(err, errRevoked):
			return "Your beta pass has been revoked.", nil
		// Telegram's Start button sends a bare /start: from someone with no pass and no code,
		// that is a request, as is /request. A bare /invite still asks for the code.
		case errors.Is(err, errNeedCode) && cmd != "/invite":
			return requestedText, b.request(uid, username)
		case errors.Is(err, errNeedCode):
			return helpText, nil
		case errors.Is(err, errBadCode):
			return "That invite code is not valid or has already been used.", nil
		case err != nil:
			return "Something went wrong. Please try again later.", nil
		}
		return passText(b.Domain, tok), nil
	case "/whoami":
		return "Your Telegram user ID: " + strconv.FormatInt(uid, 10), nil
	}
	if !admin {
		return helpText, nil
	}
	return b.adminCommand(cmd, args)
}

// request tells the admin, once per person per run, that someone without a code asks for a pass.
func (b *Bot) request(uid int64, username string) []note {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.asked == nil {
		b.asked = map[int64]bool{}
	}
	if b.asked[uid] || uid == b.AdminID {
		return nil
	}
	b.asked[uid] = true
	who := strconv.FormatInt(uid, 10)
	if username != "" {
		who += " (@" + username + ")"
	}
	return []note{{To: b.AdminID, Text: "Pass request from Telegram user " + who + ". Send /grant " + strconv.FormatInt(uid, 10) + " to give them a pass.", Request: true}}
}

// adminCommand runs the admin's own commands.
func (b *Bot) adminCommand(cmd string, args []string) (string, []note) {
	switch cmd {
	case "/mint":
		n := 0
		if len(args) == 2 {
			n, _ = strconv.Atoi(args[1])
		}
		if len(args) != 2 || !waveRe.MatchString(args[0]) || n < 1 || n > maxMint {
			return fmt.Sprintf("Usage: /mint <wave> <count>  (wave: letters, digits, - or _, up to 16; count 1-%d)", maxMint), nil
		}
		codes, err := b.Store.Mint(args[0], n)
		if err != nil {
			return "Mint failed.", nil
		}
		return fmt.Sprintf("%d codes for wave %s. Each works once, with /invite <code>:\n%s", n, args[0], strings.Join(codes, "\n")), nil
	case "/revoke":
		var id int64
		var err error
		if len(args) == 1 {
			id, err = strconv.ParseInt(args[0], 10, 64)
		}
		if len(args) != 1 || err != nil || id <= 0 {
			return "Usage: /revoke <telegram_user_id>  (testers can see theirs with /whoami)", nil
		}
		existed, err := b.Store.Revoke(id)
		if err != nil {
			return "Revoke failed.", nil
		}
		if !existed {
			return "No pass existed for that user. They are now blocked from redeeming one.", nil
		}
		return "Revoked. That pass stops working on the next request.", nil
	case "/grant":
		var id int64
		var err error
		if len(args) == 1 {
			id, err = strconv.ParseInt(args[0], 10, 64)
		}
		if len(args) != 1 || err != nil || id <= 0 {
			return "Usage: /grant <telegram_user_id>  (from a pass request)", nil
		}
		tok, err := b.Store.Grant(id)
		switch {
		case errors.Is(err, errRevoked):
			return "That user's pass is revoked, so no pass was sent.", nil
		case err != nil:
			return "Grant failed.", nil
		}
		return "Sent " + args[0] + " a pass.", []note{{To: id, Text: "Good news: you're in. " + passText(b.Domain, tok)}}
	case "/list":
		rows := b.Store.Counts()
		if len(rows) == 0 {
			return "No passes or codes yet.", nil
		}
		var sb strings.Builder
		for _, r := range rows {
			fmt.Fprintf(&sb, "%s: %d active, %d revoked, %d unclaimed codes\n", r.Wave, r.Active, r.Revoked, r.Unclaimed)
		}
		return strings.TrimSpace(sb.String()), nil
	}
	return "Admin commands: /mint <wave> <count>, /grant <telegram_user_id>, /revoke <telegram_user_id>, /list", nil
}
