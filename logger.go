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
	Entries       []QueryLogEntry `json:"entries"`
	Total         int             `json:"total"`
	SlowCount     int             `json:"slowCount"`
	ErrorCount    int             `json:"errorCount"`
	AvgDurationMs float64         `json:"avgDurationMs"`
	SlowThreshold int64           `json:"slowThresholdMs"`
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

	return QueryLogsResponse{
		Entries:       out,
		Total:         n,
		SlowCount:     slowCount,
		ErrorCount:    errCount,
		AvgDurationMs: avg,
		SlowThreshold: q.slowThreshold.Milliseconds(),
	}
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
