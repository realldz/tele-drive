package tunnel

import (
	"bufio"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

const (
	opContinuation = 0x0
	opText         = 0x1
	opBinary       = 0x2
	opClose        = 0x8
	opPing         = 0x9
	opPong         = 0xA

	// maxWriteChunk caps individual WebSocket binary frames to 32 KiB so keepalive
	// Ping frames can interleave cleanly during large gRPC streams.
	maxWriteChunk = 32 * 1024
	// maxReadFrameSize guards against malformed giant frame headers (64 MiB).
	maxReadFrameSize = 64 << 20
)

// wsConn adapts an upgraded client WebSocket connection into a full-duplex net.Conn.
type wsConn struct {
	conn         net.Conn
	br           *bufio.Reader
	pingInterval time.Duration
	logger       *slog.Logger

	readMu       sync.Mutex
	frameRemain  int64
	frameMasked  bool
	frameMask    [4]byte
	frameMaskPos int

	writeMu  sync.Mutex
	writeBuf []byte

	done             chan struct{}
	closeOnce        sync.Once
	lastPongUnixNano atomic.Int64
}

var _ net.Conn = (*wsConn)(nil)

func newWSConn(conn net.Conn, br *bufio.Reader, pingInterval time.Duration, logger *slog.Logger) *wsConn {
	c := &wsConn{
		conn:         conn,
		br:           br,
		pingInterval: pingInterval,
		logger:       logger,
		writeBuf:     make([]byte, 0, maxWriteChunk+14),
		done:         make(chan struct{}),
	}
	c.lastPongUnixNano.Store(time.Now().UnixNano())
	go c.keepaliveLoop()
	return c
}

func (c *wsConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}

	c.readMu.Lock()
	defer c.readMu.Unlock()

	for c.frameRemain == 0 {
		if err := c.nextDataFrameLocked(); err != nil {
			return 0, err
		}
	}

	toRead := len(p)
	if int64(toRead) > c.frameRemain {
		toRead = int(c.frameRemain)
	}

	n, err := c.br.Read(p[:toRead])
	if n > 0 {
		if c.frameMasked {
			for i := 0; i < n; i++ {
				p[i] ^= c.frameMask[(c.frameMaskPos+i)&3]
			}
			c.frameMaskPos = (c.frameMaskPos + n) & 3
		}
		c.frameRemain -= int64(n)
		return n, nil
	}
	return 0, err
}

func (c *wsConn) nextDataFrameLocked() error {
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return err
	}

	opcode := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := int64(hdr[1] & 0x7F)

	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return err
		}
		u := binary.BigEndian.Uint64(ext[:])
		if u > maxReadFrameSize {
			return fmt.Errorf("websocket frame too large: %d bytes", u)
		}
		length = int64(u)
	}

	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
			return err
		}
	}

	switch opcode {
	case opBinary, opText, opContinuation:
		c.frameRemain = length
		c.frameMasked = masked
		c.frameMask = maskKey
		c.frameMaskPos = 0
		return nil

	case opPing:
		payload, err := c.readControlPayload(length, masked, maskKey)
		if err != nil {
			return err
		}
		_ = c.writeFrame(opPong, payload)
		return nil

	case opPong:
		if _, err := c.readControlPayload(length, masked, maskKey); err != nil {
			return err
		}
		c.lastPongUnixNano.Store(time.Now().UnixNano())
		return nil

	case opClose:
		_, _ = c.readControlPayload(length, masked, maskKey)
		_ = c.writeFrame(opClose, nil)
		return io.EOF

	default:
		return fmt.Errorf("unsupported websocket opcode: 0x%x", opcode)
	}
}

func (c *wsConn) readControlPayload(length int64, masked bool, maskKey [4]byte) ([]byte, error) {
	if length == 0 {
		return nil, nil
	}
	if length > 4096 {
		return nil, fmt.Errorf("websocket control frame payload too large: %d", length)
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(c.br, buf); err != nil {
		return nil, err
	}
	if masked {
		for i := range buf {
			buf[i] ^= maskKey[i&3]
		}
	}
	return buf, nil
}

func (c *wsConn) Write(p []byte) (int, error) {
	total := 0
	for len(p) > 0 {
		chunk := p
		if len(chunk) > maxWriteChunk {
			chunk = p[:maxWriteChunk]
		}
		if err := c.writeFrame(opBinary, chunk); err != nil {
			return total, err
		}
		total += len(chunk)
		p = p[len(chunk):]
	}
	return total, nil
}

// writeFrame writes a single FIN=1 client-masked WebSocket frame atomically.
func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	n := len(payload)
	c.writeBuf = c.writeBuf[:0]
	c.writeBuf = append(c.writeBuf, 0x80|(opcode&0x0F))

	switch {
	case n <= 125:
		c.writeBuf = append(c.writeBuf, 0x80|byte(n))
	case n <= 65535:
		c.writeBuf = append(c.writeBuf, 0x80|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		c.writeBuf = append(c.writeBuf, 0x80|127)
		c.writeBuf = append(c.writeBuf, ext[:]...)
	}

	c.writeBuf = append(c.writeBuf, maskKey[:]...)
	hdrLen := len(c.writeBuf)
	c.writeBuf = append(c.writeBuf, payload...)
	maskedSlice := c.writeBuf[hdrLen:]
	for i := 0; i < n; i++ {
		maskedSlice[i] ^= maskKey[i&3]
	}

	_, err := c.conn.Write(c.writeBuf)
	return err
}

func (c *wsConn) keepaliveLoop() {
	ticker := time.NewTicker(c.pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-c.done:
			return
		case <-ticker.C:
			if err := c.writeFrame(opPing, []byte("ka")); err != nil {
				select {
				case <-c.done:
				default:
					c.logger.Warn("tunnel.ws.keepalive_ping_failed", "error", err)
					_ = c.conn.Close()
				}
				return
			}
		}
	}
}

func (c *wsConn) Close() error {
	var closeErr error
	c.closeOnce.Do(func() {
		close(c.done)
		_ = c.conn.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
		_ = c.writeFrame(opClose, nil)
		closeErr = c.conn.Close()
	})
	return closeErr
}

func (c *wsConn) LocalAddr() net.Addr                { return c.conn.LocalAddr() }
func (c *wsConn) RemoteAddr() net.Addr               { return c.conn.RemoteAddr() }
func (c *wsConn) SetDeadline(t time.Time) error      { return c.conn.SetDeadline(t) }
func (c *wsConn) SetReadDeadline(t time.Time) error  { return c.conn.SetReadDeadline(t) }
func (c *wsConn) SetWriteDeadline(t time.Time) error { return c.conn.SetWriteDeadline(t) }
