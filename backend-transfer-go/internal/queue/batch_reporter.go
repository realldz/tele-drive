package queue

import (
	"context"
	"log/slog"
	"sync"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
)

type pendingChunkResult struct {
	result  *pb.ChunkResult
	tempKey string
}

type BatchReporter struct {
	client      CoreClient
	logger      *slog.Logger
	tempStorage *storage.TempStorage
	outstanding *OutstandingTracker
	buffer      []pendingChunkResult
	bwBuffer    []*pb.BandwidthUsageEntry
	mu          sync.Mutex
	flushTicker *time.Ticker
	batchSize   int
	done        chan struct{}
	stopOnce    sync.Once
}

func NewBatchReporter(
	client CoreClient,
	tempStorage *storage.TempStorage,
	outstanding *OutstandingTracker,
	logger *slog.Logger,
	interval time.Duration,
	batchSize int,
) *BatchReporter {
	br := &BatchReporter{
		client:      client,
		logger:      logger,
		tempStorage: tempStorage,
		outstanding: outstanding,
		buffer:      make([]pendingChunkResult, 0, batchSize),
		bwBuffer:    make([]*pb.BandwidthUsageEntry, 0),
		flushTicker: time.NewTicker(interval),
		batchSize:   batchSize,
		done:        make(chan struct{}),
	}
	go br.startLoop()
	return br
}

func (br *BatchReporter) startLoop() {
	for {
		select {
		case <-br.flushTicker.C:
			br.Flush()
			br.flushBandwidth()
		case <-br.done:
			br.flushBandwidth()
			return
		}
	}
}

func (br *BatchReporter) Stop() {
	br.stopOnce.Do(func() {
		br.flushTicker.Stop()
		close(br.done)
		br.Flush()
		br.flushBandwidth()
	})
}

// Report queues a chunk completion; tempKey is deleted only after durable flush.
func (br *BatchReporter) Report(result *pb.ChunkResult, tempKey string) {
	br.mu.Lock()
	br.buffer = append(br.buffer, pendingChunkResult{result: result, tempKey: tempKey})
	shouldFlush := len(br.buffer) >= br.batchSize
	br.mu.Unlock()

	if shouldFlush {
		br.Flush()
	}
}

func (br *BatchReporter) Flush() {
	br.mu.Lock()
	if len(br.buffer) == 0 {
		br.mu.Unlock()
		return
	}

	batch := make([]pendingChunkResult, len(br.buffer))
	copy(batch, br.buffer)
	br.buffer = br.buffer[:0]
	br.mu.Unlock()

	results := make([]*pb.ChunkResult, len(batch))
	for i, p := range batch {
		results[i] = p.result
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	accepted, err := br.client.ReportChunkResults(ctx, results)
	if err != nil {
		br.logger.Error("Failed to report chunk results, buffering for retry", "error", err)
		br.mu.Lock()
		br.buffer = append(batch, br.buffer...)
		br.mu.Unlock()
		return
	}

	for _, p := range batch {
		if p.tempKey != "" && br.tempStorage != nil {
			_ = br.tempStorage.Delete(p.tempKey)
		}
	}

	counts := make(map[string]int)
	for _, p := range batch {
		counts[p.result.FileId]++
	}
	for fileID, n := range counts {
		br.outstanding.Decr(fileID, n)
	}

	br.logger.Info("Flushed chunk results via gRPC", "count", len(batch), "accepted", accepted)
}

// FlushForFile ensures all pending chunk reports are flushed immediately.
func (br *BatchReporter) FlushForFile(_ string) {
	br.Flush()
}

func (br *BatchReporter) ReportBandwidth(report *telegram.BandwidthReport) {
	br.mu.Lock()
	br.bwBuffer = append(br.bwBuffer, &pb.BandwidthUsageEntry{
		UserId:        report.UserID,
		FileId:        report.FileID,
		ActualBytes:   report.ActualBytes,
		CountDownload: report.CountDownload,
	})
	br.mu.Unlock()
}

func (br *BatchReporter) flushBandwidth() {
	br.mu.Lock()
	if len(br.bwBuffer) == 0 {
		br.mu.Unlock()
		return
	}
	bwBatch := make([]*pb.BandwidthUsageEntry, len(br.bwBuffer))
	copy(bwBatch, br.bwBuffer)
	br.bwBuffer = br.bwBuffer[:0]
	br.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := br.client.ReportBandwidthUsage(ctx, bwBatch); err != nil {
		br.logger.Error("Failed to report bandwidth usage, buffering for retry", "error", err)
		br.mu.Lock()
		br.bwBuffer = append(bwBatch, br.bwBuffer...)
		br.mu.Unlock()
	} else {
		br.logger.Debug("Flushed bandwidth reports via gRPC", "count", len(bwBatch))
	}
}
