package gormstudio

import (
	"errors"
	"strings"
	"sync"

	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

// Studio is the GORM Studio instance for Fiber.
type Studio struct {
	db         *gorm.DB
	cfg        Config
	mu         sync.RWMutex
	models     map[string]*ModelInfo
	modelOrder []string
	excluded   map[string]bool
	maskedCols map[string]bool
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

	excluded := make(map[string]bool, len(c.ExcludeTables))
	for _, t := range c.ExcludeTables {
		excluded[t] = true
	}
	masked := make(map[string]bool, len(c.MaskColumns))
	for _, col := range c.MaskColumns {
		masked[strings.ToLower(strings.TrimSpace(col))] = true
	}

	s := &Studio{
		db:         db,
		cfg:        c,
		models:     make(map[string]*ModelInfo),
		excluded:   excluded,
		maskedCols: masked,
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

// RefreshSchema re-inspects registered models and database tables.
func (s *Studio) RefreshSchema() error {
	return s.discoverSchema()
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

	// Build defense-in-depth middleware chain
	chain := make([]fiber.Handler, 0, len(s.cfg.Middlewares)+4)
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
	api.Post("/refresh", s.handleRefresh)
	api.Get("/models", s.handleListModels)
	api.Get("/models/:table/schema", s.handleGetSchema)
	api.Get("/models/:table/records", s.handleListRecords)
	api.Post("/models/:table/records/bulk-delete", s.handleBulkDelete)
	api.Post("/models/:table/records/:id/restore", s.handleRestoreRecord)
	api.Get("/models/:table/records/:id", s.handleGetRecord)
	api.Post("/models/:table/records", s.handleCreateRecord)
	api.Put("/models/:table/records/:id", s.handleUpdateRecord)
	api.Delete("/models/:table/records/:id", s.handleDeleteRecord)
	api.Post("/models/:table/import", s.handleImportRecords)
	api.Get("/models/:table/export", s.handleExportRecords)
	api.Post("/query", s.handleExecuteSQL)

	// Embedded UI assets and SPA entry
	group.Get("/assets/styles.css", s.handleCSS)
	group.Get("/assets/app.js", s.handleJS)
	group.Get("/", s.handleIndex)
	if groupPrefix != "" {
		group.Get("", s.handleIndex)
	}
}
