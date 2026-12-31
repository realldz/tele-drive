package config

import (
	"log"
	"os"
	"strconv"
	"strings"

	"github.com/joho/godotenv"
)

const NodeVersion = "2.0.0"

type Config struct {
	Port                      int
	WorkerPoolSize            int
	BandwidthCheckEnabled     bool
	TelegramBotToken          string
	TelegramChatID            string
	TelegramAPIRoot           string
	TelegramUploadBotTokens   []string
	TelegramSendRateLimit     int
	TelegramLocalDataDir      string
	TelegramStageRamDir       string
	TelegramStageRamMaxMb     int64
	TelegramStageRamMinFreeMb int64
	TelegramStageDiskDir      string
	MaxChunkSize              int64
	MaxBufferFileSize         int64
	MaxBufferDiskMb           int64
	JWTSecret                 string
	MasterSecret              string
	LogDir                    string
	LogLevel                  string
	CorsOrigins               []string
	StreamCookieSameSite      string
	UploadBufferDir           string

	// Outbound WSS-gRPC tunnel settings (Transfer Node -> Core).
	CoreTunnelURL string
	NodeToken     string
	PublicURL     string

	// Optional legacy direct TCP gRPC fallback (used when CoreTunnelURL is empty).
	NestJSGrpcURL string
	S3Domain      string
	GrpcTLSCert   string
	GrpcTLSKey    string
	GrpcTLSCA     string
}

func Load() *Config {
	_ = godotenv.Load()

	port, err := strconv.Atoi(getEnv("PORT", "3001"))
	if err != nil {
		port = 3001
	}

	rateLimit, err := strconv.Atoi(getEnv("TELEGRAM_SEND_RATE_LIMIT", "18"))
	if err != nil {
		rateLimit = 18
	}

	maxChunk, err := strconv.ParseInt(getEnv("MAX_CHUNK_SIZE", "94371840"), 10, 64)
	if err != nil {
		maxChunk = 94371840
	}

	maxBufferFile, err := strconv.ParseInt(getEnv("MAX_BUFFER_FILE_SIZE", "52428800"), 10, 64)
	if err != nil {
		maxBufferFile = 52428800
	}

	maxBufferDiskMb, err := strconv.ParseInt(getEnv("MAX_BUFFER_DISK_MB", "2048"), 10, 64)
	if err != nil || maxBufferDiskMb <= 0 {
		maxBufferDiskMb = 2048
	}

	workerPoolSize, err := strconv.Atoi(getEnv("WORKER_POOL_SIZE", "5"))
	if err != nil || workerPoolSize <= 0 {
		workerPoolSize = 5
	}

	bandwidthCheckEnabled := getEnv("BANDWIDTH_CHECK_ENABLED", "true") == "true"

	uploadBotsStr := getEnv("TELEGRAM_UPLOAD_BOT_TOKENS", "")
	var uploadBots []string
	if uploadBotsStr != "" {
		for _, part := range strings.Split(uploadBotsStr, ",") {
			part = strings.TrimSpace(part)
			if part != "" {
				uploadBots = append(uploadBots, part)
			}
		}
	}

	stageRamMaxMb, err := strconv.ParseInt(strings.TrimSpace(getEnv("TELEGRAM_LOCAL_STAGE_RAM_MAX_MB", "0")), 10, 64)
	if err != nil {
		stageRamMaxMb = 0
	}

	stageRamMinFreeMb, err := strconv.ParseInt(strings.TrimSpace(getEnv("TELEGRAM_LOCAL_STAGE_RAM_MIN_FREE_MB", "256")), 10, 64)
	if err != nil || stageRamMinFreeMb < 0 {
		stageRamMinFreeMb = 256
	}

	masterSecret := getEnv("MASTER_SECRET", "")
	if len(masterSecret) > 0 && len(masterSecret) != 32 {
		log.Printf("Warning: MASTER_SECRET is %d bytes, expected exactly 32 bytes", len(masterSecret))
	}

	corsOrigins := ParseCorsOrigins(getEnv("CORS_ORIGIN", "*"))

	streamCookieSameSite := NormalizeSameSite(getEnv("STREAM_COOKIE_SAMESITE", "strict"))

	publicURL := strings.TrimRight(strings.TrimSpace(getEnv("PUBLIC_URL", "")), "/")
	if publicURL == "" {
		transferDomain := strings.TrimSpace(getEnv("TRANSFER_DOMAIN", ""))
		if transferDomain != "" && transferDomain != "_" {
			if strings.HasPrefix(transferDomain, "http://") || strings.HasPrefix(transferDomain, "https://") {
				publicURL = strings.TrimRight(transferDomain, "/")
			} else {
				publicURL = "https://" + strings.TrimRight(transferDomain, "/")
			}
		}
	}

	return &Config{
		Port:                      port,
		WorkerPoolSize:            workerPoolSize,
		BandwidthCheckEnabled:     bandwidthCheckEnabled,
		TelegramBotToken:          getEnv("TELEGRAM_BOT_TOKEN", ""),
		TelegramChatID:            getEnv("TELEGRAM_CHAT_ID", ""),
		TelegramAPIRoot:           getEnv("TELEGRAM_API_ROOT", ""),
		TelegramUploadBotTokens:   uploadBots,
		TelegramSendRateLimit:     rateLimit,
		TelegramLocalDataDir:      strings.TrimSpace(getEnv("TELEGRAM_LOCAL_DATA_DIR", "/var/lib/telegram-bot-api")),
		TelegramStageRamDir:       strings.TrimSpace(getEnv("TELEGRAM_LOCAL_STAGE_RAM_DIR", "")),
		TelegramStageRamMaxMb:     stageRamMaxMb,
		TelegramStageRamMinFreeMb: stageRamMinFreeMb,
		TelegramStageDiskDir:      strings.TrimSpace(getEnv("TELEGRAM_LOCAL_STAGE_DISK_DIR", "")),
		MaxChunkSize:              maxChunk,
		MaxBufferFileSize:         maxBufferFile,
		MaxBufferDiskMb:           maxBufferDiskMb,
		JWTSecret:                 getEnv("JWT_SECRET", ""),
		MasterSecret:              masterSecret,
		LogDir:                    getEnv("LOG_DIR", ".logs"),
		LogLevel:                  getEnv("LOG_LEVEL", "info"),
		CorsOrigins:               corsOrigins,
		StreamCookieSameSite:      streamCookieSameSite,
		UploadBufferDir:           getEnv("UPLOAD_BUFFER_DIR", ".upload-buffer"),
		CoreTunnelURL:             strings.TrimSpace(getEnv("CORE_TUNNEL_URL", "")),
		NodeToken:                 strings.TrimSpace(getEnv("NODE_TOKEN", "")),
		PublicURL:                 publicURL,
		NestJSGrpcURL:             strings.TrimSpace(getEnv("NESTJS_GRPC_URL", "localhost:50051")),
		S3Domain:                  strings.TrimSpace(getEnv("S3_DOMAIN", "")),
		GrpcTLSCert:               getEnv("GRPC_TLS_CERT", ""),
		GrpcTLSKey:                getEnv("GRPC_TLS_KEY", ""),
		GrpcTLSCA:                 getEnv("GRPC_TLS_CA", ""),
	}
}

// ParseCorsOrigins splits a comma-separated CORS_ORIGIN value into a trimmed allow-list.
func ParseCorsOrigins(raw string) []string {
	var origins []string
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			origins = append(origins, part)
		}
	}
	if len(origins) == 0 {
		return []string{"*"}
	}
	return origins
}

// NormalizeSameSite normalizes SameSite mode strings to "strict" | "lax" | "none".
func NormalizeSameSite(raw string) string {
	val := strings.ToLower(strings.TrimSpace(raw))
	switch val {
	case "strict", "lax", "none":
		return val
	default:
		return "strict"
	}
}

func getEnv(key, defaultVal string) string {
	if val, ok := os.LookupEnv(key); ok {
		return val
	}
	return defaultVal
}
