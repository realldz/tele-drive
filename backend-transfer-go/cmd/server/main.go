package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/labstack/echo/v4"
	echoMiddleware "github.com/labstack/echo/v4/middleware"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/config"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	appGrpc "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/handler"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/logger"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/settings"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/zip"
)

type dynamicCORSAllowList struct {
	mu      sync.RWMutex
	origins []string
}

func newDynamicCORSAllowList(initial []string) *dynamicCORSAllowList {
	return &dynamicCORSAllowList{origins: append([]string(nil), initial...)}
}

func (d *dynamicCORSAllowList) SetOrigins(origins []string) {
	if len(origins) == 0 {
		return
	}
	d.mu.Lock()
	d.origins = append([]string(nil), origins...)
	d.mu.Unlock()
}

func (d *dynamicCORSAllowList) AllowOrigin(origin string) (bool, error) {
	d.mu.RLock()
	origins := d.origins
	d.mu.RUnlock()

	if len(origins) == 0 || slices.Contains(origins, "*") {
		return true, nil
	}
	normOrigin := strings.TrimRight(strings.TrimSpace(origin), "/")
	if normOrigin == "" {
		return false, nil
	}
	for _, rawAllowed := range origins {
		allowed := strings.TrimRight(strings.TrimSpace(rawAllowed), "/")
		if allowed == "" {
			continue
		}
		if strings.EqualFold(allowed, normOrigin) {
			return true, nil
		}
		if !strings.Contains(allowed, "://") {
			if strings.EqualFold("https://"+allowed, normOrigin) ||
				strings.EqualFold("http://"+allowed, normOrigin) {
				return true, nil
			}
		}
	}
	return false, nil
}

func main() {
	cfg := config.Load()

	log, levelVar, alertHandler, logCloser, err := logger.InitLoggerWithControls(cfg.LogDir, cfg.LogLevel)
	if err != nil {
		panic(fmt.Sprintf("Failed to initialize logger: %v", err))
	}
	defer logCloser.Close()

	log.Info("Starting backend-transfer Transfer Node",
		"version", config.NodeVersion,
		"tunnelConfigured", cfg.CoreTunnelURL != "",
		"publicUrl", cfg.PublicURL)

	tempStorage, err := storage.NewTempStorage(cfg.UploadBufferDir)
	if err != nil {
		log.Error("Failed to initialize TempStorage", "error", err)
		panic(err)
	}
	log.Info("Initialized local TempStorage", "dir", cfg.UploadBufferDir)

	cryptoEngine, err := crypto.NewDynamicCryptoEngine(cfg.MasterSecret)
	if err != nil {
		log.Error("Failed to initialize CryptoEngine", "error", err)
		panic(err)
	}
	tokenManager := token.NewManager(cfg.JWTSecret, log)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	coreClient, err := appGrpc.NewCoreClientWithOptions(appGrpc.CoreClientOptions{
		TunnelURL: cfg.CoreTunnelURL,
		NodeToken: cfg.NodeToken,
		DirectURL: cfg.NestJSGrpcURL,
		TLS: appGrpc.CoreTLSConfig{
			CertFile:   cfg.GrpcTLSCert,
			KeyFile:    cfg.GrpcTLSKey,
			CAFile:     cfg.GrpcTLSCA,
			ServerName: "backend-core",
		},
	}, log)
	if err != nil {
		log.Error("Failed to initialize Core gRPC client", "error", err)
		panic(err)
	}
	defer coreClient.Close()

	hostname, _ := os.Hostname()
	botLimiter := telegram.NewRemoteBotRateLimiter(coreClient, hostname, log)
	tgClient := telegram.NewTelegramClient(cfg.TelegramAPIRoot, cfg.TelegramChatID, cfg.TelegramBotToken, botLimiter)
	localStager := telegram.NewLocalUploadStager(telegram.LocalStageOptions{
		RamDir:       cfg.TelegramStageRamDir,
		RamMaxMb:     cfg.TelegramStageRamMaxMb,
		RamMinFreeMb: cfg.TelegramStageRamMinFreeMb,
		DiskDir:      cfg.TelegramStageDiskDir,
	}, log)
	tgClient.SetLocalIO(localStager, cfg.TelegramLocalDataDir, log)
	tgClient.SetOnBotUnauthorized(func(botID int64) {
		log.Warn("Telegram bot returned 401 Unauthorized, reporting to Core", "botId", botID)
		_ = coreClient.ReportBotUnauthorized(context.Background(), botID)
	})

	// If local env bot tokens were explicitly supplied (legacy dev mode), initialize them upfront.
	if cfg.TelegramBotToken != "" && cfg.CoreTunnelURL == "" {
		if initErr := tgClient.Init(ctx, cfg.TelegramUploadBotTokens); initErr != nil {
			log.Warn("Initial env TelegramClient.Init failed (will wait for Core ConfigSnapshot)", "error", initErr)
		}
	}

	outstandingTracker := queue.NewOutstandingTracker()
	batchReporter := queue.NewBatchReporter(coreClient, tempStorage, outstandingTracker, log, 1*time.Second, 10)
	defer batchReporter.Stop()

	uploadWorker := queue.NewUploadWorker(coreClient, batchReporter, tgClient, cryptoEngine, tempStorage, log)
	workerPool := queue.NewWorkerPool(cfg.WorkerPoolSize, uploadWorker, outstandingTracker, log)
	defer workerPool.Stop()

	quotaResolver := telegram.NewQuotaResolver(coreClient, log)
	settingsResolver := settings.NewResolver(coreClient, log)
	downloader := telegram.NewDownloader(
		tgClient,
		cryptoEngine,
		tempStorage,
		log,
		cfg.BandwidthCheckEnabled,
		batchReporter,
		quotaResolver,
		settingsResolver,
	)

	zipWorker := zip.NewWorker(coreClient, downloader, tempStorage, log)

	initialState := drain.StateActive
	if !cryptoEngine.HasSecret() || !tokenManager.HasSecret() {
		// Hold new uploads briefly until initial ConfigSnapshot populates secrets & bots.
		initialState = drain.StatePaused
	}
	drainManager := drain.NewManager(drain.Options{
		InitialState: initialState,
		Logger:       log,
		QueueDepthFunc: func() int {
			return int(workerPool.ActiveCount()) +
				workerPool.PendingCount() +
				workerPool.DelayedCount() +
				zipWorker.ActiveCount()
		},
	})
	defer drainManager.Close()

	corsAllowList := newDynamicCORSAllowList(cfg.CorsOrigins)

	fileHandler := handler.NewFileHandler(
		coreClient,
		workerPool,
		tgClient,
		cryptoEngine,
		tempStorage,
		downloader,
		tokenManager,
		drainManager,
		log,
		cfg.JWTSecret,
		cfg.MaxChunkSize,
		cfg.MaxBufferFileSize,
		cfg.MaxBufferDiskMb,
		cfg.S3Domain,
		settingsResolver,
		cfg.StreamCookieSameSite,
	)

	controlLoop := appGrpc.NewControlLoop(appGrpc.ControlLoopOptions{
		Client:          coreClient,
		TempStorage:     tempStorage,
		WorkerPool:      workerPool,
		BatchReporter:   batchReporter,
		TelegramClient:  tgClient,
		CryptoEngine:    cryptoEngine,
		TokenManager:    tokenManager,
		DrainManager:    drainManager,
		ZipController:   zipWorker,
		AlertsCh:        alertHandler.Alerts(),
		LogDir:          cfg.LogDir,
		Hostname:        hostname,
		Version:         config.NodeVersion,
		PublicURL:       cfg.PublicURL,
		InitialBufferMb: cfg.MaxBufferDiskMb,
		Logger:          log,
		OnConfigSnapshot: func(snap *pb.ConfigSnapshot) {
			if len(snap.CorsOrigins) > 0 {
				corsAllowList.SetOrigins(snap.CorsOrigins)
			}
			if snap.LogLevel != "" {
				levelVar.Set(logger.ParseLevel(snap.LogLevel))
			}
			sameSite := config.NormalizeSameSite(snap.StreamCookieSameSite)
			if snap.StreamCookieSameSite == "" {
				sameSite = ""
			}
			fileHandler.ApplyRuntimeConfig(
				snap.JwtSecret,
				snap.S3Domain,
				sameSite,
				int64(snap.MaxBufferDiskMb),
				snap.MaxBufferFileSize,
			)
		},
		OnInvalidateCache: func(fileIDs []string, s3AccessKeys []string) {
			fileHandler.InvalidateCaches(fileIDs, s3AccessKeys)
			for _, fid := range fileIDs {
				quotaResolver.Invalidate(fid)
			}
		},
	})

	go controlLoop.Run(ctx)

	if !cryptoEngine.HasSecret() {
		log.Info("Waiting up to 15s for initial ConfigSnapshot from Core before opening traffic...")
		if controlLoop.WaitInitialConfig(ctx, 15*time.Second) {
			log.Info("Initial ConfigSnapshot received from Core")
		} else {
			log.Warn("Core ConfigSnapshot not yet received; HTTP healthcheck will start while tunnel keeps retrying")
		}
	}

	e := echo.New()
	e.HideBanner = true
	e.HidePort = true

	defaultErrorHandler := e.HTTPErrorHandler
	e.HTTPErrorHandler = func(err error, c echo.Context) {
		if ble, ok := telegram.AsBandwidthLimitError(err); ok {
			c.Response().Header().Set("Cache-Control", "no-store")
			if c.Response().Committed {
				return
			}
			if ble.ResetAt != "" {
				c.Response().Header().Set("X-Bandwidth-Reset", ble.ResetAt)
			}
			_ = c.JSON(http.StatusTooManyRequests, map[string]string{
				"code":    ble.Code,
				"resetAt": ble.ResetAt,
			})
			return
		}
		defaultErrorHandler(err, c)
	}

	e.Use(echoMiddleware.Recover())
	e.Use(echoMiddleware.CORSWithConfig(echoMiddleware.CORSConfig{
		AllowOriginFunc:  corsAllowList.AllowOrigin,
		AllowMethods:     []string{http.MethodGet, http.MethodHead, http.MethodPut, http.MethodPatch, http.MethodPost, http.MethodDelete},
		AllowCredentials: true,
		ExposeHeaders:    []string{"X-Bandwidth-Reset", "X-Request-ID", "Content-Length", "Content-Range", "ETag"},
	}))

	fileHandler.RegisterRoutes(e)
	fileHandler.RegisterS3Routes(e)

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)

	addr := fmt.Sprintf(":%d", cfg.Port)
	log.Info("HTTP server starting", "addr", addr)
	go func() {
		if err := e.Start(addr); err != nil && err != http.ErrServerClosed {
			log.Error("HTTP server stopped unexpectedly", "error", err)
			panic(err)
		}
	}()

	<-quit
	log.Info("Shutdown signal received. Starting graceful shutdown sequence...")

	drainManager.SetDesiredState(drain.StatePaused)

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutdownCancel()
	if err := e.Shutdown(shutdownCtx); err != nil {
		log.Error("Echo server shutdown error", "error", err)
	}
	log.Info("1. HTTP server stopped (rejecting new requests)")

	cancel()

	log.Info("2. Waiting for active workers to finish (max 30s)...")
	workerPool.WaitForCompletion(30 * time.Second)

	log.Info("3. Flushing pending gRPC results...")
	batchReporter.Stop()

	log.Info("4. Closing Core tunnel connection...")
	_ = coreClient.Close()

	log.Info("Graceful shutdown complete")
}
