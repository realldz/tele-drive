package handler

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/labstack/echo/v4"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
)

func (h *FileHandler) GetCachedMetadata(ctx context.Context, fileID string) (*pb.FileMetadata, error) {
	if h.metaCache != nil {
		if meta, ok := h.metaCache.Get(fileID); ok && meta != nil {
			return meta, nil
		}
	}

	meta, err := h.grpcClient.GetFileMetadata(ctx, fileID)
	if err != nil {
		h.logger.Error("gRPC GetFileMetadata failed", "fileId", fileID, "error", err)
		return nil, err
	}

	// Only cache immutable "complete" records so still-draining chunked files reflect live chunks.
	if meta.Status == "complete" && h.metaCache != nil {
		h.metaCache.Set(fileID, meta)
	}
	return meta, nil
}

// GetFreshMetadata bypasses the in-memory cache for authorization-sensitive reads.
func (h *FileHandler) GetFreshMetadata(ctx context.Context, fileID string) (*pb.FileMetadata, error) {
	meta, err := h.grpcClient.GetFileMetadata(ctx, fileID)
	if err != nil {
		h.logger.Debug("gRPC fresh GetFileMetadata missed", "fileId", fileID, "error", err)
		return nil, err
	}
	return meta, nil
}

func isDownloadTokenType(tokenType string) bool {
	return tokenType == "u" || tokenType == "s" || tokenType == "sf"
}

func isPreviewTokenType(tokenType, userID string) bool {
	return tokenType == "sp" || (tokenType == "p" && userID != "")
}

func previewMetadataAllowed(tokenType, userID string, meta *pb.FileMetadata) bool {
	if meta == nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return false
	}
	if tokenType == "p" {
		return userID != "" && meta.UserId == userID
	}
	return tokenType == "sp" && meta.Visibility == "PUBLIC_LINK"
}

func statelessPreviewAllowed(p *token.Payload, meta *pb.FileMetadata) bool {
	if p == nil || meta == nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return false
	}
	if p.St != "" {
		return meta.Visibility == "PUBLIC_LINK"
	}
	if p.Uid != "" && meta.UserId == p.Uid {
		return true
	}
	return meta.Visibility == "PUBLIC_LINK"
}

func (h *FileHandler) signTransferURLToken(p token.Payload) (string, error) {
	if h.tokenManager != nil && h.tokenManager.HasSecret() {
		return h.tokenManager.Sign(p)
	}
	tokenType := "u"
	if p.Pur == token.PurposePreview {
		if p.St != "" {
			tokenType = "sp"
		} else {
			tokenType = "p"
		}
	} else if p.St != "" {
		tokenType = "s"
	}
	return h.cryptoEngine.CreateSignedTokenWithExp(p.Fid, tokenType, p.Exp, p.Uid)
}

func (h *FileHandler) verifyDownloadToken(rawToken string) (fileID string, userID string, ok bool) {
	if h.tokenManager != nil && h.tokenManager.HasSecret() {
		if p, err := h.tokenManager.VerifyWithPurpose(rawToken, token.PurposeDownload); err == nil {
			return p.Fid, p.Uid, true
		}
	}
	if h.cryptoEngine != nil && h.cryptoEngine.HasSecret() {
		if legacy, err := h.cryptoEngine.VerifySignedToken(rawToken); err == nil && isDownloadTokenType(legacy.T) {
			return legacy.FID, legacy.UID, true
		}
	}
	return "", "", false
}

func (h *FileHandler) verifyPreviewToken(rawToken string) (fileID string, statelessPayload *token.Payload, legacyType string, legacyUID string, ok bool) {
	if h.tokenManager != nil && h.tokenManager.HasSecret() {
		if p, err := h.tokenManager.VerifyWithPurpose(rawToken, token.PurposePreview); err == nil {
			return p.Fid, p, "", "", true
		}
	}
	if h.cryptoEngine != nil && h.cryptoEngine.HasSecret() {
		if legacy, err := h.cryptoEngine.VerifySignedToken(rawToken); err == nil && isPreviewTokenType(legacy.T, legacy.UID) {
			return legacy.FID, nil, legacy.T, legacy.UID, true
		}
	}
	return "", nil, "", "", false
}

func (h *FileHandler) GenerateDownloadToken(c echo.Context) error {
	userID := c.Get("userId").(string)
	id := c.Param("id")

	meta, err := h.GetFreshMetadata(c.Request().Context(), id)
	if err != nil || meta.UserId != userID || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	ttl := h.downloadURLTTL(c.Request().Context())
	exp := h.downloader.QuantizeTokenExp(c.Request().Context(), time.Now().Unix()+ttl)
	tok, err := h.signTransferURLToken(token.Payload{
		Fid: id,
		Uid: userID,
		Ip:  c.RealIP(),
		Pur: token.PurposeDownload,
		Exp: exp,
	})
	if err != nil {
		return err
	}

	return c.JSON(http.StatusOK, map[string]interface{}{
		"url":       fmt.Sprintf("/files/d/%s", tok),
		"expiresAt": formatISO8601(time.Unix(exp, 0)),
	})
}

func (h *FileHandler) GeneratePreviewToken(c echo.Context) error {
	userID, ok := c.Get("userId").(string)
	if !ok || userID == "" {
		return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Unauthorized"})
	}
	id := c.Param("id")

	meta, err := h.GetCachedMetadata(c.Request().Context(), id)
	if err != nil || meta.UserId != userID || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	ttl := h.previewURLTTL(c.Request().Context())
	exp := h.downloader.QuantizeTokenExp(c.Request().Context(), time.Now().Unix()+ttl)
	tok, err := h.signTransferURLToken(token.Payload{
		Fid: id,
		Uid: userID,
		Ip:  c.RealIP(),
		Pur: token.PurposePreview,
		Exp: exp,
	})
	if err != nil {
		return err
	}

	h.logger.Info("preview_token.issued", "fileId", id, "userId", userID, "ttl", ttl)
	return c.JSON(http.StatusOK, map[string]interface{}{
		"url":       fmt.Sprintf("/files/p/%s", tok),
		"expiresAt": formatISO8601(time.Unix(exp, 0)),
		"ttl":       ttl,
	})
}

func (h *FileHandler) GenerateShareDownloadToken(c echo.Context) error {
	shareToken := c.Param("token")

	meta, err := h.GetFreshMetadata(c.Request().Context(), shareToken)
	if err != nil || meta.Visibility != "PUBLIC_LINK" || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Shared file not found"})
	}

	viewerID, _ := c.Get("userId").(string)
	ttl := h.downloadURLTTL(c.Request().Context())
	exp := h.downloader.QuantizeTokenExp(c.Request().Context(), time.Now().Unix()+ttl)
	signedToken, err := h.signTransferURLToken(token.Payload{
		Fid: meta.Id,
		Uid: viewerID,
		St:  shareToken,
		Ip:  c.RealIP(),
		Pur: token.PurposeDownload,
		Exp: exp,
	})
	if err != nil {
		return err
	}

	return c.JSON(http.StatusOK, map[string]interface{}{
		"url":       fmt.Sprintf("/files/d/%s", signedToken),
		"expiresAt": formatISO8601(time.Unix(exp, 0)),
	})
}

func (h *FileHandler) GenerateSharePreviewToken(c echo.Context) error {
	shareToken := c.Param("token")
	meta, err := h.GetFreshMetadata(c.Request().Context(), shareToken)
	if err != nil || meta.Visibility != "PUBLIC_LINK" || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Shared file not found"})
	}

	viewerID, _ := c.Get("userId").(string)
	ttl := h.previewURLTTL(c.Request().Context())
	exp := h.downloader.QuantizeTokenExp(c.Request().Context(), time.Now().Unix()+ttl)
	signedToken, err := h.signTransferURLToken(token.Payload{
		Fid: meta.Id,
		Uid: viewerID,
		St:  shareToken,
		Ip:  c.RealIP(),
		Pur: token.PurposePreview,
		Exp: exp,
	})
	if err != nil {
		return err
	}

	h.logger.Info("share_preview_token.issued", "fileId", meta.Id, "viewerId", viewerID, "ttl", ttl)
	return c.JSON(http.StatusOK, map[string]interface{}{
		"url":       fmt.Sprintf("/files/p/%s", signedToken),
		"expiresAt": formatISO8601(time.Unix(exp, 0)),
		"ttl":       ttl,
	})
}

func (h *FileHandler) DownloadBySigned(c echo.Context) error {
	rawToken := c.Param("token")
	fileID, userID, ok := h.verifyDownloadToken(rawToken)
	if !ok {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusGone, map[string]string{"message": "Invalid or expired download link"})
	}

	h.beginDownload()
	defer h.endDownload()

	meta, err := h.GetCachedMetadata(c.Request().Context(), fileID)
	if err != nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	if userID != "" {
		c.Set("userId", userID)
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	rangeHeader := c.Request().Header.Get("Range")
	return h.downloader.ServeDownload(c, info, rangeHeader, "attachment", telegram.CacheScopeSigned)
}

func (h *FileHandler) PreviewBySigned(c echo.Context) error {
	rawToken := c.Param("token")
	fileID, stPayload, legacyType, legacyUID, ok := h.verifyPreviewToken(rawToken)
	if !ok {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusGone, map[string]string{"message": "Invalid or expired preview link"})
	}

	h.beginDownload()
	defer h.endDownload()

	meta, err := h.GetFreshMetadata(c.Request().Context(), fileID)
	if err != nil {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	var uid string
	if stPayload != nil {
		if !statelessPreviewAllowed(stPayload, meta) {
			return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
		}
		uid = stPayload.Uid
	} else {
		if !previewMetadataAllowed(legacyType, legacyUID, meta) {
			return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
		}
		uid = legacyUID
	}

	if uid != "" {
		c.Set("userId", uid)
	}
	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	rangeHeader := c.Request().Header.Get("Range")
	return h.downloader.ServeDownload(c, info, rangeHeader, "inline", telegram.CacheScopePrivate)
}

func (h *FileHandler) CheckSignedToken(c echo.Context) error {
	if _, _, ok := h.verifyDownloadToken(c.Param("token")); !ok {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Invalid or expired download link"})
	}
	return c.NoContent(http.StatusOK)
}

func (h *FileHandler) CheckPreviewToken(c echo.Context) error {
	fileID, stPayload, legacyType, legacyUID, ok := h.verifyPreviewToken(c.Param("token"))
	if !ok {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Invalid or expired preview link"})
	}
	meta, err := h.GetFreshMetadata(c.Request().Context(), fileID)
	if err != nil {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}
	allowed := false
	if stPayload != nil {
		allowed = statelessPreviewAllowed(stPayload, meta)
	} else {
		allowed = previewMetadataAllowed(legacyType, legacyUID, meta)
	}
	if !allowed {
		c.Response().Header().Set("Cache-Control", "no-store")
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}
	return c.NoContent(http.StatusOK)
}

func clampInt64ToInt(v int64) int {
	if v < 0 {
		return 0
	}
	if v > math.MaxInt32 {
		return math.MaxInt32
	}
	return int(v)
}

func clampIntToInt32(v int) int32 {
	if v < 0 {
		return 0
	}
	if v > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(v)
}

func clampInt64ToInt32(v int64) int32 {
	if v < 0 {
		return 0
	}
	if v > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(v)
}
