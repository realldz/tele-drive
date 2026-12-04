import { BadRequestException, Logger } from '@nestjs/common';
import type { TransferNode } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { TransferNodeRegistryService } from './transfer-node-registry.service';
import type {
  CriticalAlertItem,
  NodeDesiredState,
  ProtoBufferedRetryItem,
  TransferNodeClusterAggregate,
  TransferNodeItem,
} from './transfer-node.types';

export function formatTransferNodeItem(
  node: TransferNode,
  registry: TransferNodeRegistryService,
  bufferedFilesCount: number,
  assignedZipCount: number,
): TransferNodeItem {
  const desiredState = (
    ['ACTIVE', 'PAUSED', 'DRAINING'].includes(node.desiredState)
      ? node.desiredState
      : 'ACTIVE'
  ) as NodeDesiredState;
  const runtimeState = registry.getRuntimeState(node.id, desiredState);
  const liveStats = registry.getLiveStats(node.id);
  const recentAlerts = Array.isArray(node.recentAlerts)
    ? (node.recentAlerts as unknown as CriticalAlertItem[])
    : [];

  return {
    id: node.id,
    name: node.name,
    tokenPrefix: node.tokenPrefix,
    publicUrl: node.publicUrl,
    region: node.region,
    weight: node.weight,
    isBootstrap: node.isBootstrap,
    desiredState,
    runtimeState,
    workerPoolSize: node.workerPoolSize,
    maxBufferDiskMb: node.maxBufferDiskMb,
    logLevel: node.logLevel,
    lastSeenAt: node.lastSeenAt ? node.lastSeenAt.toISOString() : null,
    disconnectedAt: node.disconnectedAt
      ? node.disconnectedAt.toISOString()
      : null,
    hostname: node.hostname,
    reportedVersion: node.reportedVersion,
    bufferedFilesCount,
    assignedZipCount,
    recentAlerts,
    liveStats,
    createdAt: node.createdAt.toISOString(),
  };
}

export function computeClusterAggregate(
  nodes: TransferNodeItem[],
): TransferNodeClusterAggregate {
  const aggregate: TransferNodeClusterAggregate = {
    totalNodes: nodes.length,
    onlineNodes: 0,
    drainingNodes: 0,
    offlineNodes: 0,
    totalActiveUploads: 0,
    totalActiveDownloads: 0,
    totalActiveJobs: 0,
    totalPendingQueue: 0,
    totalBufferUsedBytes: 0,
    totalBufferCapacityBytes: 0,
  };

  for (const n of nodes) {
    if (n.runtimeState === 'ONLINE') aggregate.onlineNodes++;
    else if (n.runtimeState === 'DRAINING' || n.runtimeState === 'DRAINED') {
      aggregate.drainingNodes++;
    } else if (n.runtimeState === 'OFFLINE') {
      aggregate.offlineNodes++;
    }

    if (n.liveStats) {
      aggregate.totalActiveUploads += n.liveStats.activeUploads;
      aggregate.totalActiveDownloads += n.liveStats.activeDownloads;
      aggregate.totalActiveJobs += n.liveStats.workerPool.activeJobs;
      aggregate.totalPendingQueue += n.liveStats.workerPool.pendingQueue;
      aggregate.totalBufferUsedBytes += n.liveStats.storage.bufferUsedBytes;
      aggregate.totalBufferCapacityBytes +=
        n.liveStats.storage.bufferCapacityBytes;
    }
  }
  return aggregate;
}

export async function executeForceEvictNode(
  prisma: PrismaService,
  node: TransferNode,
  logger: Logger,
): Promise<{
  evictedFilesCount: number;
  resetZipJobsCount: number;
  reclaimedBytes: string;
}> {
  const result = await prisma.$transaction(async (tx) => {
    const stuckFiles = await tx.fileRecord.findMany({
      where: {
        bufferNodeId: node.id,
        deletedAt: null,
        status: { in: ['uploading', 'buffered'] },
      },
      select: { id: true, userId: true, size: true },
    });

    const bytesByUser = new Map<string, bigint>();
    for (const file of stuckFiles) {
      bytesByUser.set(
        file.userId,
        (bytesByUser.get(file.userId) ?? 0n) + file.size,
      );
    }

    if (stuckFiles.length > 0) {
      const fileIds = stuckFiles.map((f) => f.id);
      await tx.fileRecord.updateMany({
        where: { id: { in: fileIds } },
        data: {
          status: 'buffer_failed',
          bufferNodeId: null,
          tempStorageKey: null,
        },
      });
      await tx.fileChunk.updateMany({
        where: {
          OR: [{ bufferNodeId: node.id }, { fileId: { in: fileIds } }],
          telegramFileId: null,
        },
        data: { bufferNodeId: null, tempStorageKey: null },
      });
    }

    let totalReclaimed = 0n;
    for (const [userId, delta] of bytesByUser.entries()) {
      totalReclaimed += delta;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { usedSpace: true },
      });
      if (user && user.usedSpace > 0n) {
        const nextUsed = user.usedSpace > delta ? user.usedSpace - delta : 0n;
        await tx.user.update({
          where: { id: userId },
          data: { usedSpace: nextUsed },
        });
      }
    }

    const zipReset = await tx.downloadJob.updateMany({
      where: {
        assignedNodeId: node.id,
        status: {
          in: ['pending', 'collecting', 'zipping', 'splitting', 'ready'],
        },
      },
      data: {
        assignedNodeId: null,
        status: 'pending',
        processedFiles: 0,
        zipParts: [],
        errorMessage: null,
      },
    });

    return {
      evictedFilesCount: stuckFiles.length,
      resetZipJobsCount: zipReset.count,
      reclaimedBytes: totalReclaimed.toString(),
    };
  });

  logger.warn(
    `Force-evicted transfer node "${node.name}" (${node.id}): evictedFiles=${result.evictedFilesCount}, resetZips=${result.resetZipJobsCount}, bytes=${result.reclaimedBytes}`,
  );
  return result;
}

export async function executeRetryNodeBuffers(
  prisma: PrismaService,
  registry: TransferNodeRegistryService,
  node: TransferNode,
  logger: Logger,
): Promise<{
  retriedCount: number;
  retriedFilesCount: number;
  retriedItemsCount: number;
}> {
  if (!registry.isNodeOnline(node.id)) {
    throw new BadRequestException(
      `Transfer node "${node.name}" is currently offline; reconnect it before retrying local buffers`,
    );
  }

  const candidates = await prisma.fileRecord.findMany({
    where: {
      bufferNodeId: node.id,
      deletedAt: null,
      status: { in: ['buffer_failed', 'buffered'] },
    },
    include: {
      chunks: {
        where: { telegramFileId: null, tempStorageKey: { not: null } },
        orderBy: { chunkIndex: 'asc' },
      },
    },
  });

  const items: ProtoBufferedRetryItem[] = [];
  const touchedFileIds: string[] = [];

  for (const file of candidates) {
    if (!file.isChunked && file.tempStorageKey) {
      items.push({
        fileId: file.id,
        tempStorageKey: file.tempStorageKey,
        userId: file.userId,
        isChunk: false,
        chunkIndex: 0,
        size: Number(file.size),
      });
      touchedFileIds.push(file.id);
    } else if (file.chunks.length > 0) {
      for (const chunk of file.chunks) {
        if (!chunk.tempStorageKey) continue;
        items.push({
          fileId: file.id,
          tempStorageKey: chunk.tempStorageKey,
          userId: file.userId,
          isChunk: true,
          chunkIndex: chunk.chunkIndex,
          size: chunk.size,
          chunkId: chunk.id,
        });
      }
      touchedFileIds.push(file.id);
    }
  }

  if (items.length === 0) {
    return { retriedCount: 0, retriedFilesCount: 0, retriedItemsCount: 0 };
  }

  await prisma.fileRecord.updateMany({
    where: { id: { in: touchedFileIds } },
    data: { status: 'buffered', bufferRetries: { increment: 1 } },
  });

  await registry.sendCommand(node.id, { enqueueBufferedRetry: { items } });

  logger.log(
    `Dispatched buffer retry to node "${node.name}" (${node.id}): files=${touchedFileIds.length}, items=${items.length}`,
  );

  return {
    retriedCount: touchedFileIds.length,
    retriedFilesCount: touchedFileIds.length,
    retriedItemsCount: items.length,
  };
}
