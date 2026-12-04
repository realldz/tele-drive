package logquery

import (
	"bytes"
	"compress/gzip"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestListAndReadLogEntries_PlainAndGzipWithFilters(t *testing.T) {
	dir := t.TempDir()

	plainContent := strings.Join([]string{
		`{"timestamp":"2026-12-04 01:00:01.000","level":"info","context":"RequestLoggingInterceptor","message":"GET /files/config 200"}`,
		`{"timestamp":"2026-12-04 01:00:02.000","level":"info","context":"UploadWorker","message":"chunk 0 uploaded"}`,
		`{"timestamp":"2026-12-04 01:00:03.000","level":"warn","context":"BotPool","message":"rate limit near threshold"}`,
		`{"timestamp":"2026-12-04 01:00:04.000","level":"error","context":"UploadWorker","message":"telegram 502 bad gateway","stack":"trace-line-1"}`,
		`plain unformatted panic output`,
	}, "\n") + "\n"

	plainPath := filepath.Join(dir, "combined-2026-12-04.log")
	if err := os.WriteFile(plainPath, []byte(plainContent), 0644); err != nil {
		t.Fatalf("write plain log: %v", err)
	}
	oldTime := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	newTime := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	_ = os.Chtimes(plainPath, newTime, newTime)

	// Write a .gz compressed error log and an ignored .txt file.
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	_, _ = gzw.Write([]byte(
		`{"timestamp":"2026-12-03 22:00:00.000","level":"error","context":"S3Put","message":"disk full"}` + "\n" +
			`{"timestamp":"2026-12-03 22:05:00.000","level":"error","context":"ZipWorker","message":"archive write failed"}` + "\n",
	))
	_ = gzw.Close()

	gzPath := filepath.Join(dir, "error-2026-12-03.log.gz")
	if err := os.WriteFile(gzPath, gzBuf.Bytes(), 0644); err != nil {
		t.Fatalf("write gz log: %v", err)
	}
	_ = os.Chtimes(gzPath, oldTime, oldTime)
	_ = os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("ignore me"), 0644)

	files, err := ListLogFiles(dir)
	if err != nil {
		t.Fatalf("ListLogFiles failed: %v", err)
	}
	if len(files) != 2 {
		t.Fatalf("len(files) = %d, want 2: %+v", len(files), files)
	}
	if files[0].Name != "combined-2026-12-04.log" || files[0].Kind != KindCombined || files[0].Compressed {
		t.Fatalf("unexpected first file: %+v", files[0])
	}
	if files[1].Name != "error-2026-12-03.log.gz" || files[1].Kind != KindError || !files[1].Compressed {
		t.Fatalf("unexpected second file: %+v", files[1])
	}

	// Read plain log excluding RequestLoggingInterceptor and plain unknown lines, limit=2 -> newest 2 first!
	entries, err := ReadLogEntries(dir, "combined-2026-12-04.log", 2, []Filter{
		{Field: FieldContext, Value: "RequestLoggingInterceptor", Negated: true},
		{Field: FieldLevel, Value: "unknown", Negated: true},
	})
	if err != nil {
		t.Fatalf("ReadLogEntries plain failed: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("len(entries) = %d, want 2: %+v", len(entries), entries)
	}
	// Newest matching entry must be first ("telegram 502 bad gateway"), followed by "rate limit near threshold".
	if entries[0].Message != "telegram 502 bad gateway" || entries[0].Stack != "trace-line-1" {
		t.Fatalf("entries[0] = %+v, want error entry", entries[0])
	}
	if entries[1].Message != "rate limit near threshold" {
		t.Fatalf("entries[1] = %+v, want warn entry", entries[1])
	}

	// Read compressed .gz log with positive context filter.
	gzEntries, err := ReadLogEntries(dir, "error-2026-12-03.log.gz", 10, []Filter{
		{Field: FieldContext, Value: "zipworker", Negated: false},
	})
	if err != nil {
		t.Fatalf("ReadLogEntries gz failed: %v", err)
	}
	if len(gzEntries) != 1 || gzEntries[0].Message != "archive write failed" {
		t.Fatalf("unexpected gz entries: %+v", gzEntries)
	}
}

func TestReadLogEntries_PathTraversalGuarded(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "combined-2026-12-04.log"), []byte("{}\n"), 0644)

	badNames := []string{
		"",
		"../secret.log",
		`..\secret.log`,
		"sub/combined.log",
		`sub\combined.log`,
		"..",
		"combined.txt",
		"combined.log\x00.txt",
	}
	for _, bad := range badNames {
		if _, err := ReadLogEntries(dir, bad, 10, nil); !errors.Is(err, ErrInvalidFileName) {
			t.Errorf("ReadLogEntries(%q) err = %v, want ErrInvalidFileName", bad, err)
		}
	}

	if _, err := ReadLogEntries(dir, "missing-2026-12-04.log", 10, nil); !errors.Is(err, ErrLogFileNotFound) {
		t.Fatalf("expected ErrLogFileNotFound, got %v", err)
	}
}

func TestParseQueryJSON_ArrayAndEnvelope(t *testing.T) {
	qArr, err := ParseQueryJSON("combined.log", 50, `[{"field":"message","value":"/files/config","negated":true}]`)
	if err != nil {
		t.Fatalf("ParseQueryJSON array failed: %v", err)
	}
	if len(qArr.Filters) != 1 || !qArr.Filters[0].Negated || !qArr.NewestFirst {
		t.Fatalf("unexpected parsed array query: %+v", qArr)
	}

	qObj, err := ParseQueryJSON("combined.log", 50, `{"level":"error","search":"502","newestFirst":false,"filters":[{"field":"context","value":"S3","negated":false}]}`)
	if err != nil {
		t.Fatalf("ParseQueryJSON object failed: %v", err)
	}
	if qObj.Level != "error" || qObj.Search != "502" || qObj.NewestFirst || len(qObj.Filters) != 1 {
		t.Fatalf("unexpected parsed object query: %+v", qObj)
	}

	if _, err := ParseQueryJSON("combined.log", 50, `[{"field":"invalid_field","value":"x"}]`); !errors.Is(err, ErrInvalidFilters) {
		t.Fatalf("expected ErrInvalidFilters on unknown field, got %v", err)
	}
}
