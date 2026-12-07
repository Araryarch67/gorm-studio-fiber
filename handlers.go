package gormstudio

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

func (s *Studio) handleIndex(c *fiber.Ctx) error {
	raw, err := uiFS.ReadFile("ui/index.html")
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).SendString("failed to load studio UI")
	}

	base := strings.TrimRight(c.Path(), "/")
	apiBase := base + "/api"
	assetsBase := base + "/assets"

	content := string(raw)
	content = strings.ReplaceAll(content, "{{TITLE}}", html.EscapeString(s.cfg.Title))
	content = strings.ReplaceAll(content, "{{API_BASE}}", apiBase)
	content = strings.ReplaceAll(content, "{{ASSETS_BASE}}", assetsBase)

	c.Set(fiber.HeaderContentType, fiber.MIMETextHTMLCharsetUTF8)
	return c.SendString(content)
}

func (s *Studio) handleCSS(c *fiber.Ctx) error {
	raw, err := uiFS.ReadFile("ui/styles.css")
	if err != nil {
		return c.Status(fiber.StatusNotFound).SendString("not found")
	}
	c.Set(fiber.HeaderContentType, "text/css; charset=utf-8")
	return c.Send(raw)
}

func (s *Studio) handleJS(c *fiber.Ctx) error {
	raw, err := uiFS.ReadFile("ui/app.js")
	if err != nil {
		return c.Status(fiber.StatusNotFound).SendString("not found")
	}
	c.Set(fiber.HeaderContentType, "application/javascript; charset=utf-8")
	return c.Send(raw)
}

func (s *Studio) handleInfo(c *fiber.Ctx) error {
	s.mu.RLock()
	count := len(s.modelOrder)
	s.mu.RUnlock()

	return c.JSON(StudioInfo{
		Title:             s.cfg.Title,
		Version:           Version,
		Dialect:           s.dialectName(),
		Database:          s.databaseName(),
		ReadOnly:          s.cfg.ReadOnly,
		DisableSQLConsole: s.cfg.DisableSQLConsole,
		DefaultPageSize:   s.cfg.DefaultPageSize,
		MaxPageSize:       s.cfg.MaxPageSize,
		ModelCount:        count,
	})
}

func (s *Studio) handleStats(c *fiber.Ctx) error {
	return c.JSON(s.getDatabaseStats())
}

func (s *Studio) handleRefresh(c *fiber.Ctx) error {
	if err := s.RefreshSchema(); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{
		"models": s.getModelsWithCounts(),
	})
}

func (s *Studio) handleListModels(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{
		"models": s.getModelsWithCounts(),
	})
}

func (s *Studio) handleGetSchema(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	model, err := s.getModel(table)
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(model)
}

func (s *Studio) handleListRecords(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	req, err := parseRecordsRequest(c, s.cfg.DefaultPageSize)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}

	resp, err := s.listRecords(table, req)
	if err != nil {
		status := fiber.StatusBadRequest
		if strings.Contains(err.Error(), "not found") {
			status = fiber.StatusNotFound
		}
		return c.Status(status).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(resp)
}

func (s *Studio) handleGetRecord(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	id := decodeParam(c.Params("id"))

	rec, err := s.getRecord(table, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(rec)
}

func (s *Studio) handleCreateRecord(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))

	var payload map[string]any
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}

	rec, err := s.createRecord(table, payload)
	if err != nil {
		status := fiber.StatusBadRequest
		if strings.Contains(err.Error(), "not found") {
			status = fiber.StatusNotFound
		}
		return c.Status(status).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "create", table, "")
	return c.Status(fiber.StatusCreated).JSON(rec)
}

func (s *Studio) handleUpdateRecord(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))
	id := decodeParam(c.Params("id"))

	var payload map[string]any
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}

	rec, err := s.updateRecord(table, id, payload)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "update", table, "id="+id)
	return c.JSON(rec)
}

func (s *Studio) handleDeleteRecord(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))
	id := decodeParam(c.Params("id"))
	force := strings.EqualFold(c.Query("force"), "true") || c.Query("force") == "1"

	if err := s.deleteRecord(table, id, force); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "delete", table, fmt.Sprintf("id=%s force=%v", id, force))
	return c.JSON(fiber.Map{"deleted": true, "id": id, "force": force})
}

func (s *Studio) handleRestoreRecord(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))
	id := decodeParam(c.Params("id"))

	rec, err := s.restoreRecord(table, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(rec)
}

func (s *Studio) handleImportRecords(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))

	var req ImportRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}

	inserted, err := s.importRecords(table, req)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.Status(fiber.StatusCreated).JSON(ImportResponse{Inserted: inserted})
}

func (s *Studio) handleBulkDelete(c *fiber.Ctx) error {
	if s.cfg.ReadOnly {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "studio is in read-only mode"})
	}
	table := decodeParam(c.Params("table"))

	var req BulkDeleteRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}

	deleted, err := s.bulkDeleteRecords(table, req.IDs)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{"deleted": deleted})
}

func (s *Studio) handleExportRecords(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	format := c.Query("format", "csv")
	req, err := parseRecordsRequest(c, 10000)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}

	data, contentType, err := s.exportRecords(table, req, format)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}

	ext := "csv"
	if strings.EqualFold(format, "json") {
		ext = "json"
	}
	c.Set(fiber.HeaderContentType, contentType)
	c.Set(fiber.HeaderContentDisposition, fmt.Sprintf(`attachment; filename="%s.%s"`, table, ext))
	return c.Send(data)
}

func (s *Studio) handleExecuteSQL(c *fiber.Ctx) error {
	if s.cfg.DisableSQLConsole {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "SQL console is disabled"})
	}

	var req SQLQueryRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}

	resp, err := s.executeSQL(req.SQL)
	if err != nil {
		status := fiber.StatusBadRequest
		if strings.Contains(err.Error(), "read-only") {
			status = fiber.StatusForbidden
		}
		return c.Status(status).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "sql", "", req.SQL)
	return c.JSON(resp)
}

func (s *Studio) emitAudit(c *fiber.Ctx, action, table, detail string) {
	if s.cfg.OnAudit == nil {
		return
	}
	s.cfg.OnAudit(AuditEvent{
		Timestamp: time.Now().UTC(),
		IP:        c.IP(),
		Method:    c.Method(),
		Path:      c.Path(),
		Action:    action,
		Table:     table,
		Detail:    detail,
	})
}

func parseRecordsRequest(c *fiber.Ctx, defaultPageSize int) (RecordsRequest, error) {
	page, _ := strconv.Atoi(c.Query("page", "1"))
	pageSize, _ := strconv.Atoi(c.Query("pageSize", strconv.Itoa(defaultPageSize)))

	var filters []FilterCondition
	if rawFilters := c.Query("filters"); rawFilters != "" {
		if err := json.Unmarshal([]byte(rawFilters), &filters); err != nil {
			return RecordsRequest{}, fmt.Errorf("invalid filters JSON: %w", err)
		}
	}

	return RecordsRequest{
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
	decoded, err := url.PathUnescape(val)
	if err != nil {
		return val
	}
	return decoded
}
