package telegram

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

// BotSnapshot mirrors ConfigSnapshot's TelegramBotConfig entry for live hot-reload.
type BotSnapshot struct {
	BotID           int64
	Username        string
	Token           string
	IsMain          bool
	IsUploadEnabled bool
	RateLimitPerMin int32
}

// ApplyBotSnapshot hot-reloads chatID, mainBot, and the full bot map from a Core
// ConfigSnapshot without restarting. If BotID != 0 is already provided by Core,
// it populates the bot directly without blocking on Telegram's getMe endpoint.
func (c *TelegramClient) ApplyBotSnapshot(ctx context.Context, chatID string, snapshots []BotSnapshot) error {
	nextBots := make(map[int64]*Bot, len(snapshots))
	nextList := make([]*Bot, 0, len(snapshots))
	uploadIDs := make([]int64, 0, len(snapshots))
	var nextMain *Bot

	for _, snap := range snapshots {
		token := strings.TrimSpace(snap.Token)
		if token == "" {
			continue
		}

		botID := snap.BotID
		username := snap.Username
		if botID == 0 {
			me, err := c.getMe(ctx, token)
			if err == nil && me != nil {
				botID = me.ID
				if username == "" {
					username = me.Username
				}
			} else if parsedID, ok := parseBotIDFromToken(token); ok {
				botID = parsedID
			} else if err != nil {
				return fmt.Errorf("resolve bot id via getMe: %w", err)
			}
		}
		if botID == 0 {
			continue
		}

		b := &Bot{
			ID:       botID,
			Token:    token,
			Username: username,
		}
		nextBots[botID] = b
		nextList = append(nextList, b)

		if snap.IsMain || nextMain == nil {
			if snap.IsMain || nextMain == nil {
				nextMain = b
			}
		}
		if snap.IsUploadEnabled {
			uploadIDs = append(uploadIDs, botID)
		}
	}

	// Ensure a deterministic mainBot preference when an explicit IsMain exists.
	for _, snap := range snapshots {
		if snap.IsMain {
			if b, ok := nextBots[snap.BotID]; ok {
				nextMain = b
				break
			}
		}
	}
	if len(uploadIDs) == 0 && nextMain != nil {
		uploadIDs = append(uploadIDs, nextMain.ID)
	}

	c.mu.Lock()
	if chatID != "" {
		c.chatID = chatID
	}
	c.mainBot = nextMain
	c.bots = nextBots
	c.botList = nextList
	c.mu.Unlock()

	if c.slotLimiter != nil {
		c.slotLimiter.SetLocalBotIDs(uploadIDs)
	}
	return nil
}

func parseBotIDFromToken(token string) (int64, bool) {
	colon := strings.IndexByte(token, ':')
	if colon <= 0 {
		return 0, false
	}
	id, err := strconv.ParseInt(token[:colon], 10, 64)
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}
