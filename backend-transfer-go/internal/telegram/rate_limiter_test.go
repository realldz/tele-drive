package telegram

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

type fakeLeaseClient struct {
	calls atomic.Int32
	fn    func(call int32, exclude []int64) (*pb.AcquireBotLeaseResponse, error)
}

func (f *fakeLeaseClient) AcquireUploadBotLease(_ context.Context, _ string, _ int32, exclude []int64) (*pb.AcquireBotLeaseResponse, error) {
	n := f.calls.Add(1)
	return f.fn(n, exclude)
}

func TestRemoteBotRateLimiter_GrantWaitAndCancel(t *testing.T) {
	// 1. First call returns Granted=false with WaitMs=20, second call grants bot 777 with WaitMs=15.
	fake := &fakeLeaseClient{
		fn: func(call int32, _ []int64) (*pb.AcquireBotLeaseResponse, error) {
			if call == 1 {
				return &pb.AcquireBotLeaseResponse{Granted: false, WaitMs: 20}, nil
			}
			return &pb.AcquireBotLeaseResponse{Granted: true, BotId: 777, WaitMs: 15}, nil
		},
	}

	limiter := NewRemoteBotRateLimiter(fake, "node-1", nil)
	start := time.Now()
	botID, err := limiter.AcquireUploadSlot(context.Background())
	if err != nil {
		t.Fatalf("AcquireUploadSlot failed: %v", err)
	}
	if botID != 777 {
		t.Fatalf("botID = %d, want 777", botID)
	}
	if elapsed := time.Since(start); elapsed < 30*time.Millisecond {
		t.Fatalf("expected wait >= 30ms, got %v", elapsed)
	}

	// 2. Context cancellation while waiting aborts promptly.
	blockingFake := &fakeLeaseClient{
		fn: func(_ int32, _ []int64) (*pb.AcquireBotLeaseResponse, error) {
			return &pb.AcquireBotLeaseResponse{Granted: false, WaitMs: 5000}, nil
		},
	}
	cancelLimiter := NewRemoteBotRateLimiter(blockingFake, "node-1", nil)
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
	defer cancel()

	_, err = cancelLimiter.AcquireUploadSlot(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on cancel, got %v", err)
	}
}
