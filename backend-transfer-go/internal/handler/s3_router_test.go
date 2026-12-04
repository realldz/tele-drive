package handler

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/s3auth"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
)

type fakeCredLookup struct {
	accessKey string
	secret    string
	userID    string
}

func (f *fakeCredLookup) Get(_ context.Context, ak string) (string, string, bool, error) {
	if ak == f.accessKey {
		return f.secret, f.userID, true, nil
	}
	return "", "", false, s3auth.ErrCredentialNotFound
}

type fakeS3EdgeClient struct {
	lastPrepReq   *pb.PrepareS3UploadPartRequest
	prepResp      *pb.PrepareS3UploadPartResponse
	lastComplete  *pb.ReportS3PartCompleteRequest
	lastControlOp *pb.S3ControlRequest
	controlResp   *pb.S3ControlResponse
}

func (f *fakeS3EdgeClient) PrepareS3UploadPart(_ context.Context, req *pb.PrepareS3UploadPartRequest) (*pb.PrepareS3UploadPartResponse, error) {
	f.lastPrepReq = req
	return f.prepResp, nil
}

func (f *fakeS3EdgeClient) ReportS3PartComplete(_ context.Context, req *pb.ReportS3PartCompleteRequest) error {
	f.lastComplete = req
	return nil
}

func (f *fakeS3EdgeClient) ForwardS3ControlOp(_ context.Context, req *pb.S3ControlRequest) (*pb.S3ControlResponse, error) {
	f.lastControlOp = req
	return f.controlResp, nil
}

func signSigV4Request(req *http.Request, accessKey, secret string, now time.Time) {
	amzDate := now.UTC().Format("20060102T150405Z")
	dateShort := now.UTC().Format("20060102")
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")

	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	canonicalQuery := req.URL.Query().Encode()
	// Ensure query keys without values encode as key= per AWS SigV4 canonical query rules.
	if req.URL.RawQuery == "uploads" {
		canonicalQuery = "uploads="
	} else if req.URL.RawQuery == "delete" {
		canonicalQuery = "delete="
	}

	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:%s\n", strings.ToLower(host), amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonicalReq := strings.Join([]string{
		req.Method,
		req.URL.EscapedPath(),
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		"UNSIGNED-PAYLOAD",
	}, "\n")

	reqHash := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/auto/s3/aws4_request", dateShort)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hex.EncodeToString(reqHash[:]),
	}, "\n")

	hmacSum := func(key []byte, data string) []byte {
		m := hmac.New(sha256.New, key)
		m.Write([]byte(data))
		return m.Sum(nil)
	}
	kDate := hmacSum([]byte("AWS4"+secret), dateShort)
	kRegion := hmacSum(kDate, "auto")
	kService := hmacSum(kRegion, "s3")
	kSigning := hmacSum(kService, "aws4_request")
	sig := hex.EncodeToString(hmacSum(kSigning, stringToSign))

	req.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, sig,
	))
}

func TestS3PrivateNoStore(t *testing.T) {
	e := echo.New()
	e.GET("/bucket/key", func(c echo.Context) error {
		return c.NoContent(http.StatusOK)
	}, s3PrivateNoStore)

	req := httptest.NewRequest(http.MethodGet, "/bucket/key", nil)
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)

	if got := rec.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want %q", got, "private, no-store")
	}
	if got := rec.Header().Get("CDN-Cache-Control"); got != "no-store" {
		t.Fatalf("CDN-Cache-Control = %q, want %q", got, "no-store")
	}
	if got := rec.Header().Get("Cloudflare-CDN-Cache-Control"); got != "no-store" {
		t.Fatalf("Cloudflare-CDN-Cache-Control = %q, want %q", got, "no-store")
	}
}

func TestS3FullEdge_UploadPartControlProxyAndDraining503(t *testing.T) {
	// Mock Telegram Bot API server for UploadPart streaming.
	tgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.Copy(io.Discard, r.Body)
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":701,"document":{"file_id":"tg_part_1","file_name":"f1.part000","file_size":16}}}`))
	}))
	defer tgSrv.Close()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	tgClient := telegram.NewTelegramClient(tgSrv.URL, "-100111", "", nil)
	_ = tgClient.ApplyBotSnapshot(context.Background(), "-100111", []telegram.BotSnapshot{
		{BotID: 555, Username: "EdgeBot", Token: "555:tok", IsMain: true, IsUploadEnabled: true},
	})

	cryptoEng, err := crypto.NewCryptoEngine("0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatalf("NewCryptoEngine: %v", err)
	}
	dek, _ := cryptoEng.GenerateFileKey()
	encKey, _ := cryptoEng.EncryptKey(dek)

	drainMgr := drain.NewManager(drain.Options{Logger: logger})
	defer drainMgr.Close()

	fakeEdge := &fakeS3EdgeClient{
		prepResp: &pb.PrepareS3UploadPartResponse{
			FileId:       "file-mp-1",
			ChunkIndex:   0,
			EncryptedKey: encKey,
			IsEncrypted:  true,
		},
		controlResp: &pb.S3ControlResponse{
			StatusCode: http.StatusOK,
			Headers:    map[string]string{"content-type": "application/xml", "x-amz-bucket-region": "auto"},
			Body:       []byte(`<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult/>`),
		},
	}

	now := time.Date(2026, 12, 4, 3, 0, 0, 0, time.UTC)
	verifier := s3auth.New(&fakeCredLookup{accessKey: "AKIAEDGE", secret: "edge-secret-key", userID: "user-s3"}, logger)
	verifier.SetClock(func() time.Time { return now })

	fh := &FileHandler{
		s3EdgeOverride: fakeEdge,
		telegramClient: tgClient,
		cryptoEngine:   cryptoEng,
		drainManager:   drainMgr,
		s3Verifier:     verifier,
		logger:         logger,
		s3Domain:       "s3.example.com",
		maxChunkSize:   94371840,
	}

	e := echo.New()
	fh.RegisterRoutes(e)
	fh.RegisterS3Routes(e)

	// 1. Authenticated GET / (ListBuckets) routes to ForwardS3ControlOp!
	reqList := httptest.NewRequest(http.MethodGet, "/", nil)
	reqList.Host = "s3.example.com"
	signSigV4Request(reqList, "AKIAEDGE", "edge-secret-key", now)
	recList := httptest.NewRecorder()
	e.ServeHTTP(recList, reqList)
	if recList.Code != http.StatusOK || !strings.Contains(recList.Body.String(), "ListAllMyBucketsResult") {
		t.Fatalf("ListBuckets status=%d body=%q", recList.Code, recList.Body.String())
	}
	if fakeEdge.lastControlOp == nil || fakeEdge.lastControlOp.UserId != "user-s3" || fakeEdge.lastControlOp.Bucket != "" {
		t.Fatalf("unexpected control op recorded: %+v", fakeEdge.lastControlOp)
	}

	// 2. Anonymous GET /pub-bucket?list-type=2 passes through with userId="" for public buckets!
	reqAnon := httptest.NewRequest(http.MethodGet, "/pub-bucket?list-type=2", nil)
	reqAnon.Host = "s3.example.com"
	recAnon := httptest.NewRecorder()
	e.ServeHTTP(recAnon, reqAnon)
	if recAnon.Code != http.StatusOK || fakeEdge.lastControlOp.UserId != "" || fakeEdge.lastControlOp.Bucket != "pub-bucket" {
		t.Fatalf("anonymous public bucket list failed: status=%d op=%+v", recAnon.Code, fakeEdge.lastControlOp)
	}

	// 3. PUT /:bucket/*?partNumber=1&uploadId=up-123 streams encrypted part to Telegram & returns ETag!
	partBody := []byte("hello-multipart!")
	reqPart := httptest.NewRequest(http.MethodPut, "/my-bucket/video.mp4?partNumber=1&uploadId=up-123", bytes.NewReader(partBody))
	reqPart.Host = "s3.example.com"
	reqPart.ContentLength = int64(len(partBody))
	signSigV4Request(reqPart, "AKIAEDGE", "edge-secret-key", now)
	recPart := httptest.NewRecorder()
	e.ServeHTTP(recPart, reqPart)

	if recPart.Code != http.StatusOK {
		t.Fatalf("UploadPart status = %d, body = %s", recPart.Code, recPart.Body.String())
	}
	gotETag := recPart.Header().Get("ETag")
	if gotETag == "" || fakeEdge.lastComplete == nil || fakeEdge.lastComplete.TelegramFileId != "tg_part_1" {
		t.Fatalf("UploadPart ETag=%q complete=%+v", gotETag, fakeEdge.lastComplete)
	}

	// 4. PUT with x-amz-copy-source routes to ForwardS3ControlOp instead of binary PutObject!
	reqCopy := httptest.NewRequest(http.MethodPut, "/my-bucket/copied.mp4", nil)
	reqCopy.Host = "s3.example.com"
	reqCopy.Header.Set("X-Amz-Copy-Source", "/my-bucket/video.mp4")
	signSigV4Request(reqCopy, "AKIAEDGE", "edge-secret-key", now)
	recCopy := httptest.NewRecorder()
	e.ServeHTTP(recCopy, reqCopy)
	if recCopy.Code != http.StatusOK || fakeEdge.lastControlOp.Key != "copied.mp4" {
		t.Fatalf("CopyObject routing failed: status=%d op=%+v", recCopy.Code, fakeEdge.lastControlOp)
	}

	// 5. When DrainManager is DRAINING, S3UploadPart rejects with HTTP 503 {"error":"node_draining","retryAfter":2}!
	drainMgr.BeginDownload() // keep in DRAINING
	drainMgr.SetDesiredState(drain.StateDraining)
	reqDrain := httptest.NewRequest(http.MethodPut, "/my-bucket/video.mp4?partNumber=2&uploadId=up-123", bytes.NewReader(partBody))
	reqDrain.Host = "s3.example.com"
	reqDrain.ContentLength = int64(len(partBody))
	signSigV4Request(reqDrain, "AKIAEDGE", "edge-secret-key", now)
	recDrain := httptest.NewRecorder()
	e.ServeHTTP(recDrain, reqDrain)

	if recDrain.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 during DRAINING, got %d", recDrain.Code)
	}
	var errPayload map[string]any
	if err := json.Unmarshal(recDrain.Body.Bytes(), &errPayload); err != nil || errPayload["error"] != "node_draining" {
		t.Fatalf("expected node_draining JSON, got %q", recDrain.Body.String())
	}
	drainMgr.EndDownload()
}
