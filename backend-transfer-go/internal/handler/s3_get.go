package handler

import (
	"context"
	"encoding/xml"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/s3auth"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
)

func s3ErrorXML(c echo.Context, status int, code, message string) error {
	body, err := xml.Marshal(struct {
		XMLName   xml.Name `xml:"Error"`
		Code      string   `xml:"Code"`
		Message   string   `xml:"Message"`
		Resource  string   `xml:"Resource"`
		RequestID string   `xml:"RequestId"`
	}{
		Code:      code,
		Message:   message,
		Resource:  c.Request().URL.Path,
		RequestID: c.Response().Header().Get("X-Request-ID"),
	})
	if err != nil {
		return err
	}
	return c.Blob(status, "application/xml", append([]byte(xml.Header), body...))
}

func s3AuthErrorStatus(err error) int {
	switch {
	case errors.Is(err, s3auth.ErrMalformed):
		return http.StatusBadRequest
	default:
		return http.StatusForbidden
	}
}

func s3AuthErrorToXML(c echo.Context, err error) error {
	switch {
	case errors.Is(err, s3auth.ErrMalformed):
		return s3ErrorXML(c, http.StatusBadRequest, "InvalidRequest", "Malformed SigV4 request.")
	case errors.Is(err, s3auth.ErrCredentialNotFound), errors.Is(err, s3auth.ErrCredentialInactive):
		return s3ErrorXML(c, http.StatusForbidden, "InvalidAccessKeyId", "The AWS access key Id you provided does not exist in our records.")
	case errors.Is(err, s3auth.ErrSignatureMismatch):
		return s3ErrorXML(c, http.StatusForbidden, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided.")
	case errors.Is(err, s3auth.ErrSkewTooLarge):
		return s3ErrorXML(c, http.StatusForbidden, "RequestTimeTooSkewed", "The difference between the request time and the current time is too large.")
	case errors.Is(err, s3auth.ErrExpired):
		return s3ErrorXML(c, http.StatusForbidden, "AccessDenied", "Request has expired.")
	default:
		return s3ErrorXML(c, http.StatusForbidden, "AccessDenied", "Access Denied.")
	}
}

func s3RequestID(c echo.Context) string {
	id := c.Request().Header.Get("X-Request-ID")
	if id == "" {
		id = c.Response().Header().Get("X-Request-ID")
	}
	if id == "" {
		id = generateUUID()
	}
	c.Response().Header().Set("X-Request-ID", id)
	return id
}

func (h *FileHandler) s3Authenticate(c echo.Context) (string, error) {
	requestID := s3RequestID(c)
	result, err := h.s3Verifier.Verify(c.Request().Context(), c.Request(), requestID)
	if err != nil {
		return "", err
	}
	c.Set("s3UserId", result.UserID)
	return result.UserID, nil
}

// s3AuthenticateOptional verifies SigV4 when Authorization or X-Amz-Algorithm is
// present, and returns ("", nil) when omitted so public-bucket operations pass through.
func (h *FileHandler) s3AuthenticateOptional(c echo.Context) (string, error) {
	_ = s3RequestID(c)
	hasAuth := strings.TrimSpace(c.Request().Header.Get("Authorization")) != "" ||
		c.Request().URL.Query().Get("X-Amz-Algorithm") != ""
	if !hasAuth {
		c.Set("s3PublicAccess", true)
		return "", nil
	}
	return h.s3Authenticate(c)
}

func s3ObjectKey(c echo.Context, bucket string) string {
	return strings.TrimPrefix(c.Request().URL.Path, "/"+bucket+"/")
}

func (h *FileHandler) S3GetObject(c echo.Context) error {
	start := time.Now()
	bucket := c.Param("bucket")
	if bucket == "" {
		bucket, _ = parseS3BucketAndKey(c.Request().URL.Path)
	}
	key := s3ObjectKey(c, bucket)

	userID, err := h.s3Authenticate(c)
	if err != nil {
		return s3AuthErrorToXML(c, err)
	}

	h.beginDownload()
	defer h.endDownload()

	log := h.logger.With(
		"op", "s3.get",
		"userId", userID,
		"bucket", bucket,
		"key", key,
		"requestId", c.Response().Header().Get("X-Request-ID"),
	)
	log.Info("s3 GetObject start", "range", c.Request().Header.Get("Range"))

	resolveCtx, cancel := context.WithTimeout(c.Request().Context(), 5*time.Second)
	defer cancel()
	obj, err := h.grpcClient.ResolveS3Object(resolveCtx, userID, bucket, key)
	if err != nil {
		log.Error("s3 resolve error", "error", err)
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to resolve object.")
	}
	if !obj.Found {
		log.Warn("s3 resolve miss")
		return s3ErrorXML(c, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
	}

	meta, err := h.GetCachedMetadata(c.Request().Context(), obj.FileId)
	if err != nil {
		log.Error("s3 metadata fetch failed", "fileId", obj.FileId, "error", err)
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to fetch file metadata.")
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		log.Error("s3 download info failed", "fileId", obj.FileId, "error", err)
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to prepare download.")
	}

	c.Response().Header().Set("ETag", obj.Etag)
	if obj.LastModified != "" {
		c.Response().Header().Set("Last-Modified", obj.LastModified)
	}

	rangeHeader := c.Request().Header.Get("Range")
	if streamErr := h.downloader.ServeDownload(c, info, rangeHeader, "inline", telegram.CacheScopeNone); streamErr != nil {
		if ble, ok := telegram.AsBandwidthLimitError(streamErr); ok {
			log.Warn("s3 bandwidth limit", "fileId", obj.FileId, "code", ble.Code, "resetAt", ble.ResetAt)
			if ble.ResetAt != "" {
				c.Response().Header().Set("X-Bandwidth-Reset", ble.ResetAt)
				c.Response().Header().Set("Retry-After", "3600")
			}
			c.Response().Header().Set("Cache-Control", "no-store")
			return s3ErrorXML(c, http.StatusTooManyRequests, "SlowDown",
				"Bandwidth quota exceeded ("+ble.Code+"). Retry after the quota resets.")
		}
		log.Error("s3 stream error", "fileId", obj.FileId, "error", streamErr, "durationMs", time.Since(start).Milliseconds())
		return streamErr
	}

	log.Info("s3 GetObject done", "bytesWritten", c.Response().Size, "durationMs", time.Since(start).Milliseconds())
	return nil
}
