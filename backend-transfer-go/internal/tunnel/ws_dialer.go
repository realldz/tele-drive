// Package tunnel implements an outbound WebSocket (ws:// and wss://) dialer that
// wraps binary WebSocket frames as a standard net.Conn for grpc.WithContextDialer,
// complete with Bearer NODE_TOKEN authentication and a 25s Ping keepalive loop.
package tunnel

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc/credentials"
)

const (
	// DefaultPingInterval keeps WebSocket tunnels alive well below Cloudflare's 100s idle timeout.
	DefaultPingInterval = 25 * time.Second
	// DefaultHandshakeTimeout bounds TCP + TLS + HTTP 101 Switching Protocols setup.
	DefaultHandshakeTimeout = 15 * time.Second

	wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

// DialerOptions configures authentication, TLS, and keepalive behavior for Dialer.
type DialerOptions struct {
	NodeToken        string
	PingInterval     time.Duration
	HandshakeTimeout time.Duration
	TLSConfig        *tls.Config
	ExtraHeaders     http.Header
	Logger           *slog.Logger
}

// Dialer dials an outbound ws:// or wss:// endpoint and returns a binary-framed net.Conn.
type Dialer struct {
	mu               sync.RWMutex
	parsedURL        *url.URL
	nodeToken        string
	pingInterval     time.Duration
	handshakeTimeout time.Duration
	tlsConfig        *tls.Config
	extraHeaders     http.Header
	logger           *slog.Logger
}

// NewDialer validates tunnelURL (must be ws:// or wss://) and constructs a Dialer.
func NewDialer(tunnelURL string, opts DialerOptions) (*Dialer, error) {
	u, err := url.Parse(strings.TrimSpace(tunnelURL))
	if err != nil {
		return nil, fmt.Errorf("invalid tunnel URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return nil, fmt.Errorf("unsupported tunnel URL scheme %q (expected ws or wss)", u.Scheme)
	}
	if u.Hostname() == "" {
		return nil, errors.New("tunnel URL missing hostname")
	}
	u.Scheme = scheme

	pingInterval := opts.PingInterval
	if pingInterval <= 0 {
		pingInterval = DefaultPingInterval
	}
	hsTimeout := opts.HandshakeTimeout
	if hsTimeout <= 0 {
		hsTimeout = DefaultHandshakeTimeout
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	return &Dialer{
		parsedURL:        u,
		nodeToken:        opts.NodeToken,
		pingInterval:     pingInterval,
		handshakeTimeout: hsTimeout,
		tlsConfig:        opts.TLSConfig,
		extraHeaders:     opts.ExtraHeaders.Clone(),
		logger:           logger,
	}, nil
}

// SetNodeToken updates the Bearer NODE_TOKEN used on subsequent tunnel dials and RPCs.
func (d *Dialer) SetNodeToken(token string) {
	d.mu.Lock()
	d.nodeToken = token
	d.mu.Unlock()
}

// NodeToken returns the currently configured Bearer NODE_TOKEN.
func (d *Dialer) NodeToken() string {
	d.mu.RLock()
	tok := d.nodeToken
	d.mu.RUnlock()
	return tok
}

// DialContext satisfies grpc.WithContextDialer: func(context.Context, string) (net.Conn, error).
// The target address passed by gRPC is ignored in favor of the configured WebSocket tunnel URL.
func (d *Dialer) DialContext(ctx context.Context, _ string) (net.Conn, error) {
	return d.Dial(ctx)
}

// Dial establishes the TCP/TLS connection, performs the HTTP/1.1 WebSocket Upgrade
// with Authorization: Bearer <NODE_TOKEN>, and starts the background Ping loop.
func (d *Dialer) Dial(ctx context.Context) (net.Conn, error) {
	hsCtx, cancel := context.WithTimeout(ctx, d.handshakeTimeout)
	defer cancel()

	u := d.parsedURL
	port := u.Port()
	if port == "" {
		if u.Scheme == "wss" {
			port = "443"
		} else {
			port = "80"
		}
	}
	dialAddr := net.JoinHostPort(u.Hostname(), port)

	var netDialer net.Dialer
	rawConn, err := netDialer.DialContext(hsCtx, "tcp", dialAddr)
	if err != nil {
		d.logger.Warn("tunnel.ws.tcp_dial_failed", "addr", dialAddr, "error", err)
		return nil, err
	}

	conn := rawConn
	if u.Scheme == "wss" {
		var tlsCfg *tls.Config
		if d.tlsConfig != nil {
			tlsCfg = d.tlsConfig.Clone()
		} else {
			tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		if tlsCfg.ServerName == "" {
			tlsCfg.ServerName = u.Hostname()
		}
		tlsConn := tls.Client(rawConn, tlsCfg)
		if err := tlsConn.HandshakeContext(hsCtx); err != nil {
			_ = rawConn.Close()
			d.logger.Warn("tunnel.ws.tls_handshake_failed", "addr", dialAddr, "error", err)
			return nil, err
		}
		conn = tlsConn
	}

	if deadline, ok := hsCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	br, err := d.performUpgrade(conn, u)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	// Clear handshake deadline before handing the stream over to gRPC HTTP/2.
	_ = conn.SetDeadline(time.Time{})

	d.logger.Info("tunnel.ws.connected", "url", u.Redacted(), "pingIntervalSec", d.pingInterval.Seconds())
	return newWSConn(conn, br, d.pingInterval, d.logger), nil
}

func (d *Dialer) performUpgrade(conn net.Conn, u *url.URL) (*bufio.Reader, error) {
	var keyRaw [16]byte
	if _, err := rand.Read(keyRaw[:]); err != nil {
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyRaw[:])

	reqURI := u.RequestURI()
	if reqURI == "" {
		reqURI = "/"
	}

	reqURL := &url.URL{Scheme: "http", Host: u.Host, Path: u.Path, RawQuery: u.RawQuery}
	req, err := http.NewRequest(http.MethodGet, reqURL.String(), nil)
	if err != nil {
		return nil, err
	}
	req.RequestURI = reqURI
	req.Host = u.Host

	for k, vals := range d.extraHeaders {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Sec-WebSocket-Key", secKey)
	req.Header.Set("Sec-WebSocket-Version", "13")

	if tok := d.NodeToken(); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\nHost: %s\r\n", reqURI, u.Host)
	for k, vals := range req.Header {
		for _, v := range vals {
			fmt.Fprintf(&reqBuf, "%s: %s\r\n", k, v)
		}
	}
	reqBuf.WriteString("\r\n")

	if _, err := io.WriteString(conn, reqBuf.String()); err != nil {
		return nil, fmt.Errorf("websocket upgrade write failed: %w", err)
	}

	br := bufio.NewReaderSize(conn, 32*1024)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return nil, fmt.Errorf("websocket upgrade read failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		d.logger.Error("tunnel.ws.upgrade_rejected",
			"status", resp.StatusCode, "body", strings.TrimSpace(string(snippet)))
		return nil, fmt.Errorf("websocket upgrade failed with status %d", resp.StatusCode)
	}

	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") ||
		!headerContainsToken(resp.Header.Get("Connection"), "upgrade") {
		return nil, errors.New("invalid websocket upgrade response headers")
	}

	expectedAccept := ComputeAcceptKey(secKey)
	if resp.Header.Get("Sec-WebSocket-Accept") != expectedAccept {
		return nil, errors.New("websocket Sec-WebSocket-Accept mismatch")
	}

	return br, nil
}

// ComputeAcceptKey computes RFC 6455 Sec-WebSocket-Accept for a given Sec-WebSocket-Key.
func ComputeAcceptKey(secKey string) string {
	sum := sha1.Sum([]byte(secKey + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func headerContainsToken(headerVal, token string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

// BearerCredentials implements grpc credentials.PerRPCCredentials attaching
// Authorization: Bearer <NODE_TOKEN> to every RPC over the WebSocket tunnel.
type BearerCredentials struct {
	dialer *Dialer
}

var _ credentials.PerRPCCredentials = (*BearerCredentials)(nil)

// PerRPCCredentials returns gRPC PerRPCCredentials backed by this Dialer's NodeToken.
func (d *Dialer) PerRPCCredentials() credentials.PerRPCCredentials {
	return &BearerCredentials{dialer: d}
}

// GetRequestMetadata attaches the current Bearer token to outgoing gRPC metadata.
func (b *BearerCredentials) GetRequestMetadata(_ context.Context, _ ...string) (map[string]string, error) {
	tok := b.dialer.NodeToken()
	if tok == "" {
		return nil, nil
	}
	return map[string]string{"authorization": "Bearer " + tok}, nil
}

// RequireTransportSecurity returns false because TLS is handled at the wss:// transport layer.
func (b *BearerCredentials) RequireTransportSecurity() bool {
	return false
}
