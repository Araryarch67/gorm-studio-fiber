package gormstudio

import (
	"errors"
	"html"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

// Studio is the GORM Studio instance for Fiber.
type Studio struct {
	db             *gorm.DB
	dbName         string
	cfg            Config
	mu             sync.RWMutex
	models         map[string]*ModelInfo
	modelOrder     []string
	excluded       map[string]bool
	maskedCols     map[string]bool
	readOnlyTables map[string]bool
	hiddenCols     map[string]map[string]bool
	queryLogs      *QueryLogStore
	auditLogs      *AuditLogStore
	peers          map[string]*Studio
	dbOrder        []string
}

// New creates a new GORM Studio instance and discovers the database schema.
func New(db *gorm.DB, cfg ...Config) (*Studio, error) {
	if db == nil {
		return nil, errors.New("gormstudio: db cannot be nil")
	}

	var c Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	c = c.withDefaults()

	logStore := newQueryLogStore(200, time.Duration(c.SlowQueryThresholdMs)*time.Millisecond)
	auditStore := newAuditLogStore(300)

	root, err := newSingleStudio(db, c.DefaultDBName, c, logStore, auditStore)
	if err != nil {
		return nil, err
	}

	peers := map[string]*Studio{c.DefaultDBName: root}
	dbOrder := []string{c.DefaultDBName}

	if len(c.Databases) > 0 {
		extraNames := make([]string, 0, len(c.Databases))
		for name := range c.Databases {
			if name == "" || name == c.DefaultDBName {
				continue
			}
			extraNames = append(extraNames, name)
		}
		sort.Strings(extraNames)
		for _, name := range extraNames {
			extraDB := c.Databases[name]
			if extraDB == nil {
				continue
			}
			peerCfg := c
			peerCfg.Models = nil // Auto-discover extra databases' own tables
			peer, err := newSingleStudio(extraDB, name, peerCfg, logStore, auditStore)
			if err != nil {
				return nil, err
			}
			peers[name] = peer
			dbOrder = append(dbOrder, name)
		}
	}

	for _, p := range peers {
		p.peers = peers
		p.dbOrder = dbOrder
	}

	return root, nil
}

func newSingleStudio(db *gorm.DB, dbName string, c Config, logStore *QueryLogStore, auditStore *AuditLogStore) (*Studio, error) {
	excluded := make(map[string]bool, len(c.ExcludeTables))
	for _, t := range c.ExcludeTables {
		excluded[t] = true
	}
	masked := make(map[string]bool, len(c.MaskColumns))
	for _, col := range c.MaskColumns {
		masked[strings.ToLower(strings.TrimSpace(col))] = true
	}
	roTables := make(map[string]bool, len(c.ReadOnlyTables))
	for _, t := range c.ReadOnlyTables {
		roTables[strings.ToLower(strings.TrimSpace(t))] = true
	}
	hidden := make(map[string]map[string]bool, len(c.HiddenColumns))
	for tbl, cols := range c.HiddenColumns {
		m := make(map[string]bool, len(cols))
		for _, col := range cols {
			m[strings.ToLower(strings.TrimSpace(col))] = true
		}
		hidden[strings.ToLower(strings.TrimSpace(tbl))] = m
	}

	// Attach non-intrusive live query logger wrapper if enabled
	if *c.Enabled && *c.EnableQueryLog && db.Config != nil {
		if _, already := db.Config.Logger.(*gormLoggerAdapter); !already {
			db.Config.Logger = &gormLoggerAdapter{
				inner:  db.Config.Logger,
				store:  logStore,
				dbName: dbName,
			}
		}
	}

	s := &Studio{
		db:             db,
		dbName:         dbName,
		cfg:            c,
		models:         make(map[string]*ModelInfo),
		excluded:       excluded,
		maskedCols:     masked,
		readOnlyTables: roTables,
		hiddenCols:     hidden,
		queryLogs:      logStore,
		auditLogs:      auditStore,
	}

	if !*c.Enabled {
		return s, nil
	}

	if err := s.discoverSchema(); err != nil {
		return nil, err
	}
	return s, nil
}

// Mount creates a GORM Studio instance and mounts its UI and API routes onto
// the given Fiber app or router group.
func Mount(router fiber.Router, db *gorm.DB, cfg ...Config) (*Studio, error) {
	s, err := New(db, cfg...)
	if err != nil {
		return nil, err
	}
	s.Register(router)
	return s, nil
}

// MustMount is like Mount but panics if initialization fails.
func MustMount(router fiber.Router, db *gorm.DB, cfg ...Config) *Studio {
	s, err := Mount(router, db, cfg...)
	if err != nil {
		panic(err)
	}
	return s
}

// ForDB returns the Studio target for the given database name (or the root Studio if empty/unknown).
func (s *Studio) ForDB(name string) *Studio {
	if name == "" || s.peers == nil {
		return s
	}
	if p, ok := s.peers[name]; ok {
		return p
	}
	return s
}

// Config returns the normalized Studio configuration.
func (s *Studio) Config() Config {
	return s.cfg
}

// RefreshSchema re-inspects registered models and database tables.
func (s *Studio) RefreshSchema() error {
	return s.discoverSchema()
}

// Info returns the StudioInfo metadata for this database target.
func (s *Studio) Info() StudioInfo {
	s.mu.RLock()
	count := len(s.modelOrder)
	s.mu.RUnlock()

	return StudioInfo{
		Title:             s.cfg.Title,
		Version:           Version,
		Dialect:           s.dialectName(),
		Database:          s.databaseName(),
		ActiveDB:          s.dbName,
		Databases:         s.dbOrder,
		ReadOnly:          s.cfg.ReadOnly,
		DisableSQLConsole: s.cfg.DisableSQLConsole,
		QueryLogEnabled:   *s.cfg.EnableQueryLog,
		DefaultPageSize:   s.cfg.DefaultPageSize,
		MaxPageSize:       s.cfg.MaxPageSize,
		ModelCount:        count,
	}
}

// Models returns all discovered models with live row counts.
func (s *Studio) Models() []ModelInfo { return s.getModelsWithCounts() }

// Schema returns schema metadata for a single table.
func (s *Studio) Schema(table string) (*ModelInfo, error) { return s.getModel(table) }

// Stats returns database-wide table/row statistics.
func (s *Studio) Stats() DatabaseStats { return s.getDatabaseStats() }

// ListRecords returns paginated, sorted, filtered records.
func (s *Studio) ListRecords(table string, req RecordsRequest) (*RecordsResponse, error) {
	return s.listRecords(table, req)
}

// GetRecord returns a single record by primary key.
func (s *Studio) GetRecord(table, id string) (map[string]any, error) { return s.getRecord(table, id) }

// CreateRecord inserts a new record.
func (s *Studio) CreateRecord(table string, data map[string]any) (map[string]any, error) {
	return s.createRecord(table, data)
}

// UpdateRecord updates an existing record by primary key.
func (s *Studio) UpdateRecord(table, id string, data map[string]any) (map[string]any, error) {
	return s.updateRecord(table, id, data)
}

// DeleteRecord deletes (or soft-deletes) a record by primary key.
func (s *Studio) DeleteRecord(table, id string, force bool) error {
	return s.deleteRecord(table, id, force)
}

// RestoreRecord restores a soft-deleted record.
func (s *Studio) RestoreRecord(table, id string) (map[string]any, error) {
	return s.restoreRecord(table, id)
}

// BulkDelete deletes multiple records by primary key.
func (s *Studio) BulkDelete(table string, ids []any) (int64, error) {
	return s.bulkDeleteRecords(table, ids)
}

// BulkUpdate updates the same columns across multiple records.
func (s *Studio) BulkUpdate(table string, ids []any, data map[string]any) (int64, error) {
	return s.bulkUpdateRecords(table, ids, data)
}

// ImportRecords bulk-inserts records from CSV or JSON inside a transaction.
func (s *Studio) ImportRecords(table string, req ImportRequest) (int, error) {
	return s.importRecords(table, req)
}

// ExportRecords exports records as csv, json, sql, or go.
func (s *Studio) ExportRecords(table string, req RecordsRequest, format string) ([]byte, string, error) {
	return s.exportRecords(table, req, format)
}

// ExecuteSQL runs a raw SQL query.
func (s *Studio) ExecuteSQL(rawSQL string) (*SQLQueryResponse, error) { return s.executeSQL(rawSQL) }

// ExplainSQL runs EXPLAIN on a SQL query and detects potential full table scans.
func (s *Studio) ExplainSQL(rawSQL string) (*ExplainResponse, error) { return s.explainSQL(rawSQL) }

// GenerateDDL returns the CREATE TABLE DDL statement for the given table.
func (s *Studio) GenerateDDL(table string) (string, error) { return s.generateDDL(table) }

// TruncateTable empties all rows from the given table (respects ReadOnly & ReadOnlyTables).
func (s *Studio) TruncateTable(table string) error { return s.truncateTable(table) }

// GenerateGoStruct returns a GORM Go struct definition for the given table.
func (s *Studio) GenerateGoStruct(table string) (string, error) { return s.generateGoStruct(table) }

// ColumnStats returns distribution and aggregate metrics for a single column.
func (s *Studio) ColumnStats(table, col string) (*ColumnStatsResponse, error) {
	return s.columnStats(table, col)
}

// AuditLogs returns recent captured Studio audit events.
func (s *Studio) AuditLogs() []AuditEvent {
	if s.auditLogs == nil {
		return []AuditEvent{}
	}
	return s.auditLogs.Snapshot()
}

// ClearAuditLogs clears the in-memory audit log buffer.
func (s *Studio) ClearAuditLogs() {
	if s.auditLogs != nil {
		s.auditLogs.Clear()
	}
}

// RecordAudit stores an audit event in the ring buffer and calls Config.OnAudit if set.
func (s *Studio) RecordAudit(ev AuditEvent) {
	if s.auditLogs != nil {
		s.auditLogs.Add(ev)
	}
	if s.cfg.OnAudit != nil {
		s.cfg.OnAudit(ev)
	}
}

// ExportAllSQL dumps DDL + INSERT statements for all tables in the active database.
func (s *Studio) ExportAllSQL() ([]byte, error) { return s.exportAllSQL() }

// SeedFakeRecords inserts N realistic mock rows into the given table.
func (s *Studio) SeedFakeRecords(table string, count int) (int, error) {
	return s.seedFakeRecords(table, count)
}

// DistinctValues returns up to 30 distinct non-null values for a column.
func (s *Studio) DistinctValues(table, col string) ([]any, error) {
	return s.distinctValues(table, col)
}

// RelationRecords fetches related records for a row via a named GORM relation.
func (s *Studio) RelationRecords(table, id, relName string) (*RecordsResponse, error) {
	return s.getRelationRecords(table, id, relName)
}

// SchemaDiff compares registered GORM structs against actual DB columns.
func (s *Studio) SchemaDiff() []SchemaDiffEntry { return s.schemaDiff() }

// QueryLogs returns captured GORM query logs.
func (s *Studio) QueryLogs() QueryLogsResponse {
	if s.queryLogs == nil {
		return QueryLogsResponse{Entries: []QueryLogEntry{}}
	}
	return s.queryLogs.Snapshot()
}

// ClearQueryLogs clears the captured GORM query log buffer.
func (s *Studio) ClearQueryLogs() {
	if s.queryLogs != nil {
		s.queryLogs.Clear()
	}
}

// RenderIndex renders the embedded index.html with injected API & asset paths.
func (s *Studio) RenderIndex(basePath string) (string, error) {
	raw, err := uiFS.ReadFile("ui/index.html")
	if err != nil {
		return "", err
	}
	base := strings.TrimRight(basePath, "/")
	content := string(raw)
	content = strings.ReplaceAll(content, "{{TITLE}}", html.EscapeString(s.cfg.Title))
	content = strings.ReplaceAll(content, "{{API_BASE}}", base+"/api")
	content = strings.ReplaceAll(content, "{{ASSETS_BASE}}", base+"/assets")
	return content, nil
}

// AssetCSS returns the embedded Studio stylesheet.
func (s *Studio) AssetCSS() ([]byte, error) { return uiFS.ReadFile("ui/styles.css") }

// AssetJS returns the embedded Studio frontend JavaScript.
func (s *Studio) AssetJS() ([]byte, error) { return uiFS.ReadFile("ui/app.js") }

func (s *Studio) isTableReadOnly(table string) bool {
	if s.cfg.ReadOnly {
		return true
	}
	return s.readOnlyTables[strings.ToLower(table)]
}

func (s *Studio) isColumnHidden(table, col string) bool {
	m, ok := s.hiddenCols[strings.ToLower(table)]
	if !ok {
		return false
	}
	return m[strings.ToLower(col)]
}

// Register attaches all Studio UI and API endpoints to the provided Fiber router.
// If Config.Enabled is false, no routes are registered.
func (s *Studio) Register(router fiber.Router) {
	if !*s.cfg.Enabled {
		return
	}

	prefix := s.cfg.Prefix
	groupPrefix := prefix
	if groupPrefix == "/" {
		groupPrefix = ""
	}

	chain := make([]fiber.Handler, 0, len(s.cfg.Middlewares)+5)
	chain = append(chain, recoverMiddleware())
	if s.cfg.LocalOnly {
		chain = append(chain, LocalOnly(s.cfg.StealthMode))
	} else if len(s.cfg.AllowedIPs) > 0 {
		chain = append(chain, IPAllowlist(s.cfg.AllowedIPs, s.cfg.StealthMode))
	}
	chain = append(chain, securityHeadersMiddleware(), csrfOriginMiddleware())
	chain = append(chain, s.cfg.Middlewares...)

	group := router.Group(groupPrefix, chain...)

	// API routes
	api := group.Group("/api")
	api.Get("/info", s.handleInfo)
	api.Get("/stats", s.handleStats)
	api.Get("/schema-diff", s.handleSchemaDiff)
	api.Get("/export-all", s.handleExportAll)
	api.Get("/logs", s.handleGetLogs)
	api.Delete("/logs", s.handleClearLogs)
	api.Get("/audit", s.handleGetAudit)
	api.Delete("/audit", s.handleClearAudit)
	api.Post("/refresh", s.handleRefresh)
	api.Get("/models", s.handleListModels)
	api.Get("/models/:table/schema", s.handleGetSchema)
	api.Get("/models/:table/struct", s.handleGetStruct)
	api.Get("/models/:table/ddl", s.handleGetDDL)
	api.Post("/models/:table/truncate", s.handleTruncateTable)
	api.Post("/models/:table/seed", s.handleSeedRecords)
	api.Get("/models/:table/column-stats", s.handleColumnStats)
	api.Get("/models/:table/distinct", s.handleDistinctValues)
	api.Get("/models/:table/records", s.handleListRecords)
	api.Post("/models/:table/records/bulk-delete", s.handleBulkDelete)
	api.Post("/models/:table/records/bulk-update", s.handleBulkUpdate)
	api.Post("/models/:table/records/:id/restore", s.handleRestoreRecord)
	api.Get("/models/:table/records/:id/relations/:rel", s.handleGetRelationRecords)
	api.Get("/models/:table/records/:id", s.handleGetRecord)
	api.Post("/models/:table/records", s.handleCreateRecord)
	api.Put("/models/:table/records/:id", s.handleUpdateRecord)
	api.Delete("/models/:table/records/:id", s.handleDeleteRecord)
	api.Post("/models/:table/import", s.handleImportRecords)
	api.Get("/models/:table/export", s.handleExportRecords)
	api.Post("/query", s.handleExecuteSQL)
	api.Post("/explain", s.handleExplainSQL)

	// Embedded UI assets and SPA entry
	group.Get("/assets/styles.css", s.handleCSS)
	group.Get("/assets/app.js", s.handleJS)
	group.Get("/", s.handleIndex)
	if groupPrefix != "" {
		group.Get("", s.handleIndex)
	}
}
