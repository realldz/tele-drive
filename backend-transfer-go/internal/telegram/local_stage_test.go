package telegram

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMeminfoParsingAndCache(t *testing.T) {
	dir := t.TempDir()
	procFile := filepath.Join(dir, "meminfo")
	cgV2Max := filepath.Join(dir, "memory.max")
	cgV2Cur := filepath.Join(dir, "memory.current")
	cgV1Lim := filepath.Join(dir, "memory.limit_in_bytes")
	cgV1Use := filepath.Join(dir, "memory.usage_in_bytes")

	// Host reports 2048 MiB available; cgroup v2 reports 1024 - 256 = 768 MiB available.
	_ = os.WriteFile(procFile, []byte("MemTotal: 4194304 kB\nMemAvailable: 2097152 kB\n"), 0o644)
	_ = os.WriteFile(cgV2Max, []byte("1073741824\n"), 0o644)
	_ = os.WriteFile(cgV2Cur, []byte("268435456\n"), 0o644)

	avail, ok := readLinuxMemAvailableFromPaths(procFile, cgV2Max, cgV2Cur, cgV1Lim, cgV1Use)
	if !ok || avail != 768*1024*1024 {
		t.Fatalf("expected min(host, cgroupV2) = 768 MiB, got avail=%d ok=%v", avail, ok)
	}

	// Cgroup v2 "max" falls back to cgroup v1 finite limit (512 - 128 = 384 MiB).
	_ = os.WriteFile(cgV2Max, []byte("max\n"), 0o644)
	_ = os.WriteFile(cgV1Lim, []byte("536870912\n"), 0o644)
	_ = os.WriteFile(cgV1Use, []byte("134217728\n"), 0o644)

	avail, ok = readLinuxMemAvailableFromPaths(procFile, cgV2Max, cgV2Cur, cgV1Lim, cgV1Use)
	if !ok || avail != 384*1024*1024 {
		t.Fatalf("expected cgroupV1 fallback = 384 MiB, got avail=%d ok=%v", avail, ok)
	}

	// Cgroup v1 unlimited sentinel falls back to host MemAvailable (2048 MiB).
	_ = os.WriteFile(cgV1Lim, []byte("9223372036854771712\n"), 0o644)
	avail, ok = readLinuxMemAvailableFromPaths(procFile, cgV2Max, cgV2Cur, cgV1Lim, cgV1Use)
	if !ok || avail != 2048*1024*1024 {
		t.Fatalf("expected host 2048 MiB when cgroups unlimited, got avail=%d ok=%v", avail, ok)
	}

	// Verify TTL probe cache avoids redundant calls within TTL.
	var calls atomic.Int32
	cached := NewCachedMemAvailReader(func() (int64, bool) {
		n := calls.Add(1)
		return int64(n) * 1024, true
	}, 50*time.Millisecond)

	v1, _ := cached()
	v2, _ := cached()
	if v1 != v2 || calls.Load() != 1 {
		t.Fatalf("expected cached value within TTL, v1=%d v2=%d calls=%d", v1, v2, calls.Load())
	}
	time.Sleep(65 * time.Millisecond)
	v3, _ := cached()
	if v3 == v1 || calls.Load() != 2 {
		t.Fatalf("expected cache refresh after TTL, v1=%d v3=%d calls=%d", v1, v3, calls.Load())
	}
}

func TestLocalUploadStager_ElasticSizingPermissionsAndSweep(t *testing.T) {
	const mib = 1024 * 1024
	ramDir := filepath.Join(t.TempDir(), "ram")
	diskDir := filepath.Join(t.TempDir(), "disk")

	// Pre-populate stale crash directories to verify startup sweep.
	staleDir := filepath.Join(ramDir, "stage-deadbeef")
	keepFile := filepath.Join(ramDir, "keep.txt")
	if err := os.MkdirAll(staleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(staleDir, "orphan.bin"), []byte("stale"), 0o644)
	_ = os.WriteFile(keepFile, []byte("keep"), 0o644)

	var freeRAM atomic.Int64
	freeRAM.Store(1024 * mib) // 1 GiB free -> (1024-256)/2 = 384 MiB usable

	logger := slog.New(slog.NewTextHandler(&discardWriter{}, nil))
	stager := NewLocalUploadStager(LocalStageOptions{
		RamDir:       ramDir,
		RamMaxMb:     0,
		RamMinFreeMb: 256,
		DiskDir:      diskDir,
		MemAvailReader: func() (int64, bool) {
			return freeRAM.Load(), true
		},
	}, logger)
	if stager == nil {
		t.Fatal("expected non-nil stager")
	}

	if _, err := os.Stat(staleDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale stage-* dir to be swept, err=%v", err)
	}
	if _, err := os.Stat(keepFile); err != nil {
		t.Fatalf("expected non-stage file to remain untouched: %v", err)
	}

	// 1. High free RAM -> stages to RAM tier with world-readable 0644 permissions.
	payload := []byte("elastic-ram-staged-payload")
	staged, err := stager.Stage(context.Background(), bytes.NewReader(payload), "../nested/part001.bin", int64(len(payload)))
	if err != nil {
		t.Fatalf("Stage to RAM failed: %v", err)
	}
	if staged.Tier != StageTierRAM {
		t.Fatalf("expected tier=%q, got %q", StageTierRAM, staged.Tier)
	}
	if filepath.Base(staged.Path) != "part001.bin" {
		t.Fatalf("expected sanitized basename part001.bin, got %q", filepath.Base(staged.Path))
	}
	if stager.ActiveRamBytes() != int64(len(payload)) {
		t.Fatalf("ActiveRamBytes = %d, want %d", stager.ActiveRamBytes(), len(payload))
	}

	st, err := os.Stat(staged.Path)
	if err != nil {
		t.Fatalf("stat staged file: %v", err)
	}
	if st.Mode().Perm()&0o444 != 0o444 {
		t.Fatalf("staged file must be world-readable for UID 101, perm=%o", st.Mode().Perm())
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o644 {
		t.Fatalf("expected exact 0644 perm on unix, got %o", st.Mode().Perm())
	}

	// Idempotent Cleanup removes directory and releases activeRamBytes exactly once.
	staged.Cleanup()
	staged.Cleanup()
	if stager.ActiveRamBytes() != 0 {
		t.Fatalf("ActiveRamBytes after Cleanup = %d, want 0", stager.ActiveRamBytes())
	}
	if _, err := os.Stat(filepath.Dir(staged.Path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stage subdir removed after Cleanup, err=%v", err)
	}

	// 2. Single-stream file > 512 MiB declared size bypasses RAM directly to Disk even with 4 GiB free.
	freeRAM.Store(4096 * mib)
	giantStaged, err := stager.Stage(context.Background(), bytes.NewReader(payload), "giant.bin", 600*mib)
	if err != nil {
		t.Fatalf("Stage giant declared file failed: %v", err)
	}
	defer giantStaged.Cleanup()
	if giantStaged.Tier != StageTierDisk {
		t.Fatalf("expected >512MiB declared upload to select disk tier, got %q", giantStaged.Tier)
	}

	// 3. Low free RAM below minFreeMb (200 MiB < 256 MiB reserve) -> Disk tier directly.
	freeRAM.Store(200 * mib)
	lowRamStaged, err := stager.Stage(context.Background(), bytes.NewReader(payload), "lowram.bin", int64(len(payload)))
	if err != nil {
		t.Fatalf("Stage under low RAM failed: %v", err)
	}
	defer lowRamStaged.Cleanup()
	if lowRamStaged.Tier != StageTierDisk {
		t.Fatalf("expected low RAM upload to spill directly to disk tier, got %q", lowRamStaged.Tier)
	}
}

func TestLocalUploadStager_MidStreamSpilloverToDisk(t *testing.T) {
	const mib = 1024 * 1024
	ramDir := filepath.Join(t.TempDir(), "ram")
	diskDir := filepath.Join(t.TempDir(), "disk")

	// Free RAM = 258 MiB, minFree = 256 MiB -> usable elastic budget = (258-256)/2 = 1 MiB.
	// Stream 2.5 MiB with declaredSize = -1 (unknown size) -> must start in RAM and spill mid-stream to Disk!
	stager := NewLocalUploadStager(LocalStageOptions{
		RamDir:       ramDir,
		RamMaxMb:     0,
		RamMinFreeMb: 256,
		DiskDir:      diskDir,
		MemAvailReader: func() (int64, bool) {
			return 258 * mib, true
		},
	}, slog.New(slog.NewTextHandler(&discardWriter{}, nil)))

	original := make([]byte, 2*mib+512*1024)
	if _, err := rand.Read(original); err != nil {
		t.Fatal(err)
	}

	staged, err := stager.Stage(context.Background(), bytes.NewReader(original), "unknown-stream.bin", -1)
	if err != nil {
		t.Fatalf("mid-stream spillover Stage failed: %v", err)
	}
	defer staged.Cleanup()

	if staged.Tier != StageTierDisk {
		t.Fatalf("expected spilled upload tier=%q, got %q", StageTierDisk, staged.Tier)
	}
	if stager.ActiveRamBytes() != 0 {
		t.Fatalf("expected RAM accounting freed immediately on spillover, got %d", stager.ActiveRamBytes())
	}
	ramEntries, _ := os.ReadDir(ramDir)
	if len(ramEntries) != 0 {
		t.Fatalf("expected RAM dir empty immediately after spillover, entries=%d", len(ramEntries))
	}

	diskBytes, err := os.ReadFile(staged.Path)
	if err != nil {
		t.Fatalf("read spilled disk file: %v", err)
	}
	if !bytes.Equal(diskBytes, original) {
		t.Fatalf("spilled disk file bytes mismatch (got %d bytes, want %d)", len(diskBytes), len(original))
	}

	// Also test mid-stream ENOSPC / write error spillover when declaredSize > 0.
	stagerWriteErr := NewLocalUploadStager(LocalStageOptions{
		RamDir:       ramDir,
		RamMaxMb:     64,
		RamMinFreeMb: 0,
		DiskDir:      diskDir,
		MemAvailReader: func() (int64, bool) {
			return 2048 * mib, true
		},
	}, nil)
	stagerWriteErr.ramWriteHook = func(nextTotal int64) error {
		if nextTotal > 128*1024 {
			return errors.New("write: no space left on device")
		}
		return nil
	}

	spilledOnErr, err := stagerWriteErr.Stage(context.Background(), bytes.NewReader(original), "enospc.bin", int64(len(original)))
	if err != nil {
		t.Fatalf("ENOSPC spillover failed: %v", err)
	}
	defer spilledOnErr.Cleanup()
	if spilledOnErr.Tier != StageTierDisk || stagerWriteErr.ActiveRamBytes() != 0 {
		t.Fatalf("expected disk tier and 0 active RAM after ENOSPC spillover, tier=%s ram=%d", spilledOnErr.Tier, stagerWriteErr.ActiveRamBytes())
	}
	gotErrSpill, _ := os.ReadFile(spilledOnErr.Path)
	if !bytes.Equal(gotErrSpill, original) {
		t.Fatal("ENOSPC spilled payload mismatch")
	}
}

func TestTelegramClient_FileURIUploadRetryAndMultipartFallback(t *testing.T) {
	ctx := context.Background()
	payload := []byte("local-file-uri-document-content-0123456789")

	t.Run("json_file_uri_with_429_retry", func(t *testing.T) {
		var sendCalls atomic.Int32
		var observedPath string

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.HasSuffix(r.URL.Path, "/sendDocument") {
				call := sendCalls.Add(1)
				ct := r.Header.Get("Content-Type")
				if !strings.HasPrefix(ct, "application/json") {
					t.Errorf("expected application/json, got %q", ct)
				}
				var body map[string]string
				_ = json.NewDecoder(r.Body).Decode(&body)
				if !strings.HasPrefix(body["document"], "file://") {
					t.Errorf("expected file:// document URI, got %q", body["document"])
				}
				localPath := filepath.FromSlash(strings.TrimPrefix(body["document"], "file://"))
				observedPath = localPath
				onDisk, err := os.ReadFile(localPath)
				if err != nil || !bytes.Equal(onDisk, payload) {
					t.Errorf("staged file unreadable during request (call=%d): err=%v", call, err)
				}

				if call == 1 {
					w.WriteHeader(http.StatusTooManyRequests)
					_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":0}}`))
					return
				}
				_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":777,"document":{"file_id":"local_fid_1","file_name":"chunk.part001","file_size":42}}}`))
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer srv.Close()

		stager := NewLocalUploadStager(LocalStageOptions{
			RamDir:       filepath.Join(t.TempDir(), "ram"),
			DiskDir:      filepath.Join(t.TempDir(), "disk"),
			RamMinFreeMb: 64,
			MemAvailReader: func() (int64, bool) {
				return 1024 * 1024 * 1024, true
			},
		}, nil)

		client := NewTelegramClient(srv.URL, "-100555", "", nil)
		client.retryBaseDelay = 10 * time.Millisecond
		client.SetLocalIO(stager, "", nil)
		_ = client.ApplyBotSnapshot(ctx, "-100555", []BotSnapshot{
			{BotID: 101, Username: "Bot1", Token: "101:tok", IsMain: true, IsUploadEnabled: true},
		})

		fid, mid, bid, err := client.UploadFile(ctx, bytes.NewReader(payload), "chunk.part001", int64(len(payload)))
		if err != nil {
			t.Fatalf("UploadFile failed: %v", err)
		}
		if fid != "local_fid_1" || mid != 777 || bid != 101 || sendCalls.Load() != 2 {
			t.Fatalf("unexpected result fid=%s mid=%d bid=%d calls=%d", fid, mid, bid, sendCalls.Load())
		}
		if _, err := os.Stat(observedPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected staged file cleaned up after UploadFile, err=%v", err)
		}
	})

	t.Run("fallback_to_multipart_on_400_file_uri_rejection", func(t *testing.T) {
		var jsonAttempts, multipartAttempts atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			ct := r.Header.Get("Content-Type")
			if strings.HasPrefix(ct, "application/json") {
				jsonAttempts.Add(1)
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: wrong file identifier/HTTP URL specified"}`))
				return
			}
			if strings.HasPrefix(ct, "multipart/form-data") {
				multipartAttempts.Add(1)
				if err := r.ParseMultipartForm(10 << 20); err != nil {
					t.Errorf("ParseMultipartForm: %v", err)
				}
				f, hdr, err := r.FormFile("document")
				if err != nil {
					t.Errorf("FormFile: %v", err)
				}
				defer f.Close()
				got, _ := io.ReadAll(f)
				if !bytes.Equal(got, payload) || hdr.Filename != "fallback.bin" {
					t.Errorf("multipart mismatch: file=%q len=%d", hdr.Filename, len(got))
				}
				_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":888,"document":{"file_id":"fallback_fid","file_name":"fallback.bin","file_size":42}}}`))
				return
			}
			w.WriteHeader(http.StatusBadRequest)
		}))
		defer srv.Close()

		stager := NewLocalUploadStager(LocalStageOptions{
			DiskDir: filepath.Join(t.TempDir(), "disk"),
		}, nil)
		client := NewTelegramClient(srv.URL, "-100555", "", nil)
		client.SetLocalIO(stager, "", slog.New(slog.NewTextHandler(&discardWriter{}, nil)))
		_ = client.ApplyBotSnapshot(ctx, "-100555", []BotSnapshot{
			{BotID: 202, Username: "Bot2", Token: "202:tok", IsMain: true, IsUploadEnabled: true},
		})

		fid, mid, _, err := client.UploadFile(ctx, bytes.NewReader(payload), "fallback.bin", int64(len(payload)))
		if err != nil {
			t.Fatalf("UploadFile fallback failed: %v", err)
		}
		if fid != "fallback_fid" || mid != 888 || jsonAttempts.Load() != 1 || multipartAttempts.Load() != 1 {
			t.Fatalf("unexpected fallback counts: fid=%s mid=%d json=%d mp=%d",
				fid, mid, jsonAttempts.Load(), multipartAttempts.Load())
		}
	})
}

func TestLocalUploadStager_IntraSecondBurstRespectsMinFreeWithCachedProbe(t *testing.T) {
	const mib = 1024 * 1024
	var probeCalls atomic.Int32

	// Snapshot reports 260 MiB available once (cached for 5s), minFree = 256 MiB ->
	// initial usable headroom = (260 - 256) / 2 = 2 MiB.
	// Back-to-back 1.8 MiB uploads within the cached TTL window:
	// - First 1.8 MiB upload fits in RAM (1.8 <= 2.0 MiB); activeRamBytes becomes 1.8 MiB.
	// - Second 1.8 MiB upload arrives before cache expires: delta-adjusted avail is
	//   260 - 1.8 = 258.2 MiB -> usable headroom = (258.2 - 256) / 2 = 1.1 MiB < 1.8 MiB,
	//   so it must spill to Disk without calling the underlying probe a second time!
	stager := NewLocalUploadStager(LocalStageOptions{
		RamDir:           filepath.Join(t.TempDir(), "ram"),
		DiskDir:          filepath.Join(t.TempDir(), "disk"),
		RamMaxMb:         0,
		RamMinFreeMb:     256,
		MemProbeCacheTTL: 5 * time.Second,
		MemAvailReader: func() (int64, bool) {
			probeCalls.Add(1)
			return 260 * mib, true
		},
	}, nil)

	chunk := bytes.Repeat([]byte("A"), int(1800*1024)) // ~1.76 MiB

	s1, err := stager.Stage(context.Background(), bytes.NewReader(chunk), "burst1.bin", int64(len(chunk)))
	if err != nil {
		t.Fatalf("Stage 1 failed: %v", err)
	}
	defer s1.Cleanup()
	if s1.Tier != StageTierRAM {
		t.Fatalf("expected burst1 in RAM tier, got %q", s1.Tier)
	}

	s2, err := stager.Stage(context.Background(), bytes.NewReader(chunk), "burst2.bin", int64(len(chunk)))
	if err != nil {
		t.Fatalf("Stage 2 failed: %v", err)
	}
	defer s2.Cleanup()
	if s2.Tier != StageTierDisk {
		t.Fatalf("expected burst2 within cached TTL to spill to disk tier, got %q", s2.Tier)
	}

	// Unknown-size stream (declaredSize = -1) of 1.8 MiB during the same cached burst
	// also spills mid-stream to disk once remaining 1.1 MiB headroom is crossed!
	s3, err := stager.Stage(context.Background(), bytes.NewReader(chunk), "burst3-unknown.bin", -1)
	if err != nil {
		t.Fatalf("Stage 3 failed: %v", err)
	}
	defer s3.Cleanup()
	if s3.Tier != StageTierDisk {
		t.Fatalf("expected burst3 unknown-size stream to spill mid-stream to disk, got %q", s3.Tier)
	}

	if probeCalls.Load() != 1 {
		t.Fatalf("expected cached probe to execute only once during TTL window, got %d", probeCalls.Load())
	}
}
