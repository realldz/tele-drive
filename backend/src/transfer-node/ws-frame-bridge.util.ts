import * as crypto from 'crypto';
import type { Duplex } from 'stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0x0a;
const MAX_OUTBOUND_FRAME_BYTES = 64 * 1024;
const PING_INTERVAL_MS = 25_000;

export function computeWebSocketAcceptKey(secWebSocketKey: string): string {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey.trim()}${WS_MAGIC_GUID}`)
    .digest('base64');
}

export function encodeWebSocketFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return len > 0 ? Buffer.concat([header, payload]) : header;
}

/**
 * Bridges an upgraded RFC 6455 server WebSocket TCP socket directly to a raw
 * TCP Duplex stream (such as `net.connect` to NestJS's local HTTP/2 gRPC server).
 */
export class WebSocketTcpBridge {
  private recvBuffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private closed = false;
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly wsSocket: Duplex,
    private readonly upstreamSocket: Duplex,
    private readonly onClosed?: (err?: Error) => void,
  ) {}

  start(initialHead?: Buffer): void {
    this.pingTimer = setInterval(() => {
      if (!this.closed && this.wsSocket.writable) {
        this.wsSocket.write(encodeWebSocketFrame(OPCODE_PING, Buffer.alloc(0)));
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();

    this.wsSocket.on('data', (chunk: Buffer) => {
      this.consumeWebSocketBytes(chunk);
    });
    this.wsSocket.on('drain', () => {
      this.upstreamSocket.resume();
    });
    this.wsSocket.on('error', (err: Error) => this.teardown(err));
    this.wsSocket.on('close', () => this.teardown());
    this.wsSocket.on('end', () => this.teardown());

    this.upstreamSocket.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      let canContinue = true;
      for (
        let offset = 0;
        offset < chunk.length;
        offset += MAX_OUTBOUND_FRAME_BYTES
      ) {
        const slice = chunk.subarray(offset, offset + MAX_OUTBOUND_FRAME_BYTES);
        const frame = encodeWebSocketFrame(OPCODE_BINARY, slice);
        if (!this.wsSocket.write(frame)) {
          canContinue = false;
        }
      }
      if (!canContinue) {
        this.upstreamSocket.pause();
      }
    });
    this.upstreamSocket.on('drain', () => {
      this.wsSocket.resume();
    });
    this.upstreamSocket.on('error', (err: Error) => this.teardown(err));
    this.upstreamSocket.on('close', () => this.teardown());
    this.upstreamSocket.on('end', () => this.teardown());

    if (initialHead && initialHead.length > 0) {
      this.consumeWebSocketBytes(initialHead);
    }
  }

  teardown(err?: Error): void {
    if (this.closed) return;
    this.closed = true;

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    this.recvBuffer = Buffer.alloc(0);
    this.fragments = [];

    if (!this.upstreamSocket.destroyed) {
      this.upstreamSocket.destroy();
    }
    if (!this.wsSocket.destroyed) {
      this.wsSocket.destroy();
    }

    this.onClosed?.(err);
  }

  private consumeWebSocketBytes(chunk: Buffer): void {
    if (this.closed) return;
    this.recvBuffer =
      this.recvBuffer.length === 0
        ? chunk
        : Buffer.concat([this.recvBuffer, chunk]);

    while (!this.closed && this.recvBuffer.length >= 2) {
      const b0 = this.recvBuffer[0];
      const b1 = this.recvBuffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let headerOffset = 2;

      if (payloadLen === 126) {
        if (this.recvBuffer.length < 4) return;
        payloadLen = this.recvBuffer.readUInt16BE(2);
        headerOffset = 4;
      } else if (payloadLen === 127) {
        if (this.recvBuffer.length < 10) return;
        const bigLen = this.recvBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(32 * 1024 * 1024)) {
          this.teardown(new Error('WebSocket frame exceeds 32MB limit'));
          return;
        }
        payloadLen = Number(bigLen);
        headerOffset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = headerOffset + maskBytes + payloadLen;
      if (this.recvBuffer.length < totalFrameLen) {
        return;
      }

      const payloadStart = headerOffset + maskBytes;
      const payload = Buffer.from(
        this.recvBuffer.subarray(payloadStart, totalFrameLen),
      );
      if (masked) {
        const maskKey = this.recvBuffer.subarray(headerOffset, payloadStart);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this.recvBuffer = this.recvBuffer.subarray(totalFrameLen);
      this.dispatchDecodedFrame(fin, opcode, payload);
    }
  }

  private dispatchDecodedFrame(
    fin: boolean,
    opcode: number,
    payload: Buffer,
  ): void {
    if (opcode === OPCODE_PING) {
      if (this.wsSocket.writable) {
        this.wsSocket.write(encodeWebSocketFrame(OPCODE_PONG, payload));
      }
      return;
    }

    if (opcode === OPCODE_PONG) {
      return;
    }

    if (opcode === OPCODE_CLOSE) {
      if (this.wsSocket.writable) {
        this.wsSocket.write(
          encodeWebSocketFrame(OPCODE_CLOSE, payload.subarray(0, 2)),
        );
      }
      this.teardown();
      return;
    }

    if (
      opcode === OPCODE_BINARY ||
      opcode === OPCODE_TEXT ||
      opcode === OPCODE_CONTINUATION
    ) {
      if (!fin) {
        this.fragments.push(payload);
        return;
      }

      const fullMessage =
        this.fragments.length > 0
          ? Buffer.concat([...this.fragments, payload])
          : payload;
      this.fragments = [];

      if (fullMessage.length > 0 && !this.upstreamSocket.destroyed) {
        if (!this.upstreamSocket.write(fullMessage)) {
          this.wsSocket.pause();
        }
      }
    }
  }
}
