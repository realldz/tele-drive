package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func (c *TelegramClient) GetFileLink(ctx context.Context, fileID string, botID int64) (string, error) {
	if val, ok := c.fileLinkCache.Load(fileID); ok {
		cached := val.(CachedLink)
		if time.Now().Before(cached.ExpiryAt) {
			return cached.URL, nil
		}
	}

	linkInterface, err, _ := c.sfGroup.Do(fileID, func() (any, error) {
		select {
		case c.semaphore <- struct{}{}:
			defer func() { <-c.semaphore }()
		case <-ctx.Done():
			return "", ctx.Err()
		}

		if val, ok := c.fileLinkCache.Load(fileID); ok {
			cached := val.(CachedLink)
			if time.Now().Before(cached.ExpiryAt) {
				return cached.URL, nil
			}
		}

		link, err := c.resolveFileLink(ctx, fileID, botID)
		if err != nil {
			return "", err
		}

		c.fileLinkCache.Store(fileID, CachedLink{
			URL:      link,
			ExpiryAt: time.Now().Add(50 * time.Minute),
		})
		return link, nil
	})
	if err != nil {
		return "", err
	}
	return linkInterface.(string), nil
}

func (c *TelegramClient) resolveFileLink(ctx context.Context, fileID string, botID int64) (string, error) {
	bot, _ := c.getBot(botID)
	if bot == nil {
		return "", errors.New("no telegram bot configured")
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
		return "", err
	}
	defer resp.Body.Close()

	var tgResp TelegramResponse
	if err := json.NewDecoder(resp.Body).Decode(&tgResp); err != nil {
		return "", err
	}
	if !tgResp.OK {
		return "", fmt.Errorf("telegram getFile failed: %s", tgResp.Description)
	}

	var fileResult FileResult
	if err := json.Unmarshal(tgResp.Result, &fileResult); err != nil {
		return "", err
	}
	return fmt.Sprintf("%s/file/bot%s/%s", c.apiRoot, bot.Token, fileResult.FilePath), nil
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
