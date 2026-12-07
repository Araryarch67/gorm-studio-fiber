package gormstudio

import (
	"bytes"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

func (s *Studio) quoteIdent(ident string) string {
	stmt := &gorm.Statement{DB: s.db}
	return stmt.Quote(ident)
}

func (s *Studio) buildWhereClause(model *ModelInfo, search string, filters []FilterCondition, softDelete string) (string, []any, error) {
	colMap := make(map[string]ColumnInfo, len(model.Columns))
	for _, c := range model.Columns {
		colMap[c.Name] = c
	}

	var clauses []string
	var args []any
	dialect := strings.ToLower(s.dialectName())

	// Soft-delete visibility filter
	if model.HasSoftDel {
		delCol := findSoftDeleteColumn(model)
		if delCol != "" {
			qDel := s.quoteIdent(delCol)
			switch strings.ToLower(softDelete) {
			case "active":
				clauses = append(clauses, fmt.Sprintf("%s IS NULL", qDel))
			case "trashed":
				clauses = append(clauses, fmt.Sprintf("%s IS NOT NULL", qDel))
			case "all", "":
				// default "all" shows everything so users can see trashed rows unless filtered
			}
		}
	}

	// Global search across columns
	if strings.TrimSpace(search) != "" {
		pattern := "%" + strings.TrimSpace(search) + "%"
		var searchParts []string
		for _, col := range model.Columns {
			if col.DataType == "bytes" {
				continue
			}
			qCol := s.quoteIdent(col.Name)
			switch dialect {
			case "postgres", "postgresql":
				searchParts = append(searchParts, fmt.Sprintf("CAST(%s AS TEXT) ILIKE ?", qCol))
				args = append(args, pattern)
			case "mysql", "mariadb":
				searchParts = append(searchParts, fmt.Sprintf("LOWER(CAST(%s AS CHAR)) LIKE LOWER(?)", qCol))
				args = append(args, pattern)
			default:
				// sqlite, sqlserver, etc.
				searchParts = append(searchParts, fmt.Sprintf("LOWER(CAST(%s AS TEXT)) LIKE LOWER(?)", qCol))
				args = append(args, pattern)
			}
		}
		if len(searchParts) > 0 {
			clauses = append(clauses, "("+strings.Join(searchParts, " OR ")+")")
		}
	}

	// Structured column filters
	for _, f := range filters {
		if f.Column == "" {
			continue
		}
		if _, ok := colMap[f.Column]; !ok {
			return "", nil, fmt.Errorf("invalid filter column %q", f.Column)
		}
		qCol := s.quoteIdent(f.Column)
		switch strings.ToLower(f.Operator) {
		case "eq", "=":
			clauses = append(clauses, fmt.Sprintf("%s = ?", qCol))
			args = append(args, f.Value)
		case "neq", "!=":
			clauses = append(clauses, fmt.Sprintf("%s != ?", qCol))
			args = append(args, f.Value)
		case "gt", ">":
			clauses = append(clauses, fmt.Sprintf("%s > ?", qCol))
			args = append(args, f.Value)
		case "gte", ">=":
			clauses = append(clauses, fmt.Sprintf("%s >= ?", qCol))
			args = append(args, f.Value)
		case "lt", "<":
			clauses = append(clauses, fmt.Sprintf("%s < ?", qCol))
			args = append(args, f.Value)
		case "lte", "<=":
			clauses = append(clauses, fmt.Sprintf("%s <= ?", qCol))
			args = append(args, f.Value)
		case "contains":
			clauses = append(clauses, s.likeExpr(dialect, qCol))
			args = append(args, "%"+f.Value+"%")
		case "starts_with":
			clauses = append(clauses, s.likeExpr(dialect, qCol))
			args = append(args, f.Value+"%")
		case "ends_with":
			clauses = append(clauses, s.likeExpr(dialect, qCol))
			args = append(args, "%"+f.Value)
		case "is_null":
			clauses = append(clauses, fmt.Sprintf("%s IS NULL", qCol))
		case "is_not_null":
			clauses = append(clauses, fmt.Sprintf("%s IS NOT NULL", qCol))
		default:
			return "", nil, fmt.Errorf("unsupported filter operator %q", f.Operator)
		}
	}

	if len(clauses) == 0 {
		return "", nil, nil
	}
	return " WHERE " + strings.Join(clauses, " AND "), args, nil
}

func (s *Studio) likeExpr(dialect, qCol string) string {
	switch dialect {
	case "postgres", "postgresql":
		return fmt.Sprintf("CAST(%s AS TEXT) ILIKE ?", qCol)
	case "mysql", "mariadb":
		return fmt.Sprintf("LOWER(CAST(%s AS CHAR)) LIKE LOWER(?)", qCol)
	default:
		return fmt.Sprintf("LOWER(CAST(%s AS TEXT)) LIKE LOWER(?)", qCol)
	}
}

func (s *Studio) listRecords(table string, req RecordsRequest) (*RecordsResponse, error) {
	model, err := s.getModel(table)
	if err != nil {
		return nil, err
	}

	if req.Page < 1 {
		req.Page = 1
	}
	if req.PageSize <= 0 {
		req.PageSize = s.cfg.DefaultPageSize
	}
	if req.PageSize > s.cfg.MaxPageSize {
		req.PageSize = s.cfg.MaxPageSize
	}

	whereSQL, args, err := s.buildWhereClause(model, req.Search, req.Filters, req.SoftDelete)
	if err != nil {
		return nil, err
	}

	qTable := s.quoteIdent(model.TableName)

	// Total count
	var total int64
	countSQL := fmt.Sprintf("SELECT COUNT(*) FROM %s%s", qTable, whereSQL)
	if err := s.db.Raw(countSQL, args...).Scan(&total).Error; err != nil {
		return nil, err
	}

	// Validate SortBy
	orderSQL := ""
	sortBy := req.SortBy
	if sortBy == "" && model.PrimaryKey != "" {
		sortBy = model.PrimaryKey
	}
	if sortBy != "" {
		validSort := false
		for _, c := range model.Columns {
			if c.Name == sortBy {
				validSort = true
				break
			}
		}
		if !validSort {
			return nil, fmt.Errorf("invalid sort column %q", sortBy)
		}
		dir := "ASC"
		if strings.EqualFold(req.SortDir, "desc") {
			dir = "DESC"
		}
		orderSQL = fmt.Sprintf(" ORDER BY %s %s", s.quoteIdent(sortBy), dir)
	}

	offset := (req.Page - 1) * req.PageSize
	querySQL := fmt.Sprintf("SELECT * FROM %s%s%s LIMIT %d OFFSET %d", qTable, whereSQL, orderSQL, req.PageSize, offset)

	rows, err := s.db.Raw(querySQL, args...).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	_, records, err := scanRowsToMaps(rows)
	if err != nil {
		return nil, err
	}
	s.maskRecordSlice(records)

	totalPages := int(math.Ceil(float64(total) / float64(req.PageSize)))
	if totalPages < 1 {
		totalPages = 1
	}

	return &RecordsResponse{
		Table:      model.TableName,
		PrimaryKey: model.PrimaryKey,
		Columns:    model.Columns,
		Records:    records,
		Total:      total,
		Page:       req.Page,
		PageSize:   req.PageSize,
		TotalPages: totalPages,
	}, nil
}

func (s *Studio) getRecord(table, id string) (map[string]any, error) {
	model, err := s.getModel(table)
	if err != nil {
		return nil, err
	}
	if model.PrimaryKey == "" {
		return nil, fmt.Errorf("table %q has no primary key", table)
	}

	q := fmt.Sprintf("SELECT * FROM %s WHERE %s = ? LIMIT 1", s.quoteIdent(model.TableName), s.quoteIdent(model.PrimaryKey))
	rows, err := s.db.Raw(q, id).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	_, records, err := scanRowsToMaps(rows)
	if err != nil {
		return nil, err
	}
	s.maskRecordSlice(records)
	if len(records) == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	s.maskRecord(records[0])
	return records[0], nil
}

func (s *Studio) createRecord(table string, data map[string]any) (map[string]any, error) {
	if s.cfg.ReadOnly {
		return nil, errors.New("studio is in read-only mode")
	}
	model, err := s.getModel(table)
	if err != nil {
		return nil, err
	}

	colMap := make(map[string]ColumnInfo, len(model.Columns))
	for _, c := range model.Columns {
		colMap[c.Name] = c
	}

	var cols []string
	var placeholders []string
	var values []any
	var providedPK any

	for k, v := range data {
		col, ok := colMap[k]
		if !ok {
			continue
		}
		// Skip empty/nil auto-increment primary key so the DB generates it
		if col.PrimaryKey && col.AutoIncrement && (v == nil || v == "" || v == float64(0)) {
			continue
		}
		coerced := coerceValue(v, col)
		if col.PrimaryKey {
			providedPK = coerced
		}
		cols = append(cols, s.quoteIdent(col.Name))
		placeholders = append(placeholders, "?")
		values = append(values, coerced)
	}

	if len(cols) == 0 {
		return nil, errors.New("no valid columns provided")
	}

	q := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
		s.quoteIdent(model.TableName),
		strings.Join(cols, ", "),
		strings.Join(placeholders, ", "),
	)

	sqlDB, err := s.db.DB()
	if err != nil {
		return nil, err
	}

	// Rebind placeholders for Postgres ($1, $2, ...) via GORM's own Exec if needed
	if strings.Contains(strings.ToLower(s.dialectName()), "postgres") {
		if err := s.db.Exec(q, values...).Error; err != nil {
			return nil, err
		}
		if providedPK != nil {
			if rec, err := s.getRecord(table, fmt.Sprint(providedPK)); err == nil {
				return rec, nil
			}
		}
		return data, nil
	}

	res, err := sqlDB.Exec(q, values...)
	if err != nil {
		return nil, err
	}
	if providedPK != nil {
		if rec, err := s.getRecord(table, fmt.Sprint(providedPK)); err == nil {
			return rec, nil
		}
	}
	if lastID, err := res.LastInsertId(); err == nil && lastID > 0 && model.PrimaryKey != "" {
		if rec, err := s.getRecord(table, strconv.FormatInt(lastID, 10)); err == nil {
			return rec, nil
		}
	}
	return data, nil
}

func (s *Studio) updateRecord(table, id string, data map[string]any) (map[string]any, error) {
	if s.cfg.ReadOnly {
		return nil, errors.New("studio is in read-only mode")
	}
	model, err := s.getModel(table)
	if err != nil {
		return nil, err
	}
	if model.PrimaryKey == "" {
		return nil, fmt.Errorf("table %q has no primary key", table)
	}

	colMap := make(map[string]ColumnInfo, len(model.Columns))
	for _, c := range model.Columns {
		colMap[c.Name] = c
	}

	var sets []string
	var values []any
	for k, v := range data {
		col, ok := colMap[k]
		if !ok || col.PrimaryKey {
			continue
		}
		sets = append(sets, fmt.Sprintf("%s = ?", s.quoteIdent(col.Name)))
		values = append(values, coerceValue(v, col))
	}

	if len(sets) == 0 {
		return nil, errors.New("no updatable columns provided")
	}

	values = append(values, id)
	q := fmt.Sprintf("UPDATE %s SET %s WHERE %s = ?",
		s.quoteIdent(model.TableName),
		strings.Join(sets, ", "),
		s.quoteIdent(model.PrimaryKey),
	)

	tx := s.db.Exec(q, values...)
	if tx.Error != nil {
		return nil, tx.Error
	}
	if tx.RowsAffected == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	return s.getRecord(table, id)
}

func (s *Studio) deleteRecord(table, id string, force bool) error {
	if s.cfg.ReadOnly {
		return errors.New("studio is in read-only mode")
	}
	model, err := s.getModel(table)
	if err != nil {
		return err
	}
	if model.PrimaryKey == "" {
		return fmt.Errorf("table %q has no primary key", table)
	}

	// Soft-delete if model supports it and force is false
	if model.HasSoftDel && !force {
		if delCol := findSoftDeleteColumn(model); delCol != "" {
			q := fmt.Sprintf("UPDATE %s SET %s = ? WHERE %s = ? AND %s IS NULL",
				s.quoteIdent(model.TableName),
				s.quoteIdent(delCol),
				s.quoteIdent(model.PrimaryKey),
				s.quoteIdent(delCol),
			)
			tx := s.db.Exec(q, time.Now().UTC(), id)
			if tx.Error != nil {
				return tx.Error
			}
			if tx.RowsAffected > 0 {
				return nil
			}
		}
	}

	q := fmt.Sprintf("DELETE FROM %s WHERE %s = ?", s.quoteIdent(model.TableName), s.quoteIdent(model.PrimaryKey))
	tx := s.db.Exec(q, id)
	if tx.Error != nil {
		return tx.Error
	}
	if tx.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func (s *Studio) restoreRecord(table, id string) (map[string]any, error) {
	if s.cfg.ReadOnly {
		return nil, errors.New("studio is in read-only mode")
	}
	model, err := s.getModel(table)
	if err != nil {
		return nil, err
	}
	if model.PrimaryKey == "" {
		return nil, fmt.Errorf("table %q has no primary key", table)
	}
	delCol := findSoftDeleteColumn(model)
	if delCol == "" {
		return nil, fmt.Errorf("table %q does not support soft delete", table)
	}

	q := fmt.Sprintf("UPDATE %s SET %s = NULL WHERE %s = ?",
		s.quoteIdent(model.TableName),
		s.quoteIdent(delCol),
		s.quoteIdent(model.PrimaryKey),
	)
	tx := s.db.Exec(q, id)
	if tx.Error != nil {
		return nil, tx.Error
	}
	if tx.RowsAffected == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	return s.getRecord(table, id)
}

func (s *Studio) importRecords(table string, req ImportRequest) (int, error) {
	if s.cfg.ReadOnly {
		return 0, errors.New("studio is in read-only mode")
	}
	model, err := s.getModel(table)
	if err != nil {
		return 0, err
	}

	records := req.Records
	if strings.EqualFold(req.Format, "csv") {
		r := csv.NewReader(strings.NewReader(req.CSV))
		allRows, err := r.ReadAll()
		if err != nil {
			return 0, fmt.Errorf("invalid CSV: %w", err)
		}
		if len(allRows) < 2 {
			return 0, errors.New("CSV must contain a header row and at least one data row")
		}
		headers := allRows[0]
		records = make([]map[string]any, 0, len(allRows)-1)
		for _, row := range allRows[1:] {
			rec := make(map[string]any, len(headers))
			for i, h := range headers {
				if i < len(row) {
					rec[strings.TrimSpace(h)] = row[i]
				}
			}
			records = append(records, rec)
		}
	}

	if len(records) == 0 {
		return 0, errors.New("no records to import")
	}

	colMap := make(map[string]ColumnInfo, len(model.Columns))
	for _, c := range model.Columns {
		colMap[c.Name] = c
	}

	inserted := 0
	err = s.db.Transaction(func(tx *gorm.DB) error {
		for rowIdx, data := range records {
			var cols []string
			var placeholders []string
			var values []any

			for k, v := range data {
				col, ok := colMap[k]
				if !ok {
					continue
				}
				if col.PrimaryKey && col.AutoIncrement && (v == nil || v == "" || v == float64(0)) {
					continue
				}
				cols = append(cols, s.quoteIdent(col.Name))
				placeholders = append(placeholders, "?")
				values = append(values, coerceValue(v, col))
			}
			if len(cols) == 0 {
				return fmt.Errorf("row %d has no matching columns", rowIdx+1)
			}
			q := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
				s.quoteIdent(model.TableName),
				strings.Join(cols, ", "),
				strings.Join(placeholders, ", "),
			)
			if err := tx.Exec(q, values...).Error; err != nil {
				return fmt.Errorf("row %d: %w", rowIdx+1, err)
			}
			inserted++
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return inserted, nil
}

func findSoftDeleteColumn(model *ModelInfo) string {
	for _, c := range model.Columns {
		if strings.EqualFold(c.Name, "deleted_at") {
			return c.Name
		}
	}
	return ""
}

func (s *Studio) bulkDeleteRecords(table string, ids []any) (int64, error) {
	if s.cfg.ReadOnly {
		return 0, errors.New("studio is in read-only mode")
	}
	if len(ids) == 0 {
		return 0, errors.New("no ids provided")
	}
	model, err := s.getModel(table)
	if err != nil {
		return 0, err
	}
	if model.PrimaryKey == "" {
		return 0, fmt.Errorf("table %q has no primary key", table)
	}

	placeholders := make([]string, len(ids))
	for i := range ids {
		placeholders[i] = "?"
	}
	q := fmt.Sprintf("DELETE FROM %s WHERE %s IN (%s)",
		s.quoteIdent(model.TableName),
		s.quoteIdent(model.PrimaryKey),
		strings.Join(placeholders, ", "),
	)
	tx := s.db.Exec(q, ids...)
	return tx.RowsAffected, tx.Error
}

func (s *Studio) exportRecords(table string, req RecordsRequest, format string) ([]byte, string, error) {
	req.Page = 1
	req.PageSize = 10000
	model, err := s.getModel(table)
	if err != nil {
		return nil, "", err
	}

	whereSQL, args, err := s.buildWhereClause(model, req.Search, req.Filters, req.SoftDelete)
	if err != nil {
		return nil, "", err
	}

	orderSQL := ""
	if model.PrimaryKey != "" {
		orderSQL = fmt.Sprintf(" ORDER BY %s ASC", s.quoteIdent(model.PrimaryKey))
	}

	querySQL := fmt.Sprintf("SELECT * FROM %s%s%s LIMIT 10000", s.quoteIdent(model.TableName), whereSQL, orderSQL)
	rows, err := s.db.Raw(querySQL, args...).Rows()
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	cols, records, err := scanRowsToMaps(rows)
	if err != nil {
		return nil, "", err
	}
	s.maskRecordSlice(records)

	if strings.EqualFold(format, "json") {
		b, err := json.MarshalIndent(records, "", "  ")
		return b, "application/json", err
	}

	var buf bytes.Buffer
	w := csv.NewWriter(&buf)
	if err := w.Write(cols); err != nil {
		return nil, "", err
	}
	for _, rec := range records {
		line := make([]string, len(cols))
		for i, c := range cols {
			if rec[c] == nil {
				line[i] = ""
			} else {
				line[i] = fmt.Sprint(rec[c])
			}
		}
		if err := w.Write(line); err != nil {
			return nil, "", err
		}
	}
	w.Flush()
	return buf.Bytes(), "text/csv; charset=utf-8", w.Error()
}

func (s *Studio) executeSQL(rawSQL string) (*SQLQueryResponse, error) {
	if s.cfg.DisableSQLConsole {
		return nil, errors.New("SQL console is disabled")
	}
	trimmed := strings.TrimSpace(rawSQL)
	if trimmed == "" {
		return nil, errors.New("SQL query cannot be empty")
	}

	isRead := isReadOnlySQL(trimmed)
	if s.cfg.ReadOnly && !isRead {
		return nil, errors.New("read-only mode: only SELECT, WITH, EXPLAIN, SHOW, PRAGMA, and DESCRIBE queries are allowed")
	}

	start := time.Now()
	if isRead {
		rows, err := s.db.Raw(trimmed).Rows()
		if err != nil {
			return nil, err
		}
		defer rows.Close()

		cols, records, err := scanRowsToMaps(rows)
		if err != nil {
			return nil, err
		}
		s.maskRecordSlice(records)
		return &SQLQueryResponse{
			Columns:    cols,
			Rows:       records,
			RowCount:   len(records),
			DurationMs: float64(time.Since(start).Microseconds()) / 1000.0,
			IsSelect:   true,
		}, nil
	}

	tx := s.db.Exec(trimmed)
	if tx.Error != nil {
		return nil, tx.Error
	}
	return &SQLQueryResponse{
		Columns:      []string{},
		Rows:         []map[string]any{},
		RowsAffected: tx.RowsAffected,
		DurationMs:   float64(time.Since(start).Microseconds()) / 1000.0,
		IsSelect:     false,
	}, nil
}

func isReadOnlySQL(q string) bool {
	// Strip leading single-line and block comments
	s := strings.TrimSpace(q)
	for {
		if strings.HasPrefix(s, "--") {
			if idx := strings.IndexByte(s, '\n'); idx >= 0 {
				s = strings.TrimSpace(s[idx+1:])
				continue
			}
			return false
		}
		if strings.HasPrefix(s, "/*") {
			if idx := strings.Index(s, "*/"); idx >= 0 {
				s = strings.TrimSpace(s[idx+2:])
				continue
			}
			return false
		}
		break
	}
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return false
	}
	switch strings.ToUpper(fields[0]) {
	case "SELECT", "WITH", "PRAGMA", "EXPLAIN", "SHOW", "DESCRIBE", "DESC":
		return true
	default:
		return false
	}
}

func scanRowsToMaps(rows *sql.Rows) ([]string, []map[string]any, error) {
	cols, err := rows.Columns()
	if err != nil {
		return nil, nil, err
	}

	results := make([]map[string]any, 0)
	for rows.Next() {
		rawVals := make([]any, len(cols))
		scanArgs := make([]any, len(cols))
		for i := range rawVals {
			scanArgs[i] = &rawVals[i]
		}
		if err := rows.Scan(scanArgs...); err != nil {
			return nil, nil, err
		}

		rowMap := make(map[string]any, len(cols))
		for i, col := range cols {
			val := rawVals[i]
			switch v := val.(type) {
			case nil:
				rowMap[col] = nil
			case []byte:
				rowMap[col] = string(v)
			case time.Time:
				rowMap[col] = v.Format(time.RFC3339)
			default:
				rowMap[col] = v
			}
		}
		results = append(results, rowMap)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	return cols, results, nil
}

func (s *Studio) maskRecord(rec map[string]any) {
	if len(s.maskedCols) == 0 || rec == nil {
		return
	}
	for k, v := range rec {
		if v != nil && s.maskedCols[strings.ToLower(k)] {
			rec[k] = "••••••••"
		}
	}
}

func (s *Studio) maskRecordSlice(records []map[string]any) {
	if len(s.maskedCols) == 0 {
		return
	}
	for _, r := range records {
		s.maskRecord(r)
	}
}

func coerceValue(v any, col ColumnInfo) any {
	if v == nil {
		return nil
	}
	str, isStr := v.(string)
	if isStr {
		if str == "" && col.Nullable && col.DataType != "string" {
			return nil
		}
		switch col.DataType {
		case "int":
			if n, err := strconv.ParseInt(str, 10, 64); err == nil {
				return n
			}
		case "float":
			if f, err := strconv.ParseFloat(str, 64); err == nil {
				return f
			}
		case "bool":
			if b, err := strconv.ParseBool(str); err == nil {
				return b
			}
		}
	}
	return v
}
