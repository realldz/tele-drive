package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/labstack/echo/v4"
)

func TestOpenLocalFileRange_ValidationAndTraversalRejection(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "telegram-bot-api")
	botDocsDir := filepath.Join(dataDir, "bot12345", "documents")
	if err := os.MkdirAll(botDocsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	siblingDir := dataDir + "-evil"
	if err := os.MkdirAll(siblingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	siblingSecret := filepath.Join(siblingDir, "secret.txt")
	_ = os.WriteFile(siblingSecret, []byte("top-secret"), 0o644)

	parentSecret := filepath.Join(filepath.Dir(dataDir), "outside.txt")
	_ = os.WriteFile(parentSecret, []byte("outside-secret"), 0o644)

	validFile := filepath.Join(botDocsDir, "file_42.dat")
	content := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
	if err := os.WriteFile(validFile, content, 0o644); err != nil {
		t.Fatal(err)
	}

	// Valid range read [10, 19] -> "ABCDEFGHIJ"
	rc, err := OpenLocalFileRange(dataDir, filepath.ToSlash(validFile), 10, 19)
	if err != nil {
		t.Fatalf("OpenLocalFileRange failed: %v", err)
	}
	got, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || string(got) != "ABCDEFGHIJ" {
		t.Fatalf("range read = %q (err=%v), want %q", string(got), err, "ABCDEFGHIJ")
	}

	// Reject relative paths, root directory itself, sibling prefix directory, and ".." traversal.
	invalidCases := []string{
		"",
		"documents/file_42.dat",
		"../outside.txt",
		dataDir,
		siblingSecret,
		parentSecret,
		filepath.ToSlash(dataDir) + "/../../outside.txt",
		filepath.ToSlash(dataDir) + "/bot12345/../../outside.txt",
	}
	for _, tc := range invalidCases {
		if _, ok := ResolveValidatedLocalPath(dataDir, tc); ok {
			t.Errorf("expected ResolveValidatedLocalPath to reject %q", tc)
		}
		if r, openErr := OpenLocalFileRange(dataDir, tc, 0, 3); openErr == nil {
			_ = r.Close()
			t.Errorf("expected OpenLocalFileRange to reject %q", tc)
		} else if !errors.Is(openErr, ErrInvalidLocalFilePath) {
			t.Errorf("expected ErrInvalidLocalFilePath for %q, got %v", tc, openErr)
		}
	}
}

func TestDownloader_DirectLocalVolumeRangeReadAndStaleCacheRefresh(t *testing.T) {
	ctx := context.Background()
	dataDir := filepath.Join(t.TempDir(), "telegram-data")
	botDocsDir := filepath.Join(dataDir, "bot500", "documents")
	if err := os.MkdirAll(botDocsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	fullContent := []byte("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
	localFile := filepath.Join(botDocsDir, "file_1.bin")
	if err := os.WriteFile(localFile, fullContent, 0o644); err != nil {
		t.Fatal(err)
	}

	var getFileCalls, httpFileDownloads atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getFile"):
			call := getFileCalls.Add(1)
			// Simulate TDLib re-populating evicted cache file when getFile is re-invoked.
			if call >= 2 {
				_ = os.WriteFile(localFile, fullContent, 0o644)
			}
			resp := map[string]any{
				"ok": true,
				"result": map[string]any{
					"file_id":   "tg_fid_local",
					"file_size": len(fullContent),
					"file_path": filepath.ToSlash(localFile),
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)

		case strings.Contains(r.URL.Path, "/file/bot"):
			httpFileDownloads.Add(1)
			http.Error(w, "HTTP download path should not be hit when local volume succeeds", http.StatusInternalServerError)

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	logger := slog.New(slog.NewTextHandler(&discardWriter{}, nil))
	tgClient := NewTelegramClient(srv.URL, "-1001", "", nil)
	tgClient.SetLocalIO(nil, dataDir, logger)
	_ = tgClient.ApplyBotSnapshot(ctx, "-1001", []BotSnapshot{
		{BotID: 500, Username: "LocalBot", Token: "500:tok", IsMain: true, IsUploadEnabled: true},
	})

	dl := NewDownloader(tgClient, nil, nil, logger, false, nil, nil, nil)
	info := &DownloadInfo{
		ID:             "rec-1",
		Filename:       "alphabet.bin",
		Size:           int64(len(fullContent)),
		MimeType:       "application/octet-stream",
		TelegramFileID: "tg_fid_local",
		BotID:          500,
	}

	// 1. Direct local Range read (bytes=4-11 -> "EFGHIJKL") with zero HTTP /file/ downloads.
	e := echo.New()
	req1 := httptest.NewRequest(http.MethodGet, "/files/rec-1/download", nil)
	req1.Header.Set("Range", "bytes=4-11")
	rec1 := httptest.NewRecorder()
	if err := dl.ServeDownload(e.NewContext(req1, rec1), info, "bytes=4-11", "inline", CacheScopePrivate); err != nil {
		t.Fatalf("ServeDownload 1 failed: %v", err)
	}
	if rec1.Code != http.StatusPartialContent || rec1.Body.String() != "EFGHIJKL" {
		t.Fatalf("unexpected response code=%d body=%q", rec1.Code, rec1.Body.String())
	}
	if getFileCalls.Load() != 1 || httpFileDownloads.Load() != 0 {
		t.Fatalf("expected 1 getFile and 0 HTTP downloads, got getFile=%d http=%d", getFileCalls.Load(), httpFileDownloads.Load())
	}

	// 2. Simulate TDLib 25h GC deleting localFile while Go's 50m fileLinkCache still holds it.
	if err := os.Remove(localFile); err != nil {
		t.Fatal(err)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/files/rec-1/download", nil)
	req2.Header.Set("Range", "bytes=26-35")
	rec2 := httptest.NewRecorder()
	if err := dl.ServeDownload(e.NewContext(req2, rec2), info, "bytes=26-35", "inline", CacheScopePrivate); err != nil {
		t.Fatalf("ServeDownload after TDLib GC failed: %v", err)
	}
	if rec2.Code != http.StatusPartialContent || rec2.Body.String() != "0123456789" {
		t.Fatalf("unexpected refreshed response code=%d body=%q", rec2.Code, rec2.Body.String())
	}
	if getFileCalls.Load() != 2 || httpFileDownloads.Load() != 0 {
		t.Fatalf("expected cache invalidation + 1 getFile re-resolve and 0 HTTP downloads, got getFile=%d http=%d",
			getFileCalls.Load(), httpFileDownloads.Load())
	}
}

func TestDownloader_FallbackToHTTPAndRejectTraversalFromGetFile(t *testing.T) {
	ctx := context.Background()
	dataDir := filepath.Join(t.TempDir(), "telegram-data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideSecret := filepath.Join(filepath.Dir(dataDir), "host-secret.txt")
	_ = os.WriteFile(outsideSecret, []byte("DO_NOT_READ_ME"), 0o644)

	httpBody := []byte("HTTP-FALLBACK-PAYLOAD-0123456789")
	var httpRangeHits atomic.Int32
	var returnTraversal atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getFile"):
			// Either return a non-existent path inside dataDir (unmounted volume scenario)
			// or a traversal path escaping dataDir.
			fp := filepath.ToSlash(filepath.Join(dataDir, "unmounted", "missing.dat"))
			if returnTraversal.Load() {
				fp = filepath.ToSlash(dataDir) + "/../host-secret.txt"
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"ok":true,"result":{"file_id":"fid","file_size":%d,"file_path":%q}}`, len(httpBody), fp)

		case strings.Contains(r.URL.Path, "/file/bot"):
			httpRangeHits.Add(1)
			rng := r.Header.Get("Range")
			start, end := 0, len(httpBody)-1
			if strings.HasPrefix(rng, "bytes=") {
				parts := strings.Split(strings.TrimPrefix(rng, "bytes="), "-")
				start, _ = strconv.Atoi(parts[0])
				end, _ = strconv.Atoi(parts[1])
				w.WriteHeader(http.StatusPartialContent)
			}
			_, _ = w.Write(httpBody[start : end+1])

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	logger := slog.New(slog.NewTextHandler(&discardWriter{}, nil))
	tgClient := NewTelegramClient(srv.URL, "-1001", "", nil)
	tgClient.SetLocalIO(nil, dataDir, logger)
	_ = tgClient.ApplyBotSnapshot(ctx, "-1001", []BotSnapshot{
		{BotID: 700, Username: "FallbackBot", Token: "700:tok", IsMain: true, IsUploadEnabled: true},
	})
	dl := NewDownloader(tgClient, nil, nil, logger, false, nil, nil, nil)

	// 1. Unmounted volume (local file missing even after re-resolve) -> falls back to HTTP Range.
	var buf bytes.Buffer
	chunkedInfo := &DownloadInfo{
		ID:        "chunked-1",
		Filename:  "chunked.bin",
		Size:      int64(len(httpBody)),
		IsChunked: true,
		Chunks: []ChunkInfo{
			{ID: "c0", TelegramFileID: "fid_unmounted", BotID: 700, Size: int64(len(httpBody))},
		},
	}
	if err := dl.streamChunked(ctx, &buf, chunkedInfo, 5, 12); err != nil {
		t.Fatalf("streamChunked HTTP fallback failed: %v", err)
	}
	if buf.String() != "FALLBACK" || httpRangeHits.Load() != 1 {
		t.Fatalf("expected HTTP fallback body %q, got %q (hits=%d)", "FALLBACK", buf.String(), httpRangeHits.Load())
	}

	// 2. Malicious/traversal file_path from getFile -> LocalPath rejected (""), never reads outsideSecret!
	returnTraversal.Store(true)
	target, err := tgClient.ResolveFileTarget(ctx, "fid_traversal", 700)
	if err != nil {
		t.Fatalf("ResolveFileTarget failed: %v", err)
	}
	if target.LocalPath != "" {
		t.Fatalf("expected empty LocalPath for traversal file_path, got %q", target.LocalPath)
	}
}
