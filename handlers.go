package gormstudio

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

func (s *Studio) target(c *fiber.Ctx) *Studio {
	dbName := c.Query("db")
	if dbName == "" {
		dbName = c.Get("X-Studio-DB")
	}
	return s.ForDB(dbName)
}

func (s *Studio) handleIndex(c *fiber.Ctx) error {
	content, err := s.RenderIndex(c.Path())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).SendString("failed to load studio UI")
	}
	c.Set(fiber.HeaderContentType, fiber.MIMETextHTMLCharsetUTF8)
	return c.SendString(content)
}

func (s *Studio) handleCSS(c *fiber.Ctx) error {
	raw, err := s.AssetCSS()
	if err != nil {
		return c.Status(fiber.StatusNotFound).SendString("not found")
	}
	c.Set(fiber.HeaderContentType, "text/css; charset=utf-8")
	return c.Send(raw)
}

func (s *Studio) handleJS(c *fiber.Ctx) error {
	raw, err := s.AssetJS()
	if err != nil {
		return c.Status(fiber.StatusNotFound).SendString("not found")
	}
	c.Set(fiber.HeaderContentType, "application/javascript; charset=utf-8")
	return c.Send(raw)
}

func (s *Studio) handleInfo(c *fiber.Ctx) error {
	return c.JSON(s.target(c).Info())
}

func (s *Studio) handleStats(c *fiber.Ctx) error {
	return c.JSON(s.target(c).Stats())
}

func (s *Studio) handleGetLogs(c *fiber.Ctx) error {
	return c.JSON(s.QueryLogs())
}

func (s *Studio) handleClearLogs(c *fiber.Ctx) error {
	s.ClearQueryLogs()
	return c.JSON(fiber.Map{"cleared": true})
}

func (s *Studio) handleGetAudit(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"entries": s.AuditLogs()})
}

func (s *Studio) handleClearAudit(c *fiber.Ctx) error {
	s.ClearAuditLogs()
	return c.JSON(fiber.Map{"cleared": true})
}

func (s *Studio) handleSchemaDiff(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"diffs": s.target(c).SchemaDiff()})
}

func (s *Studio) handleExportAll(c *fiber.Ctx) error {
	t := s.target(c)
	data, err := t.ExportAllSQL()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(APIError{Error: err.Error()})
	}
	c.Set(fiber.HeaderContentType, "application/sql; charset=utf-8")
	c.Set(fiber.HeaderContentDisposition, fmt.Sprintf(`attachment; filename="%s_backup.sql"`, t.dbName))
	return c.Send(data)
}

func (s *Studio) handleSeedRecords(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	var req SeedRequest
	_ = c.BodyParser(&req)
	inserted, err := t.SeedFakeRecords(table, req.Count)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "seed", table, fmt.Sprintf("inserted=%d", inserted))
	return c.Status(fiber.StatusCreated).JSON(ImportResponse{Inserted: inserted})
}

func (s *Studio) handleDistinctValues(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	col := c.Query("column")
	vals, err := s.target(c).DistinctValues(table, col)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{"values": vals})
}

func (s *Studio) handleGetRelationRecords(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	id := decodeParam(c.Params("id"))
	rel := decodeParam(c.Params("rel"))
	resp, err := s.target(c).RelationRecords(table, id, rel)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(resp)
}

func (s *Studio) handleRefresh(c *fiber.Ctx) error {
	t := s.target(c)
	if err := t.RefreshSchema(); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{"models": t.Models()})
}

func (s *Studio) handleListModels(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"models": s.target(c).Models()})
}

func (s *Studio) handleGetSchema(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	model, err := s.target(c).Schema(table)
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(model)
}

func (s *Studio) handleGetStruct(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	code, err := s.target(c).GenerateGoStruct(table)
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{"table": table, "code": code})
}

func (s *Studio) handleGetDDL(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	ddl, err := s.target(c).GenerateDDL(table)
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(fiber.Map{"table": table, "ddl": ddl})
}

func (s *Studio) handleTruncateTable(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	if err := t.TruncateTable(table); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "truncate", table, "all rows removed")
	return c.JSON(fiber.Map{"truncated": true, "table": table})
}

func (s *Studio) handleColumnStats(c *fiber.Ctx) error {
	table := decodeParam(c.Params("table"))
	col := c.Query("column")
	if col == "" {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "column query param is required"})
	}
	stats, err := s.target(c).ColumnStats(table, col)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(stats)
}

func (s *Studio) handleListRecords(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	req, err := parseRecordsRequest(c, t.cfg.DefaultPageSize)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	resp, err := t.ListRecords(table, req)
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
	rec, err := s.target(c).GetRecord(table, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(rec)
}

func (s *Studio) handleCreateRecord(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	var payload map[string]any
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	rec, err := t.CreateRecord(table, payload)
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
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	id := decodeParam(c.Params("id"))
	var payload map[string]any
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	rec, err := t.UpdateRecord(table, id, payload)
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
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	id := decodeParam(c.Params("id"))
	force := strings.EqualFold(c.Query("force"), "true") || c.Query("force") == "1"
	if err := t.DeleteRecord(table, id, force); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "delete", table, fmt.Sprintf("id=%s force=%v", id, force))
	return c.JSON(fiber.Map{"deleted": true, "id": id, "force": force})
}

func (s *Studio) handleRestoreRecord(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	id := decodeParam(c.Params("id"))
	rec, err := t.RestoreRecord(table, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) || strings.Contains(err.Error(), "not found") {
			return c.Status(fiber.StatusNotFound).JSON(APIError{Error: err.Error()})
		}
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "restore", table, "id="+id)
	return c.JSON(rec)
}

func (s *Studio) handleBulkDelete(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	var req BulkDeleteRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	deleted, err := t.BulkDelete(table, req.IDs)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "bulk_delete", table, fmt.Sprintf("count=%d", deleted))
	return c.JSON(fiber.Map{"deleted": deleted})
}

func (s *Studio) handleBulkUpdate(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	var req BulkUpdateRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	updated, err := t.BulkUpdate(table, req.IDs, req.Data)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "bulk_update", table, fmt.Sprintf("count=%d", updated))
	return c.JSON(fiber.Map{"updated": updated})
}

func (s *Studio) handleImportRecords(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	if t.isTableReadOnly(table) {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "table is read-only"})
	}
	var req ImportRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	inserted, err := t.ImportRecords(table, req)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	s.emitAudit(c, "import", table, fmt.Sprintf("inserted=%d", inserted))
	return c.Status(fiber.StatusCreated).JSON(ImportResponse{Inserted: inserted})
}

func (s *Studio) handleExportRecords(c *fiber.Ctx) error {
	t := s.target(c)
	table := decodeParam(c.Params("table"))
	format := strings.ToLower(c.Query("format", "csv"))
	req, err := parseRecordsRequest(c, 10000)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	data, contentType, err := t.ExportRecords(table, req, format)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}

	ext := "csv"
	switch format {
	case "json", "sql", "go", "md":
		ext = format
	case "markdown":
		ext = "md"
	}
	c.Set(fiber.HeaderContentType, contentType)
	c.Set(fiber.HeaderContentDisposition, fmt.Sprintf(`attachment; filename="%s.%s"`, table, ext))
	return c.Send(data)
}

func (s *Studio) handleExecuteSQL(c *fiber.Ctx) error {
	t := s.target(c)
	if t.cfg.DisableSQLConsole {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "SQL console is disabled"})
	}
	var req SQLQueryRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	resp, err := t.ExecuteSQL(req.SQL)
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

func (s *Studio) handleExplainSQL(c *fiber.Ctx) error {
	t := s.target(c)
	if t.cfg.DisableSQLConsole {
		return c.Status(fiber.StatusForbidden).JSON(APIError{Error: "SQL console is disabled"})
	}
	var req SQLQueryRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: "invalid JSON body: " + err.Error()})
	}
	resp, err := t.ExplainSQL(req.SQL)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(APIError{Error: err.Error()})
	}
	return c.JSON(resp)
}

func (s *Studio) emitAudit(c *fiber.Ctx, action, table, detail string) {
	s.RecordAudit(AuditEvent{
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
