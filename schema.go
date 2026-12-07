package gormstudio

import (
	"fmt"
	"sort"
	"strings"
	"unicode"

	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

// discoverSchema inspects registered GORM models and (optionally) auto-discovers
// all remaining tables in the database via GORM's Migrator.
func (s *Studio) discoverSchema() error {
	models := make(map[string]*ModelInfo)
	order := make([]string, 0)

	// 1. Parse explicitly registered GORM models first for rich metadata
	for _, m := range s.cfg.Models {
		if m == nil {
			continue
		}
		stmt := &gorm.Statement{DB: s.db}
		if err := stmt.Parse(m); err != nil {
			return fmt.Errorf("gormstudio: failed to parse model %T: %w", m, err)
		}
		sch := stmt.Schema
		if sch == nil || sch.Table == "" {
			continue
		}
		if s.excluded[sch.Table] {
			continue
		}

		info := s.buildModelFromGormSchema(sch)
		info.ReadOnly = s.isTableReadOnly(info.TableName)
		info.Indexes = s.discoverIndexes(info.TableName)
		s.enrichForeignKeysFromDB(info)
		if _, exists := models[info.TableName]; !exists {
			order = append(order, info.TableName)
		}
		models[info.TableName] = info
	}

	// 2. Auto-discover tables from the database if enabled
	if *s.cfg.AutoDiscover {
		tables, err := s.db.Migrator().GetTables()
		if err == nil {
			sort.Strings(tables)
			for _, tbl := range tables {
				if isInternalTable(tbl) || s.excluded[tbl] {
					continue
				}
				if existing, ok := models[tbl]; ok {
					// Enrich with DB column metadata if needed
					s.enrichFromMigrator(existing)
					continue
				}
				info := s.buildModelFromTable(tbl)
				info.ReadOnly = s.isTableReadOnly(tbl)
				info.Indexes = s.discoverIndexes(tbl)
				s.enrichForeignKeysFromDB(info)
				models[tbl] = info
				order = append(order, tbl)
			}
		}
	}

	// 3. Cross-link HasMany / HasOne relations onto child table columns if not already set
	for _, parent := range models {
		for _, rel := range parent.Relations {
			if (rel.Type == "has_many" || rel.Type == "has_one") && rel.TargetTable != "" && rel.ForeignKey != "" {
				if child, ok := models[rel.TargetTable]; ok {
					refCol := rel.ReferenceField
					if refCol == "" {
						refCol = parent.PrimaryKey
					}
					if refCol == "" {
						refCol = "id"
					}
					for i := range child.Columns {
						if child.Columns[i].Name == rel.ForeignKey && child.Columns[i].ForeignKey == "" {
							child.Columns[i].ForeignKey = parent.TableName + "." + refCol
						}
					}
				}
			}
		}
	}

	s.mu.Lock()
	s.models = models
	s.modelOrder = order
	s.mu.Unlock()

	return nil
}

// enrichForeignKeysFromDB discovers real SQL foreign key constraints from the database
// (SQLite, PostgreSQL, MySQL/MariaDB) so ER Diagram & FK Pickers work even in 1-line AutoDiscover mode.
func (s *Studio) enrichForeignKeysFromDB(info *ModelInfo) {
	fkMap := make(map[string]string)
	dialect := strings.ToLower(s.dialectName())
	sess := s.db.Session(&gorm.Session{NewDB: true})

	switch dialect {
	case "sqlite":
		rows, err := sess.Raw(fmt.Sprintf("PRAGMA foreign_key_list(%s)", s.quoteIdent(info.TableName))).Rows()
		if err == nil {
			defer rows.Close()
			cols, _ := rows.Columns()
			for rows.Next() {
				vals := make([]any, len(cols))
				ptrs := make([]any, len(cols))
				for i := range vals {
					ptrs[i] = &vals[i]
				}
				if rows.Scan(ptrs...) == nil {
					var tbl, from, to string
					for i, c := range cols {
						str := ""
						switch v := vals[i].(type) {
						case []byte:
							str = string(v)
						case string:
							str = v
						}
						switch strings.ToLower(c) {
						case "table":
							tbl = str
						case "from":
							from = str
						case "to":
							to = str
						}
					}
					if from != "" && tbl != "" {
						if to == "" {
							to = "id"
						}
						fkMap[from] = tbl + "." + to
					}
				}
			}
		}
	case "postgres", "postgresql":
		q := `SELECT kcu.column_name, ccu.table_name, ccu.column_name
			  FROM information_schema.table_constraints AS tc
			  JOIN information_schema.key_column_usage AS kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
			  JOIN information_schema.constraint_column_usage AS ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
			  WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = ?`
		rows, err := sess.Raw(q, info.TableName).Rows()
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var from, tbl, to string
				if rows.Scan(&from, &tbl, &to) == nil && from != "" && tbl != "" {
					fkMap[from] = tbl + "." + to
				}
			}
		}
	case "mysql", "mariadb":
		q := `SELECT COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
			  FROM information_schema.KEY_COLUMN_USAGE
			  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`
		rows, err := sess.Raw(q, info.TableName).Rows()
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var from, tbl, to string
				if rows.Scan(&from, &tbl, &to) == nil && from != "" && tbl != "" {
					fkMap[from] = tbl + "." + to
				}
			}
		}
	}

	if len(fkMap) == 0 {
		return
	}
	for i := range info.Columns {
		if target, ok := fkMap[info.Columns[i].Name]; ok && info.Columns[i].ForeignKey == "" {
			info.Columns[i].ForeignKey = target
		}
	}
}

func (s *Studio) buildModelFromGormSchema(sch *schema.Schema) *ModelInfo {
	info := &ModelInfo{
		Name:       sch.Name,
		TableName:  sch.Table,
		Registered: true,
		Columns:    make([]ColumnInfo, 0, len(sch.Fields)),
		Relations:  make([]RelationInfo, 0),
	}

	// Collect foreign key targets from BelongsTo relationships
	fkTargets := make(map[string]string)
	for _, rel := range sch.Relationships.Relations {
		relType := normalizeRelType(rel.Type)
		rInfo := RelationInfo{
			Name:        rel.Name,
			Type:        relType,
			TargetModel: rel.FieldSchema.Name,
			TargetTable: rel.FieldSchema.Table,
		}
		if len(rel.References) > 0 {
			ref := rel.References[0]
			if ref.ForeignKey != nil {
				rInfo.ForeignKey = ref.ForeignKey.DBName
			}
			if ref.PrimaryKey != nil {
				rInfo.ReferenceField = ref.PrimaryKey.DBName
			}
			if rel.Type == schema.BelongsTo && ref.ForeignKey != nil && ref.PrimaryKey != nil {
				fkTargets[ref.ForeignKey.DBName] = rel.FieldSchema.Table + "." + ref.PrimaryKey.DBName
			}
		}
		info.Relations = append(info.Relations, rInfo)
	}
	sort.Slice(info.Relations, func(i, j int) bool {
		return info.Relations[i].Name < info.Relations[j].Name
	})

	seenCols := make(map[string]bool)
	for _, f := range sch.Fields {
		if f.DBName == "" || seenCols[f.DBName] || s.isColumnHidden(sch.Table, f.DBName) {
			continue
		}
		seenCols[f.DBName] = true

		if strings.EqualFold(f.DBName, "deleted_at") || strings.Contains(f.FieldType.String(), "DeletedAt") {
			info.HasSoftDel = true
		}

		rawType := string(f.DataType)
		if f.GORMDataType != "" && rawType == "" {
			rawType = string(f.GORMDataType)
		}

		col := ColumnInfo{
			Name:          f.DBName,
			FieldName:     f.Name,
			DataType:      normalizeDataType(string(f.GORMDataType), rawType),
			RawType:       rawType,
			PrimaryKey:    f.PrimaryKey,
			AutoIncrement: f.AutoIncrement,
			Nullable:      !f.NotNull && !f.PrimaryKey,
			Unique:        f.Unique,
			DefaultValue:  f.DefaultValue,
			Length:        int64(f.Size),
			ForeignKey:    fkTargets[f.DBName],
		}
		if f.PrimaryKey {
			info.PrimaryKeys = append(info.PrimaryKeys, f.DBName)
		}
		info.Columns = append(info.Columns, col)
	}

	if len(info.PrimaryKeys) > 0 {
		info.PrimaryKey = info.PrimaryKeys[0]
	}
	return info
}

func (s *Studio) enrichFromMigrator(info *ModelInfo) {
	colTypes, err := s.db.Migrator().ColumnTypes(info.TableName)
	if err != nil {
		return
	}
	existing := make(map[string]int, len(info.Columns))
	for i, c := range info.Columns {
		existing[c.Name] = i
	}
	for _, ct := range colTypes {
		name := ct.Name()
		if s.isColumnHidden(info.TableName, name) {
			continue
		}
		if idx, ok := existing[name]; ok {
			if info.Columns[idx].RawType == "" {
				info.Columns[idx].RawType = ct.DatabaseTypeName()
			}
			continue
		}
		col := columnFromMigratorType(ct)
		if col.PrimaryKey {
			info.PrimaryKeys = append(info.PrimaryKeys, col.Name)
			if info.PrimaryKey == "" {
				info.PrimaryKey = col.Name
			}
		}
		info.Columns = append(info.Columns, col)
	}
}

func (s *Studio) buildModelFromTable(table string) *ModelInfo {
	info := &ModelInfo{
		Name:       toPascalCase(table),
		TableName:  table,
		Registered: false,
		Columns:    make([]ColumnInfo, 0),
		Relations:  make([]RelationInfo, 0),
	}

	colTypes, err := s.db.Migrator().ColumnTypes(table)
	if err == nil {
		for _, ct := range colTypes {
			if s.isColumnHidden(table, ct.Name()) {
				continue
			}
			col := columnFromMigratorType(ct)
			if strings.EqualFold(col.Name, "deleted_at") {
				info.HasSoftDel = true
			}
			if col.PrimaryKey {
				info.PrimaryKeys = append(info.PrimaryKeys, col.Name)
			}
			info.Columns = append(info.Columns, col)
		}
	}

	if len(info.PrimaryKeys) > 0 {
		info.PrimaryKey = info.PrimaryKeys[0]
	} else {
		// Fallback to "id" column if the driver didn't report PK metadata
		for i := range info.Columns {
			if strings.EqualFold(info.Columns[i].Name, "id") {
				info.Columns[i].PrimaryKey = true
				info.PrimaryKey = info.Columns[i].Name
				info.PrimaryKeys = []string{info.Columns[i].Name}
				break
			}
		}
	}

	return info
}

func columnFromMigratorType(ct gorm.ColumnType) ColumnInfo {
	rawType := ct.DatabaseTypeName()
	pk, _ := ct.PrimaryKey()
	autoInc, _ := ct.AutoIncrement()
	nullable, okNull := ct.Nullable()
	if !okNull {
		nullable = !pk
	}
	unique, _ := ct.Unique()
	defVal, _ := ct.DefaultValue()
	length, _ := ct.Length()

	return ColumnInfo{
		Name:          ct.Name(),
		FieldName:     toPascalCase(ct.Name()),
		DataType:      normalizeDataType("", rawType),
		RawType:       rawType,
		PrimaryKey:    pk,
		AutoIncrement: autoInc,
		Nullable:      nullable,
		Unique:        unique,
		DefaultValue:  defVal,
		Length:        length,
	}
}

func (s *Studio) getModelsWithCounts() []ModelInfo {
	s.mu.RLock()
	order := append([]string(nil), s.modelOrder...)
	models := make([]*ModelInfo, 0, len(order))
	for _, tbl := range order {
		if m, ok := s.models[tbl]; ok {
			models = append(models, m)
		}
	}
	s.mu.RUnlock()

	result := make([]ModelInfo, 0, len(models))
	for _, m := range models {
		cp := *m
		cp.RowCount = s.countRows(m.TableName)
		result = append(result, cp)
	}
	return result
}

func (s *Studio) getModel(table string) (*ModelInfo, error) {
	s.mu.RLock()
	m, ok := s.models[table]
	s.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("table %q not found", table)
	}
	cp := *m
	cp.RowCount = s.countRows(m.TableName)
	return &cp, nil
}

func (s *Studio) discoverIndexes(table string) []IndexInfo {
	indexes, err := s.db.Migrator().GetIndexes(table)
	if err != nil || len(indexes) == 0 {
		return []IndexInfo{}
	}
	out := make([]IndexInfo, 0, len(indexes))
	for _, idx := range indexes {
		unique, _ := idx.Unique()
		primary, _ := idx.PrimaryKey()
		out = append(out, IndexInfo{
			Name:    idx.Name(),
			Columns: idx.Columns(),
			Unique:  unique,
			Primary: primary,
		})
	}
	return out
}

func (s *Studio) getDatabaseStats() DatabaseStats {
	models := s.getModelsWithCounts()
	stats := DatabaseStats{
		Dialect:     s.dialectName(),
		Database:    s.databaseName(),
		TotalTables: len(models),
		Tables:      make([]TableStatEntry, 0, len(models)),
	}
	for _, m := range models {
		stats.TotalRows += m.RowCount
		stats.TotalColumns += len(m.Columns)
		stats.Tables = append(stats.Tables, TableStatEntry{
			Name:      m.Name,
			TableName: m.TableName,
			RowCount:  m.RowCount,
			Columns:   len(m.Columns),
			Indexes:   len(m.Indexes),
		})
	}
	return stats
}

func (s *Studio) countRows(table string) int64 {
	var count int64
	q := fmt.Sprintf("SELECT COUNT(*) FROM %s", s.quoteIdent(table))
	_ = s.db.Raw(q).Scan(&count).Error
	return count
}

func (s *Studio) dialectName() string {
	if s.db == nil || s.db.Dialector == nil {
		return "unknown"
	}
	return s.db.Dialector.Name()
}

func (s *Studio) databaseName() string {
	if s.db == nil {
		return ""
	}
	return s.db.Migrator().CurrentDatabase()
}

func isInternalTable(name string) bool {
	lower := strings.ToLower(name)
	return strings.HasPrefix(lower, "sqlite_") ||
		strings.HasPrefix(lower, "pg_") ||
		lower == "information_schema"
}

func normalizeRelType(t schema.RelationshipType) string {
	switch t {
	case schema.HasOne:
		return "has_one"
	case schema.HasMany:
		return "has_many"
	case schema.BelongsTo:
		return "belongs_to"
	case schema.Many2Many:
		return "many2many"
	default:
		return string(t)
	}
}

func normalizeDataType(gormType, rawType string) string {
	check := strings.ToLower(gormType)
	if check == "" {
		check = strings.ToLower(rawType)
	}
	switch {
	case strings.Contains(check, "bool"):
		return "bool"
	case strings.Contains(check, "int") || strings.Contains(check, "serial"):
		return "int"
	case strings.Contains(check, "float") || strings.Contains(check, "double") ||
		strings.Contains(check, "dec") || strings.Contains(check, "num") || strings.Contains(check, "real"):
		return "float"
	case strings.Contains(check, "time") || strings.Contains(check, "date"):
		return "datetime"
	case strings.Contains(check, "json"):
		return "json"
	case strings.Contains(check, "blob") || strings.Contains(check, "byte") || strings.Contains(check, "binary"):
		return "bytes"
	default:
		return "string"
	}
}

func toPascalCase(s string) string {
	parts := strings.FieldsFunc(s, func(r rune) bool {
		return r == '_' || r == '-' || r == ' '
	})
	var b strings.Builder
	for _, p := range parts {
		if p == "" {
			continue
		}
		runes := []rune(p)
		runes[0] = unicode.ToUpper(runes[0])
		b.WriteString(string(runes))
	}
	if b.Len() == 0 {
		return s
	}
	return b.String()
}
