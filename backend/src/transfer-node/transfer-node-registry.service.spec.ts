import type { TransferNode } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { TelegramBotVaultService } from './telegram-bot-vault.service';
import {
  NODE_HEARTBEAT_STALE_MS,
  TransferNodeRegistryService,
} from './transfer-node-registry.service';
import type { ProtoCoreCommand } from './transfer-node.types';

describe('TransferNodeRegistryService', () => {
  function makeNode(overrides: Partial<TransferNode> = {}): TransferNode {
    return {
      id: 'node-1',
      name: 'SG Node 1',
      tokenHash: 'hash1',
      tokenPrefix: 'tdn_1111...',
      publicUrl: 'https://sg1.dl.example.com',
      region: 'sg',
      weight: 100,
      isBootstrap: false,
      desiredState: 'ACTIVE',
      workerPoolSize: 8,
      maxBufferDiskMb: 4096,
      logLevel: 'info',
      lastSeenAt: null,
      disconnectedAt: null,
      hostname: null,
      reportedVersion: null,
      recentAlerts: [],
      createdAt: new Date('2026-12-04T00:00:00Z'),
      updatedAt: new Date('2026-12-04T00:00:00Z'),
      ...overrides,
    };
  }

  function setup() {
    const node = makeNode();
    const prismaMock = {
      transferNode: {
        findUnique: jest.fn().mockResolvedValue(node),
        findMany: jest.fn().mockResolvedValue([node]),
        update: jest.fn().mockImplementation(({ data }: { data: object }) => {
          Object.assign(node, data);
          return Promise.resolve(node);
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaService;

    const botVaultMock = {
      onBotsChanged: jest.fn(() => () => {}),
      getDecryptedActiveBots: jest.fn().mockResolvedValue([
        {
          id: 'b1',
          botId: 123456n,
          username: 'main_bot',
          token: '123456:secret',
          isMain: true,
          isUploadEnabled: true,
          rateLimitPerMin: 18,
          status: 'ACTIVE',
        },
      ]),
    } as unknown as TelegramBotVaultService;

    const registry = new TransferNodeRegistryService(prismaMock, botVaultMock);
    return { registry, node, prismaMock };
  }

  it('tracks heartbeats, staleness (>30s -> OFFLINE), and DRAINED transitions', async () => {
    const { registry, node } = setup();
    const sent: ProtoCoreCommand[] = [];
    const baseNow = 1_700_000_000_000;

    const session = registry.registerSession(
      node.id,
      'ACTIVE',
      (cmd) => sent.push(cmd),
      undefined,
      baseNow,
    );

    await registry.handleNodeHeartbeat(
      node.id,
      {
        uptimeSeconds: 120,
        activeUploads: 2,
        activeDownloads: 3,
        workerPool: {
          size: 8,
          activeJobs: 2,
          pendingQueue: 4,
          delayedQueue: 0,
        },
        telegram: { botCount: 1, healthy: true },
        bufferUsedBytes: 1024,
        bufferCapacityBytes: 10240,
        drainState: 'ACTIVE',
      },
      baseNow + 10_000,
    );

    expect(registry.isNodeOnline(node.id, baseNow + 20_000)).toBe(true);
    expect(registry.getRuntimeState(node.id, 'ACTIVE', baseNow + 20_000)).toBe(
      'ONLINE',
    );
    expect(
      registry.getLiveStats(node.id, baseNow + 20_000)?.activeUploads,
    ).toBe(2);

    // Stale > 30s
    const staleTime = baseNow + 10_000 + NODE_HEARTBEAT_STALE_MS + 1;
    expect(registry.isNodeOnline(node.id, staleTime)).toBe(false);
    expect(registry.getRuntimeState(node.id, 'ACTIVE', staleTime)).toBe(
      'OFFLINE',
    );
    expect(registry.getLiveStats(node.id, staleTime)).toBeNull();

    // Fresh DRAINED event
    await registry.handleNodeEvent(node.id, session.sessionId, {
      drained: { timestamp: Date.now() },
    });
    expect(registry.getRuntimeState(node.id, 'DRAINING')).toBe('DRAINED');
  });

  it('correlates sendCommand with CommandResponse and rejects on disconnect', async () => {
    const { registry, node } = setup();
    const outbound: ProtoCoreCommand[] = [];
    registry.registerSession(node.id, 'ACTIVE', (cmd) => outbound.push(cmd));

    const promise = registry.sendCommand(
      node.id,
      { flushAndConfirm: { fileId: 'file-abc' } },
      5_000,
    );

    expect(outbound).toHaveLength(1);
    const corrId = outbound[0].correlationId!;
    expect(corrId).toBeTruthy();

    registry.handleCommandResponse(node.id, {
      correlationId: corrId,
      ok: true,
      jsonPayload: '{"allComplete":true}',
    });

    await expect(promise).resolves.toEqual({
      correlationId: corrId,
      ok: true,
      jsonPayload: '{"allComplete":true}',
    });

    // Disconnect rejects in-flight command
    const pending2 = registry.sendCommand(node.id, { listLogFiles: {} }, 5_000);
    registry.disconnectNode(node.id, 'Token rotated');
    await expect(pending2).rejects.toThrow('Token rotated');
  });

  it('broadcasts ConfigSnapshot and caps critical alerts ring buffer at 50', async () => {
    const { registry, node } = setup();
    const outbound: ProtoCoreCommand[] = [];
    registry.registerSession(node.id, 'ACTIVE', (cmd) => outbound.push(cmd));

    const count = await registry.broadcastConfigSnapshot();
    expect(count).toBe(1);
    expect(outbound[0].configSnapshot?.streamCookieSameSite).toBe('none');
    expect(outbound[0].configSnapshot?.bots).toHaveLength(1);

    for (let i = 0; i < 55; i++) {
      await registry.appendCriticalAlert(node.id, {
        level: 'error',
        message: `err-${i}`,
      });
    }
    const alerts = node.recentAlerts as unknown as Array<{ message: string }>;
    expect(alerts).toHaveLength(50);
    expect(alerts[0].message).toBe('err-54');
  });
});
