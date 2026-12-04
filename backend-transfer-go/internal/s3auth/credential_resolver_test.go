package s3auth

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

type fakeFetcher struct {
	resp      *pb.GetS3CredentialResponse
	err       error
	callCount int64
	delay     time.Duration
}

func (f *fakeFetcher) GetS3Credential(_ context.Context, _ string) (*pb.GetS3CredentialResponse, error) {
	atomic.AddInt64(&f.callCount, 1)
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	if f.err != nil {
		return nil, f.err
	}
	return f.resp, nil
}

func newTestResolver(t *testing.T, fetcher credentialFetcher) *CredentialResolver {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewCredentialResolver(fetcher, logger)
}

func ctxWithReqID(id string) context.Context {
	return context.WithValue(context.Background(), requestIDKey, id)
}

func TestResolver_CacheMissAndHit_InvalidateAndClear(t *testing.T) {
	fetcher := &fakeFetcher{resp: &pb.GetS3CredentialResponse{
		Found: true, IsActive: true, UserId: "user-1", SecretAccessKey: "secret-1",
	}}
	r := newTestResolver(t, fetcher)

	secret, userID, active, err := r.Get(ctxWithReqID("req-1"), "AKIA1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if secret != "secret-1" || userID != "user-1" || !active {
		t.Errorf("got (%q,%q,%v), want (secret-1,user-1,true)", secret, userID, active)
	}
	// Second call hits in-memory TTLCache.
	if _, _, _, err := r.Get(ctxWithReqID("req-2"), "AKIA1"); err != nil {
		t.Fatalf("second call: %v", err)
	}
	if fetcher.callCount != 1 {
		t.Errorf("gRPC calls: got %d, want 1", fetcher.callCount)
	}

	// Invalidate forces refetch on next Get.
	r.Invalidate("AKIA1")
	if _, _, _, err := r.Get(ctxWithReqID("req-3"), "AKIA1"); err != nil {
		t.Fatalf("post-invalidate call: %v", err)
	}
	if fetcher.callCount != 2 {
		t.Errorf("gRPC calls after Invalidate: got %d, want 2", fetcher.callCount)
	}

	r.Clear()
	if r.cache.Len() != 0 {
		t.Fatalf("expected empty cache after Clear, got %d", r.cache.Len())
	}
}

func TestResolver_TombstoneErrorAndInactive(t *testing.T) {
	fetcher := &fakeFetcher{resp: &pb.GetS3CredentialResponse{Found: false}}
	r := newTestResolver(t, fetcher)

	if _, _, _, err := r.Get(ctxWithReqID("req-1"), "AKIAUNKNOWN"); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("got %v, want ErrCredentialNotFound", err)
	}
	if _, _, _, err := r.Get(ctxWithReqID("req-2"), "AKIAUNKNOWN"); !errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("second call: got %v, want ErrCredentialNotFound", err)
	}
	if fetcher.callCount != 1 {
		t.Errorf("tombstone should prevent second gRPC call, got %d", fetcher.callCount)
	}

	// Transport error must not populate cache.
	errFetcher := &fakeFetcher{err: errors.New("grpc unavailable")}
	rErr := newTestResolver(t, errFetcher)
	if _, _, _, err := rErr.Get(ctxWithReqID("req-1"), "AKIA1"); err == nil || errors.Is(err, ErrCredentialNotFound) {
		t.Fatalf("expected raw transport error, got %v", err)
	}
	if rErr.cache.Len() != 0 {
		t.Error("transport error should not populate cache")
	}

	// Inactive credential returns active=false.
	inactFetcher := &fakeFetcher{resp: &pb.GetS3CredentialResponse{
		Found: true, IsActive: false, UserId: "user-1", SecretAccessKey: "secret-1",
	}}
	rInact := newTestResolver(t, inactFetcher)
	if _, _, active, err := rInact.Get(ctxWithReqID("req-1"), "AKIA1"); err != nil || active {
		t.Fatalf("expected (active=false, nil), got (%v, %v)", active, err)
	}
}

func TestResolver_Singleflight_CollapsesConcurrentMisses(t *testing.T) {
	fetcher := &fakeFetcher{
		resp:  &pb.GetS3CredentialResponse{Found: true, IsActive: true, UserId: "u", SecretAccessKey: "s"},
		delay: 40 * time.Millisecond,
	}
	r := newTestResolver(t, fetcher)

	const goroutines = 20
	var wg sync.WaitGroup
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func() {
			defer wg.Done()
			_, _, _, _ = r.Get(ctxWithReqID("req"), "AKIASAME")
		}()
	}
	wg.Wait()

	if got := atomic.LoadInt64(&fetcher.callCount); got != 1 {
		t.Errorf("gRPC calls: got %d, want 1", got)
	}
}
