import type { PrismaService } from '../prisma/prisma.service';
import type { TransferNodeService } from '../transfer-node';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminSystemController } from './admin-system.controller';

describe('AdminSystemController & AdminDashboardService', () => {
  it('computes cluster-wide buffer & ZIP temp storage stats without local disk or BullMQ', async () => {
    const prismaMock = {
      fileRecord: {
        count: jest
          .fn()
          .mockResolvedValueOnce(4) // bufferedCount
          .mockResolvedValueOnce(3) // failedCount
          .mockResolvedValueOnce(2) // retriableFailedCount
          .mockResolvedValueOnce(1), // unrecoverableCount on retry
        findMany: jest
          .fn()
          .mockResolvedValue([{ createdAt: new Date(Date.now() - 120_000) }]),
      },
      downloadJob: {
        count: jest.fn().mockResolvedValueOnce(2), // failed
        findMany: jest.fn().mockResolvedValue([
          {
            status: 'zipping',
            zipParts: [],
            totalSize: 512n,
          },
          {
            status: 'ready',
            zipParts: [{ key: 'zip/j1/0.zip', size: 1024, index: 0 }],
            totalSize: 1024n,
          },
          {
            status: 'ready',
            zipParts: [],
            totalSize: 2048n,
          },
        ]),
      },
    };

    const nodeServiceMock = {
      getClusterSummary: jest.fn().mockResolvedValue({
        aggregate: {
          totalNodes: 2,
          onlineNodes: 1,
          drainingNodes: 0,
          offlineNodes: 1,
          totalActiveUploads: 1,
          totalActiveDownloads: 2,
          totalActiveJobs: 1,
          totalPendingQueue: 0,
          totalBufferUsedBytes: 4_194_304,
          totalBufferCapacityBytes: 2_147_483_648,
        },
        nodes: [
          {
            id: 'n1',
            name: 'Node 1',
            runtimeState: 'ONLINE',
            bufferedFilesCount: 2,
          },
          {
            id: 'n2',
            name: 'Node 2',
            runtimeState: 'OFFLINE',
            bufferedFilesCount: 1,
          },
        ],
      }),
      retryNodeBuffers: jest.fn().mockResolvedValue({ retriedCount: 2 }),
    };

    const controller = new AdminSystemController(
      prismaMock as unknown as PrismaService,
      nodeServiceMock as unknown as TransferNodeService,
    );

    const stats = await controller.getSystemStats();
    expect(stats.buffer.bufferedCount).toBe(4);
    expect(stats.buffer.failedCount).toBe(3);
    expect(stats.buffer.retriableFailedCount).toBe(2);
    expect(stats.buffer.tempStorageUsedBytes).toBe('4194304');
    expect(stats.zip.activeCount).toBe(1);
    expect(stats.zip.readyCount).toBe(2);
    expect(stats.zip.tempStorageUsedBytes).toBe('3584');
    expect(stats.transfer.aggregate.totalNodes).toBe(2);

    const retryRes = await controller.retryFailedBuffers();
    expect(retryRes).toEqual({
      retriedCount: 2,
      skippedOfflineNodesCount: 1,
      unrecoverableCount: 1,
    });
  });

  it('aggregates user space via SQL aggregate and includes bandwidth fields in topUsersByUsage', async () => {
    const prismaMock = {
      user: {
        count: jest.fn().mockResolvedValueOnce(10).mockResolvedValueOnce(2),
        aggregate: jest.fn().mockResolvedValue({
          _sum: { usedSpace: 5000n, quota: 100_000n },
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'u1',
            username: 'alice',
            usedSpace: 5000n,
            quota: 50_000n,
            dailyBandwidthUsed: 1000n,
            dailyBandwidthLimit: 10_000n,
            role: 'ADMIN',
          },
        ]),
      },
      fileRecord: {
        count: jest
          .fn()
          .mockResolvedValueOnce(25)
          .mockResolvedValueOnce(3)
          .mockResolvedValueOnce(2),
      },
      folder: {
        count: jest.fn().mockResolvedValueOnce(8).mockResolvedValueOnce(1),
      },
      s3Credential: {
        count: jest.fn().mockResolvedValue(4),
      },
    };

    const service = new AdminDashboardService(
      prismaMock as unknown as PrismaService,
    );
    const summary = await service.getSummary();
    expect(summary.totalUsedSpace).toBe(5000n);
    expect(summary.totalQuota).toBe(100_000n);
    expect(summary.totalUploadsInProgress).toBe(2);
    expect(summary.topUsersByUsage[0].dailyBandwidthUsed).toBe(1000n);
  });
});
