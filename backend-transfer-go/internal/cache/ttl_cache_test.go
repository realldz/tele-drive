package cache

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)}
}

func (fc *fakeClock) Now() time.Time {
	fc.mu.Lock()
	defer fc.mu.Unlock()
	return fc.now
}

func (fc *fakeClock) Advance(d time.Duration) {
	fc.mu.Lock()
	fc.now = fc.now.Add(d)
	fc.mu.Unlock()
}

func TestTTLCache_BasicSetGetDeleteClear(t *testing.T) {
	clk := newFakeClock()
	c := NewTTLCacheWithClock[string, int](5*time.Minute, clk.Now)

	if _, ok := c.Get("missing"); ok {
		t.Fatal("expected miss on empty cache")
	}

	c.Set("a", 42)
	c.Set("b", 99)
	if got, ok := c.Get("a"); !ok || got != 42 {
		t.Fatalf("Get(a) = (%d, %v), want (42, true)", got, ok)
	}
	if c.Len() != 2 {
		t.Fatalf("Len() = %d, want 2", c.Len())
	}

	c.Delete("a")
	if _, ok := c.Get("a"); ok {
		t.Fatal("expected miss after Delete(a)")
	}
	if c.Len() != 1 {
		t.Fatalf("Len() = %d, want 1", c.Len())
	}

	c.Clear()
	if c.Len() != 0 {
		t.Fatalf("Len() after Clear = %d, want 0", c.Len())
	}
}

func TestTTLCache_ExpirationAndPrune(t *testing.T) {
	clk := newFakeClock()
	c := NewTTLCacheWithClock[string, string](5*time.Minute, clk.Now)

	c.Set("default", "val1")
	c.SetWithTTL("short", "val2", 30*time.Second)
	c.SetWithTTL("forever", "val3", 0)

	clk.Advance(30 * time.Second)

	if _, ok := c.Get("short"); ok {
		t.Fatal("expected 'short' to expire at exact boundary")
	}
	if got, ok := c.Get("default"); !ok || got != "val1" {
		t.Fatalf("expected 'default' still valid, got (%q, %v)", got, ok)
	}
	if got, ok := c.Get("forever"); !ok || got != "val3" {
		t.Fatalf("expected 'forever' still valid, got (%q, %v)", got, ok)
	}

	evicted := c.PruneExpired()
	if evicted != 1 {
		t.Fatalf("PruneExpired() = %d, want 1", evicted)
	}

	clk.Advance(5 * time.Minute)
	if evicted := c.PruneExpired(); evicted != 1 {
		t.Fatalf("second PruneExpired() = %d, want 1", evicted)
	}
	if c.Len() != 1 {
		t.Fatalf("Len() = %d, want 1 ('forever')", c.Len())
	}
}

func TestTTLCache_ConcurrentAccess(t *testing.T) {
	c := NewTTLCache[string, int](50 * time.Millisecond)

	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				key := fmt.Sprintf("k-%d", i%20)
				c.Set(key, id*1000+i)
				_, _ = c.Get(key)
				if i%17 == 0 {
					c.Delete(key)
				}
				if i%31 == 0 {
					c.PruneExpired()
				}
			}
		}(g)
	}
	wg.Wait()
}
