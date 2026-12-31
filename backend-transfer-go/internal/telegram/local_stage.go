package telegram

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	StageTierRAM  = "ram"
	StageTierDisk = "disk"

	stageSubdirPrefix = "stage-"
	stageCopyBufSize  = 64 * 1024
)

// LocalStageOptions configures the hybrid tmpfs RAM + disk staging tier.
type LocalStageOptions struct {
	RamDir           string
	RamMaxMb         int64 // 0 = elastic auto, >0 = elastic capped at MaxMb, <0 = disable RAM tier
	RamMinFreeMb     int64 // untouched free RAM reserve in MiB (e.g. 256)
	DiskDir          string
	MemAvailReader   MemAvailReader
	MemProbeCacheTTL time.Duration // optional TTL for custom MemAvailReader; defaults to 1s when MemAvailReader is nil
}

// StagedUpload represents a file staged onto a shared volume accessible by telegram-bot-api.
type StagedUpload struct {
	Path string
	Size int64
	Tier string

	subDir      string
	cleanupOnce sync.Once
	onCleanup   func()
}

// Cleanup removes the isolated stage-<hex> directory and releases any tracked RAM bytes.
func (s *StagedUpload) Cleanup() {
	if s == nil {
		return
	}
	s.cleanupOnce.Do(func() {
		if s.subDir != "" {
			_ = os.RemoveAll(s.subDir)
		}
		if s.onCleanup != nil {
			s.onCleanup()
		}
	})
}

// LocalUploadStager stages upload streams onto elastic tmpfs RAM with automatic
// disk spillover so telegram-bot-api can ingest files directly via file:// URIs.
type LocalUploadStager struct {
	ramDir         string
	diskDir        string
	ramMaxBytes    int64
	minFreeBytes   int64
	memAvailReader MemAvailReader
	logger         *slog.Logger

	activeRamBytes         atomic.Int64
	inFlightReservedExcess atomic.Int64

	// ramWriteHook is an optional test hook invoked before each RAM chunk write.
	ramWriteHook func(nextTotal int64) error
}

// NewLocalUploadStager initializes configured staging directories, sweeps stale
// stage-* subdirectories left from prior crashes, and returns nil if neither tier is usable.
func NewLocalUploadStager(opts LocalStageOptions, logger *slog.Logger) *LocalUploadStager {
	var (
		ramDir    string
		diskDir   string
		sweptRAM  int
		sweptDisk int
	)

	rawRamDir := strings.TrimSpace(opts.RamDir)
	if rawRamDir != "" && opts.RamMaxMb >= 0 {
		ramDir, sweptRAM = initStageDir(rawRamDir, logger, StageTierRAM)
	}

	rawDiskDir := strings.TrimSpace(opts.DiskDir)
	if rawDiskDir != "" {
		diskDir, sweptDisk = initStageDir(rawDiskDir, logger, StageTierDisk)
	}

	if ramDir == "" && diskDir == "" {
		return nil
	}

	var ramMaxBytes int64
	if opts.RamMaxMb > 0 {
		ramMaxBytes = opts.RamMaxMb * 1024 * 1024
	}
	minFreeBytes := max(int64(0), opts.RamMinFreeMb) * 1024 * 1024

	stager := &LocalUploadStager{
		ramDir:       ramDir,
		diskDir:      diskDir,
		ramMaxBytes:  ramMaxBytes,
		minFreeBytes: minFreeBytes,
		logger:       logger,
	}

	if opts.MemAvailReader == nil {
		ttl := opts.MemProbeCacheTTL
		if ttl <= 0 {
			ttl = time.Second
		}
		stager.memAvailReader = NewDeltaCachedMemAvailReader(ReadLinuxMemAvailable, ttl, stager.ActiveRamBytes)
	} else if opts.MemProbeCacheTTL > 0 {
		stager.memAvailReader = NewDeltaCachedMemAvailReader(opts.MemAvailReader, opts.MemProbeCacheTTL, stager.ActiveRamBytes)
	} else {
		stager.memAvailReader = opts.MemAvailReader
	}

	if logger != nil {
		logger.Info("telegram.local_stage.initialized",
			"ramDir", ramDir,
			"diskDir", diskDir,
			"ramMaxMb", opts.RamMaxMb,
			"ramMinFreeMb", max(int64(0), opts.RamMinFreeMb),
			"sweptRamDirs", sweptRAM,
			"sweptDiskDirs", sweptDisk,
		)
	}

	return stager
}

func (s *LocalUploadStager) ActiveRamBytes() int64 {
	return s.activeRamBytes.Load()
}

func (s *LocalUploadStager) ReservedExcessBytes() int64 {
	return s.inFlightReservedExcess.Load()
}

func (s *LocalUploadStager) singleFileCeiling() int64 {
	avail, ok := s.memAvailReader()
	_, ceiling := computeUsableStageRamBudget(
		avail,
		ok,
		s.minFreeBytes,
		s.ramMaxBytes,
		s.activeRamBytes.Load(),
		s.inFlightReservedExcess.Load(),
	)
	return ceiling
}

func (s *LocalUploadStager) dynamicStreamCeiling(initialCeiling, writtenSoFar int64) int64 {
	liveHeadroom := s.singleFileCeiling()
	return min(initialCeiling, writtenSoFar+liveHeadroom)
}

// Stage writes r into an isolated 0755 stage-<hex> directory with an explicit 0644 file
// so non-root telegram-bot-api (UID 101) can read files written by backend-transfer.
func (s *LocalUploadStager) Stage(ctx context.Context, r io.Reader, filename string, declaredSize int64) (*StagedUpload, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanName := sanitizeStageFilename(filename)

	if s.ramDir != "" {
		ceiling := s.singleFileCeiling()
		eligible := false
		if declaredSize > 0 {
			eligible = declaredSize <= ceiling
		} else {
			eligible = ceiling > 0
		}

		if eligible {
			return s.stageToRAM(ctx, r, cleanName, declaredSize, ceiling)
		}
		if s.diskDir == "" {
			return nil, fmt.Errorf("local stage: ram budget insufficient (declared=%d ceiling=%d) and no disk tier configured", declaredSize, ceiling)
		}
		if s.logger != nil {
			s.logger.Info("telegram.local_stage.disk_tier_selected",
				"filename", cleanName,
				"declaredSize", declaredSize,
				"ramCeilingBytes", ceiling,
				"activeRamBytes", s.activeRamBytes.Load(),
			)
		}
	}

	if s.diskDir == "" {
		return nil, errors.New("local stage: no usable staging directory configured")
	}
	return s.stageToDisk(ctx, r, cleanName)
}

func (s *LocalUploadStager) stageToDisk(ctx context.Context, r io.Reader, cleanName string) (*StagedUpload, error) {
	subDir, filePath, f, err := createStagedFile(s.diskDir, cleanName)
	if err != nil {
		return nil, err
	}

	written, copyErr := copyWithContext(ctx, f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.RemoveAll(subDir)
		if copyErr != nil {
			return nil, copyErr
		}
		return nil, closeErr
	}

	if s.logger != nil {
		s.logger.Debug("telegram.local_stage.staged", "tier", StageTierDisk, "filename", cleanName, "size", written)
	}
	return &StagedUpload{
		Path:   filePath,
		Size:   written,
		Tier:   StageTierDisk,
		subDir: subDir,
	}, nil
}

func initStageDir(dir string, logger *slog.Logger, tier string) (string, int) {
	cleanDir := filepath.Clean(dir)
	if err := os.MkdirAll(cleanDir, 0o755); err != nil {
		if logger != nil {
			logger.Warn("telegram.local_stage.dir_unavailable", "tier", tier, "dir", cleanDir, "error", err)
		}
		return "", 0
	}
	_ = os.Chmod(cleanDir, 0o755)

	swept := 0
	entries, err := os.ReadDir(cleanDir)
	if err == nil {
		for _, entry := range entries {
			if entry.IsDir() && strings.HasPrefix(entry.Name(), stageSubdirPrefix) {
				if rmErr := os.RemoveAll(filepath.Join(cleanDir, entry.Name())); rmErr == nil {
					swept++
				}
			}
		}
	}
	return cleanDir, swept
}

func createStagedFile(baseDir, cleanName string) (string, string, *os.File, error) {
	var randBytes [8]byte
	if _, err := rand.Read(randBytes[:]); err != nil {
		return "", "", nil, fmt.Errorf("generate stage dir id: %w", err)
	}
	subDir := filepath.Join(baseDir, stageSubdirPrefix+hex.EncodeToString(randBytes[:]))
	if err := os.Mkdir(subDir, 0o755); err != nil {
		return "", "", nil, fmt.Errorf("create stage subdir: %w", err)
	}
	if err := os.Chmod(subDir, 0o755); err != nil {
		_ = os.RemoveAll(subDir)
		return "", "", nil, fmt.Errorf("chmod stage subdir: %w", err)
	}

	filePath := filepath.Join(subDir, cleanName)
	f, err := os.OpenFile(filePath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		_ = os.RemoveAll(subDir)
		return "", "", nil, fmt.Errorf("create staged file: %w", err)
	}
	if err := os.Chmod(filePath, 0o644); err != nil {
		_ = f.Close()
		_ = os.RemoveAll(subDir)
		return "", "", nil, fmt.Errorf("chmod staged file: %w", err)
	}
	return subDir, filePath, f, nil
}

func sanitizeStageFilename(filename string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/")
	clean := filepath.Base(normalized)
	switch clean {
	case "", ".", "..", "/", "\\":
		return "chunk.bin"
	default:
		return clean
	}
}
