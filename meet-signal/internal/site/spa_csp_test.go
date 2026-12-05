package site

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

// The CSP-01 policy, written out here rather than read from spa.go, so a
// changed value fails as surely as a missing header.
const wantCSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; " +
	"worker-src 'self' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; " +
	"frame-ancestors 'none'; form-action 'self'"

// cspDir is spaDir plus the real files a built client serves beside the shell.
func cspDir(t *testing.T) string {
	dir := spaDir(t)
	for _, name := range []string{"sw.js", "crypto-worker.js", "manifest.webmanifest"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func serve(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func checkCSP(t *testing.T, name string, rec *httptest.ResponseRecorder, code int, present bool) {
	t.Helper()
	if rec.Code != code {
		t.Errorf("%s: got status %d, want %d", name, rec.Code, code)
	}
	// Result() holds the headers as written with the status; rec.Header() is the
	// live map, which still takes a Set made after the response was sent.
	got := rec.Result().Header.Values("Content-Security-Policy")
	switch {
	case present && (len(got) != 1 || got[0] != wantCSP):
		t.Errorf("%s: Content-Security-Policy = %q, want exactly [%q]", name, got, wantCSP)
	case !present && len(got) != 0:
		t.Errorf("%s: Content-Security-Policy = %q, want none", name, got)
	}
	if ro := rec.Result().Header.Values("Content-Security-Policy-Report-Only"); len(ro) != 0 {
		t.Errorf("%s: Content-Security-Policy-Report-Only = %q, want none", name, ro)
	}
}

// CSP-01 C2: every response that carries index.html carries the policy.
func TestSPAIndexCarriesCSP(t *testing.T) {
	dir := cspDir(t)
	h := SPA(dir)
	for _, c := range []struct{ method, path string }{
		{"GET", "/"},
		{"GET", "/offline"},
		{"GET", "/abc123"},
		{"GET", "/abc123/"},
		{"HEAD", "/"},
	} {
		checkCSP(t, c.method+" "+c.path, serve(h, httptest.NewRequest(c.method, c.path, nil)), 200, true)
	}

	st, err := os.Stat(filepath.Join(dir, "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("If-Modified-Since", st.ModTime().UTC().Format(http.TimeFormat))
	checkCSP(t, "GET / (304)", serve(h, r), http.StatusNotModified, true)
}

// CSP-01 F2: /index.html is not served as itself. The file server redirects it
// to "/", and the shell it lands on carries the policy.
func TestSPAIndexHTMLRedirectsToCSPShell(t *testing.T) {
	h := SPA(cspDir(t))
	rec := serve(h, httptest.NewRequest("GET", "/index.html", nil))
	checkCSP(t, "GET /index.html", rec, http.StatusMovedPermanently, false)
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	next := (&url.URL{Path: "/index.html"}).ResolveReference(loc)
	if next.Path != "/" {
		t.Fatalf("GET /index.html redirects to %q (Location %q), want /", next.Path, loc)
	}
	checkCSP(t, "GET "+next.Path+" after the redirect", serve(h, httptest.NewRequest("GET", next.Path, nil)), 200, true)
}

// CSP-01 C2: real files and 404s keep their headers as they are; C5 makes no
// claim about the worker or the service worker.
func TestSPAOtherResponsesCarryNoCSP(t *testing.T) {
	h := SPA(cspDir(t))
	for _, c := range []struct {
		path string
		code int
	}{
		{"/assets/app-123.js", 200},
		{"/sw.js", 200},
		{"/crypto-worker.js", 200},
		{"/manifest.webmanifest", 200},
		{"/api/nope", 404},
	} {
		checkCSP(t, "GET "+c.path, serve(h, httptest.NewRequest("GET", c.path, nil)), c.code, false)
	}
}
