package main

import (
	"html/template"
	"net/http"
	"net/url"
)

const (
	cookieName   = "cloche_beta_session"
	cookieMaxAge = 30 * 24 * 60 * 60
	// denyHeader marks every gate denial. It carries a fixed value and nothing about the request.
	denyHeader = "Cloche-Beta-Gate"
)

// Gate answers Caddy's forward_auth subrequests on GET /verify. Caddy sends the original
// request line in X-Forwarded-Uri and the browser's Cookie header. A 2xx answer lets the
// request through; any other answer is returned to the browser as-is.
//
// The gate logs nothing: no IP, no URL, no room ID, no token.
type Gate struct {
	Store       *Store
	BotUsername func() string // "" until the bot has called getMe
}

func (g *Gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/verify":
		g.verify(w, r)
	case noticePath:
		g.notice(w, r)
	default:
		http.NotFound(w, r)
	}
}

// noticePath is the page Pull up a chair opens after room creation answers "pass required".
// Caddy proxies this one path to the gate (deploy/caddy/Caddyfile.gated).
const noticePath = "/beta/notice"

// notice draws the beta notice, or sends a browser that already holds an active pass home.
func (g *Gate) notice(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie(cookieName)
	if err == nil && g.Store.Active(c.Value) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Location", "/")
		w.WriteHeader(http.StatusFound)
		return
	}
	g.deny(w, err == nil)
}

func (g *Gate) verify(w http.ResponseWriter, r *http.Request) {
	u, err := url.ParseRequestURI(r.Header.Get("X-Forwarded-Uri"))
	if err != nil {
		g.deny(w, false)
		return
	}
	q := u.Query()
	if q.Has("beta_pass") {
		// Never 2xx: a request that carries a pass in its URL must not reach meet-signal.
		if tok := q.Get("beta_pass"); g.Store.Active(tok) {
			http.SetCookie(w, &http.Cookie{
				Name: cookieName, Value: tok, Path: "/", MaxAge: cookieMaxAge,
				HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
			})
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			// Always "/", never a path from the request: no open redirect, and the pass
			// leaves the address bar and the history entry.
			w.Header().Set("Location", "/")
			w.WriteHeader(http.StatusFound)
			return
		}
		g.deny(w, false)
		return
	}
	c, err := r.Cookie(cookieName)
	if err == nil && g.Store.Active(c.Value) {
		w.WriteHeader(http.StatusOK)
		return
	}
	// A cookie that is present but not active (revoked or unknown) is cleared.
	g.deny(w, err == nil)
}

func (g *Gate) deny(w http.ResponseWriter, clearCookie bool) {
	if clearCookie {
		http.SetCookie(w, &http.Cookie{
			Name: cookieName, Value: "", Path: "/", MaxAge: -1,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
		})
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	// Caddy copies a denial to the browser as-is, so createRoom (client/src/routes/createRoom.ts)
	// can tell this refusal from any other failed create and open the notice.
	h.Set(denyHeader, "pass-required")
	w.WriteHeader(http.StatusForbidden)
	name := ""
	if g.BotUsername != nil {
		name = g.BotUsername()
	}
	_ = gatePage.Execute(w, name)
}

// Self-contained: no external font, script or image (privacy tenet, no third-party fetch).
// Cloche Lines colours (design/cloche-ds/tokens/colors.css), light and avocado dark. Guests come
// first: someone with a room link needs no pass, and the page says so before the pass button.
var gatePage = template.Must(template.New("gate").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>Cloche beta</title>
<style>
:root{--ground:#FBF6EE;--surface:#EFE4D3;--text:#3E2A22;--text-2:#745343;--accent:#B8471A;--edge:#E3D6C3;--primary:#F28C38;--primary-hover:#E0661E;--on-primary:#3E2A22;--on-primary-hover:#2A1E19;--focus:#3E2A22}
@media (prefers-color-scheme:dark){:root{--ground:#212A16;--surface:#33401F;--text:#FBF6EE;--text-2:#B5CC98;--accent:#F28C38;--edge:#475724;--on-primary:#2A1E19;--on-primary-hover:#2A1E19;--focus:#F4DE7A}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--ground);color:var(--text);
font:17px/1.55 Nunito,ui-rounded,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:30rem;width:100%;display:grid;gap:14px}
.disc{width:88px;height:88px;border-radius:50%;background:#F4DE7A;display:grid;place-items:center;margin-bottom:6px}
h1{margin:0;font-size:clamp(28px,7vw,36px);line-height:1.1;letter-spacing:-.02em;font-weight:800}
p{margin:0;color:var(--text-2)}
.lede{font-size:19px;color:var(--text)}
.guest{padding:14px 18px;border-radius:18px;background:var(--surface);border-inline-start:2px solid var(--accent);color:var(--text)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:52px;padding:0 26px;border-radius:999px;
background:var(--primary);color:var(--on-primary);font-weight:800;text-decoration:none;justify-self:start}
.btn:hover{background:var(--primary-hover);color:var(--on-primary-hover)}
.small{font-size:15px}
.links{display:flex;flex-wrap:wrap;gap:4px 24px;padding-top:6px}
.links a{display:inline-flex;align-items:center;min-height:44px;color:var(--text);font-weight:700;text-underline-offset:4px}
.links a:hover{color:var(--accent)}
a:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
code{font:inherit;font-weight:700;color:var(--text)}
</style></head><body><main>
<div class="disc" aria-hidden="true"><svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#3E2A22" stroke-width="1.6" stroke-linecap="round"><path d="M 3 18 A 9 9 0 0 1 21 18"/><path d="M 1.5 18 H 22.5" stroke="#B8471A"/><path d="M 10.5 6.2 A 1.5 1.5 0 1 0 13.5 6.2 A 1.5 1.5 0 1 0 10.5 6.2 Z" fill="#3E2A22"/></svg></div>
<h1>Cloche is in private beta</h1>
<p class="lede">Starting a room needs a beta pass for now. Joining one never does.</p>
<p class="guest"><strong>Invited to a room?</strong> Open the link your host sent. You knock, and they let you in.</p>
{{if .}}<a class="btn" href="https://t.me/{{.}}" rel="noreferrer">Request a pass on Telegram</a>
<p class="small">Opens a chat with @{{.}}. Tap Start, and your request goes to the person running the beta. Got an invite code? Send <code>/invite</code> and your code.</p>
{{else}}<p class="small">To request a pass, send <code>/request</code> to the Cloche beta bot on Telegram.</p>{{end}}
<p class="links"><a href="/look-inside">Look inside a room</a><a href="/">Back to Cloche</a></p>
</main></body></html>
`))
