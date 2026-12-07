package fiberv3

import (
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/gofiber/fiber/v3"
	"gorm.io/gorm"
)

// Mount creates a GORM Studio instance and mounts all UI and API routes onto a Fiber v3 router.
func Mount(router fiber.Router, db *gorm.DB, cfg ...gormstudio.Config) (*gormstudio.Studio, error) {
	s, err := gormstudio.New(db, cfg...)
	if err != nil {
		return nil, err
	}
	Register(router, s)
	return s, nil
}

// MustMount is like Mount but panics if initialization fails.
func MustMount(router fiber.Router, db *gorm.DB, cfg ...gormstudio.Config) *gormstudio.Studio {
	s, err := Mount(router, db, cfg...)
	if err != nil {
		panic(err)
	}
	return s
}

// Register attaches an existing *gormstudio.Studio onto a Fiber v3 router.
func Register(router fiber.Router, s *gormstudio.Studio, middlewares ...fiber.Handler) {
	c := s.Config()
	if c.Enabled != nil && !*c.Enabled {
		return
	}

	prefix := c.Prefix
	if prefix == "/" {
		prefix = ""
	}

	chain := make([]any, 0, len(middlewares)+4)
	if c.LocalOnly {
		chain = append(chain, LocalOnly(c.StealthMode))
	} else if len(c.AllowedIPs) > 0 {
		chain = append(chain, IPAllowlist(c.AllowedIPs, c.StealthMode))
	}
	chain = append(chain, securityHeaders(), csrfOriginCheck())
	for _, mw := range middlewares {
		chain = append(chain, mw)
	}

	group := router.Group(prefix, chain...)

	target := func(ctx fiber.Ctx) *gormstudio.Studio {
		dbName := ctx.Query("db")
		if dbName == "" {
			dbName = ctx.Get("X-Studio-DB")
		}
		return s.ForDB(dbName)
	}

	api := group.Group("/api")
	api.Get("/info", func(ctx fiber.Ctx) error { return ctx.JSON(target(ctx).Info()) })
	api.Get("/stats", func(ctx fiber.Ctx) error { return ctx.JSON(target(ctx).Stats()) })
	api.Get("/schema-diff", func(ctx fiber.Ctx) error { return ctx.JSON(fiber.Map{"diffs": target(ctx).SchemaDiff()}) })
	api.Get("/export-all", func(ctx fiber.Ctx) error {
		b, err := target(ctx).ExportAllSQL()
		if err != nil {
			return ctx.Status(fiber.StatusInternalServerError).JSON(gormstudio.APIError{Error: err.Error()})
		}
		ctx.Set(fiber.HeaderContentType, "application/sql; charset=utf-8")
		ctx.Set(fiber.HeaderContentDisposition, `attachment; filename="database_backup.sql"`)
		return ctx.Send(b)
	})
	api.Get("/logs", func(ctx fiber.Ctx) error { return ctx.JSON(s.QueryLogs()) })
	api.Delete("/logs", func(ctx fiber.Ctx) error { s.ClearQueryLogs(); return ctx.JSON(fiber.Map{"cleared": true}) })
	api.Get("/audit", func(ctx fiber.Ctx) error { return ctx.JSON(fiber.Map{"entries": s.AuditLogs()}) })
	api.Delete("/audit", func(ctx fiber.Ctx) error { s.ClearAuditLogs(); return ctx.JSON(fiber.Map{"cleared": true}) })

	api.Post("/refresh", func(ctx fiber.Ctx) error {
		t := target(ctx)
		if err := t.RefreshSchema(); err != nil {
			return ctx.Status(fiber.StatusInternalServerError).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"models": t.Models()})
	})

	api.Get("/models", func(ctx fiber.Ctx) error { return ctx.JSON(fiber.Map{"models": target(ctx).Models()}) })

	api.Get("/models/:table/schema", func(ctx fiber.Ctx) error {
		m, err := target(ctx).Schema(decodeParam(ctx.Params("table")))
		if err != nil {
			return ctx.Status(fiber.StatusNotFound).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(m)
	})

	api.Get("/models/:table/struct", func(ctx fiber.Ctx) error {
		tbl := decodeParam(ctx.Params("table"))
		code, err := target(ctx).GenerateGoStruct(tbl)
		if err != nil {
			return ctx.Status(fiber.StatusNotFound).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"table": tbl, "code": code})
	})

	api.Get("/models/:table/ddl", func(ctx fiber.Ctx) error {
		tbl := decodeParam(ctx.Params("table"))
		ddl, err := target(ctx).GenerateDDL(tbl)
		if err != nil {
			return ctx.Status(fiber.StatusNotFound).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"table": tbl, "ddl": ddl})
	})

	api.Post("/models/:table/truncate", func(ctx fiber.Ctx) error {
		tbl := decodeParam(ctx.Params("table"))
		if err := target(ctx).TruncateTable(tbl); err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"truncated": true, "table": tbl})
	})

	api.Post("/models/:table/seed", func(ctx fiber.Ctx) error {
		var req gormstudio.SeedRequest
		_ = ctx.Bind().JSON(&req)
		n, err := target(ctx).SeedFakeRecords(decodeParam(ctx.Params("table")), req.Count)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.Status(fiber.StatusCreated).JSON(gormstudio.ImportResponse{Inserted: n})
	})

	api.Get("/models/:table/distinct", func(ctx fiber.Ctx) error {
		vals, err := target(ctx).DistinctValues(decodeParam(ctx.Params("table")), ctx.Query("column"))
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"values": vals})
	})

	api.Get("/models/:table/records/:id/relations/:rel", func(ctx fiber.Ctx) error {
		resp, err := target(ctx).RelationRecords(decodeParam(ctx.Params("table")), decodeParam(ctx.Params("id")), decodeParam(ctx.Params("rel")))
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(resp)
	})

	api.Get("/models/:table/column-stats", func(ctx fiber.Ctx) error {
		st, err := target(ctx).ColumnStats(decodeParam(ctx.Params("table")), ctx.Query("column"))
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(st)
	})

	api.Get("/models/:table/records", func(ctx fiber.Ctx) error {
		t := target(ctx)
		req, err := parseRecordsReq(ctx, t.Config().DefaultPageSize)
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		resp, err := t.ListRecords(decodeParam(ctx.Params("table")), req)
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(resp)
	})

	api.Get("/models/:table/records/:id", func(ctx fiber.Ctx) error {
		rec, err := target(ctx).GetRecord(decodeParam(ctx.Params("table")), decodeParam(ctx.Params("id")))
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ctx.Status(fiber.StatusNotFound).JSON(gormstudio.APIError{Error: err.Error()})
			}
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(rec)
	})

	api.Post("/models/:table/records", func(ctx fiber.Ctx) error {
		var payload map[string]any
		if err := ctx.Bind().JSON(&payload); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		rec, err := target(ctx).CreateRecord(decodeParam(ctx.Params("table")), payload)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.Status(fiber.StatusCreated).JSON(rec)
	})

	api.Put("/models/:table/records/:id", func(ctx fiber.Ctx) error {
		var payload map[string]any
		if err := ctx.Bind().JSON(&payload); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		rec, err := target(ctx).UpdateRecord(decodeParam(ctx.Params("table")), decodeParam(ctx.Params("id")), payload)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(rec)
	})

	api.Delete("/models/:table/records/:id", func(ctx fiber.Ctx) error {
		force := strings.EqualFold(ctx.Query("force"), "true") || ctx.Query("force") == "1"
		id := decodeParam(ctx.Params("id"))
		if err := target(ctx).DeleteRecord(decodeParam(ctx.Params("table")), id, force); err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"deleted": true, "id": id, "force": force})
	})

	api.Post("/models/:table/records/:id/restore", func(ctx fiber.Ctx) error {
		rec, err := target(ctx).RestoreRecord(decodeParam(ctx.Params("table")), decodeParam(ctx.Params("id")))
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(rec)
	})

	api.Post("/models/:table/records/bulk-delete", func(ctx fiber.Ctx) error {
		var req gormstudio.BulkDeleteRequest
		if err := ctx.Bind().JSON(&req); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		n, err := target(ctx).BulkDelete(decodeParam(ctx.Params("table")), req.IDs)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"deleted": n})
	})

	api.Post("/models/:table/records/bulk-update", func(ctx fiber.Ctx) error {
		var req gormstudio.BulkUpdateRequest
		if err := ctx.Bind().JSON(&req); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		n, err := target(ctx).BulkUpdate(decodeParam(ctx.Params("table")), req.IDs, req.Data)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(fiber.Map{"updated": n})
	})

	api.Post("/models/:table/import", func(ctx fiber.Ctx) error {
		var req gormstudio.ImportRequest
		if err := ctx.Bind().JSON(&req); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		n, err := target(ctx).ImportRecords(decodeParam(ctx.Params("table")), req)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.Status(fiber.StatusCreated).JSON(gormstudio.ImportResponse{Inserted: n})
	})

	api.Get("/models/:table/export", func(ctx fiber.Ctx) error {
		tbl := decodeParam(ctx.Params("table"))
		format := strings.ToLower(ctx.Query("format", "csv"))
		req, err := parseRecordsReq(ctx, 10000)
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		data, ct, err := target(ctx).ExportRecords(tbl, req, format)
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		ext := "csv"
		if format == "json" || format == "sql" || format == "go" {
			ext = format
		}
		ctx.Set(fiber.HeaderContentType, ct)
		ctx.Set(fiber.HeaderContentDisposition, fmt.Sprintf(`attachment; filename="%s.%s"`, tbl, ext))
		return ctx.Send(data)
	})

	api.Post("/query", func(ctx fiber.Ctx) error {
		var req gormstudio.SQLQueryRequest
		if err := ctx.Bind().JSON(&req); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		resp, err := target(ctx).ExecuteSQL(req.SQL)
		if err != nil {
			return ctx.Status(statusForErr(err)).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(resp)
	})

	api.Post("/explain", func(ctx fiber.Ctx) error {
		var req gormstudio.SQLQueryRequest
		if err := ctx.Bind().JSON(&req); err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		resp, err := target(ctx).ExplainSQL(req.SQL)
		if err != nil {
			return ctx.Status(fiber.StatusBadRequest).JSON(gormstudio.APIError{Error: err.Error()})
		}
		return ctx.JSON(resp)
	})

	// UI Assets & SPA
	group.Get("/assets/styles.css", func(ctx fiber.Ctx) error {
		b, err := s.AssetCSS()
		if err != nil {
			return ctx.SendStatus(fiber.StatusNotFound)
		}
		ctx.Set(fiber.HeaderContentType, "text/css; charset=utf-8")
		return ctx.Send(b)
	})
	group.Get("/assets/app.js", func(ctx fiber.Ctx) error {
		b, err := s.AssetJS()
		if err != nil {
			return ctx.SendStatus(fiber.StatusNotFound)
		}
		ctx.Set(fiber.HeaderContentType, "application/javascript; charset=utf-8")
		return ctx.Send(b)
	})
	serveIndex := func(ctx fiber.Ctx) error {
		html, err := s.RenderIndex(ctx.Path())
		if err != nil {
			return ctx.SendStatus(fiber.StatusInternalServerError)
		}
		ctx.Set(fiber.HeaderContentType, fiber.MIMETextHTMLCharsetUTF8)
		return ctx.SendString(html)
	}
	group.Get("/", serveIndex)
	if prefix != "" {
		group.Get("", serveIndex)
	}
}

// BasicAuth returns a Fiber v3 HTTP Basic Authentication middleware.
func BasicAuth(username, password string) fiber.Handler {
	return func(c fiber.Ctx) error {
		auth := c.Get("Authorization")
		if len(auth) > 6 && strings.EqualFold(auth[:6], "Basic ") {
			decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(auth[6:]))
			if err == nil {
				parts := strings.SplitN(string(decoded), ":", 2)
				if len(parts) == 2 &&
					subtle.ConstantTimeCompare([]byte(parts[0]), []byte(username)) == 1 &&
					subtle.ConstantTimeCompare([]byte(parts[1]), []byte(password)) == 1 {
					return c.Next()
				}
			}
		}
		c.Set("WWW-Authenticate", `Basic realm="GORM Studio"`)
		return c.Status(fiber.StatusUnauthorized).SendString("Unauthorized")
	}
}

// LocalOnly restricts Fiber v3 Studio access to loopback addresses (127.0.0.1 / ::1).
func LocalOnly(stealth ...bool) fiber.Handler {
	isStealth := len(stealth) > 0 && stealth[0]
	return IPAllowlist([]string{"127.0.0.1/32", "::1/128"}, isStealth)
}

// IPAllowlist restricts Fiber v3 Studio access to the specified IPs or CIDR ranges.
func IPAllowlist(allowed []string, stealth ...bool) fiber.Handler {
	isStealth := len(stealth) > 0 && stealth[0]
	var nets []*net.IPNet
	var ips []net.IP
	for _, e := range allowed {
		e = strings.TrimSpace(e)
		if strings.Contains(e, "/") {
			if _, n, err := net.ParseCIDR(e); err == nil {
				nets = append(nets, n)
			}
		} else if ip := net.ParseIP(e); ip != nil {
			ips = append(ips, ip)
		}
	}
	return func(c fiber.Ctx) error {
		ip := net.ParseIP(c.IP())
		if ip != nil {
			for _, a := range ips {
				if a.Equal(ip) {
					return c.Next()
				}
			}
			for _, n := range nets {
				if n.Contains(ip) {
					return c.Next()
				}
			}
		}
		if isStealth {
			return c.SendStatus(fiber.StatusNotFound)
		}
		return c.Status(fiber.StatusForbidden).JSON(gormstudio.APIError{Error: "forbidden: IP not allowed"})
	}
}

func securityHeaders() fiber.Handler {
	return func(c fiber.Ctx) error {
		c.Set("X-Frame-Options", "DENY")
		c.Set("X-Content-Type-Options", "nosniff")
		c.Set("Referrer-Policy", "no-referrer")
		c.Set("Cache-Control", "no-store, no-cache, must-revalidate")
		c.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'")
		return c.Next()
	}
}

func csrfOriginCheck() fiber.Handler {
	return func(c fiber.Ctx) error {
		m := c.Method()
		if m == fiber.MethodGet || m == fiber.MethodHead || m == fiber.MethodOptions {
			return c.Next()
		}
		origin := c.Get("Origin")
		if origin == "" {
			return c.Next()
		}
		u, err := url.Parse(origin)
		if err != nil || (!strings.EqualFold(u.Host, c.Hostname()) && !strings.EqualFold(u.Host, c.Get("Host"))) {
			return c.Status(fiber.StatusForbidden).JSON(gormstudio.APIError{Error: "forbidden: cross-origin request blocked"})
		}
		return c.Next()
	}
}

func statusForErr(err error) int {
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "read-only") || strings.Contains(msg, "disabled") {
		return fiber.StatusForbidden
	}
	if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(msg, "not found") {
		return fiber.StatusNotFound
	}
	return fiber.StatusBadRequest
}

func parseRecordsReq(c fiber.Ctx, defaultPageSize int) (gormstudio.RecordsRequest, error) {
	page, _ := strconv.Atoi(c.Query("page", "1"))
	pageSize, _ := strconv.Atoi(c.Query("pageSize", strconv.Itoa(defaultPageSize)))
	var filters []gormstudio.FilterCondition
	if raw := c.Query("filters"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &filters); err != nil {
			return gormstudio.RecordsRequest{}, err
		}
	}
	return gormstudio.RecordsRequest{
		Page:       page,
		PageSize:   pageSize,
		SortBy:     c.Query("sortBy"),
		SortDir:    c.Query("sortDir", "asc"),
		Search:     c.Query("search"),
		SoftDelete: c.Query("softDelete", "all"),
		Filters:    filters,
	}, nil
}

func decodeParam(val string) string {
	d, err := url.PathUnescape(val)
	if err != nil {
		return val
	}
	return d
}
