package site

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

// Keep in sync with client/src/routes/registry.ts (RESERVED_SEGMENTS).
var reserved = map[string]bool{
	"api": true, "ws": true, "healthz": true, "assets": true, "offline": true,
	"sw.js": true, "manifest.webmanifest": true, "index.html": true,
}

var roomPathPattern = regexp.MustCompile(`^/[A-Za-z0-9_-]{1,64}$`)

// contentSecurityPolicy is sent with index.html only (CSP-01). 'self' covers
// the call's ws: and wss: back to this host (CSP3 §6.7.2.8); blob: and data:
// are listed because 'self' never matches them. Hardened 2026-12-04: everything
// else defaults to this origin too, so an injected script could neither load
// from nor send to anywhere else (an image request included); 'wasm-unsafe-eval'
// lets the MLS and camera-effect WebAssembly compile without allowing eval();
// React's style attributes need 'unsafe-inline' for styles only; and no other
// site may frame the page, so nobody can trick a host into a click.
const contentSecurityPolicy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; " +
	"worker-src 'self' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; " +
	"frame-ancestors 'none'; form-action 'self'"

// SPA serves built files from dir. Known client routes and single-segment room
// locators get index.html; everything else that is not a real file is a real 404.
func SPA(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	index := filepath.Join(dir, "index.html")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Every response: no MIME sniffing, and no address leaves in a Referer header.
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		p := path.Clean("/" + r.URL.Path)
		if p != "/" {
			if st, err := os.Stat(filepath.Join(dir, filepath.FromSlash(p))); err == nil && !st.IsDir() {
				if strings.HasPrefix(p, "/assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else {
					w.Header().Set("Cache-Control", "no-cache")
				}
				files.ServeHTTP(w, r)
				return
			}
		}
		if p == "/" || p == "/offline" || (roomPathPattern.MatchString(p) && !reserved[p[1:]]) {
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Content-Security-Policy", contentSecurityPolicy)
			http.ServeFile(w, r, index)
			return
		}
		http.NotFound(w, r)
	})
}
