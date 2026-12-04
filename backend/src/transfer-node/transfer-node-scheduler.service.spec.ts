import type { TransferNode } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { TransferNodeRegistryService } from './transfer-node-registry.service';
import {
  computeWeightedLoadScore,
  TransferNodeSchedulerService,
} from './transfer-node-scheduler.service';
import type { TransferNodeService } from './transfer-node.service';
import type { TransferNodeLiveStats } from './transfer-node.types';

describe('TransferNodeSchedulerService', () => {
  function makeNode(
    id: string,
    overrides: Partial<TransferNode> = {},
  ): TransferNode {
    return {
      id,
      name: id,
      tokenHash: `hash-${id}`,
      tokenPrefix: 'tdn_test...',
      publicUrl: `https://${id}.dl.example.com`,
      region: 'sg',
      weight: 100,
      isBootstrap: false,
      desiredState: 'ACTIVE',
      workerPoolSize: null,
      maxBufferDiskMb: null,
      logLevel: null,
      lastSeenAt: new Date('2026-12-04T00:00:00Z'),
      disconnectedAt: null,
      hostname: null,
      reportedVersion: null,
      recentAlerts: [],
      createdAt: new Date('2026-12-04T00:00:00Z'),
      updatedAt: new Date('2026-12-04T00:00:00Z'),
      ...overrides,
    };
  }

  function makeStats(
    overrides: Partial<TransferNodeLiveStats> = {},
  ): TransferNodeLiveStats {
    return {
      uptimeSeconds: 100,
      activeUploads: 0,
      activeDownloads: 0,
      workerPool: { size: 4, activeJobs: 0, pendingQueue: 0, delayedQueue: 0 },
      telegram: { botCount: 1, healthy: true },
      storage: { bufferUsedBytes: 100, bufferCapacityBytes: 1000 },
      ...overrides,
    };
  }

  it('computes Weighted Least-Load formula accurately', () => {
    const stats = makeStats({
      activeUploads: 2,
      activeDownloads: 1,
      workerPool: { size: 4, activeJobs: 1, pendingQueue: 4, delayedQueue: 0 },
      storage: { bufferUsedBytes: 500, bufferCapacityBytes: 1000 }, // 0.5 ratio
    });
    // base = 1 + 2*2 + 1 + 4*0.5 = 8; weight = 200 -> 8 / 2 = 4; diskPenalty = 1 - 0.5*0.5 = 0.75 -> 4 / 0.75
    const { score, diskUsageRatio } = computeWeightedLoadScore(200, stats);
    expect(diskUsageRatio).toBeCloseTo(0.5);
    expect(score).toBeCloseTo(4 / 0.75);
  });

  it('picks lowest-score ONLINE node, honors region preference, and skips full/draining nodes', async () => {
    const nSgBusy = makeNode('sg-busy', { region: 'sg', weight: 100 });
    const nEuIdle = makeNode('eu-idle', { region: 'eu', weight: 100 });
    const nFullDisk = makeNode('sg-full', { region: 'sg', weight: 100 });

    const statsMap = new Map<string, TransferNodeLiveStats>([
      ['sg-busy', makeStats({ activeUploads: 5 })],
      ['eu-idle', makeStats({ activeUploads: 0 })],
      [
        'sg-full',
        makeStats({
          storage: { bufferUsedBytes: 960, bufferCapacityBytes: 1000 }, // 96% >= 95%
        }),
      ],
    ]);

    const prismaMock = {
      transferNode: {
        findMany: jest.fn().mockResolvedValue([nSgBusy, nEuIdle, nFullDisk]),
      },
    } as unknown as PrismaService;

    const registryMock = {
      getRuntimeState: jest.fn().mockReturnValue('ONLINE'),
      getLiveStats: jest.fn((id: string) => statsMap.get(id) ?? null),
      isNodeOnline: jest.fn().mockReturnValue(true),
    } as unknown as TransferNodeRegistryService;

    const scheduler = new TransferNodeSchedulerService(
      prismaMock,
      registryMock,
      {} as TransferNodeService,
    );

    // Without region preference: eu-idle wins over sg-busy; sg-full is excluded
    const best = await scheduler.pickLeastLoadedNode();
    expect(best?.nodeId).toBe('eu-idle');

    // With preferredRegion = 'sg': sg-busy wins (sg-full excluded at 96%)
    const sgChoice = await scheduler.pickLeastLoadedNode({
      preferredRegion: 'SG',
    });
    expect(sgChoice?.nodeId).toBe('sg-busy');

    // Unknown region falls back to global best
    const fallback = await scheduler.pickLeastLoadedNode({
      preferredRegion: 'us-east',
    });
    expect(fallback?.nodeId).toBe('eu-idle');
  });

  it('enforces sticky bufferNodeId for buffered files and fails over after offlineGraceMinutes', async () => {
    const baseNow = 1_700_000_000_000;
    const n1 = makeNode('n1', {
      disconnectedAt: new Date(baseNow - 35 * 60_000), // 35m offline > 30m grace
    });
    const n2 = makeNode('n2');

    const prismaMock = {
      transferNode: {
        findMany: jest.fn().mockResolvedValue([n1, n2]),
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(where.id === 'n1' ? n1 : n2),
        ),
      },
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({ value: '30' }),
      },
      downloadJob: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      fileRecord: {
        count: jest.fn().mockResolvedValue(3),
      },
    } as unknown as PrismaService;

    const registryMock = {
      isNodeOnline: jest.fn((id: string) => id === 'n2'),
      getRuntimeState: jest.fn((id: string) =>
        id === 'n2' ? 'ONLINE' : 'OFFLINE',
      ),
      getLiveStats: jest.fn(() => makeStats()),
    } as unknown as TransferNodeRegistryService;

    const forceEvictMock = jest
      .fn()
      .mockResolvedValue({ evictedFilesCount: 3, resetZipJobsCount: 0 });
    const nodeServiceMock = {
      forceEvictNode: forceEvictMock,
    } as unknown as TransferNodeService;

    const scheduler = new TransferNodeSchedulerService(
      prismaMock,
      registryMock,
      nodeServiceMock,
    );

    // Buffered file pinned to offline n1 -> returns null (waits for grace / reconnect)
    const bufferedOffline = await scheduler.resolveNodeForDownload({
      status: 'buffered',
      bufferNodeId: 'n1',
      nowMs: baseNow,
    });
    expect(bufferedOffline).toBeNull();

    // Complete file -> routes to healthy n2 immediately
    const completeOnline = await scheduler.resolveNodeForDownload({
      status: 'complete',
      bufferNodeId: 'n1',
      nowMs: baseNow,
    });
    expect(completeOnline?.nodeId).toBe('n2');
    expect(completeOnline?.isSticky).toBe(false);

    // Failover cron resets offline ZIPs and evicts expired n1
    const failover = await scheduler.processOfflineNodeFailover(baseNow);
    expect(failover).toEqual({
      expiredNodeIds: ['n1'],
      evictedFilesCount: 3,
      reassignedZipJobsCount: 2,
    });
    expect(forceEvictMock).toHaveBeenCalledWith('n1');
  });
});
