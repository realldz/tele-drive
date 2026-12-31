package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

func (c *TelegramClient) InvalidateFileLink(fileID string) {
	c.fileLinkCache.Delete(fileID)
}

func (c *TelegramClient) GetFileLink(ctx context.Context, fileID string, botID int64) (string, error) {
	target, err := c.ResolveFileTarget(ctx, fileID, botID)
	if err != nil {
		return "", err
	}
	return target.URL, nil
}

func (c *TelegramClient) ResolveFileTarget(ctx context.Context, fileID string, botID int64) (FileTarget, error) {
	if val, ok := c.fileLinkCache.Load(fileID); ok {
		cached := val.(CachedLink)
		if time.Now().Before(cached.ExpiryAt) {
			return c.buildFileTarget(fileID, cached), nil
		}
	}

	cachedInterface, err, _ := c.sfGroup.Do(fileID, func() (any, error) {
		select {
		case c.semaphore <- struct{}{}:
			defer func() { <-c.semaphore }()
		case <-ctx.Done():
			return CachedLink{}, ctx.Err()
		}

		if val, ok := c.fileLinkCache.Load(fileID); ok {
			cached := val.(CachedLink)
			if time.Now().Before(cached.ExpiryAt) {
				return cached, nil
			}
		}

		link, filePath, err := c.resolveFileLink(ctx, fileID, botID)
		if err != nil {
			return CachedLink{}, err
		}

		entry := CachedLink{
			URL:      link,
			FilePath: filePath,
			ExpiryAt: time.Now().Add(50 * time.Minute),
		}
		c.fileLinkCache.Store(fileID, entry)
		return entry, nil
	})
	if err != nil {
		return FileTarget{}, err
	}
	return c.buildFileTarget(fileID, cachedInterface.(CachedLink)), nil
}

func (c *TelegramClient) buildFileTarget(fileID string, cached CachedLink) FileTarget {
	target := FileTarget{
		URL:      cached.URL,
		FilePath: cached.FilePath,
	}

	c.mu.RLock()
	localDataDir := c.localDataDir
	logger := c.logger
	c.mu.RUnlock()

	if localDataDir != "" && c.isLocalAPIRoot() && cached.FilePath != "" {
		if validLocal, ok := ResolveValidatedLocalPath(localDataDir, cached.FilePath); ok {
			target.LocalPath = validLocal
		} else if looksLikeUnexpectedLocalPath(cached.FilePath) && logger != nil {
			logger.Warn("telegram.local_read.invalid_file_path_rejected",
				"fileId", fileID,
				"filePath", cached.FilePath,
				"localDataDir", localDataDir,
			)
		}
	}
	return target
}

func (c *TelegramClient) resolveFileLink(ctx context.Context, fileID string, botID int64) (string, string, error) {
	bot, _ := c.getBot(botID)
	if bot == nil {
		return "", "", errors.New("no telegram bot configured")
	}

	urlStr := fmt.Sprintf("%s/bot%s/getFile?file_id=%s", c.apiRoot, bot.Token, url.QueryEscape(fileID))
	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
		if reqErr != nil {
			return nil, reqErr
		}
		return c.httpClient.Do(req)
	})
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()

	var tgResp TelegramResponse
	if err := json.NewDecoder(resp.Body).Decode(&tgResp); err != nil {
		return "", "", err
	}
	if !tgResp.OK {
		return "", "", fmt.Errorf("telegram getFile failed: %s", tgResp.Description)
	}

	var fileResult FileResult
	if err := json.Unmarshal(tgResp.Result, &fileResult); err != nil {
		return "", "", err
	}
	relURLPath := strings.TrimPrefix(filepath.ToSlash(fileResult.FilePath), "/")
	return fmt.Sprintf("%s/file/bot%s/%s", c.apiRoot, bot.Token, relURLPath), fileResult.FilePath, nil
}

func (c *TelegramClient) DeleteMessage(ctx context.Context, messageID int, botID int64) error {
	bot, chatID := c.getBot(botID)
	if bot == nil {
		return errors.New("no telegram bot configured")
	}

	urlStr := fmt.Sprintf("%s/bot%s/deleteMessage", c.apiRoot, bot.Token)
	bodyBytes, _ := json.Marshal(map[string]any{
		"chat_id":    chatID,
		"message_id": messageID,
	})

	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bytes.NewReader(bodyBytes))
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		return c.httpClient.Do(req)
	})
	if err != nil {
		errMsg := err.Error()
		if strings.Contains(errMsg, "message can't be deleted") ||
			strings.Contains(errMsg, "message to delete not found") ||
			strings.Contains(errMsg, "message identifier is not specified") {
			return nil
		}
		return err
	}
	resp.Body.Close()
	return nil
}

func (c *TelegramClient) RecoverFileID(ctx context.Context, telegramMessageID int) (string, int64, error) {
	c.mu.RLock()
	bot := c.mainBot
	chatID := c.chatID
	c.mu.RUnlock()
	if bot == nil {
		return "", 0, errors.New("no main telegram bot configured")
	}

	urlStr := fmt.Sprintf("%s/bot%s/forwardMessage", c.apiRoot, bot.Token)
	bodyBytes, _ := json.Marshal(map[string]any{
		"chat_id":              chatID,
		"from_chat_id":         chatID,
		"message_id":           telegramMessageID,
		"disable_notification": true,
	})

	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bytes.NewReader(bodyBytes))
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		return c.httpClient.Do(req)
	})
	if err != nil {
		return "", 0, fmt.Errorf("failed to forward message during recovery: %w", err)
	}
	defer resp.Body.Close()

	var tgResp TelegramResponse
	if err := json.NewDecoder(resp.Body).Decode(&tgResp); err != nil {
		return "", 0, err
	}
	if !tgResp.OK {
		return "", 0, fmt.Errorf("telegram forwardMessage failed: %s", tgResp.Description)
	}

	var msg Message
	if err := json.Unmarshal(tgResp.Result, &msg); err != nil {
		return "", 0, err
	}
	if msg.Document == nil {
		return "", 0, errors.New("recovered message has no document")
	}

	go func() {
		ctxDel, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = c.DeleteMessage(ctxDel, msg.MessageID, bot.ID)
	}()

	return msg.Document.FileID, bot.ID, nil
}
