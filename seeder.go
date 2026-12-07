package gormstudio

import (
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"time"

	"gorm.io/gorm"
)

var (
	firstNames = []string{"Ayu", "Budi", "Citra", "Dimas", "Eka", "Fajar", "Gita", "Hendra", "Intan", "Joko", "Kirana", "Lukman", "Maya", "Nadia", "Omar", "Putri", "Raka", "Siti", "Taufik", "Wulan"}
	lastNames  = []string{"Pratama", "Santoso", "Wijaya", "Kusuma", "Saputra", "Lestari", "Hidayat", "Nugroho", "Rahmawati", "Setiawan", "Permata", "Utami"}
	roles      = []string{"admin", "editor", "member", "viewer"}
	statuses   = []string{"active", "pending", "published", "draft", "archived"}
	words      = []string{"fiber", "gorm", "studio", "postgres", "golang", "backend", "realtime", "cloud", "schema", "query", "index", "modern", "fast", "secure"}
	hexColors  = []string{"#10b981", "#a78bfa", "#3b82f6", "#f59e0b", "#ef4444", "#ec4899", "#06b6d4"}
)

// seedFakeRecords generates realistic mock data for a table (including valid FK references)
// inside a single database transaction.
func (s *Studio) seedFakeRecords(table string, count int) (int, error) {
	if s.isTableReadOnly(table) {
		return 0, errors.New("table is read-only")
	}
	if count <= 0 {
		count = 10
	}
	if count > 500 {
		count = 500
	}
	model, err := s.getModel(table)
	if err != nil {
		return 0, err
	}

	// Preload valid FK candidate IDs for any foreign key columns
	fkPool := make(map[string][]any)
	for _, col := range model.Columns {
		if col.ForeignKey == "" {
			continue
		}
		parts := strings.SplitN(col.ForeignKey, ".", 2)
		if len(parts) != 2 {
			continue
		}
		q := fmt.Sprintf("SELECT %s FROM %s LIMIT 100", s.quoteIdent(parts[1]), s.quoteIdent(parts[0]))
		rows, err := s.session().Raw(q).Rows()
		if err == nil {
			var ids []any
			for rows.Next() {
				var id any
				if rows.Scan(&id) == nil && id != nil {
					ids = append(ids, id)
				}
			}
			rows.Close()
			if len(ids) > 0 {
				fkPool[col.Name] = ids
			}
		}
	}

	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	inserted := 0

	err = s.session().Transaction(func(tx *gorm.DB) error {
		for i := 0; i < count; i++ {
			var cols []string
			var placeholders []string
			var vals []any

			for _, col := range model.Columns {
				if col.PrimaryKey && col.AutoIncrement {
					continue
				}
				if strings.EqualFold(col.Name, "deleted_at") {
					continue
				}
				val := generateFakeValue(rng, col, fkPool[col.Name], i)
				cols = append(cols, s.quoteIdent(col.Name))
				placeholders = append(placeholders, "?")
				vals = append(vals, val)
			}
			if len(cols) == 0 {
				return errors.New("no insertable columns found")
			}
			q := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
				s.quoteIdent(model.TableName),
				strings.Join(cols, ", "),
				strings.Join(placeholders, ", "),
			)
			if err := tx.Exec(q, vals...).Error; err != nil {
				return fmt.Errorf("row %d: %w", i+1, err)
			}
			inserted++
		}
		return nil
	})
	return inserted, err
}

func generateFakeValue(rng *rand.Rand, col ColumnInfo, fkChoices []any, idx int) any {
	if len(fkChoices) > 0 {
		return fkChoices[rng.Intn(len(fkChoices))]
	}
	lower := strings.ToLower(col.Name)
	switch col.DataType {
	case "bool":
		return rng.Intn(2) == 1
	case "int":
		switch {
		case strings.Contains(lower, "age"):
			return 18 + rng.Intn(45)
		case strings.Contains(lower, "view") || strings.Contains(lower, "count"):
			return rng.Intn(5000)
		case strings.Contains(lower, "price") || strings.Contains(lower, "amount"):
			return (1 + rng.Intn(200)) * 1000
		default:
			return 1 + rng.Intn(1000)
		}
	case "float":
		return float64(rng.Intn(10000)) / 100.0
	case "datetime":
		offset := time.Duration(rng.Intn(30*24)) * time.Hour
		return time.Now().UTC().Add(-offset)
	case "json":
		return fmt.Sprintf(`{"tag":"%s","score":%d}`, words[rng.Intn(len(words))], rng.Intn(100))
	default:
		fn := firstNames[rng.Intn(len(firstNames))]
		ln := lastNames[rng.Intn(len(lastNames))]
		switch {
		case strings.Contains(lower, "email"):
			return fmt.Sprintf("%s.%s.%d%d@example.com", strings.ToLower(fn), strings.ToLower(ln), idx, rng.Intn(9999))
		case strings.Contains(lower, "name") || strings.Contains(lower, "author"):
			return fn + " " + ln
		case strings.Contains(lower, "role"):
			return roles[rng.Intn(len(roles))]
		case strings.Contains(lower, "status"):
			return statuses[rng.Intn(len(statuses))]
		case strings.Contains(lower, "color"):
			return hexColors[rng.Intn(len(hexColors))]
		case strings.Contains(lower, "url") || strings.Contains(lower, "website"):
			return fmt.Sprintf("https://example.com/%s/%d", words[rng.Intn(len(words))], rng.Intn(999))
		case strings.Contains(lower, "phone"):
			return fmt.Sprintf("+62812%07d", rng.Intn(9999999))
		case strings.Contains(lower, "title"):
			return fmt.Sprintf("Exploring %s & %s #%d", words[rng.Intn(len(words))], words[rng.Intn(len(words))], rng.Intn(999))
		case strings.Contains(lower, "body") || strings.Contains(lower, "content") || strings.Contains(lower, "desc"):
			return fmt.Sprintf("Sample generated content about %s, %s, and %s.", words[rng.Intn(len(words))], words[rng.Intn(len(words))], words[rng.Intn(len(words))])
		default:
			if col.Unique {
				return fmt.Sprintf("%s_%d_%d", words[rng.Intn(len(words))], idx, rng.Intn(99999))
			}
			return fmt.Sprintf("%s_%d", words[rng.Intn(len(words))], rng.Intn(999))
		}
	}
}
