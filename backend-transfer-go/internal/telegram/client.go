package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

type Bot struct {
	ID       int64
	Token    string
	Username string
}

// BotUnauthorizedCallback is invoked asynchronously when Telegram rejects a bot with 401.
type BotUnauthorizedCallback func(botID int64)

type TelegramClient struct {
	apiRoot string

	mu            sync.RWMutex
	chatID        string
	mainBot       *Bot
	bots          map[int64]*Bot
	botList       []*Bot
	onBotUnauthed BotUnauthorizedCallback

	slotLimiter   UploadSlotLimiter
	httpClient    *http.Client
	fileLinkCache sync.Map // fileID -> CachedLink
	sfGroup       singleflight.Group
	semaphore     chan struct{}
}

type CachedLink struct {
	URL      string
	ExpiryAt time.Time
}

type TelegramResponse struct {
	OK          bool            `json:"ok"`
	Description string          `json:"description,omitempty"`
	ErrorCode   int             `json:"error_code,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Parameters  *struct {
		RetryAfter int `json:"retry_after,omitempty"`
	} `json:"parameters,omitempty"`
}

type Message struct {
	MessageID int       `json:"message_id"`
	Document  *Document `json:"document,omitempty"`
}

type Document struct {
	FileID   string `json:"file_id"`
	FileName string `json:"file_name"`
	FileSize int64  `json:"file_size"`
}

type FileResult struct {
	FileID   string `json:"file_id"`
	FileSize int64  `json:"file_size"`
	FilePath string `json:"file_path"`
}

type GetMeResult struct {
	ID       int64  `json:"id"`
	IsBot    bool   `json:"is_bot"`
	Username string `json:"username"`
}

func NewTelegramClient(apiRoot, chatID, mainToken string, limiter UploadSlotLimiter) *TelegramClient {
	if apiRoot == "" {
		apiRoot = "https://api.telegram.org"
	}
	if limiter == nil {
		limiter = NewRemoteBotRateLimiter(nil, "", nil)
	}

	var mainBot *Bot
	if mainToken != "" {
		mainBot = &Bot{Token: mainToken}
	}

	return &TelegramClient{
		apiRoot:     apiRoot,
		chatID:      chatID,
		mainBot:     mainBot,
		bots:        make(map[int64]*Bot),
		botList:     []*Bot{},
		slotLimiter: limiter,
		httpClient: &http.Client{
			Timeout: 5 * time.Minute,
		},
		semaphore: make(chan struct{}, 3),
	}
}

func (c *TelegramClient) SetOnBotUnauthorized(cb BotUnauthorizedCallback) {
	c.mu.Lock()
	c.onBotUnauthed = cb
	c.mu.Unlock()
}

func (c *TelegramClient) Init(ctx context.Context, extraTokens []string) error {
	c.mu.RLock()
	var mainToken string
	if c.mainBot != nil {
		mainToken = c.mainBot.Token
	}
	chatID := c.chatID
	c.mu.RUnlock()

	if mainToken == "" {
		return errors.New("main bot token is empty")
	}

	snaps := []BotSnapshot{{
		Token:           mainToken,
		IsMain:          true,
		IsUploadEnabled: true,
	}}
	for _, tok := range extraTokens {
		tok = strings.TrimSpace(tok)
		if tok != "" {
			snaps = append(snaps, BotSnapshot{Token: tok, IsUploadEnabled: true})
		}
	}
	return c.ApplyBotSnapshot(ctx, chatID, snaps)
}

func (c *TelegramClient) BotCount() int {
	c.mu.RLock()
	n := len(c.botList)
	c.mu.RUnlock()
	return n
}

func (c *TelegramClient) IsHealthy() bool {
	c.mu.RLock()
	ok := len(c.botList) > 0 && c.chatID != ""
	c.mu.RUnlock()
	return ok
}

func (c *TelegramClient) SemaphoreUsed() int {
	return len(c.semaphore)
}

func (c *TelegramClient) SemaphoreCapacity() int {
	return cap(c.semaphore)
}

func (c *TelegramClient) getBot(botID int64) (*Bot, string) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if b, ok := c.bots[botID]; ok && b != nil {
		return b, c.chatID
	}
	return c.mainBot, c.chatID
}

func (c *TelegramClient) notifyUnauthorized(botID int64) {
	if botID == 0 {
		return
	}
	c.mu.RLock()
	cb := c.onBotUnauthed
	c.mu.RUnlock()
	if cb != nil {
		go cb(botID)
	}
}

func (c *TelegramClient) getMe(ctx context.Context, token string) (*GetMeResult, error) {
	urlStr := fmt.Sprintf("%s/bot%s/getMe", c.apiRoot, token)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
	if err != nil {
		return nil, err
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	var tgResp TelegramResponse
	if err := json.NewDecoder(resp.Body).Decode(&tgResp); err != nil {
		return nil, err
	}
	if !tgResp.OK {
		return nil, fmt.Errorf("getMe failed: %s", tgResp.Description)
	}

	var me GetMeResult
	if err := json.Unmarshal(tgResp.Result, &me); err != nil {
		return nil, err
	}
	return &me, nil
}

func (c *TelegramClient) withRetry(ctx context.Context, botID int64, fn func() (*http.Response, error)) (*http.Response, error) {
	var lastErr error
	maxRetries := 3
	baseDelay := 1 * time.Second

	for attempt := 0; attempt <= maxRetries; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		resp, err := fn()
		if err == nil {
			if resp.StatusCode == http.StatusOK {
				return resp, nil
			}

			var tgResp TelegramResponse
			bodyBytes, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			_ = json.Unmarshal(bodyBytes, &tgResp)
			resp.Body = io.NopCloser(bytes.NewReader(bodyBytes))

			if resp.StatusCode == http.StatusUnauthorized || tgResp.ErrorCode == http.StatusUnauthorized {
				c.notifyUnauthorized(botID)
				resp.Body.Close()
				return resp, fmt.Errorf("telegram bot %d unauthorized: %s", botID, tgResp.Description)
			}

			isRetryable := false
			var delay time.Duration

			if resp.StatusCode == http.StatusTooManyRequests {
				isRetryable = true
				if tgResp.Parameters != nil && tgResp.Parameters.RetryAfter > 0 {
					delay = time.Duration(tgResp.Parameters.RetryAfter) * time.Second
				} else {
					delay = baseDelay * (1 << attempt)
				}
			} else if resp.StatusCode >= 500 || strings.Contains(strings.ToLower(tgResp.Description), "too many requests") {
				isRetryable = true
				delay = baseDelay * (1 << attempt)
			}

			if isRetryable && attempt < maxRetries {
				if err := sleepWithContext(ctx, delay); err != nil {
					resp.Body.Close()
					return nil, err
				}
				continue
			}

			resp.Body.Close()
			return resp, fmt.Errorf("telegram API error status=%d desc=%s", resp.StatusCode, tgResp.Description)
		}

		lastErr = err
		if attempt < maxRetries {
			if sErr := sleepWithContext(ctx, baseDelay*(1<<attempt)); sErr != nil {
				return nil, sErr
			}
			continue
		}
	}
	return nil, fmt.Errorf("failed after %d retries: %w", maxRetries, lastErr)
}

func (c *TelegramClient) UploadFile(ctx context.Context, r io.Reader, filename string, size int64) (string, int, int64, error) {
	var excluded []int64
	for tries := 0; tries < 3; tries++ {
		botID, err := c.slotLimiter.AcquireUploadSlot(ctx, excluded...)
		if err != nil {
			return "", 0, 0, fmt.Errorf("failed to acquire upload slot: %w", err)
		}

		c.mu.RLock()
		bot := c.bots[botID]
		chatID := c.chatID
		c.mu.RUnlock()

		if bot == nil {
			excluded = append(excluded, botID)
			continue
		}

		fileID, messageID, err := c.sendDocument(ctx, bot, chatID, r, filename, size)
		if err != nil {
			return "", 0, 0, err
		}
		return fileID, messageID, bot.ID, nil
	}
	return "", 0, 0, errors.New("no matching local bot configured for leased botId")
}

func (c *TelegramClient) sendDocument(ctx context.Context, bot *Bot, chatID string, r io.Reader, filename string, _ int64) (string, int, error) {
	bodyReader, bodyWriter := io.Pipe()
	mw := multipart.NewWriter(bodyWriter)
	errChan := make(chan error, 1)

	go func() {
		defer bodyWriter.Close()
		defer mw.Close()

		if err := mw.WriteField("chat_id", chatID); err != nil {
			errChan <- err
			return
		}
		fw, err := mw.CreateFormFile("document", filename)
		if err != nil {
			errChan <- err
			return
		}
		if _, err := io.Copy(fw, r); err != nil {
			errChan <- err
			return
		}
		errChan <- nil
	}()

	urlStr := fmt.Sprintf("%s/bot%s/sendDocument", c.apiRoot, bot.Token)
	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bodyReader)
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		return c.httpClient.Do(req)
	})

	writeErr := <-errChan
	if writeErr != nil {
		if resp != nil {
			resp.Body.Close()
		}
		return "", 0, fmt.Errorf("failed to write multipart payload: %w", writeErr)
	}
	if err != nil {
		return "", 0, err
	}
	defer resp.Body.Close()

	var tgResp TelegramResponse
	if err := json.NewDecoder(resp.Body).Decode(&tgResp); err != nil {
		return "", 0, err
	}
	if !tgResp.OK {
		return "", 0, fmt.Errorf("telegram sendDocument failed: %s", tgResp.Description)
	}

	var msg Message
	if err := json.Unmarshal(tgResp.Result, &msg); err != nil {
		return "", 0, err
	}
	if msg.Document == nil {
		return "", 0, errors.New("telegram bot API did not return a valid document object")
	}
	return msg.Document.FileID, msg.MessageID, nil
}
