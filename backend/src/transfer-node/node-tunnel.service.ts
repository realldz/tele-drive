import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import type * as http from 'http';
import * as net from 'net';
import type { Duplex } from 'stream';
import { TransferNodeService } from './transfer-node.service';
import {
  computeWebSocketAcceptKey,
  WebSocketTcpBridge,
} from './ws-frame-bridge.util';

const TUNNEL_PATHS = new Set([
  '/v1/internal/node-tunnel',
  '/api/v1/internal/node-tunnel',
  '/internal/node-tunnel',
]);

@Injectable()
export class NodeTunnelService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(NodeTunnelService.name);
  private readonly attachedServers = new WeakSet<http.Server>();
  private readonly activeBridges = new Set<WebSocketTcpBridge>();

  constructor(
    private readonly transferNodeService: TransferNodeService,
    @Optional() private readonly httpAdapterHost?: HttpAdapterHost,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost?.httpAdapter?.getHttpServer?.() as
      | http.Server
      | undefined;
    if (httpServer && typeof httpServer.on === 'function') {
      this.attachToServer(httpServer);
    }
  }

  onModuleDestroy(): void {
    for (const bridge of this.activeBridges) {
      bridge.teardown();
    }
    this.activeBridges.clear();
  }

  attachToServer(server: http.Server): void {
    if (this.attachedServers.has(server)) {
      return;
    }
    this.attachedServers.add(server);

    server.on(
      'upgrade',
      (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        void this.handleUpgrade(req, socket, head);
      },
    );
    this.logger.log(
      'WebSocket-to-gRPC tunnel endpoint attached on /v1/internal/node-tunnel',
    );
  }

  isTunnelPath(rawUrl?: string): boolean {
    if (!rawUrl) return false;
    const qIdx = rawUrl.indexOf('?');
    const pathname = (qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)).replace(
      /\/+$/,
      '',
    );
    return TUNNEL_PATHS.has(pathname);
  }

  async handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (!this.isTunnelPath(req.url)) {
      return;
    }

    const upgradeHeader = String(req.headers['upgrade'] ?? '').toLowerCase();
    const secKeyHeader: string | string[] | undefined =
      req.headers['sec-websocket-key'];
    const secKey: string | undefined =
      typeof secKeyHeader === 'string'
        ? secKeyHeader
        : Array.isArray(secKeyHeader)
          ? secKeyHeader[0]
          : undefined;

    if (upgradeHeader !== 'websocket' || !secKey) {
      this.rejectHttpSocket(socket, 400, 'Bad Request');
      return;
    }

    const rawToken = this.transferNodeService.extractBearerToken(
      req.headers['authorization'],
    );
    const node = await this.transferNodeService.authenticateNodeToken(rawToken);
    if (!node) {
      const remoteIp = req.socket?.remoteAddress ?? 'unknown';
      this.logger.warn(
        `Rejected node-tunnel WebSocket upgrade from ${remoteIp}: invalid or missing NODE_TOKEN`,
      );
      this.rejectHttpSocket(socket, 401, 'Unauthorized');
      return;
    }

    const grpcPort = Number(
      this.configService?.get<string>('GRPC_PORT') ??
        process.env.GRPC_PORT ??
        50051,
    );
    const grpcHost =
      this.configService?.get<string>('GRPC_LOCAL_HOST') ??
      process.env.GRPC_LOCAL_HOST ??
      '127.0.0.1';

    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      (socket as net.Socket).setNoDelay(true);
    }

    const upstream = net.connect({ host: grpcHost, port: grpcPort });
    upstream.setNoDelay(true);

    await new Promise<void>((resolve) => {
      const onConnectError = (err: Error) => {
        this.logger.error(
          `Failed connecting node-tunnel to local gRPC ${grpcHost}:${grpcPort} for node "${node.name}" (${node.id}): ${err.message}`,
        );
        this.rejectHttpSocket(socket, 502, 'Bad Gateway');
        upstream.destroy();
        resolve();
      };

      upstream.once('error', onConnectError);
      upstream.once('connect', () => {
        upstream.removeListener('error', onConnectError);

        const acceptKey = computeWebSocketAcceptKey(secKey);
        const protoHeader: string | string[] | undefined =
          req.headers['sec-websocket-protocol'];
        const rawProto: string | undefined =
          typeof protoHeader === 'string'
            ? protoHeader
            : Array.isArray(protoHeader)
              ? protoHeader[0]
              : undefined;
        const selectedProto = rawProto?.split(',')[0]?.trim();

        const responseLines = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${acceptKey}`,
        ];
        if (selectedProto) {
          responseLines.push(`Sec-WebSocket-Protocol: ${selectedProto}`);
        }
        responseLines.push('', '');

        socket.write(responseLines.join('\r\n'));

        const bridge = new WebSocketTcpBridge(socket, upstream, (err) => {
          this.activeBridges.delete(bridge);
          if (err) {
            this.logger.warn(
              `Node-tunnel closed with error for "${node.name}" (${node.id}): ${err.message}`,
            );
          } else {
            this.logger.log(
              `Node-tunnel closed cleanly for "${node.name}" (${node.id})`,
            );
          }
        });

        this.activeBridges.add(bridge);
        bridge.start(head);

        this.logger.log(
          `Accepted node-tunnel WebSocket for "${node.name}" (${node.id}) -> gRPC ${grpcHost}:${grpcPort}`,
        );
        resolve();
      });
    });
  }

  private rejectHttpSocket(
    socket: Duplex,
    statusCode: number,
    statusText: string,
  ): void {
    try {
      const body = `${statusText}\n`;
      const raw = [
        `HTTP/1.1 ${statusCode} ${statusText}`,
        'Content-Type: text/plain; charset=utf-8',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        body,
      ].join('\r\n');
      socket.end(raw);
    } catch {
      socket.destroy();
    }
  }
}
