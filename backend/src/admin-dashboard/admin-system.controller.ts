import {
  Controller,
  Delete,
  Get,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import { PrismaService } from '../prisma/prisma.service';
import { TransferNodeService } from '../transfer-node';

function sumZipJobPartBytes(
  jobs: Array<{ zipParts: unknown; totalSize: bigint }>,
): bigint {
  let total = 0n;
  for (const job of jobs) {
    let partsSum = 0n;
    if (Array.isArray(job.zipParts)) {
      for (const part of job.zipParts) {
        if (part && typeof part === 'object') {
          const sizeVal = (part as { size?: unknown }).size;
          if (
            typeof sizeVal === 'number' &&
            Number.isFinite(sizeVal) &&
            sizeVal > 0
          ) {
            partsSum += BigInt(Math.floor(sizeVal));
          } else if (typeof sizeVal === 'string' && /^\d+$/.test(sizeVal)) {
            partsSum += BigInt(sizeVal);
          }
        }
      }
    }
    total += partsSum > 0n ? partsSum : job.totalSize > 0n ? job.totalSize : 0n;
  }
  return total;
}

@UseGuards(AdminGuard)
@Controller('admin')
export class AdminSystemController {
  private readonly logger = new Logger(AdminSystemController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly transferNodeService: TransferNodeService,
  ) {}

  @Get('system-stats')
  async getSystemStats() {
    const [
      bufferedCount,
      failedCount,
      retriableFailedCount,
      bufferedFiles,
      zipTrackedJobs,
      zipFailedCount,
      transfer,
    ] = await Promise.all([
      this.prisma.fileRecord.count({
        where: { status: 'buffered', deletedAt: null },
      }),
      this.prisma.fileRecord.count({
        where: { status: 'buffer_failed', deletedAt: null },
      }),
      this.prisma.fileRecord.count({
        where: {
          status: 'buffer_failed',
          bufferNodeId: { not: null },
          deletedAt: null,
        },
      }),
      this.prisma.fileRecord.findMany({
        where: { status: 'buffered', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: { createdAt: true },
      }),
      this.prisma.downloadJob.findMany({
        where: {
          status: {
            in: ['pending', 'collecting', 'zipping', 'splitting', 'ready'],
          },
        },
        select: { status: true, zipParts: true, totalSize: true },
      }),
      this.prisma.downloadJob.count({ where: { status: 'failed' } }),
      this.transferNodeService.getClusterSummary(),
    ]);

    const oldestAge = bufferedFiles[0]
      ? Date.now() - bufferedFiles[0].createdAt.getTime()
      : 0;
    const zipReadyCount = zipTrackedJobs.filter(
      (j) => j.status === 'ready',
    ).length;
    const zipActiveCount = zipTrackedJobs.length - zipReadyCount;
    const zipStorageBytes = sumZipJobPartBytes(zipTrackedJobs);

    const memUsage = process.memoryUsage();
    const nestjsStats = {
      uptime: Math.floor(process.uptime()),
      memoryRss: memUsage.rss.toString(),
      memoryHeapUsed: memUsage.heapUsed.toString(),
      memoryHeapTotal: memUsage.heapTotal.toString(),
    };

    return {
      buffer: {
        bufferedCount,
        failedCount,
        retriableFailedCount,
        tempStorageUsedBytes: String(transfer.aggregate.totalBufferUsedBytes),
        oldestBufferedAgeMs: oldestAge,
      },
      zip: {
        activeCount: zipActiveCount,
        readyCount: zipReadyCount,
        failedCount: zipFailedCount,
        tempStorageUsedBytes: zipStorageBytes.toString(),
      },
      transfer,
      nestjs: nestjsStats,
    };
  }

  @Post('buffer-retry')
  async retryFailedBuffers() {
    const [{ nodes }, unrecoverableCount] = await Promise.all([
      this.transferNodeService.getClusterSummary(),
      this.prisma.fileRecord.count({
        where: {
          status: 'buffer_failed',
          bufferNodeId: null,
          deletedAt: null,
        },
      }),
    ]);

    let retriedCount = 0;
    let skippedOfflineNodesCount = 0;

    for (const node of nodes) {
      if (node.bufferedFilesCount === 0) continue;
      if (node.runtimeState === 'OFFLINE') {
        skippedOfflineNodesCount++;
        continue;
      }
      try {
        const res = await this.transferNodeService.retryNodeBuffers(node.id);
        retriedCount += res.retriedCount;
      } catch (err) {
        this.logger.warn(
          `Failed retrying buffers on node "${node.name}" (${node.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.logger.log(
      `Admin cluster buffer retry dispatched: totalRetriedFiles=${retriedCount}, skippedOfflineNodes=${skippedOfflineNodesCount}, unrecoverable=${unrecoverableCount}`,
    );
    return { retriedCount, skippedOfflineNodesCount, unrecoverableCount };
  }

  @Delete('zip-failed-jobs')
  async clearFailedZips() {
    const result = await this.prisma.downloadJob.deleteMany({
      where: { status: 'failed' },
    });
    this.logger.log(`Cleared ${result.count} failed ZIP job(s)`);
    return { deletedCount: result.count };
  }
}
