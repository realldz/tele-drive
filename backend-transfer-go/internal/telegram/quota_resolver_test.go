package telegram

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

type fakeQuotaFetcher struct {
	mu        sync.Mutex
	resp      *pb.GetBandwidthQuotaResponse
	err       error
	callCount int64
	delay     time.Duration
}

func (f *fakeQuotaFetcher) GetBandwidthQuota(_ context.Context, _, _, _ string) (*pb.GetBandwidthQuotaResponse, error) {
	atomic.AddInt64(&f.callCount, 1)
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return f.resp, nil
}

func quotaCtx(id string) context.Context {
	return context.WithValue(context.Background(), quotaRequestIDKey, id)
}

func nowISO(hoursAgo float64) string {
	return time.Now().Add(-time.Duration(hoursAgo * float64(time.Hour))).UTC().Format(time.RFC3339)
}

func TestQuotaResolver_UserGuestAndFileTiers(t *testing.T) {
	fetcher := &fakeQuotaFetcher{resp: &pb.GetBandwidthQuotaResponse{
		DailyUsed:  100,
		DailyLimit: 1000,
		LastReset:  nowISO(1),
	}}
	r := NewQuotaResolver(fetcher, nil)

	// Under limit -> allowed & cached.
	d1 := r.CheckAndLock(quotaCtx("req-1"), "user-1", "1.2.3.4", "", 500)
	if !d1.Allowed {
		t.Fatalf("expected allowed, got %+v", d1)
	}
	// Cached check exceeds 1000 (100+500+500 > 1000).
	d2 := r.CheckAndLock(quotaCtx("req-2"), "user-1", "1.2.3.4", "", 500)
	if d2.Allowed || d2.Code != "USER_BANDWIDTH_LIMIT" || d2.ResetAt == "" {
		t.Fatalf("expected USER_BANDWIDTH_LIMIT, got %+v", d2)
	}
	if fetcher.callCount != 1 {
		t.Fatalf("expected 1 gRPC call, got %d", fetcher.callCount)
	}

	// Refund 200 -> 500 now fits!
	r.Refund("user-1", "1.2.3.4", "", 200)
	if d3 := r.CheckAndLock(quotaCtx("req-3"), "user-1", "1.2.3.4", "", 500); !d3.Allowed {
		t.Fatalf("expected allowed after refund, got %+v", d3)
	}

	// File download limit rejection.
	fileFetcher := &fakeQuotaFetcher{resp: &pb.GetBandwidthQuotaResponse{
		DailyLimit:            0,
		FileDownloads_24H:     3,
		FileDownloadLimit_24H: 3,
		FileLastDownloadReset: nowISO(1),
	}}
	rf := NewQuotaResolver(fileFetcher, nil)
	df := rf.CheckAndReserve(quotaCtx("req-f"), "user-1", "", "file-1", 50, true)
	if df.Allowed || df.Code != "FILE_DOWNLOAD_LIMIT" {
		t.Fatalf("expected FILE_DOWNLOAD_LIMIT, got %+v", df)
	}

	// Fail-open on gRPC error.
	errFetcher := &fakeQuotaFetcher{err: context.DeadlineExceeded}
	re := NewQuotaResolver(errFetcher, nil)
	if de := re.CheckAndLock(quotaCtx("req-e"), "user-x", "", "", 100); !de.Allowed {
		t.Fatalf("expected fail-open allow, got %+v", de)
	}
}
