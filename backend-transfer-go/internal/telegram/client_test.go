package telegram

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestTelegramClient_InitUploadRecoverDeleteAndHotReload(t *testing.T) {
	var getMeCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			getMeCalls.Add(1)
			if strings.Contains(r.URL.Path, "/botmock_main_token/") {
				_, _ = w.Write([]byte(`{"ok":true,"result":{"id":12345,"is_bot":true,"username":"MockBot"}}`))
			} else {
				_, _ = w.Write([]byte(`{"ok":true,"result":{"id":67890,"is_bot":true,"username":"MockBot2"}}`))
			}
		case strings.HasSuffix(r.URL.Path, "/getFile"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"file_id":"mock_file_id","file_size":100,"file_path":"documents/mock.dat"}}`))
		case strings.HasSuffix(r.URL.Path, "/sendDocument"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":54321,"document":{"file_id":"new_mock_file_id","file_name":"test.txt","file_size":11}}}`))
		case strings.HasSuffix(r.URL.Path, "/deleteMessage"):
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		case strings.HasSuffix(r.URL.Path, "/forwardMessage"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":9999,"document":{"file_id":"forwarded_file_id","file_name":"test.txt","file_size":11}}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"ok":false,"description":"Not Found"}`))
		}
	}))
	defer server.Close()

	ctx := context.Background()
	client := NewTelegramClient(server.URL, "-10012345678", "mock_main_token", nil)
	if err := client.Init(ctx, []string{"mock_extra_token"}); err != nil {
		t.Fatalf("Init failed: %v", err)
	}
	if client.BotCount() != 2 || !client.IsHealthy() {
		t.Fatalf("expected 2 healthy bots, count=%d", client.BotCount())
	}

	link, err := client.GetFileLink(ctx, "mock_file_id", 12345)
	if err != nil {
		t.Fatalf("GetFileLink failed: %v", err)
	}
	expectedLink := fmt.Sprintf("%s/file/botmock_main_token/documents/mock.dat", server.URL)
	if link != expectedLink {
		t.Fatalf("link = %q, want %q", link, expectedLink)
	}

	// UploadFile works without Redis via local slot fallback.
	content := []byte("hello world")
	fileID, msgID, botID, err := client.UploadFile(ctx, bytes.NewReader(content), "test.txt", int64(len(content)))
	if err != nil {
		t.Fatalf("UploadFile failed: %v", err)
	}
	if fileID != "new_mock_file_id" || msgID != 54321 || (botID != 12345 && botID != 67890) {
		t.Fatalf("unexpected UploadFile result: (%q, %d, %d)", fileID, msgID, botID)
	}

	// Hot-reload via ApplyBotSnapshot with pre-resolved BotID must NOT call getMe!
	beforeCalls := getMeCalls.Load()
	if err := client.ApplyBotSnapshot(ctx, "-100999", []BotSnapshot{
		{BotID: 99999, Username: "HotBot", Token: "99999:secret", IsMain: true, IsUploadEnabled: true},
	}); err != nil {
		t.Fatalf("ApplyBotSnapshot failed: %v", err)
	}
	if getMeCalls.Load() != beforeCalls {
		t.Fatalf("ApplyBotSnapshot with non-zero BotID should not call getMe (before=%d after=%d)", beforeCalls, getMeCalls.Load())
	}
	if client.BotCount() != 1 {
		t.Fatalf("BotCount after hot-reload = %d, want 1", client.BotCount())
	}

	if _, _, err := client.RecoverFileID(ctx, 54321); err != nil {
		t.Fatalf("RecoverFileID failed: %v", err)
	}
	if err := client.DeleteMessage(ctx, 54321, 99999); err != nil {
		t.Fatalf("DeleteMessage failed: %v", err)
	}
}
