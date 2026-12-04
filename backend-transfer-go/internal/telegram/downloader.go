package telegram

import (
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/settings"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
)

type DownloadInfo struct {
	ID                string
	Filename          string
	Size              int64
	MimeType          string
	IsBuffered        bool
	TempStorageKey    string
	IsChunked         bool
	TelegramFileID    string
	BotID             int64
	TelegramMessageID *int
	IsEncrypted       bool
	DEK               []byte
	IV                []byte
	Chunks            []ChunkInfo
}

type ChunkInfo struct {
	ID                string
	TelegramFileID    string
	BotID             int64
	TelegramMessageID *int
	IV                []byte
	Size              int64
	IsBuffered        bool
	TempStorageKey    string
}

type Downloader struct {
	telegramClient   *TelegramClient
	cryptoEngine     *crypto.CryptoEngine
	tempStorage      *storage.TempStorage
	httpClient       *http.Client
	logger           *slog.Logger
	bandwidthEnabled bool
	batchReporter    BandwidthReporter
	quotaResolver    *QuotaResolver
	settingsResolver *settings.Resolver
}

func NewDownloader(
	telegramClient *TelegramClient,
	cryptoEngine *crypto.CryptoEngine,
	tempStorage *storage.TempStorage,
	logger *slog.Logger,
	bandwidthEnabled bool,
	batchReporter BandwidthReporter,
	quotaResolver *QuotaResolver,
	settingsResolver *settings.Resolver,
) *Downloader {
	return &Downloader{
		telegramClient:   telegramClient,
		cryptoEngine:     cryptoEngine,
		tempStorage:      tempStorage,
		logger:           logger,
		bandwidthEnabled: bandwidthEnabled,
		batchReporter:    batchReporter,
		quotaResolver:    quotaResolver,
		settingsResolver: settingsResolver,
		httpClient: &http.Client{
			Timeout: 10 * time.Minute,
		},
	}
}

func (d *Downloader) multiThreadEnabled(ctx context.Context) bool {
	if d.settingsResolver == nil {
		return true
	}
	return d.settingsResolver.GetBool(ctx, "ENABLE_MULTI_THREAD_DOWNLOAD", true)
}

func (d *Downloader) GetDownloadInfo(meta *pb.FileMetadata) (*DownloadInfo, error) {
	var dek []byte
	var err error
	if meta.IsEncrypted && meta.EncryptedKey != "" {
		dek, err = d.cryptoEngine.DecryptKey(meta.EncryptedKey)
		if err != nil {
			return nil, err
		}
	}

	var iv []byte
	if meta.EncryptionIv != "" {
		iv, _ = hex.DecodeString(meta.EncryptionIv)
	}

	if meta.Status == "buffered" && !meta.IsChunked {
		tempKey := meta.TempStorageKey
		if tempKey == "" {
			tempKey = fmt.Sprintf("buf/%s.tmp", meta.Id)
		}
		return &DownloadInfo{
			ID:             meta.Id,
			Filename:       meta.Filename,
			Size:           meta.Size,
			MimeType:       meta.MimeType,
			IsBuffered:     true,
			TempStorageKey: tempKey,
			IsChunked:      false,
		}, nil
	}

	if !meta.IsChunked && meta.TelegramFileId != "" {
		var msgID *int
		if meta.TelegramMessageId != 0 {
			val := int(meta.TelegramMessageId)
			msgID = &val
		}

		return &DownloadInfo{
			ID:                meta.Id,
			Filename:          meta.Filename,
			Size:              meta.Size,
			MimeType:          meta.MimeType,
			IsBuffered:        false,
			IsChunked:         false,
			TelegramFileID:    meta.TelegramFileId,
			BotID:             meta.BotId,
			TelegramMessageID: msgID,
			IsEncrypted:       meta.IsEncrypted,
			DEK:               dek,
			IV:                iv,
		}, nil
	}

	chunks := make([]ChunkInfo, len(meta.Chunks))
	for i, c := range meta.Chunks {
		var chunkIv []byte
		if c.EncryptionIv != "" {
			chunkIv, _ = hex.DecodeString(c.EncryptionIv)
		}

		isBuffered := c.TelegramFileId == ""
		var tempKey string
		if isBuffered {
			tempKey = c.TempStorageKey
			if tempKey == "" {
				tempKey = fmt.Sprintf("chunk/%s/%d.tmp", meta.Id, c.ChunkIndex)
			}
		}

		var msgID *int
		if c.TelegramMessageId != 0 {
			val := int(c.TelegramMessageId)
			msgID = &val
		}

		chunks[i] = ChunkInfo{
			ID:                fmt.Sprintf("%s-chunk-%d", meta.Id, c.ChunkIndex),
			TelegramFileID:    c.TelegramFileId,
			BotID:             c.BotId,
			TelegramMessageID: msgID,
			IV:                chunkIv,
			Size:              int64(c.Size),
			IsBuffered:        isBuffered,
			TempStorageKey:    tempKey,
		}
	}

	return &DownloadInfo{
		ID:          meta.Id,
		Filename:    meta.Filename,
		Size:        meta.Size,
		MimeType:    meta.MimeType,
		IsBuffered:  false,
		IsChunked:   true,
		Chunks:      chunks,
		IsEncrypted: meta.IsEncrypted,
		DEK:         dek,
	}, nil
}

func (d *Downloader) ServeDownload(c echo.Context, info *DownloadInfo, rangeHeader string, disposition string, scope DownloadCacheScope) error {
	fileSize := info.Size
	start := int64(0)
	end := fileSize - 1

	ifNoneMatch := c.Request().Header.Get("If-None-Match")
	applyCacheOr304 := func() bool {
		return d.ApplyCacheHeaders(c.Request().Context(), c.Response().Writer, scope, info.ID, info.Size, ifNoneMatch)
	}

	multiThread := d.multiThreadEnabled(c.Request().Context())
	hasRangeHeader := rangeHeader != "" && multiThread
	isRange := false
	if hasRangeHeader {
		parts := strings.Split(rangeHeader, "=")
		if len(parts) == 2 && parts[0] == "bytes" {
			rangeParts := strings.Split(parts[1], "-")
			if len(rangeParts) == 2 {
				if rangeParts[0] == "" {
					if suffix, err := strconv.ParseInt(rangeParts[1], 10, 64); err == nil && suffix > 0 {
						start = max(0, fileSize-suffix)
						isRange = true
					}
				} else if s, err := strconv.ParseInt(rangeParts[0], 10, 64); err == nil {
					start = s
					isRange = true
					if rangeParts[1] != "" {
						if e, err := strconv.ParseInt(rangeParts[1], 10, 64); err == nil {
							end = e
						}
					}
				}
			}
		}
	}

	if fileSize == 0 && !isRange {
		if applyCacheOr304() {
			return nil
		}
		res := c.Response()
		if multiThread {
			res.Header().Set("Accept-Ranges", "bytes")
		}
		res.Header().Set("Content-Length", "0")
		res.Header().Set("Content-Type", info.MimeType)
		if d.logger != nil {
			d.logger.Info("download.zero_byte_served", "fileId", info.ID, "size", fileSize)
		}
		res.WriteHeader(http.StatusOK)
		return nil
	}

	if start >= fileSize {
		c.Response().Header().Set("Content-Range", fmt.Sprintf("bytes */%d", fileSize))
		return c.NoContent(http.StatusRequestedRangeNotSatisfiable)
	}
	if end >= fileSize {
		end = fileSize - 1
	}

	contentLength := end - start + 1

	lock, err := d.CheckAndLockBandwidth(c, info.ID, fileSize, contentLength, hasRangeHeader)
	if err != nil {
		return err
	}

	initialSize := c.Response().Size
	defer func() {
		actualBytes := c.Response().Size - initialSize
		d.RefundAndReconcile(lock, actualBytes)
	}()

	if applyCacheOr304() {
		return nil
	}

	res := c.Response()
	if multiThread {
		res.Header().Set("Accept-Ranges", "bytes")
	}
	res.Header().Set("Content-Length", strconv.FormatInt(contentLength, 10))
	res.Header().Set("Content-Type", info.MimeType)

	if disposition == "attachment" {
		quoted := strings.NewReplacer("\\", "\\\\", "\"", "\\\"").Replace(info.Filename)
		res.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, quoted, url.PathEscape(info.Filename)))
	} else {
		res.Header().Set("Content-Disposition", "inline")
	}

	if isRange {
		res.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, fileSize))
		res.WriteHeader(http.StatusPartialContent)
	} else {
		res.WriteHeader(http.StatusOK)
	}
	res.Flush()

	ctx := c.Request().Context()
	if info.IsBuffered {
		reader, err := d.tempStorage.ReadRange(info.TempStorageKey, start, contentLength)
		if err != nil {
			return err
		}
		defer reader.Close()
		_, err = io.Copy(res, reader)
		return err
	}

	if !info.IsChunked {
		return d.streamSingle(ctx, res, info, start, end)
	}
	return d.streamChunked(ctx, res, info, start, end)
}
