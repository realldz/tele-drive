// Package logquery provides path-traversal-safe local log listing, streaming
// JSON/.gz log querying (compatible with NestJS AdminLogService), and real-time
// critical error slog interception for Transfer Nodes.
package logquery

import (
	"bufio"
	"cmp"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const (
	DefaultLimit = 100
	MaxLimit     = 5000
)

var (
	ErrInvalidFileName = errors.New("invalid log filename")
	ErrLogFileNotFound = errors.New("log file not found")
	ErrInvalidFilters  = errors.New("invalid log filters payload")
)

// LogKind categorizes a rotated log file by filename prefix.
type LogKind string

const (
	KindCombined LogKind = "combined"
	KindError    LogKind = "error"
	KindUnknown  LogKind = "unknown"
)

// LogFile describes a single .log or .gz file inside the node's log directory.
type LogFile struct {
	Name       string  `json:"name"`
	Kind       LogKind `json:"kind"`
	Compressed bool    `json:"compressed"`
	SizeBytes  int64   `json:"sizeBytes"`
	ModifiedAt string  `json:"modifiedAt"`
}

// LogEntry matches NestJS AdminLogEntry JSON structure.
type LogEntry struct {
	Timestamp string `json:"timestamp,omitempty"`
	Level     string `json:"level,omitempty"`
	Context   string `json:"context,omitempty"`
	Message   string `json:"message"`
	Stack     string `json:"stack,omitempty"`
	Ms        string `json:"ms,omitempty"`
	Raw       any    `json:"raw,omitempty"`
}

// FilterField enumerates fields supported by structured log filters.
type FilterField string

const (
	FieldTimestamp FilterField = "timestamp"
	FieldLevel     FilterField = "level"
	FieldContext   FilterField = "context"
	FieldMessage   FilterField = "message"
	FieldStack     FilterField = "stack"
	FieldRaw       FilterField = "raw"
)

// Filter represents a positive or negated case-insensitive substring predicate.
type Filter struct {
	Field   FilterField `json:"field"`
	Value   string      `json:"value"`
	Negated bool        `json:"negated"`
}

// ReadQuery mirrors NestJS ReadLogQueryDto for full-featured remote log queries.
type ReadQuery struct {
	File        string   `json:"file"`
	Limit       int      `json:"limit"`
	Level       string   `json:"level,omitempty"`
	Search      string   `json:"search,omitempty"`
	NewestFirst bool     `json:"newestFirst"`
	Filters     []Filter `json:"filters,omitempty"`
}

// ReadLogResult mirrors NestJS AdminLogService.readLogFile response payload.
type ReadLogResult struct {
	File       string     `json:"file"`
	Compressed bool       `json:"compressed"`
	Entries    []LogEntry `json:"entries"`
}

// ListLogFiles lists regular .log and .gz files in logDir sorted newest-modified first.
func ListLogFiles(logDir string) ([]LogFile, error) {
	dirEntries, err := os.ReadDir(logDir)
	if err != nil {
		return nil, err
	}

	out := make([]LogFile, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if !isAllowedExtension(name) {
			continue
		}
		info, err := os.Lstat(filepath.Join(logDir, name))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		out = append(out, LogFile{
			Name:       name,
			Kind:       detectLogKind(name),
			Compressed: strings.HasSuffix(name, ".gz"),
			SizeBytes:  info.Size(),
			ModifiedAt: info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z"),
		})
	}

	slices.SortFunc(out, func(a, b LogFile) int {
		if c := cmp.Compare(b.ModifiedAt, a.ModifiedAt); c != 0 {
			return c
		}
		return cmp.Compare(b.Name, a.Name)
	})
	return out, nil
}

// ReadLogEntries reads a .log or .gz file safely, applies filters, and returns the
// newest matching entries (newest first) up to limit.
func ReadLogEntries(logDir, fileName string, limit int, filters []Filter) ([]LogEntry, error) {
	res, err := ReadLogFile(logDir, ReadQuery{
		File:        fileName,
		Limit:       limit,
		NewestFirst: true,
		Filters:     filters,
	})
	if err != nil {
		return nil, err
	}
	return res.Entries, nil
}

// ReadLogFile executes a ReadQuery against logDir with path-traversal protection.
func ReadLogFile(logDir string, query ReadQuery) (*ReadLogResult, error) {
	absPath, compressed, err := resolveSafeLogPath(logDir, query.File)
	if err != nil {
		return nil, err
	}

	for _, f := range query.Filters {
		if !isValidFilterField(f.Field) {
			return nil, ErrInvalidFilters
		}
	}

	f, err := os.Open(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrLogFileNotFound
		}
		return nil, err
	}
	defer f.Close()

	var reader io.Reader = f
	if compressed {
		gz, err := gzip.NewReader(f)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		reader = gz
	}

	entries, err := collectEntries(reader, query)
	if err != nil {
		return nil, err
	}
	return &ReadLogResult{
		File:       query.File,
		Compressed: compressed,
		Entries:    entries,
	}, nil
}

func resolveSafeLogPath(logDir, fileName string) (string, bool, error) {
	if fileName == "" ||
		strings.ContainsRune(fileName, 0) ||
		strings.ContainsAny(fileName, `/\`) ||
		strings.Contains(fileName, "..") ||
		filepath.Base(fileName) != fileName ||
		!isAllowedExtension(fileName) {
		return "", false, ErrInvalidFileName
	}

	absDir, err := filepath.Abs(logDir)
	if err != nil {
		return "", false, err
	}
	absFile, err := filepath.Abs(filepath.Join(absDir, fileName))
	if err != nil {
		return "", false, ErrInvalidFileName
	}
	if filepath.Dir(absFile) != absDir {
		return "", false, ErrInvalidFileName
	}

	info, err := os.Lstat(absFile)
	if err != nil {
		if os.IsNotExist(err) {
			return "", false, ErrLogFileNotFound
		}
		return "", false, err
	}
	if !info.Mode().IsRegular() {
		return "", false, ErrInvalidFileName
	}
	return absFile, strings.HasSuffix(fileName, ".gz"), nil
}

func collectEntries(r io.Reader, query ReadQuery) ([]LogEntry, error) {
	limit := clampLimit(query.Limit)
	ring := make([]LogEntry, 0, min(limit, 256))
	head := 0
	full := false

	push := func(e LogEntry) {
		if len(ring) < limit {
			ring = append(ring, e)
			if len(ring) == limit {
				full = true
			}
			return
		}
		ring[head] = e
		head = (head + 1) % limit
	}

	br := bufio.NewReaderSize(r, 64*1024)
	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			if entry, ok := parseLogLine(line); ok && matchesQuery(&entry, &query) {
				push(entry)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
	}

	var ordered []LogEntry
	if !full {
		ordered = ring
	} else {
		ordered = make([]LogEntry, limit)
		n := copy(ordered, ring[head:])
		copy(ordered[n:], ring[:head])
	}

	if query.NewestFirst {
		slices.Reverse(ordered)
	}
	return ordered, nil
}

func clampLimit(limit int) int {
	if limit <= 0 {
		return DefaultLimit
	}
	if limit > MaxLimit {
		return MaxLimit
	}
	return limit
}

func detectLogKind(name string) LogKind {
	if strings.HasPrefix(name, "combined-") {
		return KindCombined
	}
	if strings.HasPrefix(name, "error-") {
		return KindError
	}
	return KindUnknown
}

func isAllowedExtension(name string) bool {
	return strings.HasSuffix(name, ".log") || strings.HasSuffix(name, ".gz")
}
