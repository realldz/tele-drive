package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
)

func (h *FileHandler) streamSameSite() http.SameSite {
	switch h.getStreamSameSiteStr() {
	case "none":
		return http.SameSiteNoneMode
	case "lax":
		return http.SameSiteLaxMode
	default:
		return http.SameSiteStrictMode
	}
}

func (h *FileHandler) mintStreamCookieToken(userID, ip string, ttl int64) (string, error) {
	if h.tokenManager != nil && h.tokenManager.HasSecret() {
		return h.tokenManager.Sign(token.Payload{
			Uid: userID,
			Ip:  ip,
			Pur: token.PurposeStream,
			Exp: time.Now().Unix() + ttl,
		})
	}
	subject := userID
	if subject == "" {
		subject = "guest:" + ip
	}
	return h.cryptoEngine.CreateStreamCookieToken(subject, ttl)
}

func (h *FileHandler) IssueStreamCookie(c echo.Context) error {
	userID, ok := c.Get("userId").(string)
	if !ok || userID == "" {
		h.logger.Error("stream_cookie.issue.no_user_id", "requestId", c.Response().Header().Get("X-Request-ID"))
		return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Unauthorized"})
	}

	ttl := h.streamCookieTTL(c.Request().Context())
	tok, err := h.mintStreamCookieToken(userID, c.RealIP(), ttl)
	if err != nil {
		h.logger.Error("stream_cookie.issue.token_error", "userId", userID, "ttl", ttl, "error", err.Error())
		return c.JSON(http.StatusInternalServerError, map[string]string{"message": "Failed to issue stream cookie"})
	}

	sameSiteStr := h.getStreamSameSiteStr()
	c.SetCookie(&http.Cookie{
		Name:     "stream_token",
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		Secure:   true,
		SameSite: h.streamSameSite(),
		MaxAge:   clampInt64ToInt(ttl),
	})

	h.logger.Info("stream_cookie.issued", "userId", userID, "ttl", ttl, "sameSite", sameSiteStr)
	return c.JSON(http.StatusOK, map[string]interface{}{
		"expiresAt": formatISO8601(time.Now().Add(time.Duration(ttl) * time.Second)),
		"ttl":       ttl,
	})
}

func (h *FileHandler) IssueGuestStreamCookie(c echo.Context) error {
	uID, _ := c.Get("userId").(string)
	ttl := h.streamCookieTTL(c.Request().Context())
	tok, err := h.mintStreamCookieToken(uID, c.RealIP(), ttl)
	if err != nil {
		h.logger.Error("stream_cookie.guest.token_error", "ttl", ttl, "error", err.Error())
		return c.JSON(http.StatusInternalServerError, map[string]string{"message": "Failed to issue stream cookie"})
	}

	sameSiteStr := h.getStreamSameSiteStr()
	c.SetCookie(&http.Cookie{
		Name:     "stream_token",
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		Secure:   true,
		SameSite: h.streamSameSite(),
		MaxAge:   clampInt64ToInt(ttl),
	})

	h.logger.Info("stream_cookie.guest.issued", "userId", uID, "ttl", ttl, "sameSite", sameSiteStr)
	return c.JSON(http.StatusOK, map[string]interface{}{
		"expiresAt": formatISO8601(time.Now().Add(time.Duration(ttl) * time.Second)),
		"ttl":       ttl,
	})
}

func (h *FileHandler) ClearStreamCookie(c echo.Context) error {
	sameSiteStr := h.getStreamSameSiteStr()
	c.SetCookie(&http.Cookie{
		Name:     "stream_token",
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   true,
		SameSite: h.streamSameSite(),
		MaxAge:   -1,
	})
	h.logger.Info("stream_cookie.cleared", "sameSite", sameSiteStr)
	return c.JSON(http.StatusOK, map[string]bool{"success": true})
}

func (h *FileHandler) StreamByCookie(c echo.Context) error {
	sub := c.Get("streamUserSubject").(string)
	id := c.Param("id")

	h.beginDownload()
	defer h.endDownload()

	meta, err := h.GetCachedMetadata(c.Request().Context(), id)
	if err != nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	if strings.HasPrefix(sub, "guest:") {
		if meta.Visibility != "PUBLIC_LINK" {
			return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
		}
	} else if meta.UserId != sub {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	return h.downloader.ServeDownload(c, info, c.Request().Header.Get("Range"), "inline", telegram.CacheScopePrivate)
}

func (h *FileHandler) StreamSharedFile(c echo.Context) error {
	shareToken := c.Param("shareToken")

	h.beginDownload()
	defer h.endDownload()

	meta, err := h.GetFreshMetadata(c.Request().Context(), shareToken)
	if err != nil || meta.Visibility != "PUBLIC_LINK" || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "Shared file not found"})
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	return h.downloader.ServeDownload(c, info, c.Request().Header.Get("Range"), "inline", telegram.CacheScopeSigned)
}

func (h *FileHandler) DownloadSharedFile(c echo.Context) error {
	tok := c.Param("token")
	fileID := c.Param("fileId")

	h.beginDownload()
	defer h.endDownload()

	verifyRes, err := h.grpcClient.VerifyFolderShare(c.Request().Context(), tok, fileID)
	if err != nil || !verifyRes.IsValid {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "File is not part of this shared link"})
	}

	meta, err := h.GetCachedMetadata(c.Request().Context(), fileID)
	if err != nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	return h.downloader.ServeDownload(c, info, c.Request().Header.Get("Range"), "attachment", telegram.CacheScopeSigned)
}

func (h *FileHandler) StreamSharedFolderFile(c echo.Context) error {
	tok := c.Param("token")
	fileID := c.Param("fileId")

	h.beginDownload()
	defer h.endDownload()

	verifyRes, err := h.grpcClient.VerifyFolderShare(c.Request().Context(), tok, fileID)
	if err != nil || !verifyRes.IsValid {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "File is not part of this shared link"})
	}

	meta, err := h.GetCachedMetadata(c.Request().Context(), fileID)
	if err != nil || (meta.Status != "complete" && meta.Status != "buffered") {
		return c.JSON(http.StatusNotFound, map[string]string{"message": "File not found"})
	}

	info, err := h.downloader.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	return h.downloader.ServeDownload(c, info, c.Request().Header.Get("Range"), "inline", telegram.CacheScopeSigned)
}

func (h *FileHandler) PurgeFiles(c echo.Context) error {
	var req []struct {
		TelegramMessageID int   `json:"telegramMessageId"`
		BotID             int64 `json:"botId"`
	}
	if err := c.Bind(&req); err != nil {
		return c.JSON(http.StatusBadRequest, map[string]string{"message": "Invalid payload"})
	}

	go func() {
		ctx := context.Background()
		for _, item := range req {
			if item.TelegramMessageID != 0 {
				_ = h.telegramClient.DeleteMessage(ctx, item.TelegramMessageID, item.BotID)
				time.Sleep(50 * time.Millisecond)
			}
		}
	}()

	return c.JSON(http.StatusOK, map[string]bool{"success": true})
}
