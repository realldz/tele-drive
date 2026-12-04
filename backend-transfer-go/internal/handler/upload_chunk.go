package handler

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"

	"github.com/labstack/echo/v4"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
)

func (h *FileHandler) persistBufferedChunk(ctx context.Context, fileID string, chunkIndex int, size int64, storageKey string) {
	clampedSize := size
	if clampedSize > math.MaxInt32 {
		clampedSize = math.MaxInt32
	}
	if _, err := h.grpcClient.ReportChunkBuffered(ctx, []*pb.BufferedChunk{{
		FileId:         fileID,
		ChunkIndex:     clampIntToInt32(chunkIndex),
		Size:           int32(clampedSize),
		TempStorageKey: storageKey,
		ChunkId:        generateUUID(),
	}}); err != nil {
		h.logger.Warn("Failed to persist buffered chunk row; download-while-draining unavailable for this chunk",
			"fileId", fileID, "chunkIndex", chunkIndex, "error", err)
	}
}

func (h *FileHandler) UploadChunkWithToken(c echo.Context) error {
	if rejected, err := h.rejectIfNotAcceptingWork(c); rejected {
		return err
	}
	h.beginUpload()
	defer h.endUpload()

	rawToken := c.QueryParam("token")
	if rawToken == "" {
		return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Missing token"})
	}

	fileID := c.Param("fileId")
	chunkIndex, err := strconv.Atoi(c.Param("index"))
	if err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Invalid chunk index"})
	}

	userID, err := h.verifyUploadToken(c, rawToken, fileID, &chunkIndex)
	if err != nil {
		return c.JSON(http.StatusForbidden, map[string]string{"message": err.Error()})
	}

	return h.handleChunkUpload(c, userID, fileID, chunkIndex)
}

func (h *FileHandler) UploadChunk(c echo.Context) error {
	if rejected, err := h.rejectIfNotAcceptingWork(c); rejected {
		return err
	}
	h.beginUpload()
	defer h.endUpload()

	userID := c.Get("userId").(string)
	fileID := c.Param("fileId")
	chunkIndex, err := strconv.Atoi(c.Param("index"))
	if err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Invalid chunk index"})
	}

	return h.handleChunkUpload(c, userID, fileID, chunkIndex)
}

func (h *FileHandler) handleChunkUpload(c echo.Context, userID, fileID string, chunkIndex int) error {
	maxConcurrent := h.maxConcurrentChunks(c.Request().Context())
	h.mu.Lock()
	active := h.activeUploads[userID]
	if active >= maxConcurrent {
		h.mu.Unlock()
		c.Response().Header().Set("Retry-After", "5")
		return c.JSON(http.StatusTooManyRequests, map[string]interface{}{
			"message":    fmt.Sprintf("Too many concurrent uploads. Maximum %d chunks at a time.", maxConcurrent),
			"retryAfter": 5,
		})
	}
	h.activeUploads[userID] = active + 1
	h.mu.Unlock()

	defer func() {
		h.mu.Lock()
		h.activeUploads[userID]--
		if h.activeUploads[userID] <= 0 {
			delete(h.activeUploads, userID)
		}
		h.mu.Unlock()
	}()

	meta, err := h.grpcClient.GetFileMetadata(c.Request().Context(), fileID)
	if err != nil {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File metadata not found"})
	}
	if meta.UserId != userID {
		return c.JSON(http.StatusForbidden, map[string]string{"message": "Access denied"})
	}
	if meta.Status == "complete" {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "File upload already completed"})
	}
	if chunkIndex < 0 || chunkIndex >= int(meta.TotalChunks) {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": fmt.Sprintf("Invalid chunk index: %d", chunkIndex)})
	}

	for _, chunk := range meta.Chunks {
		if int(chunk.ChunkIndex) == chunkIndex && chunk.TelegramFileId != "" {
			return c.JSON(http.StatusOK, map[string]interface{}{
				"id":                fmt.Sprintf("%s-chunk-%d", fileID, chunkIndex),
				"fileId":            fileID,
				"chunkIndex":        chunkIndex,
				"size":              chunk.Size,
				"telegramFileId":    chunk.TelegramFileId,
				"telegramMessageId": chunk.TelegramMessageId,
				"botId":             chunk.BotId,
				"encryptionIv":      chunk.EncryptionIv,
				"etag":              chunk.Etag,
				"status":            "complete",
			})
		}
	}

	contentLength := c.Request().ContentLength
	if contentLength > h.maxChunkSize {
		return c.JSON(http.StatusBadRequest, map[string]string{
			"message": fmt.Sprintf("Chunk size exceeds maximum allowed size (%d bytes)", h.maxChunkSize),
		})
	}
	if contentLength <= 0 || contentLength > h.bufferFileSizeThreshold(c.Request().Context()) {
		return h.streamToTelegram(c, fileID, chunkIndex, contentLength, meta)
	}

	body, err := io.ReadAll(c.Request().Body)
	if err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Failed to read request body"})
	}
	defer c.Request().Body.Close()
	size := int64(len(body))

	if size > h.maxChunkSize {
		return c.JSON(http.StatusBadRequest, map[string]string{
			"message": fmt.Sprintf("Chunk size exceeds maximum allowed size (%d bytes)", h.maxChunkSize),
		})
	}
	if !h.tempStorage.HasCapacity(h.bufferDiskMb(c.Request().Context())) {
		return c.JSON(http.StatusServiceUnavailable, map[string]string{"message": "Upload buffer disk space limit reached"})
	}

	storageKey := fmt.Sprintf("chunk/%s/%d.tmp", fileID, chunkIndex)
	if _, err := h.tempStorage.Write(storageKey, bytes.NewReader(body)); err != nil {
		return err
	}

	if err := h.workerPool.AddJob(queue.ChunkJob{
		ID:             generateUUID(),
		FileID:         fileID,
		ChunkIndex:     chunkIndex,
		Size:           int(size),
		TempStorageKey: storageKey,
		UserID:         userID,
		Attempt:        0,
		IsChunked:      true,
	}); err != nil {
		_ = h.tempStorage.Delete(storageKey)
		return c.JSON(http.StatusServiceUnavailable, map[string]string{
			"error":   "upload_buffer_full",
			"message": "Upload buffer is temporarily full, please retry",
		})
	}

	h.persistBufferedChunk(c.Request().Context(), fileID, chunkIndex, size, storageKey)

	return c.JSON(http.StatusOK, map[string]interface{}{
		"status":     "buffered",
		"chunkIndex": chunkIndex,
	})
}
