package handler

import (
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/labstack/echo/v4"
)

func (h *FileHandler) incActiveZipStream(jobID string) {
	h.zipMu.Lock()
	h.activeZipStreams[jobID]++
	h.zipMu.Unlock()
}

func (h *FileHandler) decActiveZipStream(jobID string) {
	h.zipMu.Lock()
	next := h.activeZipStreams[jobID] - 1
	if next <= 0 {
		delete(h.activeZipStreams, jobID)
	} else {
		h.activeZipStreams[jobID] = next
	}
	h.zipMu.Unlock()
}

// ActiveZipStreamCount returns how many HTTP streams are actively downloading parts of jobID.
func (h *FileHandler) ActiveZipStreamCount(jobID string) int {
	h.zipMu.Lock()
	n := h.activeZipStreams[jobID]
	h.zipMu.Unlock()
	return n
}

// ServeZipPart streams a single assembled ZIP part from local node temp storage.
func (h *FileHandler) ServeZipPart(c echo.Context) error {
	jobID := c.Param("id")
	partIndex, err := strconv.Atoi(c.Param("partIndex"))
	if err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Invalid part index"})
	}

	h.beginDownload()
	defer h.endDownload()

	ctx := c.Request().Context()
	job, err := h.grpcClient.GetZipJob(ctx, jobID)
	if err != nil {
		h.logger.Error("gRPC GetZipJob failed", "jobId", jobID, "error", err)
		return c.JSON(http.StatusInternalServerError, map[string]string{"message": "Failed to resolve ZIP job"})
	}
	if !job.Found {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Job not found"})
	}
	if job.Status != "ready" {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "ZIP is not ready"})
	}
	if job.ExpiresAt != "" {
		if exp, perr := time.Parse(time.RFC3339, job.ExpiresAt); perr == nil && exp.Before(time.Now()) {
			return c.JSON(http.StatusBadRequest, map[string]string{"message": "Download link has expired"})
		}
	}

	var partKey string
	var partSize int64
	for _, p := range job.Parts {
		if int(p.Index) == partIndex {
			partKey = p.Key
			partSize = p.Size
			break
		}
	}
	if partKey == "" {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Part not found"})
	}

	h.incActiveZipStream(jobID)
	defer h.decActiveZipStream(jobID)

	stream, err := h.tempStorage.Read(partKey)
	if err != nil {
		h.logger.Error("Failed to open ZIP part", "jobId", jobID, "part", partIndex, "key", partKey, "error", err)
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Part not found"})
	}
	defer stream.Close()

	filename := zipPartFilename(job.CreatedAt, partIndex, len(job.Parts))
	resp := c.Response()
	resp.Header().Set(echo.HeaderContentType, "application/zip")
	resp.Header().Set(echo.HeaderContentLength, strconv.FormatInt(partSize, 10))
	resp.Header().Set(echo.HeaderContentDisposition, fmt.Sprintf(`attachment; filename="%s"`, filename))
	resp.WriteHeader(http.StatusOK)

	if _, err := io.Copy(resp, stream); err != nil {
		h.logger.Debug("ZIP part stream ended early", "jobId", jobID, "part", partIndex, "error", err)
	}
	return nil
}

func zipPartFilename(createdAt string, partIndex, partCount int) string {
	t, err := time.Parse(time.RFC3339, createdAt)
	if err != nil {
		t = time.Now()
	}
	ts := t.Format("20060102_150405")
	if partCount > 1 {
		return fmt.Sprintf("download_%s_part%02d.zip", ts, partIndex+1)
	}
	return fmt.Sprintf("download_%s.zip", ts)
}
