package handler

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
)

func (h *FileHandler) getJWTSecret() string {
	h.cfgMu.RLock()
	s := h.jwtSecret
	h.cfgMu.RUnlock()
	return s
}

func (h *FileHandler) getS3Domain() string {
	h.cfgMu.RLock()
	d := h.s3Domain
	h.cfgMu.RUnlock()
	return d
}

func (h *FileHandler) getStreamSameSiteStr() string {
	h.cfgMu.RLock()
	s := h.streamCookieSameSite
	h.cfgMu.RUnlock()
	return s
}

func (h *FileHandler) s3RPC() S3EdgeClient {
	if h.s3EdgeOverride != nil {
		return h.s3EdgeOverride
	}
	return h.grpcClient
}

func (h *FileHandler) beginUpload() {
	if h.drainManager != nil {
		h.drainManager.BeginUpload()
	}
}

func (h *FileHandler) endUpload() {
	if h.drainManager != nil {
		h.drainManager.EndUpload()
	}
}

func (h *FileHandler) beginDownload() {
	if h.drainManager != nil {
		h.drainManager.BeginDownload()
	}
}

func (h *FileHandler) endDownload() {
	if h.drainManager != nil {
		h.drainManager.EndDownload()
	}
}

func (h *FileHandler) GetConfig(c echo.Context) error {
	maxConcurrent := h.maxConcurrentChunks(c.Request().Context())
	return c.JSON(http.StatusOK, map[string]interface{}{
		"maxChunkSize":        h.maxChunkSize,
		"maxConcurrentChunks": maxConcurrent,
	})
}

func (h *FileHandler) maxConcurrentChunks(ctx context.Context) int {
	if h.settingsResolver == nil {
		return 3
	}
	return h.settingsResolver.GetInt(ctx, "MAX_CONCURRENT_CHUNKS", 3)
}

func (h *FileHandler) bufferFileSizeThreshold(ctx context.Context) int64 {
	h.cfgMu.RLock()
	fallback := h.maxBufferFileSize
	h.cfgMu.RUnlock()
	if h.settingsResolver == nil {
		return fallback
	}
	return h.settingsResolver.GetInt64(ctx, "MAX_BUFFER_FILE_SIZE", fallback)
}

func (h *FileHandler) bufferDiskMb(ctx context.Context) int64 {
	h.cfgMu.RLock()
	configured := h.maxBufferDiskMb
	h.cfgMu.RUnlock()
	if configured > 0 && configured != 2048 {
		return configured
	}
	if h.settingsResolver == nil {
		if configured > 0 {
			return configured
		}
		return 2048
	}
	return h.settingsResolver.GetInt64(ctx, "MAX_BUFFER_DISK_MB", max(configured, 2048))
}

func (h *FileHandler) downloadURLTTL(ctx context.Context) int64 {
	if h.settingsResolver == nil {
		return 300
	}
	return h.settingsResolver.GetInt64(ctx, "DOWNLOAD_URL_TTL_SECONDS", 300)
}

func (h *FileHandler) previewURLTTL(ctx context.Context) int64 {
	if h.settingsResolver == nil {
		return 3600
	}
	return h.settingsResolver.GetInt64(ctx, "PREVIEW_URL_TTL_SECONDS", 3600)
}

func (h *FileHandler) streamCookieTTL(ctx context.Context) int64 {
	if h.settingsResolver == nil {
		return 3600
	}
	return h.settingsResolver.GetInt64(ctx, "STREAM_COOKIE_TTL_SECONDS", 3600)
}

func (h *FileHandler) GetBufferStatus(c echo.Context) error {
	userID := c.Get("userId").(string)
	idsStr := c.QueryParam("ids")
	if idsStr == "" {
		return c.JSON(http.StatusOK, []interface{}{})
	}

	var ids []string
	for _, p := range strings.Split(idsStr, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			ids = append(ids, p)
		}
	}
	if len(ids) > 50 {
		ids = ids[:50]
	}

	type fileStatus struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	results := make([]fileStatus, 0, len(ids))
	for _, id := range ids {
		meta, err := h.GetCachedMetadata(c.Request().Context(), id)
		if err == nil && meta.UserId == userID {
			results = append(results, fileStatus{ID: meta.Id, Status: meta.Status})
		}
	}
	return c.JSON(http.StatusOK, results)
}

func (h *FileHandler) GetStats(c echo.Context) error {
	usedBytes, _ := h.tempStorage.GetUsedBytes()
	bufferCapacityBytes := h.bufferDiskMb(c.Request().Context()) * 1024 * 1024
	drainState := string(drain.StateActive)
	activeUp, activeDown := 0, 0
	if h.drainManager != nil {
		snap := h.drainManager.Snapshot()
		drainState = string(snap.State)
		activeUp = snap.ActiveUploads
		activeDown = snap.ActiveDownloads
	}
	stats := map[string]interface{}{
		"drainState":      drainState,
		"activeUploads":   activeUp,
		"activeDownloads": activeDown,
		"workerPool": map[string]interface{}{
			"size":         h.workerPool.Size(),
			"activeJobs":   h.workerPool.ActiveCount(),
			"pendingQueue": h.workerPool.PendingCount(),
			"delayedQueue": h.workerPool.DelayedCount(),
		},
		"telegram": map[string]interface{}{
			"botCount":          h.telegramClient.BotCount(),
			"healthy":           h.telegramClient.IsHealthy(),
			"semaphoreUsed":     h.telegramClient.SemaphoreUsed(),
			"semaphoreCapacity": h.telegramClient.SemaphoreCapacity(),
		},
		"storage": map[string]interface{}{
			"bufferUsedBytes":     usedBytes,
			"bufferCapacityBytes": bufferCapacityBytes,
		},
		"grpc": map[string]interface{}{
			"coreConnected": h.grpcClient.IsConnected(),
		},
	}
	return c.JSON(http.StatusOK, stats)
}

func GenerateUniqueName(name string, existingNames []string) string {
	nameSet := make(map[string]bool, len(existingNames))
	for _, n := range existingNames {
		nameSet[n] = true
	}
	if !nameSet[name] {
		return name
	}

	extIdx := strings.LastIndex(name, ".")
	base, ext := name, ""
	if extIdx != -1 {
		base = name[:extIdx]
		ext = name[extIdx:]
	}
	for counter := 1; ; counter++ {
		candidate := fmt.Sprintf("%s (%d)%s", base, counter, ext)
		if !nameSet[candidate] {
			return candidate
		}
	}
}

func generateUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func formatISO8601(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
