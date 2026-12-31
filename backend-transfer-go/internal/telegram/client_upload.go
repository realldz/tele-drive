package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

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

func (c *TelegramClient) sendDocument(ctx context.Context, bot *Bot, chatID string, r io.Reader, filename string, size int64) (string, int, error) {
	c.mu.RLock()
	stager := c.stager
	logger := c.logger
	c.mu.RUnlock()

	if stager != nil && c.isLocalAPIRoot() {
		return c.sendDocumentLocalStaged(ctx, bot, chatID, stager, logger, r, filename, size)
	}
	return c.sendDocumentStreamMultipart(ctx, bot, chatID, r, filename)
}

func (c *TelegramClient) sendDocumentLocalStaged(
	ctx context.Context,
	bot *Bot,
	chatID string,
	stager *LocalUploadStager,
	logger *slog.Logger,
	r io.Reader,
	filename string,
	size int64,
) (string, int, error) {
	staged, err := stager.Stage(ctx, r, filename, size)
	if err != nil {
		return "", 0, fmt.Errorf("failed to stage upload locally: %w", err)
	}
	defer staged.Cleanup()

	fileURI := "file://" + filepath.ToSlash(staged.Path)
	payloadBytes, err := json.Marshal(map[string]string{
		"chat_id":  chatID,
		"document": fileURI,
	})
	if err != nil {
		return "", 0, err
	}

	urlStr := fmt.Sprintf("%s/bot%s/sendDocument", c.apiRoot, bot.Token)
	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bytes.NewReader(payloadBytes))
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		return c.httpClient.Do(req)
	})
	if err != nil {
		if isFileURIRejectedError(resp, err) {
			if logger != nil {
				logger.Warn("telegram.upload.file_uri_rejected_fallback_multipart",
					"botId", bot.ID,
					"tier", staged.Tier,
					"stagedPath", staged.Path,
					"error", err,
				)
			}
			return c.sendStagedFileMultipart(ctx, bot, chatID, staged.Path, filename)
		}
		return "", 0, err
	}
	defer resp.Body.Close()

	if logger != nil {
		logger.Debug("telegram.upload.file_uri_sent",
			"botId", bot.ID,
			"tier", staged.Tier,
			"size", staged.Size,
		)
	}
	return decodeSendDocumentResponse(resp.Body)
}

func (c *TelegramClient) sendStagedFileMultipart(
	ctx context.Context,
	bot *Bot,
	chatID string,
	stagedPath string,
	filename string,
) (string, int, error) {
	urlStr := fmt.Sprintf("%s/bot%s/sendDocument", c.apiRoot, bot.Token)
	resp, err := c.withRetry(ctx, bot.ID, func() (*http.Response, error) {
		f, openErr := os.Open(stagedPath)
		if openErr != nil {
			return nil, openErr
		}

		bodyReader, bodyWriter := io.Pipe()
		mw := multipart.NewWriter(bodyWriter)
		errChan := make(chan error, 1)

		go func() {
			defer f.Close()
			var writeErr error
			defer func() {
				if closeErr := mw.Close(); writeErr == nil && closeErr != nil {
					writeErr = closeErr
				}
				if writeErr != nil {
					_ = bodyWriter.CloseWithError(writeErr)
				} else {
					_ = bodyWriter.Close()
				}
				errChan <- writeErr
			}()

			if writeErr = mw.WriteField("chat_id", chatID); writeErr != nil {
				return
			}
			fw, createErr := mw.CreateFormFile("document", filename)
			if createErr != nil {
				writeErr = createErr
				return
			}
			_, writeErr = io.Copy(fw, f)
		}()

		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bodyReader)
		if reqErr != nil {
			_ = bodyReader.Close()
			<-errChan
			return nil, reqErr
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		httpResp, doErr := c.httpClient.Do(req)
		_ = bodyReader.Close()
		writeErr := <-errChan
		if doErr != nil {
			return nil, doErr
		}
		if writeErr != nil {
			if httpResp != nil {
				httpResp.Body.Close()
			}
			return nil, fmt.Errorf("failed to write staged multipart payload: %w", writeErr)
		}
		return httpResp, nil
	})
	if err != nil {
		return "", 0, err
	}
	defer resp.Body.Close()
	return decodeSendDocumentResponse(resp.Body)
}

func (c *TelegramClient) sendDocumentStreamMultipart(
	ctx context.Context,
	bot *Bot,
	chatID string,
	r io.Reader,
	filename string,
) (string, int, error) {
	bodyReader, bodyWriter := io.Pipe()
	mw := multipart.NewWriter(bodyWriter)
	errChan := make(chan error, 1)

	go func() {
		var writeErr error
		defer func() {
			if closeErr := mw.Close(); writeErr == nil && closeErr != nil {
				writeErr = closeErr
			}
			if writeErr != nil {
				_ = bodyWriter.CloseWithError(writeErr)
			} else {
				_ = bodyWriter.Close()
			}
			errChan <- writeErr
		}()

		if writeErr = mw.WriteField("chat_id", chatID); writeErr != nil {
			return
		}
		fw, createErr := mw.CreateFormFile("document", filename)
		if createErr != nil {
			writeErr = createErr
			return
		}
		_, writeErr = io.Copy(fw, r)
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
	_ = bodyReader.Close()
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
	return decodeSendDocumentResponse(resp.Body)
}

func decodeSendDocumentResponse(body io.Reader) (string, int, error) {
	var tgResp TelegramResponse
	if err := json.NewDecoder(body).Decode(&tgResp); err != nil {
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

func isFileURIRejectedError(resp *http.Response, err error) bool {
	if err == nil {
		return false
	}
	is400 := (resp != nil && resp.StatusCode == http.StatusBadRequest) ||
		strings.Contains(err.Error(), "status=400")
	if !is400 {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "wrong file identifier/http url specified") ||
		strings.Contains(lower, "unsupported url protocol") ||
		strings.Contains(lower, "failed to get http url content")
}
