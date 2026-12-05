package main

import (
	"bytes"
	"context"
	"crypto/fips140"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"latch.local/meet-signal/internal/site"
)

// Test 1. In a FIPS build the module is on and it is v1.0.0. The gate runs
// this with GOFIPS140=v1.0.0 LATCH_EXPECT_FIPS=1.
func TestFIPSModeActive(t *testing.T) {
	if os.Getenv("LATCH_EXPECT_FIPS") != "1" {
		t.Skip("LATCH_EXPECT_FIPS is not 1")
	}
	if !fips140.Enabled() {
		t.Fatal("fips140.Enabled() = false in a FIPS build")
	}
	if v := fips140.Version(); v != "v1.0.0" {
		t.Fatalf("fips140.Version() = %q, want v1.0.0", v)
	}
}

// Test 2, function arm: a FIPS build with the mode off is refused, and the
// message says which check failed.
func TestCheckFIPSRefusesModeOff(t *testing.T) {
	err := checkFIPS(true, false, "v1.0.0")
	if err == nil {
		t.Fatal("a FIPS build with fips140 off was not refused")
	}
	if !strings.Contains(err.Error(), "fips140 mode is off") {
		t.Fatalf("message does not name the mode check: %v", err)
	}
}

// Test 2b, function arm: a FIPS build on any module other than v1.0.0 is
// refused, naming the version. The version is an argument so no second build
// is needed.
func TestCheckFIPSRefusesOtherModuleVersions(t *testing.T) {
	for _, v := range []string{"v1.26.0", "v1.0.1", "latest", "off", ""} {
		err := checkFIPS(true, true, v)
		if err == nil {
			t.Fatalf("a FIPS build on module %q was not refused", v)
		}
		if !strings.Contains(strings.ToLower(err.Error()), "module") || !strings.Contains(err.Error(), `"`+v+`"`) {
			t.Fatalf("message does not name the module version %q: %v", v, err)
		}
	}
}

// The checks only bind a FIPS build; a dev build starts in either mode, and a
// FIPS build in the right mode on the right module starts.
func TestCheckFIPSAllows(t *testing.T) {
	if err := checkFIPS(false, false, "off"); err != nil {
		t.Fatalf("a non-FIPS build was refused: %v", err)
	}
	if err := checkFIPS(true, true, "v1.0.0"); err != nil {
		t.Fatalf("a FIPS build on v1.0.0 with the mode on was refused: %v", err)
	}
}

// builtBinary builds ./ with the FIPS-build flag set and the given GOFIPS140,
// once per value. The build runs without GODEBUG so a fips140=only gate run
// does not reach the go command.
var (
	buildMu sync.Mutex
	built   = map[string]string{}
	buildTD string
)

func builtBinary(t *testing.T, gofips140 string) string {
	t.Helper()
	buildMu.Lock()
	defer buildMu.Unlock()
	if bin, ok := built[gofips140]; ok {
		return bin
	}
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("go is not on PATH: %v", err)
	}
	if buildTD == "" {
		d, err := os.MkdirTemp("", "latch-fips-bin")
		if err != nil {
			t.Fatal(err)
		}
		buildTD = d
	}
	bin := filepath.Join(buildTD, "meet-signal-"+strings.ReplaceAll(gofips140, ".", "_"))
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	cmd := exec.Command(goBin, "build", "-trimpath", "-ldflags", "-X main.fipsBuild=1", "-o", bin, ".")
	cmd.Env = append(envWithout("GODEBUG", "GOFIPS140", "CGO_ENABLED", "GOFLAGS"), "GOFIPS140="+gofips140, "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build with GOFIPS140=%s: %v\n%s", gofips140, err, out)
	}
	built[gofips140] = bin
	return bin
}

func TestMain(m *testing.M) {
	code := m.Run()
	if buildTD != "" {
		os.RemoveAll(buildTD)
	}
	os.Exit(code)
}

func envWithout(keys ...string) []string {
	var out []string
outer:
	for _, kv := range os.Environ() {
		for _, k := range keys {
			if strings.HasPrefix(strings.ToUpper(kv), strings.ToUpper(k)+"=") {
				continue outer
			}
		}
		out = append(out, kv)
	}
	return out
}

// runBinary starts the binary with a short timeout and returns its exit code
// and stderr. A binary that does not exit in time is killed and the test fails.
func runBinary(t *testing.T, bin string, env ...string) (int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin)
	cmd.Env = append(envWithout("GODEBUG", "TLS_CERT_FILE", "TLS_KEY_FILE"), env...)
	cmd.Env = append(cmd.Env, "JVB_URL=http://127.0.0.1:1")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	cmd.Stdout = io.Discard
	err := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("the binary did not exit within 20s (stderr: %s)", stderr.String())
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode(), stderr.String()
	}
	if err != nil {
		t.Fatalf("running the binary: %v", err)
	}
	return 0, stderr.String()
}

// Test 2, build arm: a binary built as a FIPS build (GOFIPS140=v1.0.0) and run
// with GODEBUG=fips140=off exits non-zero with the message.
func TestBinaryRefusesToStartWithModeOff(t *testing.T) {
	bin := builtBinary(t, "v1.0.0")
	code, stderr := runBinary(t, bin, "GODEBUG=fips140=off")
	if code == 0 {
		t.Fatal("a FIPS build with GODEBUG=fips140=off started")
	}
	if !strings.Contains(stderr, "fips140 mode is off") {
		t.Fatalf("stderr does not name the mode check: %s", stderr)
	}
}

// Test 2b, build arm: a binary built with GOFIPS140=v1.26.0 (FIPS on, wrong
// module) refuses to start and names the module version. Go itself accepts
// this build (F10); only the startup check stops it.
func TestBinaryRefusesToStartOnModuleV1260(t *testing.T) {
	bin := builtBinary(t, "v1.26.0")
	code, stderr := runBinary(t, bin)
	if code == 0 {
		t.Fatal("a FIPS build linked to module v1.26.0 started")
	}
	if !strings.Contains(strings.ToLower(stderr), "module") || !strings.Contains(stderr, "v1.26.0") {
		t.Fatalf("stderr does not name the module version: %s", stderr)
	}
}

// Test 4, function arm: one TLS variable without the other is a startup error.
func TestTLSFilesFromEnv(t *testing.T) {
	for _, c := range []struct {
		cert, key string
		on        bool
		fail      bool
	}{
		{"", "", false, false},
		{"c.pem", "k.pem", true, false},
		{"c.pem", "", false, true},
		{"", "k.pem", false, true},
	} {
		on, err := tlsEnabled(c.cert, c.key)
		if (err != nil) != c.fail || on != c.on {
			t.Fatalf("tlsEnabled(%q, %q) = %v, %v; want on=%v fail=%v", c.cert, c.key, on, err, c.on, c.fail)
		}
	}
}

// Test 4, build arm: the binary exits at startup, before it waits for JVB,
// when only one of the two variables is set.
func TestBinaryExitsOnHalfConfiguredTLS(t *testing.T) {
	bin := builtBinary(t, "v1.0.0")
	for _, env := range [][]string{{"TLS_CERT_FILE=c.pem"}, {"TLS_KEY_FILE=k.pem"}} {
		code, stderr := runBinary(t, bin, append([]string{"GODEBUG=fips140=on"}, env...)...)
		if code == 0 {
			t.Fatalf("started with only %v", env)
		}
		if !strings.Contains(stderr, "TLS_CERT_FILE") || !strings.Contains(stderr, "TLS_KEY_FILE") {
			t.Fatalf("stderr does not name both variables: %s", stderr)
		}
	}
}

func testHandler(t *testing.T) http.Handler {
	t.Helper()
	return buildHandler(site.NewResolver("latch.app", nil), "http://127.0.0.1:1", t.TempDir(), log.New(io.Discard, "", 0), 0)
}

// Test 3. The real handler behind the production TLS config negotiates a
// post-quantum hybrid, refuses plain X25519 in a FIPS build, and carries a
// WebSocket upgrade.
func TestTLSNegotiatesHybrid(t *testing.T) {
	cert, pool := testCert(t)
	handler := testHandler(t)
	srv, _ := startTLSServer(t, handler, cert)
	addr := strings.TrimPrefix(srv.URL, "https://")

	dial := func(curves ...tls.CurveID) (*tls.Conn, error) {
		return tls.Dial("tcp", addr, &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13, CurvePreferences: curves})
	}

	for _, curve := range []tls.CurveID{tls.X25519MLKEM768, tls.SecP256r1MLKEM768} {
		c, err := dial(curve)
		if err != nil {
			t.Fatalf("a client offering only %v was refused: %v", curve, err)
		}
		got := c.ConnectionState().CurveID
		c.Close()
		if got != curve {
			t.Fatalf("negotiated %v, want %v", got, curve)
		}
	}

	if fips140.Enabled() {
		if c, err := dial(tls.X25519); err == nil {
			c.Close()
			t.Fatal("a FIPS build accepted a client offering only X25519")
		}
	}

	// A WebSocket upgrade over the TLS listener. The handshake runs here,
	// outside any WithoutEnforcement wrap; the helper takes the handshaken
	// connection and only the wrapped Dial runs inside the wrap.
	if code := do(t, handler, "POST", "/api/rooms", `{"roomId":"tlsroom"}`); code != http.StatusCreated {
		t.Fatalf("create room = %d, want 201", code)
	}
	conn, err := dial(tls.X25519MLKEM768)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := dialWSS(t, "wss://"+addr+"/ws?room=tlsroom&clientId=guest1", http.Header{"Host": {"latch.app"}}, conn)
	defer c.Close()
	// Without a creator token the real handler accepts the upgrade and then
	// closes with no-host: that close frame is the proof the upgrade completed.
	_, _, err = c.ReadMessage()
	if err == nil {
		t.Fatal("expected the no-host close")
	}
}

// echoRoom creates a room on the handler and returns its creator token.
func echoRoom(t *testing.T, h http.Handler, room string) string {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/rooms", strings.NewReader(`{"roomId":"`+room+`"}`))
	req.Host = "latch.app"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create room = %d", rec.Code)
	}
	var body struct {
		CreatorToken string `json:"creatorToken"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.CreatorToken == "" {
		t.Fatalf("no creator token in %q: %v", rec.Body.String(), err)
	}
	return body.CreatorToken
}
