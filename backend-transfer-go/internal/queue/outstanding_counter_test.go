package queue

import (
	"sync"
	"testing"
)

func TestOutstandingTracker_IncrDecrAndClamp(t *testing.T) {
	tr := NewOutstandingTracker()

	tr.Incr("file-1")
	tr.Incr("file-1")
	tr.Incr("file-1")
	if got := tr.Get("file-1"); got != 3 {
		t.Fatalf("Get(file-1) = %d, want 3", got)
	}

	// No-op on zero/negative decr.
	tr.Decr("file-1", 0)
	if got := tr.Get("file-1"); got != 3 {
		t.Fatalf("Get after Decr(0) = %d, want 3", got)
	}

	// Partial drain keeps remainder.
	tr.Decr("file-1", 2)
	if got := tr.Get("file-1"); got != 1 {
		t.Fatalf("Get after Decr(2) = %d, want 1", got)
	}

	// Over-decrement clamps to zero and cleans map entry.
	tr.Decr("file-1", 5)
	if got := tr.Get("file-1"); got != 0 {
		t.Fatalf("Get after over-Decr = %d, want 0", got)
	}
	tr.mu.Lock()
	_, exists := tr.counts["file-1"]
	tr.mu.Unlock()
	if exists {
		t.Fatal("expected map entry removed when count <= 0")
	}

	// Missing key decr stays zero.
	tr.Decr("missing", 1)
	if got := tr.Get("missing"); got != 0 {
		t.Fatalf("Get(missing) = %d, want 0", got)
	}
}

func TestOutstandingTracker_ConcurrencyAndResize(t *testing.T) {
	tr := NewOutstandingTracker()
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				tr.Incr("file-c")
			}
			tr.Decr("file-c", 99)
		}()
	}
	wg.Wait()

	if got := tr.Get("file-c"); got != 16 {
		t.Fatalf("concurrent remainder = %d, want 16", got)
	}
}
