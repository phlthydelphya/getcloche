package site

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// Every response the SPA handler gives, a page, a file or a 404, refuses MIME sniffing and sends
// no Referer, so a room address never leaves in one (2026-12-04 hardening).
func TestEveryResponseRefusesSniffingAndReferrer(t *testing.T) {
	dir := t.TempDir()
	for name, body := range map[string]string{"index.html": "<!doctype html>", "sw.js": "//"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h := SPA(dir)
	for _, p := range []string{"/", "/sw.js", "/look-inside", "/a/b/c"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", p, nil))
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("%s: X-Content-Type-Options = %q", p, got)
		}
		if got := rec.Header().Get("Referrer-Policy"); got != "no-referrer" {
			t.Errorf("%s: Referrer-Policy = %q", p, got)
		}
	}
}
