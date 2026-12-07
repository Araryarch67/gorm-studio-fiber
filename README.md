# GORM Studio for Fiber

A lightweight, **Prisma Studio-inspired** database browser, ER diagram viewer, and admin UI for **GORM + GoFiber**, embedded directly into your Go binary via `//go:embed` — built with **production security & SSH tunnel support** out of the box.

## Features

- **1-Line Fiber Integration**: Mount onto `*fiber.App` or any `fiber.Router` group (`gormstudio.MustMount(app, db)`).
- **Auto-Discovery + GORM Model Metadata**: Automatically discovers all tables & indexes via GORM `Migrator`, enriched with Go struct names, soft-delete support, and clickable Foreign Key links when `Models` are provided.
- **Interactive ER Diagram**: Drag-and-drop table cards with zoom & SVG relationship connectors.
- **Full CRUD, Inline Editing, Duplicate & JSON Inspector**: Double-click cell inline editing, slide-over Create/Edit drawer, 1-click Duplicate, JSON viewer modal, and bulk delete.
- **GORM Soft Delete Support**: Filter `All` / `Active only` / `Trashed only`, 1-click **Restore**, and **Force Delete (Purge)**.
- **CSV & JSON Import / Export**: Transactional bulk import (upload or paste CSV/JSON) and filtered CSV/JSON export.
- **SQL Console**: Raw SQL execution (`Ctrl+Enter`), persistent query history, quick templates, and CSV/JSON export of results.
- **Command Palette (`Ctrl+K`)**: Instant jump to any table, tab, or action.
- **Production-Grade Security**:
  - `ListenLocal("127.0.0.1:5555", db)` — isolated loopback-only server (zero routes exposed on your public website, access via SSH tunnel!).
  - `LocalOnly` + `StealthMode` (returns `404` to scanners/public IPs).
  - `IPAllowlist` (IP & CIDR support), `BasicAuth`, `TokenAuth`, and `Enabled: BoolPtr(...)` env guard.
  - Automatic security headers (`X-Frame-Options: DENY`, `CSP`, `Cache-Control: no-store`) & CSRF Origin validation.
  - `MaskColumns` to mask sensitive fields (`password_hash`, `secret`, `token`) as `••••••••`.
  - `OnAudit` hook for audit logging.
- **Built-in SSH Tunnel Package (`sshtunnel`)**: Connect GORM + Studio from your laptop directly to a remote deployed PostgreSQL/MySQL DB over SSH (supports private key + `known_hosts` verification).

---

## Quick Start (1 Line!)

```go
app := fiber.New()
db, _ := gorm.Open(...) // your existing GORM *gorm.DB

// Mount GORM Studio at /studio (auto-discovers all tables!)
gormstudio.MustMount(app, db)

app.Listen(":3000")
```

---

## Production & SSH Tunnel Patterns (Zero Vulnerability)

### Pattern 1: Isolated Localhost Server + SSH Port Forwarding (Recommended for Production)
Do **not** expose `/studio` on your public Fiber website at all. Run Studio strictly on `127.0.0.1:5555`:

```go
// Public website (port 8080) has ZERO studio routes!
app := fiber.New()
// ... your public routes ...

// Studio ONLY listens on 127.0.0.1:5555 inside the server
gormstudio.ListenLocal("127.0.0.1:5555", db, gormstudio.Config{
	Models:      []any{&User{}, &Post{}},
	ReadOnly:    true, // safe default for production
	MaskColumns: []string{"password", "password_hash", "secret", "refresh_token"},
})
```

Then from your local machine, open an SSH tunnel:
```bash
ssh -L 5555:127.0.0.1:5555 user@your-production-server
```
And open `http://localhost:5555/studio` in your browser!

### Pattern 2: Connect Locally to a Remote Deployed DB via `sshtunnel`
```go
package main

import (
	"fmt"
	"log"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/Araryarch67/gorm-studio-fiber/sshtunnel"
	"github.com/gofiber/fiber/v2"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func main() {
	tunnel, err := sshtunnel.Open(sshtunnel.Config{
		SSHAddr:        "203.0.113.10:22",
		User:           "ubuntu",
		PrivateKeyPath: "/home/you/.ssh/id_ed25519",
		RemoteAddr:     "127.0.0.1:5432", // or private RDS endpoint
	})
	if err != nil {
		log.Fatal(err)
	}
	defer tunnel.Close()

	dsn := fmt.Sprintf("host=127.0.0.1 port=%d user=postgres password=secret dbname=prod sslmode=disable", tunnel.LocalPort())
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		log.Fatal(err)
	}

	app := fiber.New()
	gormstudio.MustMount(app, db, gormstudio.Config{
		LocalOnly:   true,
		ReadOnly:    true,
		MaskColumns: []string{"password_hash", "api_key"},
	})
	log.Fatal(app.Listen("127.0.0.1:3000"))
}
```

### Pattern 3: Mounted on Public App with Stealth Mode + Env Guard + Auth
```go
gormstudio.MustMount(app, db, gormstudio.Config{
	Enabled:     gormstudio.BoolPtr(os.Getenv("ENABLE_STUDIO") == "true"),
	LocalOnly:   true, // or AllowedIPs: []string{"10.0.0.0/8"}
	StealthMode: true, // returns 404 to unauthorized IPs
	ReadOnly:    true,
	MaskColumns: []string{"password", "password_hash", "token"},
	Middlewares: []fiber.Handler{
		gormstudio.BasicAuth("admin", os.Getenv("STUDIO_PASS")),
	},
	OnAudit: func(ev gormstudio.AuditEvent) {
		log.Printf("[STUDIO AUDIT] %s %s %s %s", ev.IP, ev.Action, ev.Table, ev.Detail)
	},
})
```

## Run the Demo

```bash
go run ./example
```
Open [http://localhost:3000/studio](http://localhost:3000/studio).
