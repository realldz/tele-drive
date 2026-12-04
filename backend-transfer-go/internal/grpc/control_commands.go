package grpc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/logquery"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
)

func (l *ControlLoop) handleCommand(ctx context.Context, sender *streamSender, cmd *pb.CoreCommand) {
	corrID := cmd.GetCorrelationId()

	reply := func(ok bool, payloadJSON string, errMsg string) {
		if corrID == "" {
			return
		}
		if sendErr := sender.Send(&pb.NodeEvent{
			Payload: &pb.NodeEvent_CommandResponse{
				CommandResponse: &pb.CommandResponse{
					CorrelationId: corrID,
					Ok:            ok,
					Error:         errMsg,
					JsonPayload:   payloadJSON,
				},
			},
		}); sendErr != nil {
			l.logger.Warn("control_loop.command_response.send_failed", "correlationId", corrID, "error", sendErr)
		}
	}

	switch p := cmd.Payload.(type) {
	case *pb.CoreCommand_ConfigSnapshot:
		err := l.applyConfigSnapshot(ctx, p.ConfigSnapshot)
		if err != nil {
			l.logger.Error("control_loop.config_snapshot.failed", "error", err)
			reply(false, "", err.Error())
			return
		}
		// Push a fresh heartbeat right away so Core sees updated pool/bot/drain stats.
		_ = sender.Send(l.buildHeartbeatEvent())
		reply(true, `{}`, "")

	case *pb.CoreCommand_SetDrainMode:
		desired := drain.State(p.SetDrainMode.GetDesiredState())
		if l.opts.DrainManager != nil {
			l.opts.DrainManager.SetDesiredState(desired)
			reply(true, fmt.Sprintf(`{"state":%q}`, l.opts.DrainManager.State()), "")
		} else {
			reply(true, fmt.Sprintf(`{"state":%q}`, desired), "")
		}

	case *pb.CoreCommand_FlushAndConfirm:
		payloadJSON, err := l.execFlushAndConfirm(ctx, p.FlushAndConfirm.GetFileId())
		if err != nil {
			l.logger.Error("control_loop.flush_and_confirm.failed", "fileId", p.FlushAndConfirm.GetFileId(), "error", err)
			reply(false, "", err.Error())
			return
		}
		reply(true, payloadJSON, "")

	case *pb.CoreCommand_EnqueueBufferedRetry:
		enqueued := l.execEnqueueBufferedRetry(p.EnqueueBufferedRetry.GetItems())
		reply(true, fmt.Sprintf(`{"enqueued":%d}`, enqueued), "")

	case *pb.CoreCommand_DeleteTempKeys:
		deleted := l.execDeleteTempKeys(p.DeleteTempKeys.GetKeys())
		reply(true, fmt.Sprintf(`{"deleted":%d}`, deleted), "")

	case *pb.CoreCommand_PurgeTelegramMessages:
		msgs := p.PurgeTelegramMessages.GetMessages()
		l.execPurgeTelegramMessagesAsync(msgs)
		reply(true, fmt.Sprintf(`{"accepted":%d}`, len(msgs)), "")

	case *pb.CoreCommand_DispatchZipJob:
		jobID := p.DispatchZipJob.GetJobId()
		l.logger.Info("control_loop.dispatch_zip_job", "jobId", jobID)
		if l.opts.ZipController != nil && jobID != "" {
			l.opts.ZipController.Process(jobID)
		}
		reply(true, `{"accepted":true}`, "")

	case *pb.CoreCommand_CancelZipJob:
		jobID := p.CancelZipJob.GetJobId()
		cancelled := false
		if l.opts.ZipController != nil && jobID != "" {
			cancelled = l.opts.ZipController.Cancel(jobID)
		}
		reply(true, fmt.Sprintf(`{"cancelled":%v}`, cancelled), "")

	case *pb.CoreCommand_InvalidateCache:
		if l.opts.OnInvalidateCache != nil {
			l.opts.OnInvalidateCache(p.InvalidateCache.GetFileIds(), p.InvalidateCache.GetS3AccessKeys())
		}
		reply(true, `{}`, "")

	case *pb.CoreCommand_ListLogFiles:
		payloadJSON, err := l.execListLogFiles()
		if err != nil {
			reply(false, "", err.Error())
			return
		}
		reply(true, payloadJSON, "")

	case *pb.CoreCommand_ReadLogEntries:
		payloadJSON, err := l.execReadLogEntries(p.ReadLogEntries)
		if err != nil {
			reply(false, "", err.Error())
			return
		}
		reply(true, payloadJSON, "")

	default:
		l.logger.Warn("control_loop.unknown_command", "correlationId", corrID)
		reply(false, "", "unsupported command")
	}
}

func (l *ControlLoop) applyConfigSnapshot(ctx context.Context, snap *pb.ConfigSnapshot) error {
	if snap == nil {
		return errors.New("nil ConfigSnapshot")
	}

	if snap.MasterSecret != "" && l.opts.CryptoEngine != nil {
		if err := l.opts.CryptoEngine.SetMasterSecret(snap.MasterSecret); err != nil {
			return fmt.Errorf("apply master_secret: %w", err)
		}
	}
	if snap.JwtSecret != "" && l.opts.TokenManager != nil {
		l.opts.TokenManager.SetSecret(snap.JwtSecret)
	}
	if snap.WorkerPoolSize > 0 && l.opts.WorkerPool != nil {
		l.opts.WorkerPool.Resize(int(snap.WorkerPoolSize))
	}
	if snap.MaxBufferDiskMb > 0 {
		l.bufferDiskMb.Store(int64(snap.MaxBufferDiskMb))
	}
	if snap.DesiredState != "" && l.opts.DrainManager != nil {
		l.opts.DrainManager.SetDesiredState(drain.State(snap.DesiredState))
	}

	if l.opts.TelegramClient != nil && (len(snap.Bots) > 0 || snap.TelegramChatId != "") {
		botSnaps := make([]telegram.BotSnapshot, 0, len(snap.Bots))
		for _, b := range snap.Bots {
			botSnaps = append(botSnaps, telegram.BotSnapshot{
				BotID:           b.BotId,
				Username:        b.Username,
				Token:           b.Token,
				IsMain:          b.IsMain,
				IsUploadEnabled: b.IsUploadEnabled,
				RateLimitPerMin: b.RateLimitPerMin,
			})
		}
		if err := l.opts.TelegramClient.ApplyBotSnapshot(ctx, snap.TelegramChatId, botSnaps); err != nil {
			return fmt.Errorf("apply bot snapshot: %w", err)
		}
	}

	if l.opts.OnConfigSnapshot != nil {
		l.opts.OnConfigSnapshot(snap)
	}

	l.readyOnce.Do(func() {
		close(l.readyCh)
	})
	l.logger.Info("control_loop.config_snapshot.applied",
		"bots", len(snap.Bots), "desiredState", snap.DesiredState,
		"workerPoolSize", snap.WorkerPoolSize, "s3Domain", snap.S3Domain)
	return nil
}

// execFlushAndConfirm produces the shared JSON response contract:
// {"allComplete":bool,"totalChunks":int,"completedChunks":int,"receivedChunks":int,"allReceived":bool}
func (l *ControlLoop) execFlushAndConfirm(ctx context.Context, fileID string) (string, error) {
	if fileID == "" {
		return "", errors.New("missing file_id")
	}
	if l.opts.BatchReporter != nil {
		l.opts.BatchReporter.FlushForFile(fileID)
	}

	var outstanding int32
	if l.opts.WorkerPool != nil {
		outstanding = l.opts.WorkerPool.OutstandingForFile(fileID)
	}

	meta, err := l.opts.Client.GetFileMetadata(ctx, fileID)
	if err != nil {
		return "", fmt.Errorf("fetch file metadata: %w", err)
	}

	completedChunks := 0
	for _, c := range meta.Chunks {
		if c.TelegramFileId != "" {
			completedChunks++
		}
	}

	totalChunks := int(meta.TotalChunks)
	receivedChunks := completedChunks + int(outstanding)
	if totalChunks > 0 && receivedChunks > totalChunks {
		receivedChunks = totalChunks
	}

	resp := struct {
		AllComplete     bool `json:"allComplete"`
		TotalChunks     int  `json:"totalChunks"`
		CompletedChunks int  `json:"completedChunks"`
		ReceivedChunks  int  `json:"receivedChunks"`
		AllReceived     bool `json:"allReceived"`
	}{
		AllComplete:     completedChunks == totalChunks,
		TotalChunks:     totalChunks,
		CompletedChunks: completedChunks,
		ReceivedChunks:  receivedChunks,
		AllReceived:     receivedChunks == totalChunks,
	}

	b, err := json.Marshal(resp)
	if err != nil {
		return "", err
	}
	l.logger.Info("control_loop.flush_and_confirm.done",
		"fileId", fileID, "completed", completedChunks, "received", receivedChunks, "total", totalChunks)
	return string(b), nil
}

func (l *ControlLoop) execEnqueueBufferedRetry(items []*pb.BufferedRetryItem) int {
	if l.opts.WorkerPool == nil {
		return 0
	}
	enqueued := 0
	for _, it := range items {
		if it == nil || it.FileId == "" || it.TempStorageKey == "" {
			continue
		}
		if l.opts.TempStorage != nil && !l.opts.TempStorage.Exists(it.TempStorageKey) {
			l.logger.Warn("control_loop.retry_buffer.missing_temp_key", "fileId", it.FileId, "key", it.TempStorageKey)
			continue
		}
		jobID := it.ChunkId
		if jobID == "" {
			jobID = it.FileId
		}
		if err := l.opts.WorkerPool.AddJob(queue.ChunkJob{
			ID:             jobID,
			FileID:         it.FileId,
			ChunkIndex:     int(it.ChunkIndex),
			Size:           int(it.Size),
			TempStorageKey: it.TempStorageKey,
			UserID:         it.UserId,
			Attempt:        0,
			IsChunked:      it.IsChunk,
		}); err != nil {
			l.logger.Warn("control_loop.retry_buffer.queue_rejected", "fileId", it.FileId, "error", err)
			continue
		}
		enqueued++
	}
	l.logger.Info("control_loop.retry_buffer.enqueued", "requested", len(items), "enqueued", enqueued)
	return enqueued
}

func (l *ControlLoop) execDeleteTempKeys(keys []string) int {
	if l.opts.TempStorage == nil {
		return 0
	}
	deleted := 0
	for _, k := range keys {
		if k == "" {
			continue
		}
		if err := l.opts.TempStorage.Delete(k); err == nil {
			deleted++
		}
	}
	l.logger.Info("control_loop.delete_temp_keys", "requested", len(keys), "deleted", deleted)
	return deleted
}

func (l *ControlLoop) execPurgeTelegramMessagesAsync(msgs []*pb.TelegramMessageRef) {
	if l.opts.TelegramClient == nil || len(msgs) == 0 {
		return
	}
	copied := make([]*pb.TelegramMessageRef, len(msgs))
	copy(copied, msgs)

	go func() {
		bgCtx := context.Background()
		for _, m := range copied {
			if m != nil && m.MessageId != 0 {
				_ = l.opts.TelegramClient.DeleteMessage(bgCtx, int(m.MessageId), m.BotId)
				time.Sleep(50 * time.Millisecond)
			}
		}
		l.logger.Info("control_loop.purge_telegram_messages.completed", "count", len(copied))
	}()
}

// execListLogFiles produces {"files":[...]} matching Core's ListLogFilesCmd contract.
func (l *ControlLoop) execListLogFiles() (string, error) {
	files, err := logquery.ListLogFiles(l.opts.LogDir)
	if err != nil {
		if os.IsNotExist(err) {
			files = []logquery.LogFile{}
		} else {
			return "", err
		}
	}
	if files == nil {
		files = []logquery.LogFile{}
	}
	b, err := json.Marshal(struct {
		Files []logquery.LogFile `json:"files"`
	}{Files: files})
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// execReadLogEntries produces {"file":string,"compressed":bool,"entries":[...]} matching Core's contract.
func (l *ControlLoop) execReadLogEntries(cmd *pb.ReadLogEntriesCmd) (string, error) {
	if cmd == nil {
		return "", errors.New("nil ReadLogEntriesCmd")
	}
	q, err := logquery.ParseQueryJSON(cmd.File, int(cmd.Limit), cmd.FiltersJson)
	if err != nil {
		return "", err
	}
	res, err := logquery.ReadLogFile(l.opts.LogDir, q)
	if err != nil {
		return "", err
	}
	if res.Entries == nil {
		res.Entries = []logquery.LogEntry{}
	}
	b, err := json.Marshal(res)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
