import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { TransferNode } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { TransferNodeRegistryService } from './transfer-node-registry.service';
import { resolveSnapshotCorsOrigins } from './transfer-node-snapshot.helper';
import { hashNodeToken } from './transfer-node-token.util';
import { TransferNodeService } from './transfer-node.service';

describe('TransferNodeService', () => {
  function createHarness(env: Record<string, string> = {}) {
    const nodes: TransferNode[] = [];
    const users = new Map<string, bigint>([['u1', 5000n]]);
    let activeBufferedFiles = [
      {
        id: 'f1',
        userId: 'u1',
        size: 3000n,
        isChunked: false,
        tempStorageKey: 'buf/f1.tmp',
        bufferNodeId: 'node-1',
        chunks: [],
      },
    ];

    const prismaMock = {
      transferNode: {
        findFirst: jest.fn(
          ({
            where,
          }: {
            where?: {
              OR?: Array<{ isBootstrap?: boolean; tokenHash?: string }>;
            };
          }) => {
            const match = nodes.find((n) =>
              where?.OR?.some(
                (cond) =>
                  (cond.isBootstrap && n.isBootstrap) ||
                  (cond.tokenHash && n.tokenHash === cond.tokenHash),
              ),
            );
            return Promise.resolve(match ?? null);
          },
        ),
        findUnique: jest.fn(
          ({ where }: { where: { id?: string; tokenHash?: string } }) => {
            const match = nodes.find(
              (n) =>
                (where.id && n.id === where.id) ||
                (where.tokenHash && n.tokenHash === where.tokenHash),
            );
            return Promise.resolve(match ?? null);
          },
        ),
        findMany: jest.fn(() => Promise.resolve([...nodes])),
        create: jest.fn(({ data }: { data: Partial<TransferNode> }) => {
          const row: TransferNode = {
            id: `node-${nodes.length + 1}`,
            name: data.name ?? 'Node',
            tokenHash: data.tokenHash ?? '',
            tokenPrefix: data.tokenPrefix ?? '',
            publicUrl: data.publicUrl ?? null,
            region: data.region ?? null,
            weight: data.weight ?? 100,
            isBootstrap: data.isBootstrap ?? false,
            desiredState: data.desiredState ?? 'ACTIVE',
            workerPoolSize: data.workerPoolSize ?? null,
            maxBufferDiskMb: data.maxBufferDiskMb ?? null,
            logLevel: data.logLevel ?? null,
            lastSeenAt: null,
            disconnectedAt: null,
            hostname: null,
            reportedVersion: null,
            recentAlerts: [],
            createdAt: new Date('2026-12-04T00:00:00Z'),
            updatedAt: new Date('2026-12-04T00:00:00Z'),
          };
          nodes.push(row);
          return Promise.resolve(row);
        }),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Partial<TransferNode>;
          }) => {
            const found = nodes.find((n) => n.id === where.id)!;
            Object.assign(found, data);
            return Promise.resolve(found);
          },
        ),
        delete: jest.fn(({ where }: { where: { id: string } }) => {
          const idx = nodes.findIndex((n) => n.id === where.id);
          if (idx >= 0) nodes.splice(idx, 1);
          return Promise.resolve({});
        }),
      },
      fileRecord: {
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn(() => Promise.resolve(activeBufferedFiles.length)),
        findMany: jest.fn(() => Promise.resolve(activeBufferedFiles)),
        updateMany: jest.fn(
          ({ data }: { data?: { bufferNodeId?: string | null } } = {}) => {
            const count = activeBufferedFiles.length;
            if (data && data.bufferNodeId === null) {
              activeBufferedFiles = [];
            }
            return Promise.resolve({ count });
          },
        ),
      },
      fileChunk: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(
            users.has(where.id) ? { usedSpace: users.get(where.id)! } : null,
          ),
        ),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: { usedSpace: bigint };
          }) => {
            users.set(where.id, data.usedSpace);
            return Promise.resolve({});
          },
        ),
      },
      downloadJob: {
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(1),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(
        <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(prismaMock),
      ),
    };

    const registryMock = {
      getRuntimeState: jest.fn().mockReturnValue('ONLINE'),
      getLiveStats: jest.fn().mockReturnValue(null),
      isNodeOnline: jest.fn().mockReturnValue(true),
      broadcastConfigSnapshot: jest.fn().mockResolvedValue(1),
      pushCommand: jest.fn().mockReturnValue(true),
      disconnectNode: jest.fn(),
      sendCommand: jest.fn().mockResolvedValue({ ok: true }),
    };

    const configMock = {
      get: jest.fn((key: string) => env[key]),
    };

    const service = new TransferNodeService(
      prismaMock as unknown as PrismaService,
      registryMock as unknown as TransferNodeRegistryService,
      configMock as unknown as ConfigService,
    );

    return {
      service,
      nodes,
      users,
      registryMock,
      setBufferedEmpty: () => {
        activeBufferedFiles = [];
      },
    };
  }

  it('auto-seeds bootstrap node when LOCAL_NODE_BOOTSTRAP_TOKEN is configured', async () => {
    const { service, nodes } = createHarness({
      LOCAL_NODE_BOOTSTRAP_TOKEN: 'tele-drive-local-node-token',
    });

    const seeded = await service.seedBootstrapNodeIfConfigured();
    expect(seeded?.isBootstrap).toBe(true);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].tokenHash).toBe(
      hashNodeToken('tele-drive-local-node-token'),
    );
    expect(nodes[0].tokenPrefix).toBe('tele-d...');
    await expect(service.deleteNode(nodes[0].id)).rejects.toThrow(
      BadRequestException,
    );

    const auth = await service.authenticateNodeToken(
      'tele-drive-local-node-token',
    );
    expect(auth?.id).toBe(nodes[0].id);
  });

  it('provisions nodes with snippet, rotates token, retries buffers, and force-evicts cleanly', async () => {
    const { service, users, registryMock } = createHarness({
      CORE_PUBLIC_URL: 'https://drive.example.com',
      S3_DOMAIN: 's3.example.com',
    });

    const created = await service.createNode({
      name: 'SG Edge 1',
      publicUrl: 'https://sg1.dl.example.com/',
      region: 'sg',
      weight: 150,
    });

    expect(created.rawToken).toMatch(/^tdn_[0-9a-f]{48}$/);
    expect(created.node.publicUrl).toBe('https://sg1.dl.example.com');
    expect(created.composeSnippet).toContain(
      'wss://drive.example.com/api/v1/internal/node-tunnel',
    );
    expect(created.composeSnippet).toContain(
      'ghcr.io/realldz/tele-drive-telegram-bot-api:latest',
    );
    expect(created.composeSnippet).toContain('TELEGRAM_VERBOSITY: "1"');
    expect(created.composeSnippet).toContain(
      'ghcr.io/realldz/tele-drive-backend-transfer-go:latest',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_API_ROOT: "http://telegram-bot-api:8081"',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_LOCAL_DATA_DIR: "/var/lib/telegram-bot-api"',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_LOCAL_STAGE_RAM_DIR: "/var/lib/telegram-stage-ram"',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_LOCAL_STAGE_RAM_MAX_MB: "0"',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_LOCAL_STAGE_RAM_MIN_FREE_MB: "256"',
    );
    expect(created.composeSnippet).toContain(
      'TELEGRAM_LOCAL_STAGE_DISK_DIR: "/data/upload-buffer/.tg-stage"',
    );
    expect(created.composeSnippet).toContain(
      '- telegram-stage-ram:/var/lib/telegram-stage-ram:ro',
    );
    expect(created.composeSnippet).toContain(
      '- upload-buffer:/data/upload-buffer:ro',
    );
    expect(created.composeSnippet).toContain(
      '- telegram-data:/var/lib/telegram-bot-api:ro',
    );
    expect(created.composeSnippet).toContain(
      '- telegram-stage-ram:/var/lib/telegram-stage-ram',
    );
    expect(created.composeSnippet).toContain('o: size=50%,mode=0755');
    expect(created.composeSnippet).not.toContain('nginx-fastpath');
    expect(created.composeSnippet).toContain(
      'PUBLIC_URL: "https://sg1.dl.example.com"',
    );
    expect(created.composeSnippet).toContain('- ./nginx/ssl:/etc/nginx/ssl');
    expect(created.composeSnippet).not.toContain('/etc/nginx/ssl:ro');
    expect(created.composeSnippet).toContain('S3_DOMAIN: ""');
    expect(created.dockerRunCommand).toContain(created.rawToken);
    expect(created.dockerRunCommand).toContain(
      'TELEGRAM_API_ROOT="http://telegram-bot-api:8081"',
    );
    expect(created.dockerRunCommand).toContain(
      'TELEGRAM_LOCAL_DATA_DIR="/var/lib/telegram-bot-api"',
    );
    expect(created.dockerRunCommand).toContain(
      'TELEGRAM_LOCAL_STAGE_DISK_DIR="/data/upload-buffer/.tg-stage"',
    );
    expect(created.dockerRunCommand).toContain(
      '-v tele-drive-telegram-data:/var/lib/telegram-bot-api:ro',
    );
    expect(created.dockerRunCommand).not.toContain('nginx-fastpath');
    expect(created.dockerRunCommand).toContain(
      'ghcr.io/realldz/tele-drive-backend-transfer-go:latest',
    );

    // Retry buffers sends EnqueueBufferedRetryCmd
    const retried = await service.retryNodeBuffers(created.node.id);
    expect(retried.retriedCount).toBe(1);
    expect(registryMock.sendCommand).toHaveBeenCalledTimes(1);

    // Cannot delete while buffered files remain
    await expect(service.deleteNode(created.node.id)).rejects.toThrow(
      BadRequestException,
    );

    // Rotate token invalidates old token and closes old stream
    const rotated = await service.rotateToken(created.node.id);
    expect(rotated.rawToken).not.toBe(created.rawToken);
    expect(registryMock.disconnectNode).toHaveBeenCalledWith(
      created.node.id,
      expect.any(String),
    );
    await expect(
      service.authenticateNodeToken(created.rawToken),
    ).resolves.toBeNull();
    await expect(
      service.authenticateNodeToken(rotated.rawToken),
    ).resolves.toBeTruthy();

    // Force evict marks buffered files failed, decrements User.usedSpace, resets ZIPs
    const evicted = await service.forceEvictNode(created.node.id);
    expect(evicted).toEqual({
      evictedFilesCount: 1,
      resetZipJobsCount: 1,
      reclaimedBytes: '3000',
    });
    expect(users.get('u1')).toBe(2000n);

    // Now delete succeeds
    await expect(service.deleteNode(created.node.id)).resolves.toEqual({
      deleted: true,
    });
  });

  it('expands bare APP_DOMAIN and empty CORS_ORIGIN into valid scheme-prefixed CORS origins', () => {
    expect(
      resolveSnapshotCorsOrigins({
        corsOrigin: '   ',
        appDomain: 'app.example.com',
      }),
    ).toEqual(['https://app.example.com']);

    expect(
      resolveSnapshotCorsOrigins({
        corsOrigin: 'localhost:3000, https://drive.example.com/',
        appDomain: 'ignored.example.com',
      }),
    ).toEqual([
      'https://localhost:3000',
      'http://localhost:3000',
      'https://drive.example.com',
    ]);

    expect(resolveSnapshotCorsOrigins({ corsOrigin: '*' })).toEqual(['*']);
  });
});
