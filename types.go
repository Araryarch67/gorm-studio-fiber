package gormstudio

// StudioInfo represents global metadata about the mounted Studio instance.
type StudioInfo struct {
	Title             string   `json:"title"`
	Version           string   `json:"version"`
	Dialect           string   `json:"dialect"`
	Database          string   `json:"database"`
	ActiveDB          string   `json:"activeDB"`
	Databases         []string `json:"databases"`
	ReadOnly          bool     `json:"readOnly"`
	DisableSQLConsole bool     `json:"disableSQLConsole"`
	QueryLogEnabled   bool     `json:"queryLogEnabled"`
	DefaultPageSize   int      `json:"defaultPageSize"`
	MaxPageSize       int      `json:"maxPageSize"`
	ModelCount        int      `json:"modelCount"`
}

// ModelInfo describes a database table / GORM model.
type ModelInfo struct {
	Name        string         `json:"name"`        // Go struct name or capitalized table name
	TableName   string         `json:"tableName"`   // Actual SQL table name
	RowCount    int64          `json:"rowCount"`    // Live record count
	PrimaryKey  string         `json:"primaryKey"`  // Primary key column name (first PK if composite)
	PrimaryKeys []string       `json:"primaryKeys"` // All primary key column names
	HasSoftDel  bool           `json:"hasSoftDelete"`
	ReadOnly    bool           `json:"readOnly"`   // True if global ReadOnly or listed in ReadOnlyTables
	Registered  bool           `json:"registered"` // True if explicitly passed in Config.Models
	Columns     []ColumnInfo   `json:"columns"`
	Relations   []RelationInfo `json:"relations"`
	Indexes     []IndexInfo    `json:"indexes"`
}

// IndexInfo describes a database index on a table.
type IndexInfo struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
	Unique  bool     `json:"unique"`
	Primary bool     `json:"primary"`
}

// ColumnInfo describes a single column in a table.
type ColumnInfo struct {
	Name          string `json:"name"`          // DB column name
	FieldName     string `json:"fieldName"`     // Go struct field name (if registered)
	DataType      string `json:"dataType"`      // Normalized type: string, int, float, bool, datetime, json, bytes
	RawType       string `json:"rawType"`       // Raw DB column type (e.g. varchar(255), bigint)
	PrimaryKey    bool   `json:"primaryKey"`
	AutoIncrement bool   `json:"autoIncrement"`
	Nullable      bool   `json:"nullable"`
	Unique        bool   `json:"unique"`
	DefaultValue  string `json:"defaultValue,omitempty"`
	Length        int64  `json:"length,omitempty"`
	ForeignKey    string `json:"foreignKey,omitempty"` // Target "table.column" if known
}

// RelationInfo describes a GORM model relationship.
type RelationInfo struct {
	Name           string `json:"name"`
	Type           string `json:"type"` // has_one, has_many, belongs_to, many2many
	TargetModel    string `json:"targetModel"`
	TargetTable    string `json:"targetTable"`
	ForeignKey     string `json:"foreignKey"`
	ReferenceField string `json:"referenceField"`
}

// FilterCondition represents a single column filter sent from the UI.
type FilterCondition struct {
	Column   string `json:"column"`
	Operator string `json:"operator"` // eq, neq, contains, starts_with, ends_with, gt, gte, lt, lte, is_null, is_not_null
	Value    string `json:"value"`
}

// RecordsRequest holds query parameters for listing records.
type RecordsRequest struct {
	Page       int
	PageSize   int
	SortBy     string
	SortDir    string
	Search     string
	SoftDelete string // "active" (default for soft-delete tables), "all", "trashed"
	Filters    []FilterCondition
}

// RecordsResponse is returned by GET /api/models/:table/records.
type RecordsResponse struct {
	Table      string           `json:"table"`
	PrimaryKey string           `json:"primaryKey"`
	Columns    []ColumnInfo     `json:"columns"`
	Records    []map[string]any `json:"records"`
	Total      int64            `json:"total"`
	Page       int              `json:"page"`
	PageSize   int              `json:"pageSize"`
	TotalPages int              `json:"totalPages"`
}

// BulkDeleteRequest is the payload for POST /api/models/:table/records/bulk-delete.
type BulkDeleteRequest struct {
	IDs []any `json:"ids"`
}

// BulkUpdateRequest is the payload for POST /api/models/:table/records/bulk-update.
type BulkUpdateRequest struct {
	IDs  []any          `json:"ids"`
	Data map[string]any `json:"data"`
}

// ExplainResponse is returned by POST /api/explain.
type ExplainResponse struct {
	Dialect    string           `json:"dialect"`
	Columns    []string         `json:"columns"`
	Rows       []map[string]any `json:"rows"`
	Warnings   []string         `json:"warnings"`
	DurationMs float64          `json:"durationMs"`
}

// ColumnStatsResponse summarizes distribution and aggregates for a single column.
type ColumnStatsResponse struct {
	Table         string           `json:"table"`
	Column        string           `json:"column"`
	DataType      string           `json:"dataType"`
	TotalRows     int64            `json:"totalRows"`
	NonNullCount  int64            `json:"nonNullCount"`
	NullCount     int64            `json:"nullCount"`
	DistinctCount int64            `json:"distinctCount"`
	Min           any              `json:"min,omitempty"`
	Max           any              `json:"max,omitempty"`
	Avg           *float64         `json:"avg,omitempty"`
	TopValues     []TopValueBucket `json:"topValues"`
}

// SeedRequest is the payload for POST /api/models/:table/seed.
type SeedRequest struct {
	Count int `json:"count"`
}

// SchemaDiffEntry reports differences between a registered GORM struct and the actual DB table.
type SchemaDiffEntry struct {
	Model          string   `json:"model"`
	TableName      string   `json:"tableName"`
	MissingInDB    []string `json:"missingInDB"`
	ExtraInDB      []string `json:"extraInDB"`
	InSync         bool     `json:"inSync"`
}

// TopValueBucket represents a value and its occurrence count.
type TopValueBucket struct {
	Value any   `json:"value"`
	Count int64 `json:"count"`
}

// SQLQueryRequest is the payload for POST /api/query.
type SQLQueryRequest struct {
	SQL string `json:"sql"`
}

// SQLQueryResponse is returned by POST /api/query.
type SQLQueryResponse struct {
	Columns      []string         `json:"columns"`
	Rows         []map[string]any `json:"rows"`
	RowCount     int              `json:"rowCount"`
	RowsAffected int64            `json:"rowsAffected"`
	DurationMs   float64          `json:"durationMs"`
	IsSelect     bool             `json:"isSelect"`
}

// ImportRequest is the payload for POST /api/models/:table/import.
type ImportRequest struct {
	Format  string           `json:"format"`  // "json" or "csv"
	CSV     string           `json:"csv"`     // Raw CSV text when format == "csv"
	Records []map[string]any `json:"records"` // Parsed JSON objects when format == "json"
}

// ImportResponse is returned by POST /api/models/:table/import.
type ImportResponse struct {
	Inserted int `json:"inserted"`
}

// DatabaseStats summarizes table and row counts across the database.
type DatabaseStats struct {
	Dialect      string           `json:"dialect"`
	Database     string           `json:"database"`
	TotalTables  int              `json:"totalTables"`
	TotalRows    int64            `json:"totalRows"`
	TotalColumns int              `json:"totalColumns"`
	Tables       []TableStatEntry `json:"tables"`
}

// TableStatEntry holds summary stats for a single table.
type TableStatEntry struct {
	Name      string `json:"name"`
	TableName string `json:"tableName"`
	RowCount  int64  `json:"rowCount"`
	Columns   int    `json:"columns"`
	Indexes   int    `json:"indexes"`
}

// APIError is the standard error envelope returned by Studio API endpoints.
type APIError struct {
	Error string `json:"error"`
}
