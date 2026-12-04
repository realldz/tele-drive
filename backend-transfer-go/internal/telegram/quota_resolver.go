// Package telegram — bandwidth quota resolution for the data plane, backed by
// cache.QuotaTracker (in-memory cache-aside with singleflight Core gRPC seed).
package telegram

import (
	"context"
	"io"
	"log/slog"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/cache"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

type quotaCtxKey string

const quotaRequestIDKey quotaCtxKey = "requestId"

// quotaFetcher is the slice of CoreClient needed to seed bandwidth quotas.
type quotaFetcher interface {
	GetBandwidthQuota(ctx context.Context, userID, ip, fileID string) (*pb.GetBandwidthQuotaResponse, error)
}

// QuotaDecision is an alias for cache.QuotaDecision so existing callers remain clean.
type QuotaDecision = cache.QuotaDecision

// QuotaResolver adapts CoreClient's GetBandwidthQuota RPC into an in-memory
// cache.QuotaTracker enforcing user daily, guest-IP daily, and per-file 24h limits.
type QuotaResolver struct {
	tracker *cache.QuotaTracker
}

// NewQuotaResolver constructs an in-memory QuotaResolver seeded from core.
func NewQuotaResolver(core quotaFetcher, logger *slog.Logger) *QuotaResolver {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	var fetcher cache.QuotaFetcher
	if core != nil {
		fetcher = cache.QuotaFetcherFunc(func(ctx context.Context, userID, ip, fileID string) (*cache.QuotaSnapshot, error) {
			resp, err := core.GetBandwidthQuota(ctx, userID, ip, fileID)
			if err != nil {
				return nil, err
			}
			return &cache.QuotaSnapshot{
				DailyUsed:             resp.DailyUsed,
				DailyLimit:            resp.DailyLimit,
				LastReset:             resp.LastReset,
				IsGuest:               resp.IsGuest,
				FileDownloads24h:      resp.FileDownloads_24H,
				FileDownloadLimit24h:  resp.FileDownloadLimit_24H,
				FileBandwidthUsed24h:  resp.FileBandwidthUsed_24H,
				FileBandwidthLimit24h: resp.FileBandwidthLimit_24H,
				FileLastDownloadReset: resp.FileLastDownloadReset,
			}, nil
		})
	}
	return &QuotaResolver{
		tracker: cache.NewQuotaTracker(fetcher, logger),
	}
}

// CheckAndLock enforces all quota tiers assuming a full download (countDownload = true).
func (r *QuotaResolver) CheckAndLock(ctx context.Context, userID, ip, fileID string, estimatedSize int64) QuotaDecision {
	return r.tracker.CheckAndLock(ctx, userID, ip, fileID, estimatedSize)
}

// CheckAndReserve enforces all quota tiers with explicit countDownload control (false for Range requests).
func (r *QuotaResolver) CheckAndReserve(ctx context.Context, userID, ip, fileID string, estimatedSize int64, countDownload bool) QuotaDecision {
	return r.tracker.CheckAndReserve(ctx, userID, ip, fileID, estimatedSize, countDownload)
}

// Refund returns unused bytes when a download terminates short of estimatedSize.
func (r *QuotaResolver) Refund(userID, ip, fileID string, unusedBytes int64) {
	r.tracker.Refund(userID, ip, fileID, unusedBytes)
}

// Invalidate evicts cached quota state for a user, guest IP, or file ID.
func (r *QuotaResolver) Invalidate(key string) {
	r.tracker.Invalidate(key)
}

// Reset clears all cached quota counters.
func (r *QuotaResolver) Reset() {
	r.tracker.Reset()
}
