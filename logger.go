package gormstudio

import (
	"context"
	"errors"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// QueryLogEntry represents a single captured GORM SQL query.
type QueryLogEntry struct {
	ID           uint64    `json:"id"`
	Timestamp    time.Time `json:"timestamp"`
	Database     string    `json:"database"`
	SQL          string    `json:"sql"`
	DurationMs   float64   `json:"durationMs"`
	RowsAffected int64     `json:"rowsAffected"`
	Error        string    `json:"error,omitempty"`
	Slow         bool      `json:"slow"`
}

// QueryLogsResponse is returned by GET /api/logs.
type QueryLogsResponse struct {
	Entries          []QueryLogEntry `json:"entries"`
	Total            int             `json:"total"`
	SlowCount        int             `json:"slowCount"`
	ErrorCount       int             `json:"errorCount"`
	AvgDurationMs    float64         `json:"avgDurationMs"`
	SlowThreshold    int64           `json:"slowThresholdMs"`
	NPlusOneWarnings []string        `json:"nPlusOneWarnings"`
}

// QueryLogStore is a thread-safe ring buffer of captured GORM queries.
type QueryLogStore struct {
	mu            sync.RWMutex
	entries       []QueryLogEntry
	maxEntries    int
	nextID        uint64
	slowThreshold time.Duration
}

func newQueryLogStore(maxEntries int, slowThreshold time.Duration) *QueryLogStore {
	if maxEntries <= 0 {
		maxEntries = 200
	}
	if slowThreshold <= 0 {
		slowThreshold = 100 * time.Millisecond
	}
	return &QueryLogStore{
		entries:       make([]QueryLogEntry, 0, maxEntries),
		maxEntries:    maxEntries,
		slowThreshold: slowThreshold,
	}
}

func (q *QueryLogStore) Add(dbName, sql string, elapsed time.Duration, rows int64, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()

	q.nextID++
	errStr := ""
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		errStr = err.Error()
	}

	entry := QueryLogEntry{
		ID:           q.nextID,
		Timestamp:    time.Now().UTC(),
		Database:     dbName,
		SQL:          sql,
		DurationMs:   float64(elapsed.Microseconds()) / 1000.0,
		RowsAffected: rows,
		Error:        errStr,
		Slow:         elapsed >= q.slowThreshold,
	}

	if len(q.entries) >= q.maxEntries {
		copy(q.entries, q.entries[1:])
		q.entries[len(q.entries)-1] = entry
	} else {
		q.entries = append(q.entries, entry)
	}
}

func (q *QueryLogStore) Snapshot() QueryLogsResponse {
	q.mu.RLock()
	defer q.mu.RUnlock()

	n := len(q.entries)
	out := make([]QueryLogEntry, n)
	slowCount := 0
	errCount := 0
	var totalMs float64

	// Return newest first
	for i := 0; i < n; i++ {
		e := q.entries[n-1-i]
		out[i] = e
		totalMs += e.DurationMs
		if e.Slow {
			slowCount++
		}
		if e.Error != "" {
			errCount++
		}
	}

	avg := 0.0
	if n > 0 {
		avg = totalMs / float64(n)
	}

	// Detect N+1 bursts (same normalized SQL repeated >= 4 times within 2 seconds)
	nPlusOne := detectNPlusOne(out)

	return QueryLogsResponse{
		Entries:          out,
		Total:            n,
		SlowCount:        slowCount,
		ErrorCount:       errCount,
		AvgDurationMs:    avg,
		SlowThreshold:    q.slowThreshold.Milliseconds(),
		NPlusOneWarnings: nPlusOne,
	}
}

func detectNPlusOne(entries []QueryLogEntry) []string {
	type bucket struct {
		count int
		first time.Time
		last  time.Time
	}
	buckets := make(map[string]*bucket)
	for _, e := range entries {
		norm := normalizeSQLPattern(e.SQL)
		if norm == "" {
			continue
		}
		b, ok := buckets[norm]
		if !ok {
			buckets[norm] = &bucket{count: 1, first: e.Timestamp, last: e.Timestamp}
		} else {
			b.count++
			if e.Timestamp.Before(b.first) {
				b.first = e.Timestamp
			}
			if e.Timestamp.After(b.last) {
				b.last = e.Timestamp
			}
		}
	}
	warnings := make([]string, 0)
	for pattern, b := range buckets {
		if b.count >= 4 && b.last.Sub(b.first) <= 2*time.Second {
			if len(pattern) > 90 {
				pattern = pattern[:90] + "..."
			}
			warnings = append(warnings, "Possible N+1 ("+strconvItoa(b.count)+"x in <2s): "+pattern)
		}
	}
	return warnings
}

func normalizeSQLPattern(sql string) string {
	if len(sql) < 12 {
		return ""
	}
	// Replace numeric literals and quoted strings with '?'
	var b []byte
	inSingle := false
	for i := 0; i < len(sql); i++ {
		ch := sql[i]
		if ch == '\'' {
			if !inSingle {
				b = append(b, '?')
			}
			inSingle = !inSingle
			continue
		}
		if inSingle {
			continue
		}
		if ch >= '0' && ch <= '9' {
			if len(b) == 0 || b[len(b)-1] != '?' {
				b = append(b, '?')
			}
			continue
		}
		b = append(b, ch)
	}
	return string(b)
}

func strconvItoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func (q *QueryLogStore) Clear() {
	q.mu.Lock()
	q.entries = q.entries[:0]
	q.mu.Unlock()
}

// gormLoggerAdapter wraps an existing GORM logger to capture SQL queries into QueryLogStore
// without interfering with the application's own logging.
type gormLoggerAdapter struct {
	inner  logger.Interface
	store  *QueryLogStore
	dbName string
}

func (l *gormLoggerAdapter) LogMode(level logger.LogLevel) logger.Interface {
	var nextInner logger.Interface
	if l.inner != nil {
		nextInner = l.inner.LogMode(level)
	}
	return &gormLoggerAdapter{
		inner:  nextInner,
		store:  l.store,
		dbName: l.dbName,
	}
}

func (l *gormLoggerAdapter) Info(ctx context.Context, msg string, data ...any) {
	if l.inner != nil {
		l.inner.Info(ctx, msg, data...)
	}
}

func (l *gormLoggerAdapter) Warn(ctx context.Context, msg string, data ...any) {
	if l.inner != nil {
		l.inner.Warn(ctx, msg, data...)
	}
}

func (l *gormLoggerAdapter) Error(ctx context.Context, msg string, data ...any) {
	if l.inner != nil {
		l.inner.Error(ctx, msg, data...)
	}
}

func (l *gormLoggerAdapter) Trace(ctx context.Context, begin time.Time, fc func() (sql string, rowsAffected int64), err error) {
	elapsed := time.Since(begin)
	sql, rows := fc()
	if l.store != nil && sql != "" {
		l.store.Add(l.dbName, sql, elapsed, rows, err)
	}
	if l.inner != nil {
		l.inner.Trace(ctx, begin, func() (string, int64) { return sql, rows }, err)
	}
}
