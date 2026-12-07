package fiberv3_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gormstudio "github.com/Araryarch67/gorm-studio-fiber"
	"github.com/Araryarch67/gorm-studio-fiber/fiberv3"
	"github.com/glebarez/sqlite"
	"github.com/gofiber/fiber/v3"
	"gorm.io/gorm"
)

type v3Item struct {
	ID   uint   `gorm:"primaryKey"`
	Name string `gorm:"not null"`
}

func (v3Item) TableName() string { return "items" }

func TestFiberV3Mount(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:v3test?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_ = db.AutoMigrate(&v3Item{})
	db.Create(&v3Item{Name: "Widget"})

	app := fiber.New()
	fiberv3.MustMount(app, db, gormstudio.Config{
		Prefix: "/studio",
		Models: []any{&v3Item{}},
	})

	// UI HTML
	resp, err := app.Test(httptest.NewRequest(http.MethodGet, "/studio", nil))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("v3 /studio failed: err=%v status=%v", err, resp.StatusCode)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `apiBase: "/studio/api"`) {
		t.Fatalf("expected apiBase in v3 HTML")
	}

	// Records API
	resp, err = app.Test(httptest.NewRequest(http.MethodGet, "/studio/api/models/items/records", nil))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("v3 records failed: err=%v status=%v", err, resp.StatusCode)
	}
	body, _ = io.ReadAll(resp.Body)
	var recResp gormstudio.RecordsResponse
	_ = json.Unmarshal(body, &recResp)
	if recResp.Total != 1 || recResp.Records[0]["name"] != "Widget" {
		t.Fatalf("unexpected v3 records: %+v", recResp)
	}
}
