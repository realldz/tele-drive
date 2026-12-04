package grpc

import (
	"context"
	"io"
	"log/slog"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/logquery"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
)

const defaultHeartbeatInterval = 10 * time.Second

// ConnectNodeClient abstracts CoreClient's stream & metadata methods for ControlLoop unit testing.
type ConnectNodeClient interface {
	ConnectNode(ctx context.Context) (pb.CoreService_ConnectNodeClient, error)
	GetFileMetadata(ctx context.Context, fileID string) (*pb.FileMetadata, error)
}

// ZipJobController abstracts ZIP job dispatch and cancellation on the local node.
type ZipJobController interface {
	Process(jobID string)
	Cancel(jobID string) bool
}

// RuntimeConfigHook is invoked whenever a ConfigSnapshot arrives so HTTP handlers,
// CORS allow-lists, and log levels update live without circular package imports.
type RuntimeConfigHook func(snap *pb.ConfigSnapshot)

// CacheInvalidateHook invalidates file metadata, quota, and S3 credential caches.
type CacheInvalidateHook func(fileIDs []string, s3AccessKeys []string)

// ControlLoopOptions bundles dependencies and tunables for ControlLoop.
type ControlLoopOptions struct {
	Client            ConnectNodeClient
	TempStorage       *storage.TempStorage
	WorkerPool        *queue.WorkerPool
	BatchReporter     *queue.BatchReporter
	TelegramClient    *telegram.TelegramClient
	CryptoEngine      *crypto.CryptoEngine
	TokenManager      *token.Manager
	DrainManager      *drain.Manager
	ZipController     ZipJobController
	AlertsCh          <-chan logquery.CriticalAlert
	LogDir            string
	Hostname          string
	Version           string
	PublicURL         string
	InitialBufferMb   int64
	HeartbeatInterval time.Duration
	OnConfigSnapshot  RuntimeConfigHook
	OnInvalidateCache CacheInvalidateHook
	Logger            *slog.Logger
}

type streamSender struct {
	mu     sync.Mutex
	stream pb.CoreService_ConnectNodeClient
}

func (s *streamSender) Send(ev *pb.NodeEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stream.Send(ev)
}

// ControlLoop maintains the persistent outbound ConnectNode bidirectional stream
// to Core with exponential backoff reconnect, heartbeats, alert forwarding, and command execution.
type ControlLoop struct {
	opts          ControlLoopOptions
	startedAt     time.Time
	bufferDiskMb  atomic.Int64
	drainedCh     chan int64
	readyCh       chan struct{}
	readyOnce     sync.Once
	streamAlive   atomic.Bool
	logger        *slog.Logger
}

// NewControlLoop creates a ControlLoop and wires DrainManager's OnDrained hook.
func NewControlLoop(opts ControlLoopOptions) *ControlLoop {
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if opts.Hostname == "" {
		if h, err := os.Hostname(); err == nil && h != "" {
			opts.Hostname = h
		} else {
			opts.Hostname = "transfer-node"
		}
	}
	if opts.Version == "" {
		opts.Version = "2.0.0"
	}
	if opts.HeartbeatInterval <= 0 {
		opts.HeartbeatInterval = defaultHeartbeatInterval
	}
	initMb := opts.InitialBufferMb
	if initMb <= 0 {
		initMb = 2048
	}

	cl := &ControlLoop{
		opts:      opts,
		startedAt: time.Now(),
		drainedCh: make(chan int64, 4),
		readyCh:   make(chan struct{}),
		logger:    logger,
	}
	cl.bufferDiskMb.Store(initMb)

	if opts.DrainManager != nil {
		opts.DrainManager.SetOnDrained(func() {
			cl.NotifyDrained()
		})
	}
	return cl
}

// NotifyDrained queues a NodeDrained event to be sent over the active control stream.
func (l *ControlLoop) NotifyDrained() {
	ts := time.Now().Unix()
	select {
	case l.drainedCh <- ts:
	default:
	}
}

// IsStreamConnected reports whether the ConnectNode bidirectional stream is currently open.
func (l *ControlLoop) IsStreamConnected() bool {
	return l.streamAlive.Load()
}

// WaitInitialConfig blocks until the first ConfigSnapshot from Core has been applied
// or timeout/ctx expires.
func (l *ControlLoop) WaitInitialConfig(ctx context.Context, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-l.readyCh:
		return true
	case <-ctx.Done():
		return false
	case <-timer.C:
		return false
	}
}

// Run executes the persistent reconnect loop until ctx is cancelled.
func (l *ControlLoop) Run(ctx context.Context) {
	backoff := time.Second
	const maxBackoff = 30 * time.Second

	for {
		if ctx.Err() != nil {
			return
		}

		sessionStart := time.Now()
		err := l.runSession(ctx)
		l.streamAlive.Store(false)

		if ctx.Err() != nil {
			l.logger.Info("control_loop.stopped")
			return
		}

		if time.Since(sessionStart) > 15*time.Second {
			backoff = time.Second
		}
		l.logger.Warn("control_loop.disconnected", "error", err, "retryIn", backoff.String())

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(maxBackoff, backoff*2)
	}
}

func (l *ControlLoop) runSession(ctx context.Context) error {
	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	stream, err := l.opts.Client.ConnectNode(sessionCtx)
	if err != nil {
		return err
	}

	sender := &streamSender{stream: stream}

	var existingKeys []string
	if l.opts.TempStorage != nil {
		if keys, kErr := l.opts.TempStorage.ListBufferedKeys(); kErr == nil {
			existingKeys = keys
		} else {
			l.logger.Warn("control_loop.hello.list_keys_failed", "error", kErr)
		}
	}

	if err := sender.Send(&pb.NodeEvent{
		Payload: &pb.NodeEvent_Hello{
			Hello: &pb.NodeHello{
				Hostname:         l.opts.Hostname,
				Version:          l.opts.Version,
				PublicUrl:        l.opts.PublicURL,
				ExistingTempKeys: existingKeys,
			},
		},
	}); err != nil {
		return err
	}

	l.streamAlive.Store(true)
	l.logger.Info("control_loop.connected",
		"hostname", l.opts.Hostname, "publicUrl", l.opts.PublicURL, "bufferedKeys", len(existingKeys))

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		l.eventPump(sessionCtx, sender)
	}()

	var recvErr error
	for {
		cmd, err := stream.Recv()
		if err != nil {
			recvErr = err
			break
		}
		wg.Add(1)
		go func(c *pb.CoreCommand) {
			defer wg.Done()
			l.handleCommand(sessionCtx, sender, c)
		}(cmd)
	}

	cancel()
	wg.Wait()
	return recvErr
}

func (l *ControlLoop) eventPump(ctx context.Context, sender *streamSender) {
	ticker := time.NewTicker(l.opts.HeartbeatInterval)
	defer ticker.Stop()

	// Send an initial heartbeat immediately after connecting so Core's scheduler sees live load.
	_ = sender.Send(l.buildHeartbeatEvent())

	for {
		select {
		case <-ctx.Done():
			return

		case <-ticker.C:
			if err := sender.Send(l.buildHeartbeatEvent()); err != nil {
				// Log at Warn (never Error) to avoid feeding AlertSlogHandler in a disconnect loop!
				l.logger.Warn("control_loop.heartbeat.send_failed", "error", err)
				return
			}

		case ts := <-l.drainedCh:
			l.logger.Info("control_loop.node_drained.sending", "timestamp", ts)
			if err := sender.Send(&pb.NodeEvent{
				Payload: &pb.NodeEvent_Drained{
					Drained: &pb.NodeDrained{Timestamp: ts},
				},
			}); err != nil {
				l.logger.Warn("control_loop.node_drained.send_failed", "error", err)
				return
			}

		case alert, ok := <-l.opts.AlertsCh:
			if !ok {
				l.opts.AlertsCh = nil
				continue
			}
			if err := sender.Send(&pb.NodeEvent{
				Payload: &pb.NodeEvent_CriticalLogAlert{
					CriticalLogAlert: &pb.CriticalLogAlert{
						Timestamp: alert.Timestamp,
						Level:     alert.Level,
						Context:   alert.Context,
						Message:   alert.Message,
						Stack:     alert.Stack,
					},
				},
			}); err != nil {
				l.logger.Warn("control_loop.alert.send_failed", "error", err)
				return
			}
		}
	}
}

func (l *ControlLoop) buildHeartbeatEvent() *pb.NodeEvent {
	var usedBytes int64
	if l.opts.TempStorage != nil {
		usedBytes, _ = l.opts.TempStorage.GetUsedBytes()
	}
	capBytes := l.bufferDiskMb.Load() * 1024 * 1024

	drainState := string(drain.StateActive)
	var activeUp, activeDown int32
	if l.opts.DrainManager != nil {
		snap := l.opts.DrainManager.Snapshot()
		drainState = string(snap.State)
		activeUp = int32(snap.ActiveUploads)
		activeDown = int32(snap.ActiveDownloads)
	}

	var poolStats *pb.WorkerPoolStats
	if l.opts.WorkerPool != nil {
		poolStats = &pb.WorkerPoolStats{
			Size:         int32(l.opts.WorkerPool.Size()),
			ActiveJobs:   l.opts.WorkerPool.ActiveCount(),
			PendingQueue: int32(l.opts.WorkerPool.PendingCount()),
			DelayedQueue: int32(l.opts.WorkerPool.DelayedCount()),
		}
	} else {
		poolStats = &pb.WorkerPoolStats{}
	}

	var tgStats *pb.TelegramHealthStats
	if l.opts.TelegramClient != nil {
		tgStats = &pb.TelegramHealthStats{
			BotCount: int32(l.opts.TelegramClient.BotCount()),
			Healthy:  l.opts.TelegramClient.IsHealthy(),
		}
	} else {
		tgStats = &pb.TelegramHealthStats{}
	}

	return &pb.NodeEvent{
		Payload: &pb.NodeEvent_Heartbeat{
			Heartbeat: &pb.NodeHeartbeat{
				UptimeSeconds:       int64(time.Since(l.startedAt).Seconds()),
				ActiveUploads:       activeUp,
				ActiveDownloads:     activeDown,
				WorkerPool:          poolStats,
				Telegram:            tgStats,
				BufferUsedBytes:     usedBytes,
				BufferCapacityBytes: capBytes,
				DrainState:          drainState,
			},
		},
	}
}
