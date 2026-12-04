package telegram

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

// BotLeaseClient is the slice of CoreClient used to acquire centralized upload bot leases.
type BotLeaseClient interface {
	AcquireUploadBotLease(ctx context.Context, nodeID string, timeoutMs int32, excludeBotIDs []int64) (*pb.AcquireBotLeaseResponse, error)
}

// UploadSlotLimiter abstracts upload bot slot acquisition for TelegramClient.
type UploadSlotLimiter interface {
	AcquireUploadSlot(ctx context.Context, excludeBotIDs ...int64) (int64, error)
	SetLocalBotIDs(botIDs []int64)
}

// RemoteBotRateLimiter coordinates upload rate-limiting across all Transfer Nodes
// by requesting upload bot leases from Core via gRPC AcquireUploadBotLease.
// When leaseClient is nil (e.g. unit tests without Core), it falls back to
// round-robin selection over locally configured upload bot IDs.
type RemoteBotRateLimiter struct {
	leaseClient BotLeaseClient
	nodeID      string
	timeoutMs   int32
	logger      *slog.Logger

	mu          sync.RWMutex
	localBotIDs []int64
	rrIndex     atomic.Uint32
}

// NewRemoteBotRateLimiter creates a centralized gRPC-backed bot lease limiter.
func NewRemoteBotRateLimiter(leaseClient BotLeaseClient, nodeID string, logger *slog.Logger) *RemoteBotRateLimiter {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &RemoteBotRateLimiter{
		leaseClient: leaseClient,
		nodeID:      nodeID,
		timeoutMs:   5000,
		logger:      logger,
	}
}

// SetNodeID updates the optional node identifier sent on lease requests.
func (r *RemoteBotRateLimiter) SetNodeID(nodeID string) {
	r.mu.Lock()
	r.nodeID = nodeID
	r.mu.Unlock()
}

// SetLocalBotIDs updates the fallback list of upload-enabled bot IDs.
func (r *RemoteBotRateLimiter) SetLocalBotIDs(botIDs []int64) {
	cp := append([]int64(nil), botIDs...)
	r.mu.Lock()
	r.localBotIDs = cp
	r.mu.Unlock()
}

// AcquireUploadSlot obtains a bot ID permitted to upload now, honoring any wait_ms
// returned by Core and aborting cleanly on context cancellation.
func (r *RemoteBotRateLimiter) AcquireUploadSlot(ctx context.Context, excludeBotIDs ...int64) (int64, error) {
	if r.leaseClient == nil {
		return r.acquireFallbackLocal(ctx, excludeBotIDs)
	}

	r.mu.RLock()
	nodeID := r.nodeID
	r.mu.RUnlock()

	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}

		resp, err := r.leaseClient.AcquireUploadBotLease(ctx, nodeID, r.timeoutMs, excludeBotIDs)
		if err != nil {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			r.logger.Warn("telegram.bot_lease.rpc_error", "error", err)
			if err := sleepWithContext(ctx, 500*time.Millisecond); err != nil {
				return 0, err
			}
			continue
		}

		if resp.Granted && resp.BotId != 0 {
			if resp.WaitMs > 0 {
				if err := sleepWithContext(ctx, time.Duration(resp.WaitMs)*time.Millisecond); err != nil {
					return 0, err
				}
			}
			return resp.BotId, nil
		}

		waitMs := resp.WaitMs
		if waitMs <= 0 {
			waitMs = 500
		} else if waitMs > 10000 {
			waitMs = 10000
		}
		r.logger.Debug("telegram.bot_lease.waiting", "waitMs", waitMs)
		if err := sleepWithContext(ctx, time.Duration(waitMs)*time.Millisecond); err != nil {
			return 0, err
		}
	}
}

func (r *RemoteBotRateLimiter) acquireFallbackLocal(ctx context.Context, excludeBotIDs []int64) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	r.mu.RLock()
	bots := r.localBotIDs
	r.mu.RUnlock()

	if len(bots) == 0 {
		return 0, errors.New("no upload bots configured")
	}

	excluded := make(map[int64]bool, len(excludeBotIDs))
	for _, id := range excludeBotIDs {
		excluded[id] = true
	}

	start := int((r.rrIndex.Add(1) - 1) % uint32(len(bots)))
	for i := 0; i < len(bots); i++ {
		cand := bots[(start+i)%len(bots)]
		if !excluded[cand] {
			return cand, nil
		}
	}
	return 0, errors.New("all configured upload bots excluded")
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
