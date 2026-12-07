package gormstudio

import (
	"crypto/subtle"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

// AuditEvent records an action performed inside GORM Studio.
type AuditEvent struct {
	Timestamp time.Time
	IP        string
	Method    string
	Path      string
	Action    string // "read", "create", "update", "delete", "restore", "import", "export", "sql"
	Table     string
	Detail    string
}

// LocalOnly returns a Fiber middleware that restricts Studio access strictly to
// loopback addresses (127.0.0.1 and ::1). Ideal when accessing a deployed server
// securely via SSH port forwarding (ssh -L 5555:127.0.0.1:5555 user@server).
// If stealth is true, non-local requests receive 404 Not Found instead of 403 Forbidden.
func LocalOnly(stealth ...bool) fiber.Handler {
	isStealth := len(stealth) > 0 && stealth[0]
	return IPAllowlist([]string{"127.0.0.1/32", "::1/128"}, isStealth)
}

// IPAllowlist returns a Fiber middleware that only allows requests whose client IP
// matches one of the specified IPs or CIDR ranges (e.g. "127.0.0.1", "10.0.0.0/8").
// If stealth is true, blocked requests receive 404 Not Found to hide Studio's existence.
func IPAllowlist(allowed []string, stealth ...bool) fiber.Handler {
	isStealth := len(stealth) > 0 && stealth[0]
	var nets []*net.IPNet
	var ips []net.IP

	for _, entry := range allowed {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if strings.Contains(entry, "/") {
			if _, ipNet, err := net.ParseCIDR(entry); err == nil {
				nets = append(nets, ipNet)
			}
		} else if ip := net.ParseIP(entry); ip != nil {
			ips = append(ips, ip)
		}
	}

	return func(c *fiber.Ctx) error {
		clientIP := net.ParseIP(c.IP())
		if clientIP != nil {
			for _, ip := range ips {
				if ip.Equal(clientIP) {
					return c.Next()
				}
			}
			for _, n := range nets {
				if n.Contains(clientIP) {
					return c.Next()
				}
			}
		}
		if isStealth {
			return c.Status(fiber.StatusNotFound).SendString("Cannot " + c.Method() + " " + c.Path())
		}
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "forbidden: IP not allowed"})
	}
}

// TokenAuth returns a Fiber middleware requiring an "Authorization: Bearer <token>" header
// or an "X-Studio-Token: <token>" header (validated with constant-time comparison).
func TokenAuth(token string) fiber.Handler {
	return func(c *fiber.Ctx) error {
		provided := strings.TrimSpace(c.Get("X-Studio-Token"))
		if provided == "" {
			auth := c.Get("Authorization")
			if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
				provided = strings.TrimSpace(auth[7:])
			}
		}
		if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(token)) == 1 {
			return c.Next()
		}
		return c.Status(fiber.StatusUnauthorized).JSON(APIError{Error: "unauthorized: invalid studio token"})
	}
}

// recoverMiddleware ensures an unexpected panic inside a DB driver never drops
// the TCP connection (which would appear as "Failed to fetch" in the browser).
func recoverMiddleware() fiber.Handler {
	return func(c *fiber.Ctx) (err error) {
		defer func() {
			if r := recover(); r != nil {
				err = c.Status(fiber.StatusInternalServerError).JSON(APIError{
					Error: "internal studio error",
				})
			}
		}()
		return c.Next()
	}
}

// securityHeadersMiddleware sets strict defensive HTTP headers on all Studio routes.
func securityHeadersMiddleware() fiber.Handler {
	return func(c *fiber.Ctx) error {
		c.Set("X-Frame-Options", "DENY")
		c.Set("X-Content-Type-Options", "nosniff")
		c.Set("Referrer-Policy", "no-referrer")
		c.Set("Cache-Control", "no-store, no-cache, must-revalidate")
		c.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'")
		return c.Next()
	}
}

// csrfOriginMiddleware protects mutating Studio endpoints (POST/PUT/DELETE/PATCH)
// against Cross-Site Request Forgery by verifying Origin/Referer matches Host.
func csrfOriginMiddleware() fiber.Handler {
	return func(c *fiber.Ctx) error {
		m := c.Method()
		if m == fiber.MethodGet || m == fiber.MethodHead || m == fiber.MethodOptions {
			return c.Next()
		}
		origin := c.Get("Origin")
		if origin == "" {
			// Non-browser API clients (curl, tests) without Origin header are allowed;
			// browsers always send Origin on cross-origin POST/PUT/DELETE.
			return c.Next()
		}
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, c.Hostname()) && !strings.EqualFold(u.Host, c.Get("Host")) {
			return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "forbidden: cross-origin request blocked"})
		}
		return c.Next()
	}
}

// ListenLocal starts a dedicated, isolated Fiber server bound strictly to loopback
// (e.g. "127.0.0.1:5555") hosting ONLY GORM Studio.
//
// This is the safest way to use GORM Studio in production: your public Fiber app
// exposes ZERO studio routes, and developers access Studio via SSH port forwarding:
//
//	ssh -L 5555:127.0.0.1:5555 user@your-production-server
//
// Then open http://localhost:5555/studio in your local browser.
func ListenLocal(addr string, db *gorm.DB, cfg ...Config) (*fiber.App, error) {
	if addr == "" {
		addr = "127.0.0.1:5555"
	}
	// Ensure address is loopback-bound if user passed ":5555"
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}

	app := fiber.New(fiber.Config{
		DisableStartupMessage: true,
		AppName:               "GORM Studio (Local)",
	})

	var c Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	// Enforce loopback-only middleware as defense-in-depth
	c.Middlewares = append([]fiber.Handler{LocalOnly(false)}, c.Middlewares...)

	if _, err := Mount(app, db, c); err != nil {
		return nil, err
	}

	go func() {
		_ = app.Listen(addr)
	}()

	return app, nil
}
