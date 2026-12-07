package gormstudio

import (
	"crypto/subtle"
	"encoding/base64"
	"strings"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

const Version = "0.1.0"

// Config defines configuration options for GORM Studio on Fiber.
type Config struct {
	// Prefix is the URL path prefix where Studio will be mounted.
	// Default: "/studio"
	Prefix string

	// Models is an optional list of GORM model structs (e.g. &User{}, &Post{})
	// to register for rich schema metadata (Go field names, relations, soft deletes).
	// If AutoDiscover is true (default), any other tables in the database are also discovered.
	Models []any

	// AutoDiscover enables automatic discovery of all database tables via GORM's Migrator.
	// If nil, defaults to true.
	AutoDiscover *bool

	// ExcludeTables is a list of table names to hide from Studio (e.g. "schema_migrations").
	ExcludeTables []string

	// ReadOnlyTables marks specific tables as read-only even when global ReadOnly is false
	// (e.g. []string{"audit_logs", "payments"}).
	ReadOnlyTables []string

	// HiddenColumns completely omits specific columns per table from schema and API responses
	// (e.g. map[string][]string{"users": {"two_factor_secret"}}).
	HiddenColumns map[string][]string

	// Databases registers additional named GORM databases for the Multi-DB Switcher
	// (e.g. map[string]*gorm.DB{"analytics": analyticsDB, "replica": replicaDB}).
	Databases map[string]*gorm.DB

	// DefaultDBName customizes the label of the primary *gorm.DB when using Multi-DB.
	// Default: "default"
	DefaultDBName string

	// EnableQueryLog attaches a lightweight GORM logger wrapper to capture live queries
	// for the Queries / Slow Query Inspector tab. Defaults to true.
	EnableQueryLog *bool

	// SlowQueryThresholdMs sets the millisecond threshold for highlighting slow queries.
	// Default: 100
	SlowQueryThresholdMs int64

	// ReadOnly disables all write operations (create, update, delete, bulk delete)
	// and restricts the SQL console to read-only SELECT/PRAGMA/EXPLAIN/SHOW queries.
	ReadOnly bool

	// DisableSQLConsole completely disables the raw SQL query endpoint and hides the SQL Console tab.
	DisableSQLConsole bool

	// Title customizes the brand title shown in the Studio UI header.
	// Default: "GORM Studio"
	Title string

	// DefaultPageSize sets the default number of records per page.
	// Default: 25
	DefaultPageSize int

	// MaxPageSize caps the maximum pageSize allowed by the API.
	// Default: 200
	MaxPageSize int

	// Enabled controls whether Studio mounts any routes at all.
	// If nil, defaults to true. Set to BoolPtr(os.Getenv("APP_ENV") != "production")
	// to completely disable Studio in production with zero attack surface.
	Enabled *bool

	// LocalOnly restricts Studio access strictly to localhost (127.0.0.1 / ::1).
	// Recommended when accessing deployed apps through an SSH tunnel.
	LocalOnly bool

	// AllowedIPs restricts access to specific IPs or CIDR ranges (e.g. "10.0.0.0/8").
	AllowedIPs []string

	// StealthMode returns 404 Not Found instead of 403 Forbidden for blocked IPs,
	// hiding the existence of Studio from automated scanners.
	StealthMode bool

	// MaskColumns masks sensitive column values (e.g. "password", "password_hash", "secret", "token")
	// as "••••••••" in read/export responses so credentials are never leaked to the browser.
	MaskColumns []string

	// OnAudit is an optional callback invoked on mutating/SQL actions for audit logging.
	OnAudit func(AuditEvent)

	// Middlewares are optional Fiber middlewares applied to all Studio routes (UI + API),
	// such as authentication or IP allowlisting.
	Middlewares []fiber.Handler
}

// BoolPtr is a convenience helper for pointer boolean fields like Config.AutoDiscover.
func BoolPtr(v bool) *bool {
	return &v
}

func (c Config) withDefaults() Config {
	if c.Prefix == "" {
		c.Prefix = "/studio"
	}
	if !strings.HasPrefix(c.Prefix, "/") {
		c.Prefix = "/" + c.Prefix
	}
	c.Prefix = strings.TrimRight(c.Prefix, "/")
	if c.Prefix == "" {
		c.Prefix = "/"
	}
	if c.AutoDiscover == nil {
		t := true
		c.AutoDiscover = &t
	}
	if c.Enabled == nil {
		t := true
		c.Enabled = &t
	}
	if c.EnableQueryLog == nil {
		t := true
		c.EnableQueryLog = &t
	}
	if c.DefaultDBName == "" {
		c.DefaultDBName = "default"
	}
	if c.SlowQueryThresholdMs <= 0 {
		c.SlowQueryThresholdMs = 100
	}
	if c.Title == "" {
		c.Title = "GORM Studio"
	}
	if c.DefaultPageSize <= 0 {
		c.DefaultPageSize = 25
	}
	if c.MaxPageSize <= 0 {
		c.MaxPageSize = 200
	}
	if c.DefaultPageSize > c.MaxPageSize {
		c.DefaultPageSize = c.MaxPageSize
	}
	return c
}

// BasicAuth returns a Fiber middleware that protects Studio routes with HTTP Basic Authentication.
func BasicAuth(username, password string) fiber.Handler {
	return func(c *fiber.Ctx) error {
		auth := c.Get("Authorization")
		if len(auth) > 6 && strings.EqualFold(auth[:6], "Basic ") {
			decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(auth[6:]))
			if err == nil {
				parts := strings.SplitN(string(decoded), ":", 2)
				if len(parts) == 2 {
					userMatch := subtle.ConstantTimeCompare([]byte(parts[0]), []byte(username)) == 1
					passMatch := subtle.ConstantTimeCompare([]byte(parts[1]), []byte(password)) == 1
					if userMatch && passMatch {
						return c.Next()
					}
				}
			}
		}
		c.Set("WWW-Authenticate", `Basic realm="GORM Studio"`)
		return c.Status(fiber.StatusUnauthorized).SendString("Unauthorized")
	}
}
