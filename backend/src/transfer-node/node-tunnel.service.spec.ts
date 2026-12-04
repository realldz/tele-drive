import type { ConfigService } from '@nestjs/config';
import type { TransferNode } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as net from 'net';
import { NodeTunnelService } from './node-tunnel.service';
import type { TransferNodeService } from './transfer-node.service';

function buildMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const maskedPayload = Buffer.from(payload);
  for (let i = 0; i < maskedPayload.length; i++) {
    maskedPayload[i] ^= mask[i & 3];
  }
  const header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  return Buffer.concat([header, mask, maskedPayload]);
}

describe('NodeTunnelService', () => {
  let upstreamGrpcEcho: net.Server;
  let httpServer: http.Server;
  let grpcPort: number;
  let httpPort: number;
  let tunnelService: NodeTunnelService;

  beforeEach(async () => {
    upstreamGrpcEcho = net.createServer((sock) => {
      sock.on('data', (chunk) => {
        sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      });
    });
    await new Promise<void>((resolve) =>
      upstreamGrpcEcho.listen(0, '127.0.0.1', () => resolve()),
    );
    grpcPort = (upstreamGrpcEcho.address() as net.AddressInfo).port;

    const validNode = {
      id: 'node-tunnel-1',
      name: 'Tunnel Test Node',
    } as TransferNode;

    const nodeServiceMock = {
      extractBearerToken: jest.fn((hdr?: string) =>
        hdr?.startsWith('Bearer ') ? hdr.slice(7) : null,
      ),
      authenticateNodeToken: jest.fn((token: string | null) =>
        Promise.resolve(token === 'tdn_valid_secret' ? validNode : null),
      ),
    } as unknown as TransferNodeService;

    const configMock = {
      get: jest.fn((key: string) => {
        if (key === 'GRPC_PORT') return String(grpcPort);
        if (key === 'GRPC_LOCAL_HOST') return '127.0.0.1';
        return undefined;
      }),
    } as unknown as ConfigService;

    tunnelService = new NodeTunnelService(
      nodeServiceMock,
      undefined,
      configMock,
    );
    httpServer = http.createServer((_req, res) => {
      res.writeHead(404).end();
    });
    tunnelService.attachToServer(httpServer);

    await new Promise<void>((resolve) =>
      httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    httpPort = (httpServer.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    tunnelService.onModuleDestroy();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await new Promise<void>((resolve) =>
      upstreamGrpcEcho.close(() => resolve()),
    );
  });

  it('rejects unauthenticated upgrade with 401 Unauthorized', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: httpPort,
        path: '/v1/internal/node-tunnel',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          Authorization: 'Bearer invalid_token',
        },
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(401);
  });

  it('upgrades /api/v1/internal/node-tunnel and bridges WebSocket binary frames to TCP', async () => {
    const echoed = await new Promise<string>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: httpPort,
        path: '/api/v1/internal/node-tunnel',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          Authorization: 'Bearer tdn_valid_secret',
        },
      });

      req.on('upgrade', (_res, socket) => {
        socket.on('data', (frame: Buffer) => {
          const opcode = frame[0] & 0x0f;
          const len = frame[1] & 0x7f;
          if (opcode === 0x2) {
            const text = frame.subarray(2, 2 + len).toString('utf8');
            socket.destroy();
            resolve(text);
          }
        });
        socket.write(
          buildMaskedClientFrame(0x2, Buffer.from('HTTP2-GRPC-BYTES', 'utf8')),
        );
      });
      req.on('error', reject);
      req.end();
    });

    expect(echoed).toBe('ECHO:HTTP2-GRPC-BYTES');
  });
});
