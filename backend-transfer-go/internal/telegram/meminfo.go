package telegram

import (
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MaxSingleFileStageRamBytes caps any single staged upload in RAM at 512 MiB
	// so large single-stream S3 PutObject uploads go directly to disk instead of
	// starving concurrent chunk uploads.
	MaxSingleFileStageRamBytes int64 = 512 * 1024 * 1024

	// FallbackStageRamCapBytes is used when MemAvailReader cannot probe live RAM
	// (e.g. non-Linux dev hosts without a mock) and RamMaxMb == 0.
	FallbackStageRamCapBytes int64 = 256 * 1024 * 1024

	// cgroupUnlimitedThreshold filters out kernel "no limit" sentinels such as
	// cgroup v1's 0x7ffffffffffff000 (~8 EiB).
	cgroupUnlimitedThreshold int64 = 1 << 60
)

// MemAvailReader returns currently available memory in bytes and true when
// supported by the runtime environment.
type MemAvailReader func() (availBytes int64, ok bool)

// ReadLinuxMemAvailable reads available memory from Linux /proc/meminfo and
// cgroup v2/v1 limits using pure stdlib file reads (no CGO or OS-locked syscalls).
func ReadLinuxMemAvailable() (int64, bool) {
	return readLinuxMemAvailableFromPaths(
		"/proc/meminfo",
		"/sys/fs/cgroup/memory.max",
		"/sys/fs/cgroup/memory.current",
		"/sys/fs/cgroup/memory/memory.limit_in_bytes",
		"/sys/fs/cgroup/memory/memory.usage_in_bytes",
	)
}

// NewCachedMemAvailReader wraps a MemAvailReader with a short TTL cache (~1s)
// to avoid redundant /proc and /sys reads under concurrent chunk bursts.
func NewCachedMemAvailReader(reader MemAvailReader, ttl time.Duration) MemAvailReader {
	return NewDeltaCachedMemAvailReader(reader, ttl, nil)
}

// NewDeltaCachedMemAvailReader wraps a MemAvailReader with a TTL cache that also
// subtracts any positive increase in active staged RAM bytes since the probe
// snapshot was taken, preventing sub-second upload bursts within a cached TTL
// window from over-allocating tmpfs below minFreeBytes.
func NewDeltaCachedMemAvailReader(
	reader MemAvailReader,
	ttl time.Duration,
	activeRamBytesFn func() int64,
) MemAvailReader {
	if reader == nil {
		reader = ReadLinuxMemAvailable
	}
	if ttl <= 0 {
		return reader
	}

	var (
		mu               sync.Mutex
		cachedAvail      int64
		cachedOK         bool
		activeRamAtProbe int64
		expiresAt        time.Time
	)

	return func() (int64, bool) {
		now := time.Now()
		mu.Lock()
		defer mu.Unlock()

		if !expiresAt.IsZero() && now.Before(expiresAt) {
			if !cachedOK || activeRamBytesFn == nil {
				return cachedAvail, cachedOK
			}
			delta := max(int64(0), activeRamBytesFn()-activeRamAtProbe)
			return max(int64(0), cachedAvail-delta), true
		}

		if activeRamBytesFn != nil {
			activeRamAtProbe = max(int64(0), activeRamBytesFn())
		}
		cachedAvail, cachedOK = reader()
		expiresAt = now.Add(ttl)
		return cachedAvail, cachedOK
	}
}

func readLinuxMemAvailableFromPaths(
	procMeminfoPath string,
	cgV2MaxPath, cgV2CurrentPath string,
	cgV1LimitPath, cgV1UsagePath string,
) (int64, bool) {
	hostAvail, hostOK := parseProcMemAvailable(procMeminfoPath)

	cgAvail, cgOK := parseCgroupAvailable(cgV2MaxPath, cgV2CurrentPath)
	if !cgOK {
		cgAvail, cgOK = parseCgroupAvailable(cgV1LimitPath, cgV1UsagePath)
	}

	switch {
	case hostOK && cgOK:
		return min(hostAvail, cgAvail), true
	case hostOK:
		return hostAvail, true
	case cgOK:
		return cgAvail, true
	default:
		return 0, false
	}
}

func parseProcMemAvailable(path string) (int64, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}

	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "MemAvailable:") {
			continue
		}
		fields := strings.Fields(strings.TrimPrefix(line, "MemAvailable:"))
		if len(fields) == 0 {
			return 0, false
		}
		val, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil || val < 0 {
			return 0, false
		}
		if len(fields) >= 2 && strings.EqualFold(fields[1], "b") {
			return val, true
		}
		if val > math.MaxInt64/1024 {
			return 0, false
		}
		return val * 1024, true
	}
	return 0, false
}

func parseCgroupAvailable(limitPath, currentPath string) (int64, bool) {
	limitRaw, err := os.ReadFile(limitPath)
	if err != nil {
		return 0, false
	}
	limitStr := strings.TrimSpace(string(limitRaw))
	if limitStr == "" || strings.EqualFold(limitStr, "max") {
		return 0, false
	}
	limitBytes, err := strconv.ParseInt(limitStr, 10, 64)
	if err != nil || limitBytes <= 0 || limitBytes >= cgroupUnlimitedThreshold {
		return 0, false
	}

	curRaw, err := os.ReadFile(currentPath)
	if err != nil {
		return 0, false
	}
	curBytes, err := strconv.ParseInt(strings.TrimSpace(string(curRaw)), 10, 64)
	if err != nil || curBytes < 0 {
		return 0, false
	}
	if curBytes >= limitBytes {
		return 0, true
	}
	return limitBytes - curBytes, true
}

// computeUsableStageRamBudget calculates total elastic RAM headroom and the
// per-file RAM ceiling given live memory availability and in-flight counters.
func computeUsableStageRamBudget(
	availBytes int64,
	availOK bool,
	minFreeBytes int64,
	maxBytes int64,
	activeRamBytes int64,
	reservedExcessBytes int64,
) (usableBudget int64, singleFileCeiling int64) {
	activeRamBytes = max(0, activeRamBytes)
	reservedExcessBytes = max(0, reservedExcessBytes)
	minFreeBytes = max(0, minFreeBytes)

	if availOK {
		effectiveAvail := max(0, availBytes-reservedExcessBytes)
		usableBudget = max(0, (effectiveAvail-minFreeBytes)/2)
		if maxBytes > 0 {
			maxRemaining := max(0, maxBytes-(activeRamBytes+reservedExcessBytes))
			usableBudget = min(usableBudget, maxRemaining)
		}
	} else {
		capBytes := FallbackStageRamCapBytes
		if maxBytes > 0 {
			capBytes = maxBytes
		}
		usableBudget = max(0, capBytes-(activeRamBytes+reservedExcessBytes))
	}

	singleFileCeiling = min(MaxSingleFileStageRamBytes, usableBudget)
	return usableBudget, singleFileCeiling
}
