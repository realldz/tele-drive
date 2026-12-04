package cache

import (
	"context"
	"fmt"
	"time"
)

const (
	// DefaultQuotaTTL bounds how long a seeded daily quota state lives in memory
	// before refreshing from Core via gRPC.
	DefaultQuotaTTL = time.Hour
	// DefaultFileQuotaTTL bounds how long per-file 24h counters live in memory.
	DefaultFileQuotaTTL = 5 * time.Minute
)

// QuotaSnapshot mirrors Core's GetBandwidthQuotaResponse so QuotaTracker stays
// decoupled from generated protobuf types and is straightforward to unit-test.
type QuotaSnapshot struct {
	DailyUsed             int64
	DailyLimit            int64
	LastReset             string
	IsGuest               bool
	FileDownloads24h      int32
	FileDownloadLimit24h  int32
	FileBandwidthUsed24h  int64
	FileBandwidthLimit24h int64
	FileLastDownloadReset string
}

// QuotaFetcher pulls authoritative quota state from Core over gRPC on cache miss.
type QuotaFetcher interface {
	FetchBandwidthQuota(ctx context.Context, userID, ip, fileID string) (*QuotaSnapshot, error)
}

// QuotaFetcherFunc adapts a plain function to QuotaFetcher.
type QuotaFetcherFunc func(ctx context.Context, userID, ip, fileID string) (*QuotaSnapshot, error)

// FetchBandwidthQuota calls f(ctx, userID, ip, fileID).
func (f QuotaFetcherFunc) FetchBandwidthQuota(ctx context.Context, userID, ip, fileID string) (*QuotaSnapshot, error) {
	return f(ctx, userID, ip, fileID)
}

// QuotaDecision describes whether a download/stream request is permitted.
type QuotaDecision struct {
	Allowed bool
	Code    string // USER_BANDWIDTH_LIMIT | GUEST_BANDWIDTH_LIMIT | FILE_DOWNLOAD_LIMIT | FILE_BANDWIDTH_LIMIT
	ResetAt string // ISO8601 UTC; empty when allowed
}

// QuotaTrackerOptions configures optional TTLs and clock injection for QuotaTracker.
type QuotaTrackerOptions struct {
	DailyTTL time.Duration
	FileTTL  time.Duration
	NowFn    func() time.Time
}

type dailyQuotaState struct {
	used      int64
	limit     int64
	lastReset string
	expiresAt time.Time
}

func (s *dailyQuotaState) isExpired(now time.Time) bool {
	return !s.expiresAt.IsZero() && !now.Before(s.expiresAt)
}

type fileQuotaState struct {
	downloads      int32
	downloadLimit  int32
	bandwidthUsed  int64
	bandwidthLimit int64
	lastReset      string
	expiresAt      time.Time
}

func (s *fileQuotaState) isExpired(now time.Time) bool {
	return !s.expiresAt.IsZero() && !now.Before(s.expiresAt)
}

// UserQuotaKey returns the canonical cache key for an authenticated user's daily quota.
func UserQuotaKey(userID string) string {
	return fmt.Sprintf("user:%s:quota", userID)
}

// GuestQuotaKey returns the canonical cache key for a guest IP's daily quota.
func GuestQuotaKey(ip string) string {
	return fmt.Sprintf("guest:%s:quota", ip)
}

// FileQuotaKey returns the canonical cache key for a file's 24h download/bandwidth quota.
func FileQuotaKey(fileID string) string {
	return fmt.Sprintf("file:%s:quota", fileID)
}

func windowRolledOver(cachedReset, serverReset string) bool {
	if cachedReset == "" || serverReset == "" {
		return false
	}
	ct, e1 := time.Parse(time.RFC3339, cachedReset)
	st, e2 := time.Parse(time.RFC3339, serverReset)
	if e1 != nil || e2 != nil {
		return false
	}
	return st.After(ct)
}

func computeResetAt(lastReset string) string {
	if lastReset == "" {
		return ""
	}
	t, err := time.Parse(time.RFC3339, lastReset)
	if err != nil {
		return ""
	}
	return t.Add(24 * time.Hour).UTC().Format(time.RFC3339)
}
