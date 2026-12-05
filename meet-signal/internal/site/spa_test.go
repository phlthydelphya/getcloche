package site

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func spaDir(t *testing.T) string {
	dir := t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>shell</html>"), 0o644))
	must(os.MkdirAll(filepath.Join(dir, "assets"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "assets", "app-123.js"), []byte("js"), 0o644))
	return dir
}

func TestSPA(t *testing.T) {
	h := SPA(spaDir(t))
	long := "/" + strings.Repeat("a", 65)
	cases := []struct {
		path string
		code int
		body string
	}{
		{"/", 200, "shell"},
		{"/offline", 200, "shell"},
		{"/room-Abc_123", 200, "shell"},
		{"/assets/app-123.js", 200, "js"},
		{"/assets/missing.js", 404, ""},
		{"/api", 404, ""},
		{"/api/nope", 404, ""},
		{"/ws", 404, ""},
		{"/healthz", 404, ""},
		{"/a/b", 404, ""},
		{"/bad%20room", 404, ""},
		{"/crypto-worker.js", 404, ""},
		{long, 404, ""},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", c.path, nil))
		if rec.Code != c.code || (c.body != "" && !strings.Contains(rec.Body.String(), c.body)) {
			t.Errorf("%s: got %d %q, want %d %q", c.path, rec.Code, rec.Body.String(), c.code, c.body)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/assets/app-123.js", nil))
	if !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Error("hashed assets must be immutable")
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/room-Abc_123", nil))
	if rec.Header().Get("Cache-Control") != "no-cache" {
		t.Error("shell must revalidate")
	}
}
