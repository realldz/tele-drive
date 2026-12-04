import { Injectable, Logger, Optional } from '@nestjs/common';
import type { TransferNode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { TransferNodeRegistryService } from './transfer-node-registry.service';
import { normalizePublicUrl } from './transfer-node-snippet.util';
import { TransferNodeService } from './transfer-node.service';
import type {
  NodeDesiredState,
  TransferNodeLiveStats,
} from './transfer-node.types';

const DEFAULT_OFFLINE_GRACE_MINUTES = 30;
const MAX_DISK_USAGE_RATIO = 0.95;

export interface ScheduledNodeTarget {
  nodeId: string;
  name: string;
  publicUrl: string | null;
  region: string | null;
  loadScore: number;
  isSticky: boolean;
}

export interface PickNodeOptions {
  preferredRegion?: string | null;
  requireBufferSpaceBytes?: number;
  nowMs?: number;
}

/**
 * Weighted Least-Load scoring:
 *   `((1 + activeUploads*2 + activeDownloads + pendingQueue*0.5) / (weight/100)) / (1 - 0.5*diskUsageRatio)`
 */
export function computeWeightedLoadScore(
  weight: number,
  stats: TransferNodeLiveStats | null,
): { score: number; diskUsageRatio: number } {
  const safeWeight = Math.max(1, weight || 100);
  const activeUploads = stats?.activeUploads ?? 0;
  const activeDownloads = stats?.activeDownloads ?? 0;
  const pendingQueue = stats?.workerPool.pendingQueue ?? 0;
  const usedBytes = Math.max(0, stats?.storage.bufferUsedBytes ?? 0);
  const capacityBytes = Math.max(0, stats?.storage.bufferCapacityBytes ?? 0);
  const rawRatio = capacityBytes > 0 ? usedBytes / capacityBytes : 0;
  const diskUsageRatio = Math.min(0.99, Math.max(0, rawRatio));

  const baseLoad = 1 + activeUploads * 2 + activeDownloads + pendingQueue * 0.5;
  const score = baseLoad / (safeWeight / 100) / (1 - 0.5 * diskUsageRatio);
  return { score, diskUsageRatio };
}

@Injectable()
export class TransferNodeSchedulerService {
  private readonly logger = new Logger(TransferNodeSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: TransferNodeRegistryService,
    private readonly nodeService: TransferNodeService,
    @Optional() private readonly settingsService?: SettingsService,
  ) {}

  async pickLeastLoadedNode(
    options: PickNodeOptions = {},
  ): Promise<ScheduledNodeTarget | null> {
    const nowMs = options.nowMs ?? Date.now();
    const nodes = await this.prisma.transferNode.findMany({
      where: { desiredState: 'ACTIVE' },
    });

    const candidates: Array<{ node: TransferNode; score: number }> = [];
    for (const node of nodes) {
      const runtime = this.registry.getRuntimeState(
        node.id,
        node.desiredState as NodeDesiredState,
        nowMs,
      );
      if (runtime !== 'ONLINE') continue;

      const stats = this.registry.getLiveStats(node.id, nowMs);
      const { score, diskUsageRatio } = computeWeightedLoadScore(
        node.weight,
        stats,
      );
      if (diskUsageRatio >= MAX_DISK_USAGE_RATIO) continue;

      if (
        options.requireBufferSpaceBytes &&
        options.requireBufferSpaceBytes > 0 &&
        stats &&
        stats.storage.bufferCapacityBytes > 0 &&
        stats.storage.bufferCapacityBytes - stats.storage.bufferUsedBytes <
          options.requireBufferSpaceBytes
      ) {
        continue;
      }
      candidates.push({ node, score });
    }

    if (candidates.length === 0) {
      this.logger.warn(
        `No eligible ONLINE transfer nodes available (preferredRegion=${options.preferredRegion ?? 'any'})`,
      );
      return null;
    }

    const regionPref = options.preferredRegion?.trim().toLowerCase() || null;
    const regionPool = regionPref
      ? candidates.filter(
          (c) => (c.node.region ?? '').trim().toLowerCase() === regionPref,
        )
      : [];
    const pool = regionPool.length > 0 ? regionPool : candidates;
    pool.sort((a, b) => a.score - b.score);

    const chosen = pool[0];
    this.logger.debug(
      `Scheduled node "${chosen.node.name}" (${chosen.node.id}): score=${chosen.score.toFixed(3)}`,
    );
    return this.toTarget(chosen.node, chosen.score, false);
  }

  async resolveNodeForUpload(
    options: {
      preferredRegion?: string | null;
      sizeBytes?: number;
      nowMs?: number;
    } = {},
  ): Promise<ScheduledNodeTarget | null> {
    return this.pickLeastLoadedNode({
      preferredRegion: options.preferredRegion,
      requireBufferSpaceBytes: options.sizeBytes,
      nowMs: options.nowMs,
    });
  }

  async resolveNodeForDownload(params: {
    status: string;
    bufferNodeId?: string | null;
    preferredRegion?: string | null;
    nowMs?: number;
  }): Promise<ScheduledNodeTarget | null> {
    const nowMs = params.nowMs ?? Date.now();
    if (params.status !== 'complete' && params.bufferNodeId) {
      if (!this.registry.isNodeOnline(params.bufferNodeId, nowMs)) {
        this.logger.warn(
          `Sticky buffer node ${params.bufferNodeId} is offline; buffered file download unavailable`,
        );
        return null;
      }
      const stickyNode = await this.prisma.transferNode.findUnique({
        where: { id: params.bufferNodeId },
      });
      if (!stickyNode) return null;
      const { score } = computeWeightedLoadScore(
        stickyNode.weight,
        this.registry.getLiveStats(stickyNode.id, nowMs),
      );
      return this.toTarget(stickyNode, score, true);
    }

    return this.pickLeastLoadedNode({
      preferredRegion: params.preferredRegion,
      nowMs,
    });
  }

  async resolveNodeForZipJob(params: {
    assignedNodeId?: string | null;
    requiredBytes?: number;
    preferredRegion?: string | null;
    nowMs?: number;
  }): Promise<ScheduledNodeTarget | null> {
    const nowMs = params.nowMs ?? Date.now();
    if (
      params.assignedNodeId &&
      this.registry.isNodeOnline(params.assignedNodeId, nowMs)
    ) {
      const stickyNode = await this.prisma.transferNode.findUnique({
        where: { id: params.assignedNodeId },
      });
      if (stickyNode) {
        const { score } = computeWeightedLoadScore(
          stickyNode.weight,
          this.registry.getLiveStats(stickyNode.id, nowMs),
        );
        return this.toTarget(stickyNode, score, true);
      }
    }

    return this.pickLeastLoadedNode({
      preferredRegion: params.preferredRegion,
      requireBufferSpaceBytes: params.requiredBytes,
      nowMs,
    });
  }

  async getOfflineGraceMinutes(): Promise<number> {
    if (this.settingsService) {
      const lower = await this.settingsService.getCachedSetting<number>(
        'transfer_offline_grace_minutes',
        -1,
        (v) => parseInt(v, 10),
      );
      if (lower >= 0) return lower;
      return this.settingsService.getCachedSetting<number>(
        'TRANSFER_OFFLINE_GRACE_MINUTES',
        DEFAULT_OFFLINE_GRACE_MINUTES,
        (v) => parseInt(v, 10),
      );
    }

    const row = await this.prisma.systemSetting.findFirst({
      where: {
        key: {
          in: [
            'transfer_offline_grace_minutes',
            'TRANSFER_OFFLINE_GRACE_MINUTES',
          ],
        },
      },
    });
    if (!row) return DEFAULT_OFFLINE_GRACE_MINUTES;
    const parsed = parseInt(row.value, 10);
    return Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_OFFLINE_GRACE_MINUTES;
  }

  async processOfflineNodeFailover(nowMs: number = Date.now()): Promise<{
    expiredNodeIds: string[];
    evictedFilesCount: number;
    reassignedZipJobsCount: number;
  }> {
    const graceMinutes = await this.getOfflineGraceMinutes();
    const graceMs = graceMinutes * 60_000;
    const allNodes = await this.prisma.transferNode.findMany();

    const offlineNodeIds: string[] = [];
    const graceExpiredNodes: TransferNode[] = [];

    for (const node of allNodes) {
      if (this.registry.isNodeOnline(node.id, nowMs)) continue;
      offlineNodeIds.push(node.id);
      const offlineSince =
        node.disconnectedAt?.getTime() ?? node.lastSeenAt?.getTime() ?? null;
      if (offlineSince !== null && nowMs - offlineSince >= graceMs) {
        graceExpiredNodes.push(node);
      }
    }

    let reassignedZipJobsCount = 0;
    if (offlineNodeIds.length > 0) {
      const zipRes = await this.prisma.downloadJob.updateMany({
        where: {
          assignedNodeId: { in: offlineNodeIds },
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
      reassignedZipJobsCount = zipRes.count;
    }

    const expiredNodeIds: string[] = [];
    let evictedFilesCount = 0;
    for (const node of graceExpiredNodes) {
      const bufferedCount = await this.prisma.fileRecord.count({
        where: {
          bufferNodeId: node.id,
          deletedAt: null,
          status: { in: ['uploading', 'buffered'] },
        },
      });
      if (bufferedCount === 0) continue;
      const res = await this.nodeService.forceEvictNode(node.id);
      expiredNodeIds.push(node.id);
      evictedFilesCount += res.evictedFilesCount;
    }

    return { expiredNodeIds, evictedFilesCount, reassignedZipJobsCount };
  }

  private toTarget(
    node: TransferNode,
    loadScore: number,
    isSticky: boolean,
  ): ScheduledNodeTarget {
    return {
      nodeId: node.id,
      name: node.name,
      publicUrl: normalizePublicUrl(node.publicUrl),
      region: node.region,
      loadScore,
      isSticky,
    };
  }
}
