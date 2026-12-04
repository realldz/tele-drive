package queue

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

type ChunkJob struct {
	ID             string
	FileID         string
	ChunkIndex     int
	Size           int
	TempStorageKey string
	UserID         string
	Attempt        int
	IsChunked      bool
}

var ErrBufferFull = errors.New("upload buffer is full")

type WorkerPool struct {
	jobs         chan ChunkJob
	delayedQueue chan ChunkJob
	processor    *UploadWorker
	outstanding  *OutstandingTracker
	logger       *slog.Logger
	ctx          context.Context
	cancel       context.CancelFunc
	wg           sync.WaitGroup
	activeJobs   atomic.Int32
	delayedItems atomic.Int32

	resizeMu    sync.Mutex
	workerStops []chan struct{}
	nextID      int
	stopped     bool
}

func NewWorkerPool(size int, processor *UploadWorker, outstanding *OutstandingTracker, logger *slog.Logger) *WorkerPool {
	if size <= 0 {
		size = 1
	}
	if outstanding == nil {
		outstanding = NewOutstandingTracker()
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	ctx, cancel := context.WithCancel(context.Background())
	pool := &WorkerPool{
		jobs:         make(chan ChunkJob, 1000),
		delayedQueue: make(chan ChunkJob, 1000),
		processor:    processor,
		outstanding:  outstanding,
		logger:       logger,
		ctx:          ctx,
		cancel:       cancel,
	}

	pool.wg.Add(1)
	go pool.manageDelayedQueue()

	pool.Resize(size)
	return pool
}

// Resize dynamically adjusts the number of concurrent upload worker goroutines
// at runtime (e.g. when ConfigSnapshot updates worker_pool_size).
func (p *WorkerPool) Resize(newSize int) {
	if newSize <= 0 {
		return
	}

	p.resizeMu.Lock()
	defer p.resizeMu.Unlock()
	if p.stopped {
		return
	}

	cur := len(p.workerStops)
	if newSize == cur {
		return
	}

	if newSize > cur {
		for len(p.workerStops) < newSize {
			stopCh := make(chan struct{})
			id := p.nextID
			p.nextID++
			p.workerStops = append(p.workerStops, stopCh)
			p.wg.Add(1)
			go p.worker(id, stopCh)
		}
	} else {
		for len(p.workerStops) > newSize {
			last := len(p.workerStops) - 1
			stopCh := p.workerStops[last]
			p.workerStops = p.workerStops[:last]
			close(stopCh)
		}
	}

	if cur > 0 {
		p.logger.Info("worker_pool.resized", "from", cur, "to", newSize)
	}
}

func (p *WorkerPool) AddJob(job ChunkJob) error {
	if len(p.jobs) >= 900 {
		return ErrBufferFull
	}

	select {
	case p.jobs <- job:
		p.outstanding.Incr(job.FileID)
		return nil
	default:
		return ErrBufferFull
	}
}

func (p *WorkerPool) worker(id int, stopCh <-chan struct{}) {
	defer p.wg.Done()

	for {
		select {
		case <-p.ctx.Done():
			p.logger.Info("Worker stopping", "id", id)
			return
		case <-stopCh:
			p.logger.Info("Worker scaled down", "id", id)
			return
		case job := <-p.jobs:
			p.activeJobs.Add(1)
			err := p.processor.ProcessInternalChunk(p.ctx, job)

			if err != nil {
				if job.Attempt < 5 {
					p.logger.Warn("Upload failed, scheduling retry", "chunkId", job.ID, "attempt", job.Attempt+1, "error", err)
					job.Attempt++
					select {
					case p.delayedQueue <- job:
					default:
						p.logger.Error("Delayed queue full, discarding retry", "chunkId", job.ID)
						p.processor.ReportFailure(job.FileID, job.ChunkIndex, "delayed_queue_full")
						p.outstanding.Decr(job.FileID, 1)
					}
				} else {
					p.logger.Error("Upload permanently failed", "chunkId", job.ID, "error", err)
					p.processor.ReportFailure(job.FileID, job.ChunkIndex, err.Error())
					p.outstanding.Decr(job.FileID, 1)
				}
			} else if !job.IsChunked {
				// Non-chunked files report synchronously via ReportFileComplete rather than
				// BatchReporter, so decrement outstanding directly on completion here.
				p.outstanding.Decr(job.FileID, 1)
			}

			p.activeJobs.Add(-1)
		}
	}
}

// OutstandingForFile returns the number of buffered chunks for fileID accepted on
// this node that are not yet durably persisted in Core's DB.
func (p *WorkerPool) OutstandingForFile(fileID string) int32 {
	return p.outstanding.Get(fileID)
}

func (p *WorkerPool) manageDelayedQueue() {
	defer p.wg.Done()

	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	type delayedItem struct {
		job ChunkJob
		at  time.Time
	}
	var delayed []delayedItem

	for {
		select {
		case <-p.ctx.Done():
			return
		case job := <-p.delayedQueue:
			delay := time.Duration(1<<job.Attempt) * time.Second
			delayed = append(delayed, delayedItem{job: job, at: time.Now().Add(delay)})
			p.delayedItems.Store(int32(len(delayed)))

		case <-ticker.C:
			now := time.Now()
			var remaining []delayedItem
			for _, item := range delayed {
				if now.After(item.at) {
					select {
					case p.jobs <- item.job:
					default:
						remaining = append(remaining, item)
					}
				} else {
					remaining = append(remaining, item)
				}
			}
			delayed = remaining
			p.delayedItems.Store(int32(len(delayed)))
		}
	}
}

func (p *WorkerPool) Stop() {
	p.resizeMu.Lock()
	p.stopped = true
	p.resizeMu.Unlock()
	p.cancel()
}

func (p *WorkerPool) WaitForCompletion(timeout time.Duration) {
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			if p.activeJobs.Load() == 0 {
				close(done)
				return
			}
			<-ticker.C
		}
	}()

	select {
	case <-done:
		p.logger.Info("All workers finished cleanly")
	case <-time.After(timeout):
		p.logger.Warn("Graceful shutdown timeout, forcing exit", "incompleteJobs", p.activeJobs.Load())
	}
}

func (p *WorkerPool) Size() int {
	p.resizeMu.Lock()
	n := len(p.workerStops)
	p.resizeMu.Unlock()
	return n
}

func (p *WorkerPool) GetJobs() chan ChunkJob {
	return p.jobs
}

func (p *WorkerPool) ActiveCount() int32 {
	return p.activeJobs.Load()
}

func (p *WorkerPool) PendingCount() int {
	return len(p.jobs)
}

func (p *WorkerPool) DelayedCount() int {
	return len(p.delayedQueue) + int(p.delayedItems.Load())
}
