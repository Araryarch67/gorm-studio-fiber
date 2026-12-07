<div align="center">

# GORM Studio for Fiber

**A Prisma Studio-inspired database browser, ER diagram viewer, and live query inspector built specifically for [GoFiber](https://gofiber.io) + [GORM](https://gorm.io).**

*Zero frontend build step. Single embedded binary. Production-hardened with SSH tunnel support.*

[![Go Reference](https://pkg.go.dev/badge/github.com/Araryarch67/gorm-studio-fiber.svg)](https://pkg.go.dev/github.com/Araryarch67/gorm-studio-fiber)
[![Go Version](https://img.shields.io/github/go-mod/go-version/Araryarch67/gorm-studio-fiber?style=flat&color=00ADD8)](https://go.dev/)
[![Go Report Card](https://goreportcard.com/badge/github.com/Araryarch67/gorm-studio-fiber)](https://goreportcard.com/report/github.com/Araryarch67/gorm-studio-fiber)
[![Fiber](https://img.shields.io/badge/Fiber-v2%20%26%20v3-00ACD7?style=flat)](https://gofiber.io)
[![GORM](https://img.shields.io/badge/GORM-v1.25%2B-10b981?style=flat)](https://gorm.io)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

<br /><br />

<img src="./docs/screenshots/data-browser.png" alt="GORM Studio for Fiber — Data Browser" width="100%" />

</div>

---

## Screenshots

| Interactive ER Diagram (Crow's Foot + SVG/Mermaid Export) | Database Overview & GORM Schema Diff |
| :---: | :---: |
| <img src="./docs/screenshots/er-diagram.png" alt="ER Diagram" /> | <img src="./docs/screenshots/overview.png" alt="Database Overview" /> |

| SQL Console (Autocomplete, Multi-Tab, EXPLAIN & Params) | Data Browser (Smart Pickers, Filters & Soft Delete) |
| :---: | :---: |
| <img src="./docs/screenshots/sql-console.png" alt="SQL Console" /> | <img src="./docs/screenshots/data-browser.png" alt="Data Browser" /> |

---

## Table of Contents

- [How It Works](#how-it-works)
- [Features](#features)
- [Installation](#installation)
- [Quick Start (Step-by-Step)](#quick-start-step-by-step)
  - [1. Fiber v2 — 1-Line Zero-Config](#1-fiber-v2--1-line-zero-config)
  - [2. Fiber v2 — With GORM Models (Recommended)](#2-fiber-v2--with-gorm-models-recommended)
  - [3. Fiber v3](#3-fiber-v3)
  - [4. Multi-Database Switcher](#4-multi-database-switcher)
- [Production Security & SSH Tunnels](#production-security--ssh-tunnels)
  - [Security Checklist](#security-checklist)
  - [Pattern A: Isolated Localhost Server + SSH Port Forwarding](#pattern-a-isolated-localhost-server--ssh-port-forwarding-recommended)
  - [Pattern B: Connect Locally to a Remote DB via `sshtunnel`](#pattern-b-connect-locally-to-a-remote-db-via-sshtunnel)
  - [Pattern C: Mounted on Main App with Stealth Mode & Auth](#pattern-c-mounted-on-main-app-with-stealth-mode--auth)
- [Standalone CLI](#standalone-cli)
- [Configuration Reference](#configuration-reference)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [REST API Reference](#rest-api-reference)
- [FAQ & Troubleshooting](#faq--troubleshooting)
- [Contributing & License](#contributing--license)

---

## How It Works

`gorm-studio-fiber` embeds its entire HTML/CSS/JS frontend directly into your Go binary via `//go:embed`. When mounted on your Fiber app, it inspects your existing `*gorm.DB` (and optional Go structs) to serve both the Studio Web UI and a safe, parameterized REST API.

```text
Browser (http://localhost:3000/studio)
   │
   ├── GET /studio                 ──► Embedded SPA (Dark/Light Obsidian UI)
   └── /studio/api/*               ──► Fiber v2 or v3 Router + Security Middlewares
                                         ├── Schema & FK Introspector (GORM + SQLite/PG/MySQL)
                                         ├── Safe Query Engine (quoted idents, parameterized)
                                         ├── Live GORM Query Logger (ring buffer)
                                         └── Optional SSH Tunnel (sshtunnel) ──► Remote DB
```

**Supported Databases** (any GORM dialect):
- PostgreSQL (`gorm.io/driver/postgres`)
- MySQL / MariaDB (`gorm.io/driver/mysql`)
- SQLite (`github.com/glebarez/sqlite` or `gorm.io/driver/sqlite`)
- SQL Server (`gorm.io/driver/sqlserver`)

---

## Features

### Data Browser & Smart Pickers
- **Custom Calendar + Time Picker**: Double-click any `datetime` cell (or click **Pick** in the drawer) to pick date, `HH:MM:SS`, or quick presets (`Now`, `Today 00:00`, `-1d`, `+1d`, `+7d`, `NULL`).
- **1-Click Boolean Switch**: Toggle `bool` columns directly in the grid without opening a modal.
- **Searchable Foreign Key Picker**: Double-click any FK column (`user_id`, `post_id`, etc.) to search and pick records by name/title/email from the referenced table, or click `↗` to jump straight to that row.
- **Number Stepper & JSON Formatter**: Inline popovers with `-`/`+` steppers and 1-click JSON pretty-printing.
- **Sonner-Style Toasts with Undo**: Every inline edit shows a clean toast with a 1-click **Undo** button (and **Restore** on soft-delete).
- **Productivity**: Multi-condition Filter Builder, Global Search, Sorting, Pagination, **Saved Views** (`localStorage`), **Column Resize**, **Sticky Primary Key**, **Compact/Comfortable Density**, **Bulk Edit**, **Bulk Delete**, **JSON Inspector (`{ }`)**, and **1-Click Duplicate**.
- **GORM Soft Delete (`deleted_at`)**: Filter `All` / `Active only` / `Trashed only`, **Restore**, and **Purge (Force Delete)**.

### Schema, ER Diagram & Code Generation
- **Interactive ER Diagram**: Topological left-to-right auto-layout, draggable table cards, zoom controls, **exact column-to-column Crow's Foot (`1:N`, `1:1`) SVG connectors**, and **Export as SVG**.
- **Schema & Indexes Viewer**: Inspect columns, SQL types, constraints (`PK`, `AUTO`, `UNIQUE`, `NOT NULL`), defaults, indexes, and GORM relationships.
- **Code & DDL Tools**: 1-click **Generate Go Struct** (with `gorm` & `json` tags), **View CREATE TABLE DDL**, and safety-gated **Truncate Table**.
- **Column Quick Stats (`Σ`)**: Click `Σ` on any column header to view `Distinct`, `Null %`, `Min`, `Max`, `Avg`, and a **Top 5 Values** distribution bar chart.

### SQL Console, Live Query Inspector & Import/Export
- **SQL Console**: Execute raw SQL (`Ctrl+Enter`), **Format SQL**, **EXPLAIN Visualizer** (auto-detects full table scans), persistent query history, and export query results to CSV/JSON.
- **Live Query Inspector (`Queries` tab)**: Captures real-time GORM SQL queries from your running Fiber app with duration badges, slow-query threshold (`> 100ms`), error filtering, and 2-second live auto-refresh.
- **Database Overview (`Overview` tab)**: Executive telemetry cards + clickable table row-count breakdown chart.
- **Import & Export**: Transactional **CSV & JSON Import**; Export to **CSV (`.csv`)**, **JSON (`.json`)**, **SQL Dump (`.sql`)**, and **Go Seeder (`.go`)**.

---

## Installation

```bash
go get github.com/Araryarch67/gorm-studio-fiber
```

---

## Quick Start (Step-by-Step)

### 1. Fiber v2 — 1-Line Zero-Config

Already have a Fiber + GORM app? Just add **one line** after creating `app` and `db`:

```go
package main

import (
	"log"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/gofiber/fiber/v2"
	"gorm.io/driver/postgres" // or mysql / sqlite
	"gorm.io/gorm"
)

func main() {
	dsn := "host=localhost user=postgres password=secret dbname=myapp port=5432 sslmode=disable"
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		log.Fatal(err)
	}

	app := fiber.New()

	// Your existing API routes
	app.Get("/api/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"ok": true})
	})

	// 1-line mount! Auto-discovers all tables, indexes & foreign keys at /studio
	gormstudio.MustMount(app, db)

	log.Fatal(app.Listen(":3000"))
}
```
Open **`http://localhost:3000/studio`** in your browser.

### 2. Fiber v2 — With GORM Models (Recommended)

Passing `Models` enriches the UI with Go struct names, GORM `has_many`/`belongs_to` relationship cards, and soft-delete detection:

```go
gormstudio.MustMount(app, db, gormstudio.Config{
	Prefix: "/studio",
	Title:  "MyApp Studio",
	Models: []any{&User{}, &Post{}, &Comment{}},
})
```

You can also mount on any Fiber router group (paths automatically adapt):

```go
admin := app.Group("/admin", myJWTMiddleware)
gormstudio.MustMount(admin, db, gormstudio.Config{
	Prefix: "/studio", // automatically served at /admin/studio
})
```

### 3. Fiber v3

Use the dedicated `fiberv3` adapter package:

```go
import (
	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/Araryarch67/gorm-studio-fiber/fiberv3"
	"github.com/gofiber/fiber/v3"
)

app := fiber.New()
fiberv3.MustMount(app, db, gormstudio.Config{
	Prefix: "/studio",
	Models: []any{&User{}, &Post{}},
})
```

### 4. Multi-Database Switcher

Switch between primary, replica, and analytics databases from the topbar dropdown:

```go
gormstudio.MustMount(app, primaryDB, gormstudio.Config{
	DefaultDBName: "primary",
	Databases: map[string]*gorm.DB{
		"replica":   replicaDB,
		"analytics": analyticsDB,
	},
})
```

---

## Production Security & SSH Tunnels

### Security Checklist
- **Never** mount Studio publicly without authentication or IP restrictions.
- **Prefer `ListenLocal` + SSH port forwarding** in production so your public website has **zero** studio routes.
- Always set **`ReadOnly: true`** (or `ReadOnlyTables`) and **`MaskColumns`** / **`HiddenColumns`** on production databases.
- Built-in automatic protections on all routes: `X-Frame-Options: DENY`, `Content-Security-Policy`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, **CSRF Origin verification** on mutating requests, panic recovery, and parameterized SQL queries.

### Pattern A: Isolated Localhost Server + SSH Port Forwarding (Recommended)

Your public Fiber app on `:8080` exposes **zero** Studio routes. Studio binds strictly to `127.0.0.1:5555`:

```go
// Public website (no studio routes!)
app := fiber.New()

// Isolated Studio server reachable ONLY from inside the server
gormstudio.ListenLocal("127.0.0.1:5555", db, gormstudio.Config{
	Models:         []any{&User{}, &Post{}},
	ReadOnly:       true,
	ReadOnlyTables: []string{"audit_logs", "payments"},
	MaskColumns:    []string{"password", "password_hash", "secret", "refresh_token"},
	HiddenColumns:  map[string][]string{"users": {"two_factor_secret"}},
})
```

From your local laptop, tunnel in via SSH:
```bash
ssh -L 5555:127.0.0.1:5555 user@your-production-server
```
Then open **`http://localhost:5555/studio`** locally.

### Pattern B: Connect Locally to a Remote DB via `sshtunnel`

Run Studio on your laptop and tunnel directly to a remote PostgreSQL/MySQL/RDS database over SSH (verifies `~/.ssh/known_hosts` by default):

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

### Pattern C: Mounted on Main App with Stealth Mode & Auth

```go
gormstudio.MustMount(app, db, gormstudio.Config{
	Enabled:     gormstudio.BoolPtr(os.Getenv("ENABLE_STUDIO") == "true"), // false = 0 routes registered
	AllowedIPs:  []string{"127.0.0.1/32", "10.0.0.0/8"},
	StealthMode: true, // returns 404 Not Found to unauthorized IPs
	ReadOnly:    true,
	MaskColumns: []string{"password_hash", "token"},
	Middlewares: []fiber.Handler{
		gormstudio.BasicAuth("admin", os.Getenv("STUDIO_PASSWORD")),
		// or: gormstudio.TokenAuth(os.Getenv("STUDIO_TOKEN"))
	},
	OnAudit: func(ev gormstudio.AuditEvent) {
		log.Printf("[STUDIO AUDIT] ip=%s action=%s table=%s detail=%s", ev.IP, ev.Action, ev.Table, ev.Detail)
	},
})
```

---

## Standalone CLI

Inspect any local SQLite database without writing Go code:

```bash
# Run directly
go run ./cmd/gorm-studio --dsn ./app.db --addr 127.0.0.1:5555 --readonly

# Or install globally
go install github.com/Araryarch67/gorm-studio-fiber/cmd/gorm-studio@latest
gorm-studio --dsn ./app.db
```

---

## Configuration Reference

| Field | Type | Default | Description |
|---|---|---|---|
| `Prefix` | `string` | `"/studio"` | URL path prefix for Studio UI & API |
| `Title` | `string` | `"GORM Studio"` | Brand title shown in the topbar |
| `Models` | `[]any` | `nil` | Optional GORM model structs for Go names & relations |
| `AutoDiscover` | `*bool` | `true` | Auto-discover all tables, indexes & FKs from DB |
| `Enabled` | `*bool` | `true` | When `false`, registers **zero** routes |
| `ReadOnly` | `bool` | `false` | Blocks all write APIs and non-SELECT SQL |
| `ReadOnlyTables` | `[]string` | `nil` | Per-table read-only restrictions |
| `ExcludeTables` | `[]string` | `nil` | Hide specific tables (e.g. `schema_migrations`) |
| `MaskColumns` | `[]string` | `nil` | Mask sensitive values as `••••••••` in responses/exports |
| `HiddenColumns` | `map[string][]string` | `nil` | Omit sensitive columns completely per table |
| `Databases` | `map[string]*gorm.DB` | `nil` | Additional named DBs for the Multi-DB Switcher |
| `DefaultDBName` | `string` | `"default"` | Display name for the primary `*gorm.DB` |
| `EnableQueryLog` | `*bool` | `true` | Captures live GORM queries for the `Queries` tab |
| `SlowQueryThresholdMs` | `int64` | `100` | Threshold (ms) for highlighting slow queries |
| `DisableSQLConsole` | `bool` | `false` | Disables `/api/query` & `/api/explain` |
| `DefaultPageSize` | `int` | `25` | Default rows per page |
| `MaxPageSize` | `int` | `200` | Maximum allowed `pageSize` |
| `LocalOnly` | `bool` | `false` | Restricts access strictly to `127.0.0.1` / `::1` |
| `AllowedIPs` | `[]string` | `nil` | IP & CIDR allowlist |
| `StealthMode` | `bool` | `false` | Returns `404` instead of `403` to blocked IPs |
| `Middlewares` | `[]fiber.Handler` | `nil` | Custom Fiber middlewares (`BasicAuth`, `TokenAuth`, JWT) |
| `OnAudit` | `func(AuditEvent)` | `nil` | Audit callback for write & SQL operations |

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` | Open Command Palette (Quick Jump) |
| `?` | Open Keyboard Shortcuts Cheat Sheet |
| `/` | Focus Record Search |
| `n` | Add New Record |
| `r` | Reload Current View |
| `1` – `6` | Switch Tabs (`Overview`, `Data`, `Schema`, `ERD`, `SQL`, `Queries`) |
| `Ctrl+Enter` | Run SQL Query in SQL Console |
| `Esc` | Close Drawer / Modal / Popover |

---

## REST API Reference

All endpoints are mounted under `<Prefix>/api` and accept `?db=<name>` (or header `X-Studio-DB`) when using Multi-DB:

| Method & Endpoint | Description |
|---|---|
| `GET /info` | Studio metadata, dialect, active DB, and feature flags |
| `GET /stats` | Database-wide table, column, and row count summary |
| `POST /refresh` | Re-run schema, index, and foreign key discovery |
| `GET /models` | List all models/tables with live row counts |
| `GET /models/:table/schema` | Columns, indexes, constraints, and relations for a table |
| `GET /models/:table/struct` | Generate Go GORM struct definition for a table |
| `GET /models/:table/ddl` | Get `CREATE TABLE` SQL DDL for a table |
| `GET /models/:table/column-stats?column=` | Column distribution, nulls, min/max/avg, top-5 values |
| `GET /models/:table/records` | Paginated, sorted, searched, filtered records |
| `POST /models/:table/records` | Create a new record |
| `PUT /models/:table/records/:id` | Update a record by primary key |
| `DELETE /models/:table/records/:id` | Delete (or soft-delete; pass `?force=true` to purge) |
| `POST /models/:table/records/:id/restore` | Restore a soft-deleted record |
| `POST /models/:table/records/bulk-update` | Update a column across multiple selected IDs |
| `POST /models/:table/records/bulk-delete` | Delete multiple selected IDs |
| `POST /models/:table/import` | Transactional bulk import (`csv` or `json`) |
| `GET /models/:table/export?format=` | Export as `csv`, `json`, `sql`, or `go` |
| `POST /models/:table/truncate` | Empty all rows from a table |
| `POST /query` | Execute raw SQL query |
| `POST /explain` | Run `EXPLAIN` with full-table-scan detection |
| `GET /logs` · `DELETE /logs` | Read or clear captured live GORM query logs |

---

## FAQ & Troubleshooting

- **"Cannot reach Fiber server" toast**: Your Fiber backend stopped or is restarting (e.g., during `air` hot-reload). Once the server is back up, press `r` to reload.
- **ER Diagram shows no connector lines**: Make sure your tables either have SQL `FOREIGN KEY` constraints in the database OR you passed your GORM structs in `Config.Models`.
- **Running the demo locally**:
  ```bash
  git clone https://github.com/Araryarch67/gorm-studio-fiber.git
  cd gorm-studio-fiber
  go run ./example
  # Open http://localhost:3000/studio
  ```

---

## Contributing & License

Contributions, bug reports, and pull requests are welcome!

Licensed under the [MIT License](./LICENSE).
