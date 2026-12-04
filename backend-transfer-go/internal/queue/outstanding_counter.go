package queue

import (
	"math"
	"sync"
)

// OutstandingTracker is a concurrency-safe in-memory per-file counter of buffered
// chunks accepted by this Transfer Node's WorkerPool and not yet durably flushed
// to Core's database (replacing the legacy cross-host Redis counter).
//
// Because every chunk of a chunked upload session is sticky-routed to its owning
// bufferNodeId and FlushAndConfirmCmd is sent to that exact same node over the
// ConnectNode control stream, per-node in-memory tracking is authoritative.
type OutstandingTracker struct {
	mu     sync.Mutex
	counts map[string]int64
}

// NewOutstandingTracker creates an empty OutstandingTracker.
func NewOutstandingTracker() *OutstandingTracker {
	return &OutstandingTracker{
		counts: make(map[string]int64),
	}
}

// Incr increments the outstanding chunk count for fileID by 1.
func (t *OutstandingTracker) Incr(fileID string) {
	if t == nil || fileID == "" {
		return
	}
	t.mu.Lock()
	t.counts[fileID]++
	t.mu.Unlock()
}

// Decr decrements the outstanding chunk count for fileID by n (n >= 1), clamping
// at zero and removing the map entry once it reaches zero.
func (t *OutstandingTracker) Decr(fileID string, n int) {
	if t == nil || fileID == "" || n <= 0 {
		return
	}
	t.mu.Lock()
	next := t.counts[fileID] - int64(n)
	if next <= 0 {
		delete(t.counts, fileID)
	} else {
		t.counts[fileID] = next
	}
	t.mu.Unlock()
}

// Get returns the current outstanding chunk count for fileID, clamped to [0, MaxInt32].
func (t *OutstandingTracker) Get(fileID string) int32 {
	if t == nil || fileID == "" {
		return 0
	}
	t.mu.Lock()
	val := t.counts[fileID]
	t.mu.Unlock()

	if val <= 0 {
		return 0
	}
	if val > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(val)
}

// Reset removes any tracked count for fileID.
func (t *OutstandingTracker) Reset(fileID string) {
	if t == nil || fileID == "" {
		return
	}
	t.mu.Lock()
	delete(t.counts, fileID)
	t.mu.Unlock()
}
