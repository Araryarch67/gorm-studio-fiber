package gormstudio

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"html"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
)

// AuditLogStore is a thread-safe ring buffer storing recent Studio audit events.
type AuditLogStore struct {
	mu         sync.RWMutex
	entries    []AuditEvent
	maxEntries int
}

func newAuditLogStore(maxEntries int) *AuditLogStore {
	if maxEntries <= 0 {
		maxEntries = 300
	}
	return &AuditLogStore{
		entries:    make([]AuditEvent, 0, maxEntries),
		maxEntries: maxEntries,
	}
}

func (a *AuditLogStore) Add(ev AuditEvent) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.entries) >= a.maxEntries {
		copy(a.entries, a.entries[1:])
		a.entries[len(a.entries)-1] = ev
	} else {
		a.entries = append(a.entries, ev)
	}
}

func (a *AuditLogStore) Snapshot() []AuditEvent {
	a.mu.RLock()
	defer a.mu.RUnlock()
	n := len(a.entries)
	out := make([]AuditEvent, n)
	for i := 0; i < n; i++ {
		out[i] = a.entries[n-1-i]
	}
	return out
}

func (a *AuditLogStore) Clear() {
	a.mu.Lock()
	a.entries = a.entries[:0]
	a.mu.Unlock()
}

// SessionAuth returns a Fiber middleware providing a sleek built-in Login UI
// backed by an HMAC-SHA256 signed HttpOnly cookie (an ergonomic alternative to BasicAuth).
func SessionAuth(username, password, secret string) fiber.Handler {
	if secret == "" {
		secret = username + ":" + password + ":gorm-studio-session"
	}
	const cookieName = "gorm_studio_session"

	sign := func(user string, exp int64) string {
		payload := fmt.Sprintf("%s|%d", user, exp)
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(payload))
		return payload + "|" + hex.EncodeToString(mac.Sum(nil))
	}

	verify := func(tok string) bool {
		parts := strings.Split(tok, "|")
		if len(parts) != 3 {
			return false
		}
		exp, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || time.Now().Unix() > exp {
			return false
		}
		expected := sign(parts[0], exp)
		return subtle.ConstantTimeCompare([]byte(tok), []byte(expected)) == 1
	}

	return func(c *fiber.Ctx) error {
		path := c.Path()
		// Handle logout
		if strings.HasSuffix(path, "/logout") && c.Method() == fiber.MethodPost {
			c.Cookie(&fiber.Cookie{
				Name:     cookieName,
				Value:    "",
				Expires:  time.Now().Add(-time.Hour),
				HTTPOnly: true,
				SameSite: "Strict",
			})
			return c.JSON(fiber.Map{"ok": true})
		}

		// Handle login POST
		if strings.HasSuffix(path, "/login") && c.Method() == fiber.MethodPost {
			u := c.FormValue("username")
			p := c.FormValue("password")
			if subtle.ConstantTimeCompare([]byte(u), []byte(username)) == 1 &&
				subtle.ConstantTimeCompare([]byte(p), []byte(password)) == 1 {
				exp := time.Now().Add(12 * time.Hour).Unix()
				c.Cookie(&fiber.Cookie{
					Name:     cookieName,
					Value:    sign(u, exp),
					Expires:  time.Unix(exp, 0),
					HTTPOnly: true,
					SameSite: "Strict",
				})
				redirectTo := strings.TrimSuffix(path, "/login")
				if redirectTo == "" {
					redirectTo = "/"
				}
				return c.Redirect(redirectTo)
			}
			c.Set(fiber.HeaderContentType, fiber.MIMETextHTMLCharsetUTF8)
			return c.Status(fiber.StatusUnauthorized).SendString(renderLoginHTML(path, "Invalid username or password"))
		}

		// Verify session cookie
		if verify(c.Cookies(cookieName)) {
			return c.Next()
		}

		// Unauthenticated API requests get 401 JSON
		if strings.Contains(path, "/api/") {
			return c.Status(fiber.StatusUnauthorized).JSON(APIError{Error: "unauthorized: please sign in"})
		}

		loginAction := strings.TrimRight(path, "/") + "/login"
		c.Set(fiber.HeaderContentType, fiber.MIMETextHTMLCharsetUTF8)
		return c.Status(fiber.StatusUnauthorized).SendString(renderLoginHTML(loginAction, ""))
	}
}

func renderLoginHTML(actionURL, errMsg string) string {
	errBlock := ""
	if errMsg != "" {
		errBlock = `<div style="background:rgba(239,68,68,.12);color:#ef4444;padding:8px 12px;border-radius:7px;font-size:12px;margin-bottom:12px;">` + html.EscapeString(errMsg) + `</div>`
	}
	return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign In — GORM Studio</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0;font-family:"Space Grotesk",system-ui,sans-serif}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;padding:20px}
.card{width:360px;background:#0e0e11;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:26px;box-shadow:0 20px 50px rgba(0,0,0,.6)}
h1{font-size:18px;font-weight:600;margin-bottom:4px}
p{font-size:12.5px;color:#71717a;margin-bottom:18px}
label{display:block;font-size:12px;color:#a1a1aa;margin-bottom:5px}
input{width:100%;background:#09090b;border:1px solid rgba(255,255,255,.1);color:#f4f4f5;padding:9px 11px;border-radius:7px;font-size:13px;margin-bottom:13px;outline:none}
input:focus{border-color:rgba(255,255,255,.35)}
button{width:100%;background:#fafafa;color:#09090b;border:none;padding:9px 12px;border-radius:7px;font-weight:600;font-size:13px;cursor:pointer}
button:hover{background:#e4e4e7}
</style></head><body><form class="card" method="POST" action="` + html.EscapeString(actionURL) + `">
<h1>GORM Studio</h1><p>Sign in to access the database workspace</p>` + errBlock + `
<label>Username</label><input name="username" required autofocus autocomplete="username">
<label>Password</label><input name="password" type="password" required autocomplete="current-password">
<button type="submit">Sign In</button></form></body></html>`
}
