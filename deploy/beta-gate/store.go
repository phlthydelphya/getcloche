package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Pass is the only per-tester record the gate keeps, and only so a pass can be revoked.
// No IP address, room ID, username, timestamp or request history is stored.
type Pass struct {
	TelegramUserID int64  `json:"telegram_user_id"`
	TokenHash      string `json:"token_hash"` // sha256 of the pass token; empty for a pre-emptive revoke
	Status         string `json:"status"`     // "active" | "revoked"
	Wave           string `json:"wave"`
}

// waveCode is an unclaimed single-use invite code. Claimed codes are deleted.
type waveCode struct {
	Hash string `json:"hash"`
	Wave string `json:"wave"`
}

type state struct {
	Passes []Pass     `json:"passes"`
	Codes  []waveCode `json:"codes"`
}

const (
	statusActive  = "active"
	statusRevoked = "revoked"
	adminWave     = "admin"
	grantWave     = "granted" // passes the admin gave in answer to /request
)

var (
	errRevoked  = errors.New("pass revoked")
	errNeedCode = errors.New("invite code required")
	errBadCode  = errors.New("invite code unknown or already claimed")
)

// Store holds passes and wave codes in one JSON file in the data volume.
type Store struct {
	mu     sync.Mutex
	path   string
	secret []byte
	st     state
}

// OpenStore loads (or creates) passes.json and the token secret in dir.
func OpenStore(dir string) (*Store, error) {
	secret, err := loadSecret(filepath.Join(dir, "secret"))
	if err != nil {
		return nil, err
	}
	s := &Store{path: filepath.Join(dir, "passes.json"), secret: secret}
	b, err := os.ReadFile(s.path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, err
	default:
		if err := json.Unmarshal(b, &s.st); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func loadSecret(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err == nil && len(b) == 32 {
		return b, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err == nil {
		return nil, errors.New("secret file has the wrong length")
	}
	b = make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return nil, err
	}
	return b, f.Close()
}

// token derives the pass token from the secret, so /invite can return the same pass again
// without the plaintext token ever being stored.
func (s *Store) token(uid int64, wave string) string {
	m := hmac.New(sha256.New, s.secret)
	m.Write([]byte("cloche-beta-pass-v1|" + strconv.FormatInt(uid, 10) + "|" + wave))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func hashOf(v string) string {
	h := sha256.Sum256([]byte(v))
	return hex.EncodeToString(h[:])
}

func (s *Store) find(uid int64) int {
	for i, p := range s.st.Passes {
		if p.TelegramUserID == uid {
			return i
		}
	}
	return -1
}

// Invite returns the account's one pass token. A new pass needs the admin account or an
// unclaimed wave code. A revoked account gets no pass, whatever code it sends.
func (s *Store) Invite(uid int64, code string, isAdmin bool) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.find(uid); i >= 0 {
		return s.resend(i)
	}
	wave := ""
	switch {
	case isAdmin:
		wave = adminWave
	case code == "":
		return "", errNeedCode
	default:
		h := hashOf(normCode(code))
		for i, c := range s.st.Codes {
			if hmac.Equal([]byte(c.Hash), []byte(h)) {
				wave = c.Wave
				s.st.Codes = append(s.st.Codes[:i], s.st.Codes[i+1:]...)
				break
			}
		}
		if wave == "" {
			return "", errBadCode
		}
	}
	return s.issue(uid, wave)
}

// Grant gives uid a pass in the granted wave: the admin's yes to a /request. An account that
// already has a pass gets that pass again; a revoked account gets none.
func (s *Store) Grant(uid int64) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.find(uid); i >= 0 {
		return s.resend(i)
	}
	return s.issue(uid, grantWave)
}

// resend re-makes the pass token of record i. After the secret has changed (a restore or a
// rotation) the re-made token no longer matches the stored hash, so the record takes the new
// hash: the link sent now works, and one made with the old secret stops. s.mu must be held.
func (s *Store) resend(i int) (string, error) {
	p := &s.st.Passes[i]
	if p.Status != statusActive {
		return "", errRevoked
	}
	tok := s.token(p.TelegramUserID, p.Wave)
	if h := hashOf(tok); p.TokenHash != h {
		p.TokenHash = h
		return tok, s.save()
	}
	return tok, nil
}

// issue records a new active pass for uid in wave and returns its token. s.mu must be held.
func (s *Store) issue(uid int64, wave string) (string, error) {
	tok := s.token(uid, wave)
	s.st.Passes = append(s.st.Passes, Pass{TelegramUserID: uid, TokenHash: hashOf(tok), Status: statusActive, Wave: wave})
	return tok, s.save()
}

// Mint creates count single-claim codes for wave and returns them in clear, once.
func (s *Store) Mint(wave string, count int) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, count)
	for range count {
		b := make([]byte, 10)
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
		c := strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b))
		s.st.Codes = append(s.st.Codes, waveCode{Hash: hashOf(c), Wave: wave})
		out = append(out, c)
	}
	return out, s.save()
}

func normCode(c string) string { return strings.ToLower(strings.TrimSpace(c)) }

// Revoke marks the account's pass revoked. An account with no pass gets a revoked record,
// so it cannot redeem a code later. It reports whether a pass existed.
func (s *Store) Revoke(uid int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.find(uid); i >= 0 {
		s.st.Passes[i].Status = statusRevoked
		return true, s.save()
	}
	s.st.Passes = append(s.st.Passes, Pass{TelegramUserID: uid, Status: statusRevoked})
	return false, s.save()
}

// Active reports whether token is a current, unrevoked pass. Called on every gated request.
func (s *Store) Active(token string) bool {
	if token == "" {
		return false
	}
	h := hashOf(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.st.Passes {
		if p.TokenHash != "" && hmac.Equal([]byte(p.TokenHash), []byte(h)) {
			return p.Status == statusActive
		}
	}
	return false
}

// WaveCount is one /list row.
type WaveCount struct {
	Wave                       string
	Active, Revoked, Unclaimed int
}

func (s *Store) Counts() []WaveCount {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := map[string]*WaveCount{}
	get := func(w string) *WaveCount {
		if m[w] == nil {
			m[w] = &WaveCount{Wave: w}
		}
		return m[w]
	}
	for _, p := range s.st.Passes {
		if p.Status == statusActive {
			get(p.Wave).Active++
		} else {
			get(p.Wave).Revoked++
		}
	}
	for _, c := range s.st.Codes {
		get(c.Wave).Unclaimed++
	}
	out := make([]WaveCount, 0, len(m))
	for _, v := range m {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Wave < out[j].Wave })
	return out
}

// save writes the file atomically (temp file, fsync, rename), mode 0600. Caller holds mu.
func (s *Store) save() error {
	b, err := json.Marshal(s.st)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), ".passes-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), s.path)
}
