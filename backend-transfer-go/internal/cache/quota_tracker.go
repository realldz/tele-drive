package cache

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// QuotaTracker enforces user daily, guest IP daily, and per-file 24h download/bandwidth
// limits in memory using a cache-aside singleflight gRPC seed strategy.
type QuotaTracker struct {
	mu       sync.Mutex
	daily    map[string]*dailyQuotaState
	files    map[string]*fileQuotaState
	fetcher  QuotaFetcher
	dailyTTL time.Duration
	fileTTL  time.Duration
	nowFn    func() time.Time
	logger   *slog.Logger
	sfGroup  singleflight.Group
}

// NewQuotaTracker builds a QuotaTracker with sensible default TTLs.
func NewQuotaTracker(fetcher QuotaFetcher, logger *slog.Logger) *QuotaTracker {
	return NewQuotaTrackerWithOptions(fetcher, logger, QuotaTrackerOptions{})
}

// NewQuotaTrackerWithOptions builds a QuotaTracker with explicit options.
func NewQuotaTrackerWithOptions(fetcher QuotaFetcher, logger *slog.Logger, opts QuotaTrackerOptions) *QuotaTracker {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	dailyTTL := opts.DailyTTL
	if dailyTTL <= 0 {
		dailyTTL = DefaultQuotaTTL
	}
	fileTTL := opts.FileTTL
	if fileTTL <= 0 {
		fileTTL = DefaultFileQuotaTTL
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	return &QuotaTracker{
		daily:    make(map[string]*dailyQuotaState),
		files:    make(map[string]*fileQuotaState),
		fetcher:  fetcher,
		dailyTTL: dailyTTL,
		fileTTL:  fileTTL,
		nowFn:    nowFn,
		logger:   logger,
	}
}

// CheckAndLock reserves bandwidth assuming a full download (countDownload = true).
func (q *QuotaTracker) CheckAndLock(ctx context.Context, userID, ip, fileID string, estimatedBytes int64) QuotaDecision {
	return q.CheckAndReserve(ctx, userID, ip, fileID, estimatedBytes, true)
}

// CheckAndReserve enforces per-file and daily user/guest limits and atomically
// reserves estimatedBytes (and +1 download when countDownload is true) in memory.
func (q *QuotaTracker) CheckAndReserve(
	ctx context.Context,
	userID, ip, fileID string,
	estimatedBytes int64,
	countDownload bool,
) QuotaDecision {
	isGuest := userID == ""
	if isGuest && ip == "" {
		return QuotaDecision{Allowed: true}
	}

	dailyKey := UserQuotaKey(userID)
	if isGuest {
		dailyKey = GuestQuotaKey(ip)
	}
	fileKey := ""
	if fileID != "" {
		fileKey = FileQuotaKey(fileID)
	}

	if ok := q.ensureSeeded(ctx, dailyKey, fileKey, userID, ip, fileID); !ok {
		q.logger.Warn("quota.fail_open", "userId", userID, "ip", ip, "fileId", fileID)
		return QuotaDecision{Allowed: true}
	}

	now := q.nowFn()
	q.mu.Lock()
	defer q.mu.Unlock()

	var fState *fileQuotaState
	if fileKey != "" {
		fState = q.files[fileKey]
		if fState != nil && fState.isExpired(now) {
			fState = nil
		}
	}

	// Tier 1: Per-file 24h download count & bandwidth limits.
	if fState != nil {
		if fState.downloadLimit > 0 && fState.downloads >= fState.downloadLimit {
			resetAt := computeResetAt(fState.lastReset)
			q.logger.Info("quota.file_download_limit",
				"fileId", fileID, "downloads", fState.downloads, "limit", fState.downloadLimit)
			return QuotaDecision{Allowed: false, Code: "FILE_DOWNLOAD_LIMIT", ResetAt: resetAt}
		}
		if fState.bandwidthLimit > 0 && fState.bandwidthUsed+estimatedBytes > fState.bandwidthLimit {
			resetAt := computeResetAt(fState.lastReset)
			q.logger.Info("quota.file_bandwidth_limit",
				"fileId", fileID, "used", fState.bandwidthUsed, "estimated", estimatedBytes, "limit", fState.bandwidthLimit)
			return QuotaDecision{Allowed: false, Code: "FILE_BANDWIDTH_LIMIT", ResetAt: resetAt}
		}
	}

	// Tier 2: Daily user / guest-IP bandwidth limit.
	dState := q.daily[dailyKey]
	if dState != nil && !dState.isExpired(now) {
		if dState.limit > 0 && dState.used+estimatedBytes > dState.limit {
			code := "USER_BANDWIDTH_LIMIT"
			if isGuest {
				code = "GUEST_BANDWIDTH_LIMIT"
			}
			resetAt := computeResetAt(dState.lastReset)
			q.logger.Info("quota.daily_limit",
				"code", code, "userId", userID, "ip", ip, "used", dState.used, "estimated", estimatedBytes, "limit", dState.limit)
			return QuotaDecision{Allowed: false, Code: code, ResetAt: resetAt}
		}
		dState.used += estimatedBytes
		dState.expiresAt = now.Add(q.dailyTTL)
	}

	if fState != nil {
		fState.bandwidthUsed += estimatedBytes
		if countDownload {
			fState.downloads++
		}
		fState.expiresAt = now.Add(q.fileTTL)
	}

	q.logger.Debug("quota.reserved",
		"userId", userID, "ip", ip, "fileId", fileID, "estimated", estimatedBytes, "countDownload", countDownload)
	return QuotaDecision{Allowed: true}
}

// Refund returns unused bytes (estimated - actual) to the in-memory daily and per-file counters.
func (q *QuotaTracker) Refund(userID, ip, fileID string, unusedBytes int64) {
	if unusedBytes <= 0 || (userID == "" && ip == "") {
		return
	}
	dailyKey := UserQuotaKey(userID)
	if userID == "" {
		dailyKey = GuestQuotaKey(ip)
	}

	q.mu.Lock()
	if dState, ok := q.daily[dailyKey]; ok {
		dState.used = max(0, dState.used-unusedBytes)
	}
	if fileID != "" {
		if fState, ok := q.files[FileQuotaKey(fileID)]; ok {
			fState.bandwidthUsed = max(0, fState.bandwidthUsed-unusedBytes)
		}
	}
	q.mu.Unlock()
}

// Invalidate evicts cached quota state by canonical key ("user:X:quota", "guest:X:quota",
// "file:X:quota") or raw identifier (userID / IP / fileID).
func (q *QuotaTracker) Invalidate(key string) {
	if key == "" {
		return
	}
	q.mu.Lock()
	delete(q.daily, key)
	delete(q.files, key)
	if !strings.HasSuffix(key, ":quota") {
		delete(q.daily, UserQuotaKey(key))
		delete(q.daily, GuestQuotaKey(key))
		delete(q.files, FileQuotaKey(key))
	}
	q.mu.Unlock()
	q.logger.Info("quota.cache.invalidated", "key", key)
}

// Reset clears all in-memory daily and per-file quota state.
func (q *QuotaTracker) Reset() {
	q.mu.Lock()
	clear(q.daily)
	clear(q.files)
	q.mu.Unlock()
	q.logger.Info("quota.tracker.reset")
}

// PruneExpired evicts expired daily and file entries and returns total evicted count.
func (q *QuotaTracker) PruneExpired() int {
	now := q.nowFn()
	evicted := 0

	q.mu.Lock()
	for k, v := range q.daily {
		if v.isExpired(now) {
			delete(q.daily, k)
			evicted++
		}
	}
	for k, v := range q.files {
		if v.isExpired(now) {
			delete(q.files, k)
			evicted++
		}
	}
	q.mu.Unlock()

	return evicted
}

// DailyUsed returns the current in-memory daily used bytes for userID (or guest ip).
func (q *QuotaTracker) DailyUsed(userID, ip string) (int64, bool) {
	key := UserQuotaKey(userID)
	if userID == "" {
		key = GuestQuotaKey(ip)
	}
	now := q.nowFn()

	q.mu.Lock()
	defer q.mu.Unlock()
	st, ok := q.daily[key]
	if !ok || st.isExpired(now) {
		return 0, false
	}
	return st.used, true
}

// FileUsage returns the current in-memory 24h download count and bandwidth used for fileID.
func (q *QuotaTracker) FileUsage(fileID string) (downloads int32, bandwidthUsed int64, ok bool) {
	now := q.nowFn()

	q.mu.Lock()
	defer q.mu.Unlock()
	st, exists := q.files[FileQuotaKey(fileID)]
	if !exists || st.isExpired(now) {
		return 0, 0, false
	}
	return st.downloads, st.bandwidthUsed, true
}

func (q *QuotaTracker) ensureSeeded(ctx context.Context, dailyKey, fileKey, userID, ip, fileID string) bool {
	now := q.nowFn()

	q.mu.Lock()
	dState, dOK := q.daily[dailyKey]
	dailyValid := dOK && !dState.isExpired(now)
	fileValid := true
	if fileKey != "" {
		fState, fOK := q.files[fileKey]
		fileValid = fOK && !fState.isExpired(now)
	}
	q.mu.Unlock()

	if dailyValid && fileValid {
		return true
	}
	if q.fetcher == nil {
		return false
	}

	sfKey := dailyKey + "|" + fileID
	v, err, _ := q.sfGroup.Do(sfKey, func() (any, error) {
		q.logger.Info("quota.cache.miss", "key", dailyKey, "userId", userID, "ip", ip, "fileId", fileID)
		return q.fetcher.FetchBandwidthQuota(ctx, userID, ip, fileID)
	})
	if err != nil {
		q.logger.Error("quota.grpc.error", "key", dailyKey, "fileId", fileID, "error", err)
		return false
	}
	snap, _ := v.(*QuotaSnapshot)
	if snap == nil {
		return false
	}

	q.reconcile(dailyKey, fileKey, snap)
	return true
}

func (q *QuotaTracker) reconcile(dailyKey, fileKey string, snap *QuotaSnapshot) {
	now := q.nowFn()

	q.mu.Lock()
	defer q.mu.Unlock()

	existingDaily, hasDaily := q.daily[dailyKey]
	if !hasDaily || existingDaily.isExpired(now) || windowRolledOver(existingDaily.lastReset, snap.LastReset) {
		q.daily[dailyKey] = &dailyQuotaState{
			used:      snap.DailyUsed,
			limit:     snap.DailyLimit,
			lastReset: snap.LastReset,
			expiresAt: now.Add(q.dailyTTL),
		}
	} else {
		existingDaily.used = max(existingDaily.used, snap.DailyUsed)
		existingDaily.limit = snap.DailyLimit
		if snap.LastReset != "" {
			existingDaily.lastReset = snap.LastReset
		}
		existingDaily.expiresAt = now.Add(q.dailyTTL)
	}

	if fileKey != "" {
		existingFile, hasFile := q.files[fileKey]
		if !hasFile || existingFile.isExpired(now) || windowRolledOver(existingFile.lastReset, snap.FileLastDownloadReset) {
			q.files[fileKey] = &fileQuotaState{
				downloads:      snap.FileDownloads24h,
				downloadLimit:  snap.FileDownloadLimit24h,
				bandwidthUsed:  snap.FileBandwidthUsed24h,
				bandwidthLimit: snap.FileBandwidthLimit24h,
				lastReset:      snap.FileLastDownloadReset,
				expiresAt:      now.Add(q.fileTTL),
			}
		} else {
			existingFile.downloads = max(existingFile.downloads, snap.FileDownloads24h)
			existingFile.bandwidthUsed = max(existingFile.bandwidthUsed, snap.FileBandwidthUsed24h)
			existingFile.downloadLimit = snap.FileDownloadLimit24h
			existingFile.bandwidthLimit = snap.FileBandwidthLimit24h
			if snap.FileLastDownloadReset != "" {
				existingFile.lastReset = snap.FileLastDownloadReset
			}
			existingFile.expiresAt = now.Add(q.fileTTL)
		}
	}
}
