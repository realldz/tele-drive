// Package cache provides concurrency-safe in-memory TTL caching and bandwidth
// quota tracking for standalone Transfer Nodes (replacing cross-host Redis).
package cache

import (
	"sync"
	"time"
)

type cacheItem[V any] struct {
	value     V
	expiresAt time.Time
}

func (it cacheItem[V]) isExpired(now time.Time) bool {
	return !it.expiresAt.IsZero() && !now.Before(it.expiresAt)
}

// TTLCache is a generic concurrency-safe in-memory key-value cache with per-entry
// expiration, replacing Redis caches for FileMetadata and S3Credential.
type TTLCache[K comparable, V any] struct {
	mu         sync.RWMutex
	items      map[K]cacheItem[V]
	defaultTTL time.Duration
	nowFn      func() time.Time
}

// NewTTLCache creates a TTLCache with the given default TTL. If defaultTTL <= 0,
// entries stored via Set do not expire unless SetWithTTL is used.
func NewTTLCache[K comparable, V any](defaultTTL time.Duration) *TTLCache[K, V] {
	return NewTTLCacheWithClock[K, V](defaultTTL, time.Now)
}

// NewTTLCacheWithClock creates a TTLCache using a custom clock function (useful for deterministic tests).
func NewTTLCacheWithClock[K comparable, V any](defaultTTL time.Duration, nowFn func() time.Time) *TTLCache[K, V] {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &TTLCache[K, V]{
		items:      make(map[K]cacheItem[V]),
		defaultTTL: defaultTTL,
		nowFn:      nowFn,
	}
}

// Get retrieves the value for key if present and not expired.
func (c *TTLCache[K, V]) Get(key K) (V, bool) {
	now := c.nowFn()

	c.mu.RLock()
	item, ok := c.items[key]
	c.mu.RUnlock()

	if !ok || item.isExpired(now) {
		var zero V
		return zero, false
	}
	return item.value, true
}

// Set stores key -> value using the cache's defaultTTL.
func (c *TTLCache[K, V]) Set(key K, val V) {
	c.SetWithTTL(key, val, c.defaultTTL)
}

// SetWithTTL stores key -> value with an explicit TTL. If ttl <= 0, the entry does not expire.
func (c *TTLCache[K, V]) SetWithTTL(key K, val V, ttl time.Duration) {
	var expiresAt time.Time
	if ttl > 0 {
		expiresAt = c.nowFn().Add(ttl)
	}

	c.mu.Lock()
	c.items[key] = cacheItem[V]{
		value:     val,
		expiresAt: expiresAt,
	}
	c.mu.Unlock()
}

// Delete removes key from the cache if present.
func (c *TTLCache[K, V]) Delete(key K) {
	c.mu.Lock()
	delete(c.items, key)
	c.mu.Unlock()
}

// Clear removes all entries from the cache.
func (c *TTLCache[K, V]) Clear() {
	c.mu.Lock()
	clear(c.items)
	c.mu.Unlock()
}

// PruneExpired removes all expired entries from the backing map and returns the count evicted.
func (c *TTLCache[K, V]) PruneExpired() int {
	now := c.nowFn()
	evicted := 0

	c.mu.Lock()
	for k, item := range c.items {
		if item.isExpired(now) {
			delete(c.items, k)
			evicted++
		}
	}
	c.mu.Unlock()

	return evicted
}

// Len returns the number of non-expired entries currently in the cache.
func (c *TTLCache[K, V]) Len() int {
	now := c.nowFn()
	count := 0

	c.mu.RLock()
	for _, item := range c.items {
		if !item.isExpired(now) {
			count++
		}
	}
	c.mu.RUnlock()

	return count
}
