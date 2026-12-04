package tunnel

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

// upgradeServerWS performs a server-side RFC 6455 upgrade for httptest handlers,
// returning a server-side unmasked binary stream helper + raw Hijacked conn.
type testServerWS struct {
	conn      net.Conn
	rw        *bufio.ReadWriter
	writeMu   sync.Mutex
	pingCount *atomic.Int32
	pongCount *atomic.Int32
}

func upgradeTestServer(w http.ResponseWriter, r *http.Request, expectedBearer string, pings, pongs *atomic.Int32) (*testServerWS, bool) {
	if expectedBearer != "" && r.Header.Get("Authorization") != "Bearer "+expectedBearer {
		http.Error(w, "unauthorized node token", http.StatusUnauthorized)
		return nil, false
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return nil, false
	}

	secKey := r.Header.Get("Sec-WebSocket-Key")
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return nil, false
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, false
	}

	accept := ComputeAcceptKey(secKey)
	resp := fmt.Sprintf(
		"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		accept,
	)
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, false
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, false
	}

	return &testServerWS{
		conn:      conn,
		rw:        rw,
		pingCount: pings,
		pongCount: pongs,
	}, true
}

func (s *testServerWS) writeServerFrame(opcode byte, payload []byte) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var hdr []byte
	hdr = append(hdr, 0x80|(opcode&0x0F))
	n := len(payload)
	switch {
	case n <= 125:
		hdr = append(hdr, byte(n))
	case n <= 65535:
		hdr = append(hdr, 126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, 127)
		hdr = append(hdr, ext[:]...)
	}
	if _, err := s.conn.Write(hdr); err != nil {
		return err
	}
	if n > 0 {
		_, err := s.conn.Write(payload)
		return err
	}
	return nil
}

func (s *testServerWS) readClientFrame() (opcode byte, payload []byte, err error) {
	var hdr [2]byte
	if _, err := io.ReadFull(s.rw, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode = hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	if !masked {
		return 0, nil, fmt.Errorf("RFC 6455 violation: client frame unmasked (opcode=0x%x)", opcode)
	}
	length := int64(hdr[1] & 0x7F)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(s.rw, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(s.rw, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint64(ext[:]))
	}
	var maskKey [4]byte
	if _, err := io.ReadFull(s.rw, maskKey[:]); err != nil {
		return 0, nil, err
	}
	payload = make([]byte, length)
	if _, err := io.ReadFull(s.rw, payload); err != nil {
		return 0, nil, err
	}
	for i := range payload {
		payload[i] ^= maskKey[i&3]
	}
	return opcode, payload, nil
}

func TestWSDialer_EchoStreamKeepaliveAndAuth(t *testing.T) {
	var pings, pongs atomic.Int32

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/internal/node-tunnel" {
			http.NotFound(w, r)
			return
		}
		ws, ok := upgradeTestServer(w, r, "tdn_secret_node_token", &pings, &pongs)
		if !ok {
			return
		}
		defer ws.conn.Close()

		// Send a server-initiated Ping right away to verify client auto-Pong.
		_ = ws.writeServerFrame(opPing, []byte("srv-ping"))

		for {
			op, data, err := ws.readClientFrame()
			if err != nil {
				return
			}
			switch op {
			case opBinary:
				if err := ws.writeServerFrame(opBinary, data); err != nil {
					return
				}
			case opPing:
				pings.Add(1)
				_ = ws.writeServerFrame(opPong, data)
			case opPong:
				pongs.Add(1)
			case opClose:
				_ = ws.writeServerFrame(opClose, nil)
				return
			}
		}
	}))
	defer srv.Close()

	wssURL := "wss" + strings.TrimPrefix(srv.URL, "https") + "/api/v1/internal/node-tunnel"

	// 1. Wrong token must fail HTTP Upgrade with status 401.
	badDialer, err := NewDialer(wssURL, DialerOptions{
		NodeToken: "wrong-token",
		TLSConfig: srv.Client().Transport.(*http.Transport).TLSClientConfig,
	})
	if err != nil {
		t.Fatalf("NewDialer failed: %v", err)
	}
	if _, err := badDialer.DialContext(context.Background(), "ignored"); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected 401 upgrade error, got: %v", err)
	}

	// 2. Valid token with fast 25ms keepalive Ping interval + large 150 KiB binary echo.
	dialer, err := NewDialer(wssURL, DialerOptions{
		NodeToken:    "tdn_secret_node_token",
		PingInterval: 25 * time.Millisecond,
		TLSConfig:    srv.Client().Transport.(*http.Transport).TLSClientConfig,
	})
	if err != nil {
		t.Fatalf("NewDialer failed: %v", err)
	}

	conn, err := dialer.DialContext(context.Background(), "core")
	if err != nil {
		t.Fatalf("DialContext wss failed: %v", err)
	}
	defer conn.Close()

	payload := make([]byte, 150*1024) // > 64 KiB exercises multi-frame chunking
	_, _ = rand.Read(payload)

	writeErrCh := make(chan error, 1)
	go func() {
		_, wErr := conn.Write(payload)
		writeErrCh <- wErr
	}()

	got := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("ReadFull echoed stream failed: %v", err)
	}
	if wErr := <-writeErrCh; wErr != nil {
		t.Fatalf("Write failed: %v", wErr)
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("echoed binary stream bytes did not match original payload")
	}

	// Wait briefly to observe client keepalive Pings and client auto-Pong to server Ping.
	deadline := time.Now().Add(400 * time.Millisecond)
	for time.Now().Before(deadline) && (pings.Load() < 2 || pongs.Load() < 1) {
		// Keep reading in background or trigger read deadline check so client processes frames.
		_ = conn.SetReadDeadline(time.Now().Add(15 * time.Millisecond))
		var scratch [8]byte
		_, _ = conn.Read(scratch[:])
	}
	_ = conn.SetReadDeadline(time.Time{})

	if pings.Load() < 2 {
		t.Fatalf("expected >= 2 keepalive pings from client, got %d", pings.Load())
	}
	if pongs.Load() < 1 {
		t.Fatalf("expected client to respond with Pong to server Ping, got %d", pongs.Load())
	}
}

func TestWSDialer_EndToEndGRPCWithContextDialer(t *testing.T) {
	// Start a real gRPC Health server on an ephemeral loopback TCP listener.
	grpcLis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen grpc: %v", err)
	}
	defer grpcLis.Close()

	grpcSrv := grpc.NewServer()
	healthSrv := health.NewServer()
	healthSrv.SetServingStatus("core.CoreService", healthpb.HealthCheckResponse_SERVING)
	healthpb.RegisterHealthServer(grpcSrv, healthSrv)
	go func() { _ = grpcSrv.Serve(grpcLis) }()
	defer grpcSrv.Stop()

	// HTTP server upgrades WebSocket and pipes raw bytes directly to grpcLis (mirroring NestJS NodeTunnelService!).
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var pings, pongs atomic.Int32
		ws, ok := upgradeTestServer(w, r, "tdn_bootstrap", &pings, &pongs)
		if !ok {
			return
		}
		defer ws.conn.Close()

		upstream, err := net.Dial("tcp", grpcLis.Addr().String())
		if err != nil {
			return
		}
		defer upstream.Close()

		var wg sync.WaitGroup
		wg.Add(2)
		// WS -> gRPC TCP
		go func() {
			defer wg.Done()
			for {
				op, data, err := ws.readClientFrame()
				if err != nil {
					_ = upstream.Close()
					return
				}
				switch op {
				case opBinary:
					if _, err := upstream.Write(data); err != nil {
						return
					}
				case opPing:
					_ = ws.writeServerFrame(opPong, data)
				case opClose:
					_ = upstream.Close()
					return
				}
			}
		}()
		// gRPC TCP -> WS
		go func() {
			defer wg.Done()
			buf := make([]byte, 16*1024)
			for {
				n, err := upstream.Read(buf)
				if n > 0 {
					if wErr := ws.writeServerFrame(opBinary, buf[:n]); wErr != nil {
						return
					}
				}
				if err != nil {
					_ = ws.writeServerFrame(opClose, nil)
					return
				}
			}
		}()
		wg.Wait()
	}))
	defer httpSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(httpSrv.URL, "http") + "/v1/internal/node-tunnel"
	dialer, err := NewDialer(wsURL, DialerOptions{
		NodeToken:    "tdn_bootstrap",
		PingInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewDialer: %v", err)
	}

	cc, err := grpc.NewClient(
		"passthrough:///core-tunnel",
		grpc.WithContextDialer(dialer.DialContext),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithPerRPCCredentials(dialer.PerRPCCredentials()),
	)
	if err != nil {
		t.Fatalf("grpc.NewClient failed: %v", err)
	}
	defer cc.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	hc := healthpb.NewHealthClient(cc)
	res, err := hc.Check(ctx, &healthpb.HealthCheckRequest{Service: "core.CoreService"})
	if err != nil {
		t.Fatalf("gRPC Check over WebSocket tunnel failed: %v", err)
	}
	if res.Status != healthpb.HealthCheckResponse_SERVING {
		t.Fatalf("unexpected health status: %v", res.Status)
	}
}
