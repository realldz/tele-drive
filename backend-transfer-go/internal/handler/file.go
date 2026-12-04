package handler

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/cache"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/grpc"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/middleware"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/queue"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/s3auth"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/settings"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
)

const fileMetaCacheTTL = 5 * time.Minute

// S3EdgeClient abstracts the S3 RPCs on CoreClient so S3 edge handlers can be unit-tested cleanly.
type S3EdgeClient interface {
	PrepareS3UploadPart(ctx context.Context, req *pb.PrepareS3UploadPartRequest) (*pb.PrepareS3UploadPartResponse, error)
	ReportS3PartComplete(ctx context.Context, req *pb.ReportS3PartCompleteRequest) error
	ForwardS3ControlOp(ctx context.Context, req *pb.S3ControlRequest) (*pb.S3ControlResponse, error)
}

type FileHandler struct {
	grpcClient       *grpc.CoreClient
	s3EdgeOverride   S3EdgeClient
	workerPool       *queue.WorkerPool
	telegramClient   *telegram.TelegramClient
	cryptoEngine     *crypto.CryptoEngine
	tempStorage      *storage.TempStorage
	downloader       *telegram.Downloader
	tokenManager     *token.Manager
	drainManager     *drain.Manager
	metaCache        *cache.TTLCache[string, *pb.FileMetadata]
	credResolver     *s3auth.CredentialResolver
	s3Verifier       *s3auth.Verifier
	settingsResolver *settings.Resolver
	logger           *slog.Logger
	maxChunkSize     int64

	cfgMu                sync.RWMutex
	jwtSecret            string
	maxBufferFileSize    int64
	maxBufferDiskMb      int64
	s3Domain             string
	streamCookieSameSite string

	mu            sync.Mutex
	activeUploads map[string]int

	zipMu            sync.Mutex
	activeZipStreams map[string]int
}

func NewFileHandler(
	grpcClient *grpc.CoreClient,
	workerPool *queue.WorkerPool,
	telegramClient *telegram.TelegramClient,
	cryptoEngine *crypto.CryptoEngine,
	tempStorage *storage.TempStorage,
	downloader *telegram.Downloader,
	tokenManager *token.Manager,
	drainManager *drain.Manager,
	logger *slog.Logger,
	jwtSecret string,
	maxChunkSize int64,
	maxBufferFileSize int64,
	maxBufferDiskMb int64,
	s3Domain string,
	settingsResolver *settings.Resolver,
	streamCookieSameSite string,
) *FileHandler {
	if tokenManager == nil {
		tokenManager = token.NewManager(jwtSecret, logger)
	}
	if maxBufferDiskMb <= 0 {
		maxBufferDiskMb = 2048
	}

	credResolver := s3auth.NewCredentialResolver(grpcClient, logger)
	s3Verifier := s3auth.New(credResolver, logger)

	return &FileHandler{
		grpcClient:           grpcClient,
		workerPool:           workerPool,
		telegramClient:       telegramClient,
		cryptoEngine:         cryptoEngine,
		tempStorage:          tempStorage,
		downloader:           downloader,
		tokenManager:         tokenManager,
		drainManager:         drainManager,
		metaCache:            cache.NewTTLCache[string, *pb.FileMetadata](fileMetaCacheTTL),
		credResolver:         credResolver,
		s3Verifier:           s3Verifier,
		settingsResolver:     settingsResolver,
		logger:               logger,
		jwtSecret:            jwtSecret,
		maxChunkSize:         maxChunkSize,
		maxBufferFileSize:    maxBufferFileSize,
		maxBufferDiskMb:      maxBufferDiskMb,
		s3Domain:             s3Domain,
		streamCookieSameSite: streamCookieSameSite,
		activeUploads:        make(map[string]int),
		activeZipStreams:     make(map[string]int),
	}
}

// ApplyRuntimeConfig hot-reloads dynamic node settings pushed via Core ConfigSnapshot.
func (h *FileHandler) ApplyRuntimeConfig(
	jwtSecret string,
	s3Domain string,
	sameSite string,
	maxBufferDiskMb int64,
	maxBufferFileSize int64,
) {
	h.cfgMu.Lock()
	if jwtSecret != "" {
		h.jwtSecret = jwtSecret
	}
	h.s3Domain = strings.TrimSpace(s3Domain)
	if sameSite != "" {
		h.streamCookieSameSite = sameSite
	}
	if maxBufferDiskMb > 0 {
		h.maxBufferDiskMb = maxBufferDiskMb
	}
	if maxBufferFileSize > 0 {
		h.maxBufferFileSize = maxBufferFileSize
	}
	h.cfgMu.Unlock()

	if jwtSecret != "" && h.tokenManager != nil {
		h.tokenManager.SetSecret(jwtSecret)
	}
	h.logger.Info("handler.runtime_config.applied",
		"s3Domain", s3Domain, "sameSite", sameSite, "maxBufferDiskMb", maxBufferDiskMb)
}

// InvalidateCaches evicts cached FileMetadata and S3Credential entries on demand.
func (h *FileHandler) InvalidateCaches(fileIDs []string, s3AccessKeys []string) {
	for _, id := range fileIDs {
		if id != "" && h.metaCache != nil {
			h.metaCache.Delete(id)
		}
	}
	for _, ak := range s3AccessKeys {
		if ak != "" && h.credResolver != nil {
			h.credResolver.Invalidate(ak)
		}
	}
	if len(fileIDs) > 0 || len(s3AccessKeys) > 0 {
		h.logger.Info("handler.caches.invalidated", "files", len(fileIDs), "s3Keys", len(s3AccessKeys))
	}
}

func (h *FileHandler) RegisterRoutes(e *echo.Echo) {
	authMiddleware := middleware.DynamicJWTMiddleware(h.getJWTSecret)
	optAuthMiddleware := middleware.DynamicOptionalJWTMiddleware(h.getJWTSecret)
	streamMiddleware := middleware.StreamCookieMiddleware(h.cryptoEngine, h.tokenManager)

	v1 := e.Group("/v1")
	files := v1.Group("/transfer")

	files.GET("/config", h.GetConfig)
	e.GET("/files/config", h.GetConfig)

	files.GET("/buffer-status", h.GetBufferStatus, authMiddleware)
	files.GET("/stats", h.GetStats, authMiddleware)
	files.POST("/upload/:fileId", h.Upload, authMiddleware)
	files.POST("/upload/:fileId/chunk/:index", h.UploadChunk, authMiddleware)
	files.POST("/upload/:fileId/abort", h.AbortUpload, authMiddleware)
	files.GET("/upload/:fileId/status", h.GetUploadStatus, authMiddleware)
	files.POST("/:id/download-token", h.GenerateDownloadToken, authMiddleware)
	files.POST("/:id/preview-token", h.GeneratePreviewToken, authMiddleware)

	e.POST("/transfer/upload/:fileId", h.Upload, authMiddleware)
	e.POST("/transfer/upload/:fileId/chunk/:index", h.UploadChunk, authMiddleware)

	files.PUT("/upload/:fileId", h.UploadWithToken)
	files.PUT("/upload/:fileId/chunk/:index", h.UploadChunkWithToken)

	files.POST("/stream-cookie", h.IssueStreamCookie, authMiddleware)
	files.POST("/stream-cookie/guest", h.IssueGuestStreamCookie, optAuthMiddleware)
	files.DELETE("/stream-cookie", h.ClearStreamCookie)

	files.GET("/download-zip/:id/file/:partIndex", h.ServeZipPart)

	files.POST("/share/:token/download-token", h.GenerateShareDownloadToken, optAuthMiddleware)
	files.POST("/share/:token/preview-token", h.GenerateSharePreviewToken, optAuthMiddleware)
	files.GET("/d/:token", h.DownloadBySigned)
	files.HEAD("/d/:token", h.CheckSignedToken)
	files.GET("/p/:token", h.PreviewBySigned)
	files.HEAD("/p/:token", h.CheckPreviewToken)
	files.GET("/stream/:id", h.StreamByCookie, streamMiddleware)
	files.GET("/share/stream/:shareToken", h.StreamSharedFile)

	e.GET("/transfer/d/:token", h.DownloadBySigned)
	e.HEAD("/transfer/d/:token", h.CheckSignedToken)
	e.GET("/transfer/p/:token", h.PreviewBySigned)
	e.HEAD("/transfer/p/:token", h.CheckPreviewToken)
	e.GET("/files/d/:token", h.DownloadBySigned)
	e.HEAD("/files/d/:token", h.CheckSignedToken)
	e.GET("/files/p/:token", h.PreviewBySigned)
	e.HEAD("/files/p/:token", h.CheckPreviewToken)
	e.GET("/transfer/download-zip/:id/file/:partIndex", h.ServeZipPart)

	folders := v1.Group("/folders")
	folders.GET("/share/:token/download/:fileId", h.DownloadSharedFile)
	folders.GET("/share/:token/stream/:fileId", h.StreamSharedFolderFile)
	e.GET("/folders/share/:token/download/:fileId", h.DownloadSharedFile)
	e.GET("/folders/share/:token/stream/:fileId", h.StreamSharedFolderFile)

	e.POST("/internal/files/purge", h.PurgeFiles)
}

func (h *FileHandler) verifyUploadToken(_ echo.Context, rawToken string, fileID string, _ *int) (string, error) {
	if h.tokenManager != nil && h.tokenManager.HasSecret() {
		if p, err := h.tokenManager.Verify(rawToken); err == nil {
			if p.Fid != "" && p.Fid != fileID {
				return "", fmt.Errorf("token file ID mismatch")
			}
			if p.Uid == "" {
				return "", fmt.Errorf("missing user ID in upload token")
			}
			return p.Uid, nil
		}
	}
	if claims, err := middleware.ParseJWT(rawToken, h.getJWTSecret()); err == nil && claims.Sub != "" {
		return claims.Sub, nil
	}
	return "", fmt.Errorf("invalid token")
}

func (h *FileHandler) rejectIfNotAcceptingWork(c echo.Context) (bool, error) {
	if h.drainManager != nil && !h.drainManager.CanAcceptNewWork() {
		c.Response().Header().Set("Retry-After", "2")
		h.logger.Info("upload.rejected.node_draining", "state", string(h.drainManager.State()))
		return true, c.JSON(http.StatusServiceUnavailable, map[string]any{
			"error":      "node_draining",
			"retryAfter": 2,
		})
	}
	return false, nil
}
