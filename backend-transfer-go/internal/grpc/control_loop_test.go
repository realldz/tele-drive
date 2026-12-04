package grpc

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/drain"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/logquery"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/storage"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/telegram"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
	"google.golang.org/grpc"
)

type testCoreServer struct {
	pb.UnimplementedCoreServiceServer
	eventsCh chan *pb.NodeEvent
	cmdsCh   chan *pb.CoreCommand
}

func (s *testCoreServer) ConnectNode(stream grpc.BidiStreamingServer[pb.NodeEvent, pb.CoreCommand]) error {
	ctx := stream.Context()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case cmd, ok := <-s.cmdsCh:
				if !ok {
					return
				}
				_ = stream.Send(cmd)
			}
		}
	}()

	for {
		ev, err := stream.Recv()
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		s.eventsCh <- ev
	}
}

func (s *testCoreServer) GetFileMetadata(_ context.Context, req *pb.GetFileMetadataRequest) (*pb.FileMetadata, error) {
	return &pb.FileMetadata{
		Id:          req.FileId,
		TotalChunks: 2,
		Chunks: []*pb.ChunkMetadata{
			{ChunkIndex: 0, TelegramFileId: "tg-0"},
			{ChunkIndex: 1, TelegramFileId: ""},
		},
	}, nil
}

func TestControlLoop_HandshakeConfigCommandsAlertsAndDrained(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer lis.Close()

	srvImpl := &testCoreServer{
		eventsCh: make(chan *pb.NodeEvent, 32),
		cmdsCh:   make(chan *pb.CoreCommand, 16),
	}
	grpcSrv := grpc.NewServer()
	pb.RegisterCoreServiceServer(grpcSrv, srvImpl)
	go func() { _ = grpcSrv.Serve(lis) }()
	defer grpcSrv.Stop()

	coreClient, err := NewCoreClient(lis.Addr().String(), CoreTLSConfig{}, nil)
	if err != nil {
		t.Fatalf("NewCoreClient: %v", err)
	}
	defer coreClient.Close()

	tempDir := t.TempDir()
	logDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(logDir, "combined-2026-12-04.log"),
		[]byte(`{"timestamp":"2026-12-04 03:00:00.000","level":"error","context":"Test","message":"boom"}`+"\n"), 0644)

	ts, _ := storage.NewTempStorage(tempDir)
	_ = ts.WriteBytes("buf/orphan-1.tmp", []byte("orphan"))

	cryptoEng, _ := crypto.NewDynamicCryptoEngine("")
	tokMgr := token.NewManager("", nil)
	tgClient := telegram.NewTelegramClient("http://127.0.0.1:9", "", "", nil)
	drainMgr := drain.NewManager(drain.Options{PollInterval: 10 * time.Millisecond})
	defer drainMgr.Close()

	alertsCh := make(chan logquery.CriticalAlert, 4)

	loop := NewControlLoop(ControlLoopOptions{
		Client:            coreClient,
		TempStorage:       ts,
		TelegramClient:    tgClient,
		CryptoEngine:      cryptoEng,
		TokenManager:      tokMgr,
		DrainManager:      drainMgr,
		AlertsCh:          alertsCh,
		LogDir:            logDir,
		Hostname:          "test-node-1",
		Version:           "2.0.0",
		PublicURL:         "https://dl1.example.com",
		HeartbeatInterval: 200 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go loop.Run(ctx)

	// 1. Expect NodeHello containing "buf/orphan-1.tmp".
	var gotHello *pb.NodeHello
	timeout := time.After(3 * time.Second)
	for gotHello == nil {
		select {
		case ev := <-srvImpl.eventsCh:
			if h := ev.GetHello(); h != nil {
				gotHello = h
			}
		case <-timeout:
			t.Fatal("timed out waiting for NodeHello")
		}
	}
	if gotHello.Hostname != "test-node-1" || len(gotHello.ExistingTempKeys) != 1 || gotHello.ExistingTempKeys[0] != "buf/orphan-1.tmp" {
		t.Fatalf("unexpected NodeHello: %+v", gotHello)
	}

	// 2. Push ConfigSnapshot -> unblocks WaitInitialConfig & configures secrets + bots!
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "cfg-1",
		Payload: &pb.CoreCommand_ConfigSnapshot{
			ConfigSnapshot: &pb.ConfigSnapshot{
				MasterSecret:   "0123456789abcdef0123456789abcdef",
				JwtSecret:      "dynamic-jwt-secret",
				TelegramChatId: "-100777",
				DesiredState:   "ACTIVE",
				Bots: []*pb.TelegramBotConfig{
					{BotId: 1001, Username: "MainBot", Token: "1001:abc", IsMain: true, IsUploadEnabled: true},
				},
			},
		},
	}

	if !loop.WaitInitialConfig(ctx, 2*time.Second) {
		t.Fatal("WaitInitialConfig timed out")
	}
	if !cryptoEng.HasSecret() || !tokMgr.HasSecret() || tgClient.BotCount() != 1 {
		t.Fatal("ConfigSnapshot did not populate cryptoEngine, tokenManager, or telegramClient")
	}

	// 3. Test FlushAndConfirmCmd, DeleteTempKeysCmd, ListLogFilesCmd, ReadLogEntriesCmd, and SetDrainMode -> NodeDrained!
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "flush-1",
		Payload:       &pb.CoreCommand_FlushAndConfirm{FlushAndConfirm: &pb.FlushAndConfirmCmd{FileId: "f-99"}},
	}
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "del-1",
		Payload:       &pb.CoreCommand_DeleteTempKeys{DeleteTempKeys: &pb.DeleteTempKeysCmd{Keys: []string{"buf/orphan-1.tmp"}}},
	}
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "logs-list-1",
		Payload:       &pb.CoreCommand_ListLogFiles{ListLogFiles: &pb.ListLogFilesCmd{}},
	}
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "logs-read-1",
		Payload:       &pb.CoreCommand_ReadLogEntries{ReadLogEntries: &pb.ReadLogEntriesCmd{File: "combined-2026-12-04.log", Limit: 10}},
	}
	alertsCh <- logquery.CriticalAlert{Timestamp: "2026-12-04T03:00:00Z", Level: "error", Context: "S3", Message: "disk error"}
	srvImpl.cmdsCh <- &pb.CoreCommand{
		CorrelationId: "drain-1",
		Payload:       &pb.CoreCommand_SetDrainMode{SetDrainMode: &pb.SetDrainMode{DesiredState: "DRAINING"}},
	}

	responses := make(map[string]*pb.CommandResponse)
	gotAlert := false
	gotDrained := false

	deadline := time.After(3 * time.Second)
	for len(responses) < 6 || !gotAlert || !gotDrained {
		select {
		case ev := <-srvImpl.eventsCh:
			if cr := ev.GetCommandResponse(); cr != nil {
				responses[cr.CorrelationId] = cr
			}
			if al := ev.GetCriticalLogAlert(); al != nil && al.Message == "disk error" {
				gotAlert = true
			}
			if ev.GetDrained() != nil {
				gotDrained = true
			}
		case <-deadline:
			t.Fatalf("timed out: responses=%d gotAlert=%v gotDrained=%v", len(responses), gotAlert, gotDrained)
		}
	}

	// Validate exact shared JSON contracts!
	var flushRes struct {
		AllComplete     bool `json:"allComplete"`
		TotalChunks     int  `json:"totalChunks"`
		CompletedChunks int  `json:"completedChunks"`
		ReceivedChunks  int  `json:"receivedChunks"`
		AllReceived     bool `json:"allReceived"`
	}
	if err := json.Unmarshal([]byte(responses["flush-1"].JsonPayload), &flushRes); err != nil {
		t.Fatalf("unmarshal flush-1: %v", err)
	}
	if flushRes.TotalChunks != 2 || flushRes.CompletedChunks != 1 || flushRes.AllComplete {
		t.Fatalf("unexpected flush JSON: %+v", flushRes)
	}

	if ts.Exists("buf/orphan-1.tmp") {
		t.Fatal("expected DeleteTempKeysCmd to remove buf/orphan-1.tmp")
	}

	var listRes struct {
		Files []logquery.LogFile `json:"files"`
	}
	if err := json.Unmarshal([]byte(responses["logs-list-1"].JsonPayload), &listRes); err != nil || len(listRes.Files) != 1 {
		t.Fatalf("unexpected logs-list-1 payload: %s (err=%v)", responses["logs-list-1"].JsonPayload, err)
	}

	var readRes logquery.ReadLogResult
	if err := json.Unmarshal([]byte(responses["logs-read-1"].JsonPayload), &readRes); err != nil || len(readRes.Entries) != 1 || readRes.Entries[0].Message != "boom" {
		t.Fatalf("unexpected logs-read-1 payload: %s (err=%v)", responses["logs-read-1"].JsonPayload, err)
	}
}
