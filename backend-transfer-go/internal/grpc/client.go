package grpc

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"log/slog"
	"time"

	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/tunnel"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/keepalive"
)

type CoreTLSConfig struct {
	CertFile   string
	KeyFile    string
	CAFile     string
	ServerName string
	WSSTLS     *tls.Config
}

// CoreClientOptions configures outbound WSS tunnel or direct TCP gRPC connectivity to Core.
type CoreClientOptions struct {
	TunnelURL string
	NodeToken string
	DirectURL string
	TLS       CoreTLSConfig
}

type CoreClient struct {
	conn     *grpc.ClientConn
	client   pb.CoreServiceClient
	wsDialer *tunnel.Dialer
	logger   *slog.Logger
}

// NewCoreClient dials Core via direct TCP/mTLS (legacy signature preserved for callers/tests).
func NewCoreClient(nestjsURL string, tlsCfg CoreTLSConfig, logger *slog.Logger) (*CoreClient, error) {
	return NewCoreClientWithOptions(CoreClientOptions{
		DirectURL: nestjsURL,
		TLS:       tlsCfg,
	}, logger)
}

// NewCoreClientWithOptions builds a CoreClient using the outbound ws:// or wss:// tunnel
// when opts.TunnelURL is set, or direct TCP gRPC when TunnelURL is empty.
func NewCoreClientWithOptions(opts CoreClientOptions, logger *slog.Logger) (*CoreClient, error) {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	commonOpts := []grpc.DialOption{
		grpc.WithKeepaliveParams(keepalive.ClientParameters{
			Time:                30 * time.Second,
			Timeout:             10 * time.Second,
			PermitWithoutStream: true,
		}),
		grpc.WithDefaultCallOptions(
			grpc.MaxCallRecvMsgSize(16*1024*1024),
			grpc.MaxCallSendMsgSize(16*1024*1024),
		),
	}

	if opts.TunnelURL != "" {
		wsDialer, err := tunnel.NewDialer(opts.TunnelURL, tunnel.DialerOptions{
			NodeToken: opts.NodeToken,
			TLSConfig: opts.TLS.WSSTLS,
			Logger:    logger,
		})
		if err != nil {
			return nil, fmt.Errorf("init WebSocket tunnel dialer: %w", err)
		}

		dialOpts := append([]grpc.DialOption{
			grpc.WithContextDialer(wsDialer.DialContext),
			grpc.WithTransportCredentials(insecure.NewCredentials()),
			grpc.WithPerRPCCredentials(wsDialer.PerRPCCredentials()),
		}, commonOpts...)

		conn, err := grpc.NewClient("passthrough:///core-tunnel", dialOpts...)
		if err != nil {
			return nil, fmt.Errorf("create gRPC client over WebSocket tunnel: %w", err)
		}
		logger.Info("gRPC CoreClient configured via outbound WebSocket tunnel", "tunnelUrl", opts.TunnelURL)
		return &CoreClient{
			conn:     conn,
			client:   pb.NewCoreServiceClient(conn),
			wsDialer: wsDialer,
			logger:   logger,
		}, nil
	}

	transportCreds := insecure.NewCredentials()
	if opts.TLS.CertFile != "" || opts.TLS.KeyFile != "" || opts.TLS.CAFile != "" {
		creds, err := ClientTLSCreds(opts.TLS.CertFile, opts.TLS.KeyFile, opts.TLS.CAFile, opts.TLS.ServerName)
		if err != nil {
			return nil, fmt.Errorf("build NestJS gRPC mTLS credentials: %w", err)
		}
		transportCreds = creds
		logger.Info("NestJS gRPC client mTLS enabled", "serverName", opts.TLS.ServerName)
	} else {
		logger.Info("NestJS gRPC client running direct TCP plaintext", "url", opts.DirectURL)
	}

	dialOpts := append([]grpc.DialOption{
		grpc.WithTransportCredentials(transportCreds),
		grpc.WithDefaultServiceConfig(`{"loadBalancingConfig":[{"round_robin":{}}]}`),
	}, commonOpts...)

	conn, err := grpc.NewClient(opts.DirectURL, dialOpts...)
	if err != nil {
		return nil, fmt.Errorf("failed to connect to NestJS gRPC: %w", err)
	}

	return &CoreClient{
		conn:   conn,
		client: pb.NewCoreServiceClient(conn),
		logger: logger,
	}, nil
}

func (c *CoreClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close()
}

func (c *CoreClient) SetNodeToken(token string) {
	if c != nil && c.wsDialer != nil {
		c.wsDialer.SetNodeToken(token)
	}
}

func (c *CoreClient) ConnectNode(ctx context.Context) (pb.CoreService_ConnectNodeClient, error) {
	return c.client.ConnectNode(ctx)
}

func (c *CoreClient) AcquireUploadBotLease(ctx context.Context, nodeID string, timeoutMs int32, excludeBotIDs []int64) (*pb.AcquireBotLeaseResponse, error) {
	rpcTimeout := time.Duration(timeoutMs)*time.Millisecond + 5*time.Second
	if rpcTimeout < 10*time.Second {
		rpcTimeout = 10 * time.Second
	}
	callCtx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	return c.client.AcquireUploadBotLease(callCtx, &pb.AcquireBotLeaseRequest{
		NodeId:        nodeID,
		TimeoutMs:     timeoutMs,
		ExcludeBotIds: excludeBotIDs,
	})
}

func (c *CoreClient) PrepareS3UploadPart(ctx context.Context, req *pb.PrepareS3UploadPartRequest) (*pb.PrepareS3UploadPartResponse, error) {
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.client.PrepareS3UploadPart(callCtx, req)
}

func (c *CoreClient) ReportS3PartComplete(ctx context.Context, req *pb.ReportS3PartCompleteRequest) error {
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := c.client.ReportS3PartComplete(callCtx, req)
	return err
}

func (c *CoreClient) ForwardS3ControlOp(ctx context.Context, req *pb.S3ControlRequest) (*pb.S3ControlResponse, error) {
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return c.client.ForwardS3ControlOp(callCtx, req)
}

func (c *CoreClient) ReportBotUnauthorized(ctx context.Context, botID int64) error {
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportBotUnauthorized(callCtx, &pb.ReportBotUnauthorizedRequest{BotId: botID})
	return err
}

func (c *CoreClient) Ping(ctx context.Context) (*pb.Pong, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.Ping(ctx, &pb.Empty{})
}

func (c *CoreClient) ReportChunkResults(ctx context.Context, results []*pb.ChunkResult) (int32, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, err := c.client.ReportChunkResults(ctx, &pb.ReportChunkResultsRequest{Results: results})
	if err != nil {
		return 0, err
	}
	return resp.Accepted, nil
}

func (c *CoreClient) ReportChunkBuffered(ctx context.Context, chunks []*pb.BufferedChunk) (int32, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, err := c.client.ReportChunkBuffered(ctx, &pb.ReportChunkBufferedRequest{Chunks: chunks})
	if err != nil {
		return 0, err
	}
	return resp.Accepted, nil
}

func (c *CoreClient) ReportFileComplete(ctx context.Context, req *pb.ReportFileCompleteRequest) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := c.client.ReportFileComplete(ctx, req)
	return err
}

func (c *CoreClient) GetFileMetadata(ctx context.Context, fileID string) (*pb.FileMetadata, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.GetFileMetadata(ctx, &pb.GetFileMetadataRequest{FileId: fileID})
}

func (c *CoreClient) GetS3Credential(ctx context.Context, accessKeyID string) (*pb.GetS3CredentialResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.GetS3Credential(ctx, &pb.GetS3CredentialRequest{AccessKeyId: accessKeyID})
}

func (c *CoreClient) ResolveS3Object(ctx context.Context, userID, bucket, key string) (*pb.ResolveS3ObjectResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.ResolveS3Object(ctx, &pb.ResolveS3ObjectRequest{
		UserId: userID,
		Bucket: bucket,
		Key:    key,
	})
}

func (c *CoreClient) PrepareS3Put(ctx context.Context, req *pb.PrepareS3PutRequest) (*pb.PrepareS3PutResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.PrepareS3Put(ctx, req)
}

func (c *CoreClient) ReportS3PutComplete(ctx context.Context, req *pb.ReportS3PutCompleteRequest) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := c.client.ReportS3PutComplete(ctx, req)
	return err
}

func (c *CoreClient) BatchCheckChunkStatus(ctx context.Context, fileIDs []string) ([]*pb.ChunkStatusEntry, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	resp, err := c.client.BatchCheckChunkStatus(ctx, &pb.BatchCheckRequest{FileIds: fileIDs})
	if err != nil {
		return nil, err
	}
	return resp.Entries, nil
}

func (c *CoreClient) ReportUploadFailed(ctx context.Context, req *pb.ReportUploadFailedRequest) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportUploadFailed(ctx, req)
	return err
}

func (c *CoreClient) ReportBandwidthUsage(ctx context.Context, entries []*pb.BandwidthUsageEntry) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := c.client.ReportBandwidthUsage(ctx, &pb.ReportBandwidthUsageRequest{Entries: entries})
	return err
}

func (c *CoreClient) GetBandwidthQuota(ctx context.Context, userID, ip, fileID string) (*pb.GetBandwidthQuotaResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.GetBandwidthQuota(ctx, &pb.GetBandwidthQuotaRequest{
		UserId: userID,
		Ip:     ip,
		FileId: fileID,
	})
}

func (c *CoreClient) GetSystemSettings(ctx context.Context, keys []string) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	resp, err := c.client.GetSystemSettings(ctx, &pb.GetSystemSettingsRequest{Keys: keys})
	if err != nil {
		return nil, err
	}
	return resp.Settings, nil
}

func (c *CoreClient) ReportDeleteSuccess(ctx context.Context, fileID string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportDeleteSuccess(ctx, &pb.ReportDeleteSuccessRequest{FileId: fileID})
	return err
}

func (c *CoreClient) ReportDeleteFailed(ctx context.Context, fileID string, reason string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportDeleteFailed(ctx, &pb.ReportDeleteFailedRequest{FileId: fileID, Reason: reason})
	return err
}

func (c *CoreClient) ReportFileCorrupted(ctx context.Context, fileID string, telegramFileID string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportFileCorrupted(ctx, &pb.ReportFileCorruptedRequest{FileId: fileID, TelegramFileId: telegramFileID})
	return err
}

func (c *CoreClient) ReportZipReady(ctx context.Context, req *pb.ReportZipReadyRequest) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportZipReady(ctx, req)
	return err
}

func (c *CoreClient) ReportZipFailed(ctx context.Context, jobID string, reason string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportZipFailed(ctx, &pb.ReportZipFailedRequest{JobId: jobID, Reason: reason})
	return err
}

func (c *CoreClient) GetZipJob(ctx context.Context, jobID string) (*pb.GetZipJobResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.GetZipJob(ctx, &pb.GetZipJobRequest{JobId: jobID})
}

func (c *CoreClient) CollectZipEntries(ctx context.Context, jobID string) ([]*pb.ZipEntry, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	resp, err := c.client.CollectZipEntries(ctx, &pb.CollectZipEntriesRequest{JobId: jobID})
	if err != nil {
		return nil, err
	}
	return resp.Entries, nil
}

func (c *CoreClient) ReportZipProgress(ctx context.Context, jobID string, processedFiles int32) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := c.client.ReportZipProgress(ctx, &pb.ReportZipProgressRequest{JobId: jobID, ProcessedFiles: processedFiles})
	return err
}

func (c *CoreClient) ReportEmergencyCleanup(ctx context.Context, fileIDs []string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := c.client.ReportEmergencyCleanup(ctx, &pb.ReportEmergencyCleanupRequest{FileIds: fileIDs})
	return err
}

func (c *CoreClient) CheckDiskSpace(ctx context.Context) (*pb.DiskSpaceResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.CheckDiskSpace(ctx, &pb.Empty{})
}

func (c *CoreClient) VerifyFolderShare(ctx context.Context, shareToken string, fileID string) (*pb.VerifyFolderShareResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.client.VerifyFolderShare(ctx, &pb.VerifyFolderShareRequest{
		ShareToken: shareToken,
		FileId:     fileID,
	})
}

func (c *CoreClient) IsConnected() bool {
	if c == nil || c.conn == nil {
		return false
	}
	state := c.conn.GetState().String()
	return state == "READY" || state == "IDLE"
}
