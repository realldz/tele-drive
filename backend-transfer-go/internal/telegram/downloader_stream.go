package telegram

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

func (d *Downloader) resolveFileTarget(ctx context.Context, fileID string, botID int64, msgID *int, _ *string) (FileTarget, string, int64, error) {
	target, err := d.telegramClient.ResolveFileTarget(ctx, fileID, botID)
	if err == nil {
		return target, fileID, botID, nil
	}
	if msgID == nil {
		return FileTarget{}, "", 0, fmt.Errorf("bot %d unavailable and no messageID for recovery: %w", botID, err)
	}

	newFileID, newBotID, err := d.telegramClient.RecoverFileID(ctx, *msgID)
	if err != nil {
		return FileTarget{}, "", 0, fmt.Errorf("failed to recover fileID: %w", err)
	}

	if d.logger != nil {
		d.logger.Warn("FileID recovery occurred, database update skipped", "newFileID", newFileID, "newBotID", newBotID)
	}
	refreshed, err := d.telegramClient.ResolveFileTarget(ctx, newFileID, newBotID)
	if err != nil {
		return FileTarget{}, "", 0, err
	}
	return refreshed, newFileID, newBotID, nil
}

func (d *Downloader) openStreamRange(ctx context.Context, fileID string, botID int64, msgID *int, chunkRef *string, start, end int64) (io.ReadCloser, error) {
	target, effFileID, effBotID, err := d.resolveFileTarget(ctx, fileID, botID, msgID, chunkRef)
	if err != nil {
		return nil, err
	}

	if target.LocalPath != "" {
		localDataDir := d.telegramClient.LocalDataDir()
		rc, openErr := OpenLocalFileRange(localDataDir, target.LocalPath, start, end)
		if openErr == nil {
			if d.logger != nil {
				d.logger.Debug("telegram.download.local_volume_read",
					"fileId", effFileID,
					"path", target.LocalPath,
					"start", start,
					"end", end,
				)
			}
			return rc, nil
		}

		if errors.Is(openErr, os.ErrNotExist) {
			if d.logger != nil {
				d.logger.Info("telegram.download.local_file_missing_reresolve",
					"fileId", effFileID,
					"stalePath", target.LocalPath,
				)
			}
			d.telegramClient.InvalidateFileLink(effFileID)
			refreshed, rErr := d.telegramClient.ResolveFileTarget(ctx, effFileID, effBotID)
			if rErr == nil {
				target = refreshed
				if target.LocalPath != "" {
					rcRetry, retryErr := OpenLocalFileRange(localDataDir, target.LocalPath, start, end)
					if retryErr == nil {
						return rcRetry, nil
					}
					openErr = retryErr
				}
			} else if d.logger != nil {
				d.logger.Warn("telegram.download.local_reresolve_failed",
					"fileId", effFileID,
					"error", rErr,
				)
			}
		}

		if d.logger != nil {
			d.logger.Warn("telegram.download.local_open_fallback_http",
				"fileId", effFileID,
				"path", target.LocalPath,
				"error", openErr,
			)
		}
	}

	return d.fetchWithRange(ctx, target.URL, start, end)
}

func (d *Downloader) fetchWithRange(ctx context.Context, targetURL string, start, end int64) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	if start >= 0 && end >= 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
	}

	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		resp.Body.Close()
		return nil, fmt.Errorf("unexpected status code from Telegram: %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func (d *Downloader) streamSingle(ctx context.Context, w io.Writer, info *DownloadInfo, start, end int64) error {
	respBody, err := d.openStreamRange(ctx, info.TelegramFileID, info.BotID, info.TelegramMessageID, nil, start, end)
	if err != nil {
		return err
	}
	defer respBody.Close()

	var reader io.Reader = respBody
	if info.IsEncrypted && info.DEK != nil && info.IV != nil {
		reader, err = d.cryptoEngine.DecryptStreamWithOffset(respBody, info.DEK, info.IV, start)
		if err != nil {
			return err
		}
	}

	_, err = io.Copy(w, reader)
	return err
}

func (d *Downloader) streamChunked(ctx context.Context, w io.Writer, info *DownloadInfo, start, end int64) error {
	currentOffset := int64(0)
	type chunkToFetch struct {
		chunk             ChunkInfo
		fetchStart        int64
		fetchEnd          int64
		byteOffsetInChunk int64
	}
	var chunksToFetch []chunkToFetch

	for _, chunk := range info.Chunks {
		chunkStart := currentOffset
		chunkEnd := currentOffset + chunk.Size - 1

		if start <= chunkEnd && end >= chunkStart {
			fetchStart := max(start, chunkStart) - chunkStart
			fetchEnd := min(end, chunkEnd) - chunkStart

			chunksToFetch = append(chunksToFetch, chunkToFetch{
				chunk:             chunk,
				fetchStart:        fetchStart,
				fetchEnd:          fetchEnd,
				byteOffsetInChunk: fetchStart,
			})
		}
		currentOffset += chunk.Size
	}

	prefetchAhead := 2
	for i, chunkReq := range chunksToFetch {
		for p := i + 1; p < i+1+prefetchAhead && p < len(chunksToFetch); p++ {
			if !chunksToFetch[p].chunk.IsBuffered {
				c := chunksToFetch[p].chunk
				go func() {
					_, _, _, _ = d.resolveFileTarget(context.Background(), c.TelegramFileID, c.BotID, c.TelegramMessageID, &c.ID)
				}()
			}
		}

		if chunkReq.chunk.IsBuffered && chunkReq.chunk.TempStorageKey != "" {
			reader, err := d.tempStorage.ReadRange(chunkReq.chunk.TempStorageKey, chunkReq.fetchStart, chunkReq.fetchEnd-chunkReq.fetchStart+1)
			if err != nil {
				return err
			}
			_, err = io.Copy(w, reader)
			reader.Close()
			if err != nil {
				return err
			}
		} else {
			respBody, err := d.openStreamRange(
				ctx,
				chunkReq.chunk.TelegramFileID,
				chunkReq.chunk.BotID,
				chunkReq.chunk.TelegramMessageID,
				&chunkReq.chunk.ID,
				chunkReq.fetchStart,
				chunkReq.fetchEnd,
			)
			if err != nil {
				return err
			}

			var reader io.Reader = respBody
			if info.IsEncrypted && info.DEK != nil && chunkReq.chunk.IV != nil {
				reader, err = d.cryptoEngine.DecryptStreamWithOffset(respBody, info.DEK, chunkReq.chunk.IV, chunkReq.byteOffsetInChunk)
				if err != nil {
					respBody.Close()
					return err
				}
			}

			_, err = io.Copy(w, reader)
			respBody.Close()
			if err != nil {
				return err
			}
		}
	}

	return nil
}

func (d *Downloader) ServeStream(w http.ResponseWriter, r *http.Request, meta *pb.FileMetadata, scope DownloadCacheScope) error {
	ctx := r.Context()
	size := meta.Size
	if d.ApplyCacheHeaders(ctx, w, scope, meta.Id, size, r.Header.Get("If-None-Match")) {
		return nil
	}

	rangeHeader := r.Header.Get("Range")
	start, end := int64(0), size-1
	isPartial := false

	if rangeHeader != "" && strings.HasPrefix(rangeHeader, "bytes=") {
		parts := strings.Split(strings.TrimPrefix(rangeHeader, "bytes="), "-")
		if len(parts) == 2 {
			isPartial = true
			if parts[0] != "" {
				start, _ = strconv.ParseInt(parts[0], 10, 64)
			}
			if parts[1] != "" {
				end, _ = strconv.ParseInt(parts[1], 10, 64)
			}
		}
	}

	if size == 0 && !isPartial {
		w.Header().Set("Content-Type", meta.MimeType)
		w.Header().Set("Content-Length", "0")
		w.Header().Set("Accept-Ranges", "bytes")
		if d.logger != nil {
			d.logger.Info("download.zero_byte_served", "fileId", meta.Id, "size", size)
		}
		w.WriteHeader(http.StatusOK)
		return nil
	}

	if start > end || start >= size {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return nil
	}
	if end >= size {
		end = size - 1
	}

	contentLength := end - start + 1
	w.Header().Set("Content-Type", meta.MimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(contentLength, 10))
	w.Header().Set("Accept-Ranges", "bytes")

	if isPartial {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, size))
		w.WriteHeader(http.StatusPartialContent)
	} else {
		w.WriteHeader(http.StatusOK)
	}

	info, err := d.GetDownloadInfo(meta)
	if err != nil {
		return err
	}

	if info.IsBuffered {
		reader, err := d.tempStorage.ReadRange(info.TempStorageKey, start, contentLength)
		if err != nil {
			return err
		}
		defer reader.Close()
		_, err = io.Copy(w, reader)
		return err
	}

	if !info.IsChunked {
		return d.streamSingle(ctx, w, info, start, end)
	}
	return d.streamChunked(ctx, w, info, start, end)
}

// StreamFullFile writes the entire decrypted contents of a file to w (used by ZIP worker).
func (d *Downloader) StreamFullFile(ctx context.Context, w io.Writer, info *DownloadInfo) error {
	if info.IsBuffered {
		reader, err := d.tempStorage.Read(info.TempStorageKey)
		if err != nil {
			return err
		}
		defer reader.Close()
		_, err = io.Copy(w, reader)
		return err
	}

	if !info.IsChunked {
		return d.streamSingle(ctx, w, info, 0, info.Size-1)
	}
	return d.streamChunked(ctx, w, info, 0, info.Size-1)
}
