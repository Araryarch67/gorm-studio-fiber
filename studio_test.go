package gormstudio_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/glebarez/sqlite"
	"github.com/gofiber/fiber/v2"
	"gorm.io/gorm"
)

type testUser struct {
	ID           uint   `gorm:"primaryKey"`
	Name         string `gorm:"not null"`
	Email        string `gorm:"uniqueIndex;not null"`
	PasswordHash string `gorm:"default:secret_hash"`
	Active       bool   `gorm:"default:true"`
	Age          int
	DeletedAt    gorm.DeletedAt `gorm:"index"`
	Posts        []testPost     `gorm:"foreignKey:UserID"`
}

func (testUser) TableName() string { return "users" }

type testPost struct {
	ID     uint     `gorm:"primaryKey"`
	Title  string   `gorm:"not null"`
	UserID uint     `gorm:"not null"`
	User   testUser `gorm:"foreignKey:UserID"`
}

func (testPost) TableName() string { return "posts" }

func setupTestDB(t *testing.T, suffix ...string) *gorm.DB {
	t.Helper()
	name := strings.ReplaceAll(t.Name(), "/", "_")
	if len(suffix) > 0 && suffix[0] != "" {
		name += "_" + suffix[0]
	}
	dsn := fmt.Sprintf("file:%s?mode=memory&cache=shared", name)
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(&testUser{}, &testPost{}); err != nil {
		t.Fatalf("automigrate: %v", err)
	}

	users := []testUser{
		{Name: "Alice", Email: "alice@example.com", Active: true, Age: 30},
		{Name: "Bob", Email: "bob@example.com", Active: false, Age: 25},
		{Name: "Charlie", Email: "charlie@example.com", Active: true, Age: 35},
	}
	if err := db.Create(&users).Error; err != nil {
		t.Fatalf("seed users: %v", err)
	}
	posts := []testPost{
		{Title: "Hello Fiber", UserID: users[0].ID},
		{Title: "Hello GORM", UserID: users[1].ID},
	}
	if err := db.Create(&posts).Error; err != nil {
		t.Fatalf("seed posts: %v", err)
	}
	return db
}

func doReq(t *testing.T, app *fiber.App, method, path string, body any, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("app.Test %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp, data
}

func TestZeroConfigAutoDiscoveryAndUI(t *testing.T) {
	db := setupTestDB(t)
	app := fiber.New()

	// 1-line zero-config mount!
	if _, err := gormstudio.Mount(app, db); err != nil {
		t.Fatalf("Mount failed: %v", err)
	}

	// UI HTML
	resp, body := doReq(t, app, http.MethodGet, "/studio", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for /studio, got %d", resp.StatusCode)
	}
	if !strings.Contains(string(body), `apiBase: "/studio/api"`) {
		t.Fatalf("expected apiBase injection in HTML")
	}

	// Assets
	resp, _ = doReq(t, app, http.MethodGet, "/studio/assets/styles.css", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for styles.css, got %d", resp.StatusCode)
	}
	resp, _ = doReq(t, app, http.MethodGet, "/studio/assets/app.js", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for app.js, got %d", resp.StatusCode)
	}

	// Info
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/info", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for info, got %d", resp.StatusCode)
	}
	var info gormstudio.StudioInfo
	if err := json.Unmarshal(body, &info); err != nil {
		t.Fatalf("unmarshal info: %v", err)
	}
	if info.ModelCount != 2 {
		t.Fatalf("expected 2 auto-discovered tables, got %d", info.ModelCount)
	}
}

func TestModelsRelationsAndCRUD(t *testing.T) {
	db := setupTestDB(t)
	app := fiber.New()

	gormstudio.MustMount(app, db, gormstudio.Config{
		Prefix: "/studio",
		Models: []any{&testUser{}, &testPost{}},
	})

	// Check schema relations & FK detection
	resp, body := doReq(t, app, http.MethodGet, "/studio/api/models/posts/schema", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("schema status = %d", resp.StatusCode)
	}
	var postModel gormstudio.ModelInfo
	_ = json.Unmarshal(body, &postModel)
	foundFK := false
	for _, c := range postModel.Columns {
		if c.Name == "user_id" && c.ForeignKey == "users.id" {
			foundFK = true
		}
	}
	if !foundFK {
		t.Fatalf("expected user_id FK -> users.id, got %+v", postModel.Columns)
	}

	// List records with search & filter
	filters, _ := json.Marshal([]gormstudio.FilterCondition{{Column: "age", Operator: "gte", Value: "30"}})
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records?filters="+url.QueryEscape(string(filters))+"&sortBy=age&sortDir=desc", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("list status = %d: %s", resp.StatusCode, string(body))
	}
	var listResp gormstudio.RecordsResponse
	_ = json.Unmarshal(body, &listResp)
	if listResp.Total != 2 || listResp.Records[0]["name"] != "Charlie" {
		t.Fatalf("unexpected list result: total=%d first=%v", listResp.Total, listResp.Records)
	}

	// Create record
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/models/users/records", map[string]any{
		"name":   "Dina",
		"email":  "dina@example.com",
		"active": true,
		"age":    29,
	}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("create status = %d: %s", resp.StatusCode, string(body))
	}
	var created map[string]any
	_ = json.Unmarshal(body, &created)
	createdID := fmt.Sprint(created["id"])

	// Update record
	resp, body = doReq(t, app, http.MethodPut, "/studio/api/models/users/records/"+createdID, map[string]any{
		"name": "Dina Updated",
	}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("update status = %d: %s", resp.StatusCode, string(body))
	}
	if !strings.Contains(string(body), "Dina Updated") {
		t.Fatalf("expected updated name in response: %s", string(body))
	}

	// Force-delete record (since testUser has gorm.DeletedAt)
	resp, _ = doReq(t, app, http.MethodDelete, "/studio/api/models/users/records/"+createdID+"?force=true", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("delete status = %d", resp.StatusCode)
	}

	// Export CSV
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/export?format=csv", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "alice@example.com") {
		t.Fatalf("export csv failed: status=%d body=%s", resp.StatusCode, string(body))
	}

	// SQL Console SELECT
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/query", map[string]any{
		"sql": "SELECT name FROM users ORDER BY id ASC",
	}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("sql query failed: %d %s", resp.StatusCode, string(body))
	}
	var sqlResp gormstudio.SQLQueryResponse
	_ = json.Unmarshal(body, &sqlResp)
	if !sqlResp.IsSelect || sqlResp.RowCount != 3 {
		t.Fatalf("unexpected sql response: %+v", sqlResp)
	}
}

func TestReadOnlyAndBasicAuthAndSubGroup(t *testing.T) {
	db := setupTestDB(t)
	app := fiber.New()

	admin := app.Group("/admin")
	gormstudio.MustMount(admin, db, gormstudio.Config{
		Prefix:   "/studio",
		ReadOnly: true,
		Middlewares: []fiber.Handler{
			gormstudio.BasicAuth("root", "s3cr3t"),
		},
	})

	// Unauthorized without credentials
	resp, _ := doReq(t, app, http.MethodGet, "/admin/studio/api/info", nil, nil)
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 without auth, got %d", resp.StatusCode)
	}

	authHeader := map[string]string{
		"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("root:s3cr3t")),
	}

	// Sub-group HTML injects /admin/studio/api
	resp, body := doReq(t, app, http.MethodGet, "/admin/studio", nil, authHeader)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `apiBase: "/admin/studio/api"`) {
		t.Fatalf("sub-group HTML injection failed: status=%d", resp.StatusCode)
	}

	// Write blocked in ReadOnly mode
	resp, _ = doReq(t, app, http.MethodPost, "/admin/studio/api/models/users/records", map[string]any{
		"name": "Blocked", "email": "b@example.com",
	}, authHeader)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 in ReadOnly mode, got %d", resp.StatusCode)
	}

	// Non-SELECT SQL blocked in ReadOnly mode
	resp, _ = doReq(t, app, http.MethodPost, "/admin/studio/api/query", map[string]any{
		"sql": "DELETE FROM users",
	}, authHeader)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for DELETE SQL in ReadOnly mode, got %d", resp.StatusCode)
	}
}

func TestSoftDeleteRestoreImportAndStats(t *testing.T) {
	db := setupTestDB(t)
	app := fiber.New()

	gormstudio.MustMount(app, db, gormstudio.Config{
		Models: []any{&testUser{}, &testPost{}},
	})

	// Soft-delete user #1
	resp, _ := doReq(t, app, http.MethodDelete, "/studio/api/models/users/records/1", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("soft delete status = %d", resp.StatusCode)
	}

	// Filter active only -> 2 users
	resp, body := doReq(t, app, http.MethodGet, "/studio/api/models/users/records?softDelete=active", nil, nil)
	var listResp gormstudio.RecordsResponse
	_ = json.Unmarshal(body, &listResp)
	if listResp.Total != 2 {
		t.Fatalf("expected 2 active users, got %d", listResp.Total)
	}

	// Filter trashed only -> 1 user
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records?softDelete=trashed", nil, nil)
	_ = json.Unmarshal(body, &listResp)
	if listResp.Total != 1 {
		t.Fatalf("expected 1 trashed user, got %d", listResp.Total)
	}

	// Restore user #1
	resp, _ = doReq(t, app, http.MethodPost, "/studio/api/models/users/records/1/restore", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("restore status = %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records?softDelete=active", nil, nil)
	_ = json.Unmarshal(body, &listResp)
	if listResp.Total != 3 {
		t.Fatalf("expected 3 active users after restore, got %d", listResp.Total)
	}

	// Force delete user #1
	resp, _ = doReq(t, app, http.MethodDelete, "/studio/api/models/users/records/1?force=true", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("force delete status = %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records?softDelete=all", nil, nil)
	_ = json.Unmarshal(body, &listResp)
	if listResp.Total != 2 {
		t.Fatalf("expected 2 total users after force delete, got %d", listResp.Total)
	}

	// Import CSV
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/models/users/import", map[string]any{
		"format": "csv",
		"csv":    "name,email,age\nEva,eva@example.com,27\nFrank,frank@example.com,31\n",
	}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("import csv status = %d: %s", resp.StatusCode, string(body))
	}
	var impResp gormstudio.ImportResponse
	_ = json.Unmarshal(body, &impResp)
	if impResp.Inserted != 2 {
		t.Fatalf("expected 2 inserted rows, got %d", impResp.Inserted)
	}

	// Stats endpoint
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/stats", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("stats status = %d", resp.StatusCode)
	}
	var stats gormstudio.DatabaseStats
	_ = json.Unmarshal(body, &stats)
	if stats.TotalTables != 2 || stats.TotalRows < 6 {
		t.Fatalf("unexpected stats: %+v", stats)
	}
}

func TestProductionSecurityFeatures(t *testing.T) {
	db := setupTestDB(t)

	// 1. Enabled=false registers zero routes
	appDisabled := fiber.New()
	gormstudio.MustMount(appDisabled, db, gormstudio.Config{
		Enabled: gormstudio.BoolPtr(false),
	})
	resp, _ := doReq(t, appDisabled, http.MethodGet, "/studio", nil, nil)
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 when Enabled=false, got %d", resp.StatusCode)
	}

	// 2. MaskColumns + TokenAuth + SecurityHeaders + CSRF + Audit
	var audited []gormstudio.AuditEvent
	appSec := fiber.New()
	gormstudio.MustMount(appSec, db, gormstudio.Config{
		Models:      []any{&testUser{}},
		MaskColumns: []string{"password_hash"},
		Middlewares: []fiber.Handler{gormstudio.TokenAuth("super-secret-token")},
		OnAudit:     func(ev gormstudio.AuditEvent) { audited = append(audited, ev) },
	})

	// Missing token -> 401
	resp, _ = doReq(t, appSec, http.MethodGet, "/studio/api/info", nil, nil)
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	tokenHdr := map[string]string{"Authorization": "Bearer super-secret-token"}

	// Security headers & Masked column
	resp, body := doReq(t, appSec, http.MethodGet, "/studio/api/models/users/records", nil, tokenHdr)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 with valid token, got %d", resp.StatusCode)
	}
	if resp.Header.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("missing X-Frame-Options: DENY header")
	}
	var maskedResp gormstudio.RecordsResponse
	_ = json.Unmarshal(body, &maskedResp)
	if len(maskedResp.Records) == 0 || maskedResp.Records[0]["password_hash"] != "••••••••" {
		t.Fatalf("password_hash was not masked! got: %v", maskedResp.Records)
	}

	// Cross-origin POST blocked by CSRF middleware
	csrfHdr := map[string]string{
		"Authorization": "Bearer super-secret-token",
		"Origin":        "https://evil-attacker.example",
	}
	resp, _ = doReq(t, appSec, http.MethodPost, "/studio/api/models/users/records", map[string]any{
		"name": "Evil", "email": "evil@example.com",
	}, csrfHdr)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 for cross-origin POST, got %d", resp.StatusCode)
	}

	// Valid POST triggers OnAudit
	resp, _ = doReq(t, appSec, http.MethodPost, "/studio/api/models/users/records", map[string]any{
		"name": "Audited", "email": "audited@example.com",
	}, tokenHdr)
	if resp.StatusCode != 201 {
		t.Fatalf("expected 201 for valid POST, got %d", resp.StatusCode)
	}
	if len(audited) != 1 || audited[0].Action != "create" {
		t.Fatalf("expected 1 create audit event, got %+v", audited)
	}
}

func TestAdvancedFeaturesMultiDBPermissionsBulkExplainStructStatsLogs(t *testing.T) {
	dbPrimary := setupTestDB(t, "primary")
	dbAnalytics := setupTestDB(t, "analytics")

	app := fiber.New()
	gormstudio.MustMount(app, dbPrimary, gormstudio.Config{
		DefaultDBName:  "primary",
		Databases:      map[string]*gorm.DB{"analytics": dbAnalytics},
		Models:         []any{&testUser{}, &testPost{}},
		ReadOnlyTables: []string{"posts"},
		HiddenColumns:  map[string][]string{"users": {"password_hash"}},
	})

	// 1. Multi-DB info & switching
	resp, body := doReq(t, app, http.MethodGet, "/studio/api/info", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("info status = %d", resp.StatusCode)
	}
	var info gormstudio.StudioInfo
	_ = json.Unmarshal(body, &info)
	if len(info.Databases) != 2 || info.ActiveDB != "primary" {
		t.Fatalf("expected 2 databases with active primary, got %+v", info)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/info?db=analytics", nil, nil)
	_ = json.Unmarshal(body, &info)
	if info.ActiveDB != "analytics" {
		t.Fatalf("expected activeDB analytics, got %s", info.ActiveDB)
	}

	// 2. Table-level ReadOnlyTables blocks write on posts, allows on users
	resp, _ = doReq(t, app, http.MethodPost, "/studio/api/models/posts/records", map[string]any{"title": "Blocked", "user_id": 1}, nil)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 on read-only table posts, got %d", resp.StatusCode)
	}

	// 3. HiddenColumns completely omits password_hash
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records", nil, nil)
	if strings.Contains(string(body), "password_hash") {
		t.Fatalf("hidden column password_hash leaked into response")
	}

	// 4. Bulk Update
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/models/users/records/bulk-update", map[string]any{
		"ids":  []int{1, 2},
		"data": map[string]any{"active": false},
	}, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"updated":2`) {
		t.Fatalf("bulk update failed: %d %s", resp.StatusCode, string(body))
	}

	// 5. Explain SQL
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/explain", map[string]any{
		"sql": "SELECT * FROM users WHERE age > 20",
	}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("explain status = %d: %s", resp.StatusCode, string(body))
	}
	var exp gormstudio.ExplainResponse
	_ = json.Unmarshal(body, &exp)
	if len(exp.Rows) == 0 {
		t.Fatalf("expected explain rows")
	}

	// 6. Export SQL Dump & Go Seeder
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/export?format=sql", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "INSERT INTO") {
		t.Fatalf("sql export failed: %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/export?format=go", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "db.Create(&seeds)") {
		t.Fatalf("go seeder export failed: %d", resp.StatusCode)
	}

	// 7. Generate Go Struct
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/struct", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "type testUser struct") {
		t.Fatalf("struct gen failed: %d %s", resp.StatusCode, string(body))
	}

	// 8. Column Quick Stats
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/column-stats?column=age", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("column-stats failed: %d %s", resp.StatusCode, string(body))
	}
	var colStats gormstudio.ColumnStatsResponse
	_ = json.Unmarshal(body, &colStats)
	if colStats.TotalRows != 3 || colStats.Avg == nil {
		t.Fatalf("unexpected column stats: %+v", colStats)
	}

	// 9. Live Query Logger
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/logs", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("logs status = %d", resp.StatusCode)
	}
	var logs gormstudio.QueryLogsResponse
	_ = json.Unmarshal(body, &logs)
	if logs.Total == 0 {
		t.Fatalf("expected captured GORM queries in live log")
	}
	resp, _ = doReq(t, app, http.MethodDelete, "/studio/api/logs", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("clear logs status = %d", resp.StatusCode)
	}

	// 10. Relation Records (users #1 -> Posts)
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records/1/relations/Posts", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "Hello Fiber") {
		t.Fatalf("relation records failed: %d %s", resp.StatusCode, string(body))
	}

	// 11. View DDL & Truncate Table
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/ddl", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(strings.ToUpper(string(body)), "CREATE TABLE") {
		t.Fatalf("ddl failed: %d %s", resp.StatusCode, string(body))
	}
	// Truncate blocked on read-only table posts
	resp, _ = doReq(t, app, http.MethodPost, "/studio/api/models/posts/truncate", nil, nil)
	if resp.StatusCode != 403 {
		t.Fatalf("expected 403 on truncate read-only table, got %d", resp.StatusCode)
	}
	// Truncate succeeds on users
	resp, _ = doReq(t, app, http.MethodPost, "/studio/api/models/users/truncate", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("truncate users failed: %d", resp.StatusCode)
	}
	// Empty table listRecords & columnStats return 200 cleanly
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/records", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"total":0`) {
		t.Fatalf("empty table list failed: %d %s", resp.StatusCode, string(body))
	}
	resp, _ = doReq(t, app, http.MethodGet, "/studio/api/models/users/column-stats?column=age", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("empty table column-stats failed: %d", resp.StatusCode)
	}

	// 11. Mock Seeder (re-populates truncated users table!)
	resp, body = doReq(t, app, http.MethodPost, "/studio/api/models/users/seed", map[string]any{"count": 5}, nil)
	if resp.StatusCode != 201 || !strings.Contains(string(body), `"inserted":5`) {
		t.Fatalf("seed failed: %d %s", resp.StatusCode, string(body))
	}

	// 12. Distinct Values, Schema Diff, Markdown Export, Full DB Backup & Audit Log
	resp, _ = doReq(t, app, http.MethodGet, "/studio/api/models/users/distinct?column=name", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("distinct failed: %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/schema-diff", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"inSync":true`) {
		t.Fatalf("schema-diff failed: %d %s", resp.StatusCode, string(body))
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/models/users/export?format=md", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "| ---") {
		t.Fatalf("markdown export failed: %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/export-all", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "CREATE TABLE") {
		t.Fatalf("export-all failed: %d", resp.StatusCode)
	}
	resp, body = doReq(t, app, http.MethodGet, "/studio/api/audit", nil, nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "seed") {
		t.Fatalf("audit log failed: %d %s", resp.StatusCode, string(body))
	}
}

func TestSessionAuthLoginFlow(t *testing.T) {
	db := setupTestDB(t)
	app := fiber.New()
	gormstudio.MustMount(app, db, gormstudio.Config{
		Middlewares: []fiber.Handler{gormstudio.SessionAuth("admin", "pass123", "test-secret")},
	})

	// Unauthenticated HTML returns login form
	resp, body := doReq(t, app, http.MethodGet, "/studio", nil, nil)
	if resp.StatusCode != 401 || !strings.Contains(string(body), "Sign In") {
		t.Fatalf("expected 401 login page, got %d", resp.StatusCode)
	}

	// Unauthenticated API returns 401 JSON
	resp, _ = doReq(t, app, http.MethodGet, "/studio/api/info", nil, nil)
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 API, got %d", resp.StatusCode)
	}
}
