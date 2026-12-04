package cache

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type mockQuotaFetcher struct {
	mu        sync.Mutex
	snap      *QuotaSnapshot
	err       error
	delay     time.Duration
	callCount atomic.Int64
}

func (m *mockQuotaFetcher) FetchBandwidthQuota(_ context.Context, _, _, _ string) (*QuotaSnapshot, error) {
	m.callCount.Add(1)
	if m.delay > 0 {
		time.Sleep(m.delay)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return nil, m.err
	}
	cp := *m.snap
	return &cp, nil
}

func (m *mockQuotaFetcher) setSnap(s *QuotaSnapshot) {
	m.mu.Lock()
	m.snap = s
	m.mu.Unlock()
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func isoHoursAgo(base time.Time, hours float64) string {
	return base.Add(-time.Duration(hours * float64(time.Hour))).UTC().Format(time.RFC3339)
}

func TestQuotaTracker_UserDailyAndRefund(t *testing.T) {
	clk := newFakeClock()
	fetcher := &mockQuotaFetcher{
		snap: &QuotaSnapshot{
			DailyUsed:  100,
			DailyLimit: 1000,
			LastReset:  isoHoursAgo(clk.Now(), 1),
		},
	}
	qt := NewQuotaTrackerWithOptions(fetcher, testLogger(), QuotaTrackerOptions{NowFn: clk.Now})

	d1 := qt.CheckAndReserve(context.Background(), "u1", "1.2.3.4", "", 500, true)
	if !d1.Allowed {
		t.Fatalf("expected d1 allowed, got %+v", d1)
	}
	if fetcher.callCount.Load() != 1 {
		t.Fatalf("fetcher calls = %d, want 1", fetcher.callCount.Load())
	}

	used, ok := qt.DailyUsed("u1", "1.2.3.4")
	if !ok || used != 600 {
		t.Fatalf("DailyUsed = (%d, %v), want (600, true)", used, ok)
	}

	// Second request hits cache without refetching and exceeds 1000 (600 + 500 > 1000).
	d2 := qt.CheckAndReserve(context.Background(), "u1", "1.2.3.4", "", 500, true)
	if d2.Allowed || d2.Code != "USER_BANDWIDTH_LIMIT" || d2.ResetAt == "" {
		t.Fatalf("expected USER_BANDWIDTH_LIMIT rejection with ResetAt, got %+v", d2)
	}
	if fetcher.callCount.Load() != 1 {
		t.Fatalf("expected cached check without refetch, calls = %d", fetcher.callCount.Load())
	}

	// Refund 200 unused bytes -> used drops to 400 -> 500 now fits (900 <= 1000).
	qt.Refund("u1", "1.2.3.4", "", 200)
	d3 := qt.CheckAndReserve(context.Background(), "u1", "1.2.3.4", "", 500, true)
	if !d3.Allowed {
		t.Fatalf("expected allowed after refund, got %+v", d3)
	}
}

func TestQuotaTracker_GuestAndNoSubject(t *testing.T) {
	clk := newFakeClock()
	fetcher := &mockQuotaFetcher{
		snap: &QuotaSnapshot{
			DailyUsed:  0,
			DailyLimit: 500,
			LastReset:  isoHoursAgo(clk.Now(), 2),
			IsGuest:    true,
		},
	}
	qt := NewQuotaTrackerWithOptions(fetcher, testLogger(), QuotaTrackerOptions{NowFn: clk.Now})

	// No userID and no IP -> allowed without RPC.
	if d := qt.CheckAndLock(context.Background(), "", "", "", 99999); !d.Allowed || fetcher.callCount.Load() != 0 {
		t.Fatalf("expected no-subject pass-through without fetch, got %+v (calls=%d)", d, fetcher.callCount.Load())
	}

	// Guest IP accumulates in memory even when later file fetch sees DB DailyUsed = 0.
	if d := qt.CheckAndLock(context.Background(), "", "9.9.9.9", "", 300); !d.Allowed {
		t.Fatalf("expected first guest download allowed: %+v", d)
	}
	// Trigger refetch via unseeded fileID; guest 300 must be preserved -> 300 + 250 > 500 rejects!
	d := qt.CheckAndLock(context.Background(), "", "9.9.9.9", "f-new", 250)
	if d.Allowed || d.Code != "GUEST_BANDWIDTH_LIMIT" {
		t.Fatalf("expected GUEST_BANDWIDTH_LIMIT preserving guest accumulation, got %+v", d)
	}
}

func TestQuotaTracker_PerFileDownloadAndBandwidthLimits(t *testing.T) {
	clk := newFakeClock()
	fetcher := &mockQuotaFetcher{
		snap: &QuotaSnapshot{
			DailyUsed:             0,
			DailyLimit:            0, // unlimited daily
			LastReset:             isoHoursAgo(clk.Now(), 1),
			FileDownloads24h:      1,
			FileDownloadLimit24h:  2,
			FileBandwidthUsed24h:  0,
			FileBandwidthLimit24h: 1000,
			FileLastDownloadReset: isoHoursAgo(clk.Now(), 1),
		},
	}
	qt := NewQuotaTrackerWithOptions(fetcher, testLogger(), QuotaTrackerOptions{NowFn: clk.Now})

	// Range request (countDownload=false) reserves bandwidth (400) without incrementing downloads24h.
	if d := qt.CheckAndReserve(context.Background(), "u1", "", "file-1", 400, false); !d.Allowed {
		t.Fatalf("range request should succeed: %+v", d)
	}
	dl, bw, ok := qt.FileUsage("file-1")
	if !ok || dl != 1 || bw != 400 {
		t.Fatalf("FileUsage after range = (%d, %d, %v), want (1, 400, true)", dl, bw, ok)
	}

	// Exceeding per-file bandwidth (400 + 700 > 1000) rejects without incrementing downloads.
	dBW := qt.CheckAndReserve(context.Background(), "u1", "", "file-1", 700, true)
	if dBW.Allowed || dBW.Code != "FILE_BANDWIDTH_LIMIT" {
		t.Fatalf("expected FILE_BANDWIDTH_LIMIT, got %+v", dBW)
	}

	// Full download within bandwidth (400 + 200 <= 1000) increments downloads 1 -> 2.
	if d := qt.CheckAndReserve(context.Background(), "u1", "", "file-1", 200, true); !d.Allowed {
		t.Fatalf("expected full download allowed: %+v", d)
	}

	// Next request hits FILE_DOWNLOAD_LIMIT (2 >= 2).
	dCount := qt.CheckAndReserve(context.Background(), "u1", "", "file-1", 10, true)
	if dCount.Allowed || dCount.Code != "FILE_DOWNLOAD_LIMIT" {
		t.Fatalf("expected FILE_DOWNLOAD_LIMIT, got %+v", dCount)
	}
}

func TestQuotaTracker_InvalidateResetRolloverAndSingleflight(t *testing.T) {
	clk := newFakeClock()
	oldReset := isoHoursAgo(clk.Now(), 25)
	fetcher := &mockQuotaFetcher{
		snap: &QuotaSnapshot{
			DailyUsed:  950,
			DailyLimit: 1000,
			LastReset:  oldReset,
		},
		delay: 25 * time.Millisecond,
	}
	qt := NewQuotaTrackerWithOptions(fetcher, testLogger(), QuotaTrackerOptions{NowFn: clk.Now})

	// Concurrent misses collapse via singleflight.
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = qt.CheckAndReserve(context.Background(), "u-sf", "", "", 1, false)
		}()
	}
	wg.Wait()
	if got := fetcher.callCount.Load(); got != 1 {
		t.Fatalf("singleflight calls = %d, want 1", got)
	}

	// Window rollover on refetch resets accumulated usage to server's new window.
	fetcher.delay = 0
	newReset := clk.Now().UTC().Format(time.RFC3339)
	fetcher.setSnap(&QuotaSnapshot{
		DailyUsed:  0,
		DailyLimit: 1000,
		LastReset:  newReset,
	})
	// Force refetch via new fileID -> reconciles daily state with newer LastReset!
	d := qt.CheckAndReserve(context.Background(), "u-sf", "", "f-roll", 200, true)
	if !d.Allowed {
		t.Fatalf("expected allowed after 24h window rollover: %+v", d)
	}
	if used, _ := qt.DailyUsed("u-sf", ""); used != 200 {
		t.Fatalf("DailyUsed after rollover = %d, want 200", used)
	}

	// Invalidate raw ID evicts entry -> next check refetches.
	qt.Invalidate("u-sf")
	if _, ok := qt.DailyUsed("u-sf", ""); ok {
		t.Fatal("expected entry evicted after Invalidate")
	}

	// Fail-open when fetcher fails on miss.
	fetcher.err = errors.New("tunnel disconnected")
	if dFailOpen := qt.CheckAndLock(context.Background(), "u-down", "", "", 500); !dFailOpen.Allowed {
		t.Fatalf("expected fail-open allow on gRPC error, got %+v", dFailOpen)
	}

	// Reset clears everything.
	qt.Reset()
	if _, _, ok := qt.FileUsage("f-roll"); ok {
		t.Fatal("expected file usage cleared after Reset")
	}
}
