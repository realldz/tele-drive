package handler

import (
	"bytes"
	"fmt"
	"io"
	"net/http"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
)

func (h *FileHandler) Upload(c echo.Context) error {
	if rejected, err := h.rejectIfNotAcceptingWork(c); rejected {
		return err
	}
	h.beginUpload()
	defer h.endUpload()

	userID := c.Get("userId").(string)
	fileID := c.Param("fileId")
	return h.handleSingleUpload(c, userID, fileID)
}

func (h *FileHandler) UploadWithToken(c echo.Context) error {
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
	userID, err := h.verifyUploadToken(c, rawToken, fileID, nil)
	if err != nil {
		return c.JSON(http.StatusForbidden, map[string]string{"message": err.Error()})
	}
	return h.handleSingleUpload(c, userID, fileID)
}

func (h *FileHandler) handleSingleUpload(c echo.Context, userID, fileID string) error {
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

	contentLength := c.Request().ContentLength
	if contentLength <= 0 || contentLength > h.bufferFileSizeThreshold(c.Request().Context()) {
		return h.streamToTelegram(c, fileID, -1, contentLength, meta)
	}

	body, err := io.ReadAll(c.Request().Body)
	if err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Failed to read request body"})
	}
	defer c.Request().Body.Close()
	size := int64(len(body))

	if !h.tempStorage.HasCapacity(h.bufferDiskMb(c.Request().Context())) {
		return c.JSON(http.StatusServiceUnavailable, map[string]string{"message": "Upload buffer disk space limit reached"})
	}

	storageKey := fmt.Sprintf("buf/%s.tmp", fileID)
	if _, err := h.tempStorage.Write(storageKey, bytes.NewReader(body)); err != nil {
		return err
	}

	if err := h.workerPool.AddJob(queue.ChunkJob{
		ID:             generateUUID(),
		FileID:         fileID,
		ChunkIndex:     0,
		Size:           int(size),
		TempStorageKey: storageKey,
		UserID:         userID,
		Attempt:        0,
	}); err != nil {
		_ = h.tempStorage.Delete(storageKey)
		return c.JSON(http.StatusServiceUnavailable, map[string]string{
			"error":   "upload_buffer_full",
			"message": "Upload buffer is temporarily full, please retry",
		})
	}

	return c.JSON(http.StatusOK, map[string]interface{}{
		"status": "buffered",
	})
}

func (h *FileHandler) AbortUpload(c echo.Context) error {
	userID := c.Get("userId").(string)
	fileID := c.Param("fileId")

	meta, err := h.grpcClient.GetFileMetadata(c.Request().Context(), fileID)
	if err != nil {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File metadata not found"})
	}
	if meta.UserId != userID {
		return c.JSON(http.StatusForbidden, map[string]string{"message": "Access denied"})
	}

	if meta.IsChunked {
		for i := 0; i < int(meta.TotalChunks); i++ {
			_ = h.tempStorage.Delete(fmt.Sprintf("chunk/%s/%d.tmp", fileID, i))
		}
	} else {
		_ = h.tempStorage.Delete(fmt.Sprintf("buf/%s.tmp", fileID))
	}

	h.InvalidateCaches([]string{fileID}, nil)
	return c.JSON(http.StatusOK, map[string]bool{"success": true})
}

func (h *FileHandler) GetUploadStatus(c echo.Context) error {
	userID := c.Get("userId").(string)
	fileID := c.Param("fileId")

	meta, err := h.grpcClient.GetFileMetadata(c.Request().Context(), fileID)
	if err != nil {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File metadata not found"})
	}
	if meta.UserId != userID {
		return c.JSON(http.StatusForbidden, map[string]string{"message": "Access denied"})
	}

	type chunkStatus struct {
		ChunkIndex int  `json:"chunkIndex"`
		Uploaded   bool `json:"uploaded"`
	}
	results := make([]chunkStatus, 0, len(meta.Chunks))
	for _, chunk := range meta.Chunks {
		results = append(results, chunkStatus{
			ChunkIndex: int(chunk.ChunkIndex),
			Uploaded:   chunk.TelegramFileId != "",
		})
	}
	return c.JSON(http.StatusOK, results)
}
