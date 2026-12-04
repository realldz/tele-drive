import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Metadata } from '@grpc/grpc-js';
import type { TransferNode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type {
  CreateTransferNodeDto,
  UpdateTransferNodeDto,
} from './dto/transfer-node.dto';
import {
  computeClusterAggregate,
  executeForceEvictNode,
  executeRetryNodeBuffers,
  formatTransferNodeItem,
} from './transfer-node-recovery.helper';
import { TransferNodeRegistryService } from './transfer-node-registry.service';
import {
  buildTransferNodeSnippets,
  normalizePublicUrl,
} from './transfer-node-snippet.util';
import {
  formatNodeTokenPrefix,
  generateNodeToken,
  hashNodeToken,
} from './transfer-node-token.util';
import type {
  NodeDesiredState,
  TransferNodeClusterAggregate,
  TransferNodeItem,
  TransferNodeProvisionResult,
} from './transfer-node.types';

const TOKEN_AUTH_CACHE_TTL_MS = 10_000;

@Injectable()
export class TransferNodeService implements OnModuleInit {
  private readonly logger = new Logger(TransferNodeService.name);
  private readonly tokenCache = new Map<
    string,
    { node: TransferNode; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: TransferNodeRegistryService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.seedBootstrapNodeIfConfigured();
    } catch (err) {
      this.logger.error(
        `Failed to seed bootstrap transfer node: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async seedBootstrapNodeIfConfigured(): Promise<TransferNode | null> {
    const bootstrapToken = (
      this.configService?.get<string>('LOCAL_NODE_BOOTSTRAP_TOKEN') ??
      process.env.LOCAL_NODE_BOOTSTRAP_TOKEN ??
      ''
    ).trim();
    if (!bootstrapToken) return null;

    const tokenHash = hashNodeToken(bootstrapToken);
    const tokenPrefix = formatNodeTokenPrefix(bootstrapToken);

    const existing = await this.prisma.transferNode.findFirst({
      where: { OR: [{ isBootstrap: true }, { tokenHash }] },
    });

    if (existing) {
      if (
        existing.tokenHash !== tokenHash ||
        existing.tokenPrefix !== tokenPrefix ||
        !existing.isBootstrap
      ) {
        const updated = await this.prisma.transferNode.update({
          where: { id: existing.id },
          data: { tokenHash, tokenPrefix, isBootstrap: true },
        });
        this.invalidateTokenCache();
        this.logger.log(
          `Updated bootstrap transfer node token hash: id=${updated.id}`,
        );
        return updated;
      }
      return existing;
    }

    const created = await this.prisma.transferNode.create({
      data: {
        name: 'Local Transfer Node',
        tokenHash,
        tokenPrefix,
        publicUrl: null,
        region: 'local',
        weight: 100,
        isBootstrap: true,
        desiredState: 'ACTIVE',
      },
    });
    this.logger.log(
      `Auto-seeded local bootstrap transfer node: id=${created.id}`,
    );
    return created;
  }

  extractBearerToken(headerValue?: string | string[]): string | null {
    const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      const token = trimmed.slice(7).trim();
      return token.length > 0 ? token : null;
    }
    return null;
  }

  async authenticateNodeToken(
    rawToken: string | null,
  ): Promise<TransferNode | null> {
    if (!rawToken || !rawToken.trim()) return null;
    const tokenHash = hashNodeToken(rawToken);
    const now = Date.now();
    const cached = this.tokenCache.get(tokenHash);
    if (cached && cached.expiresAt > now) return cached.node;

    const node = await this.prisma.transferNode.findUnique({
      where: { tokenHash },
    });
    if (!node) return null;

    this.tokenCache.set(tokenHash, {
      node,
      expiresAt: now + TOKEN_AUTH_CACHE_TTL_MS,
    });
    return node;
  }

  async authenticateGrpcMetadata(
    metadata?: Metadata,
  ): Promise<TransferNode | null> {
    if (!metadata) return null;
    const authValues = metadata.get('authorization');
    const firstAuth =
      typeof authValues[0] === 'string' ? authValues[0] : undefined;
    const bearer = this.extractBearerToken(firstAuth);
    if (bearer) return this.authenticateNodeToken(bearer);

    const nodeTokenValues = metadata.get('x-node-token');
    const fallbackToken =
      typeof nodeTokenValues[0] === 'string' ? nodeTokenValues[0] : null;
    return this.authenticateNodeToken(fallbackToken);
  }

  invalidateTokenCache(): void {
    this.tokenCache.clear();
  }

  async listNodes(): Promise<TransferNodeItem[]> {
    const [nodes, bufferedCounts, zipCounts] = await Promise.all([
      this.prisma.transferNode.findMany({
        orderBy: [{ isBootstrap: 'desc' }, { createdAt: 'asc' }],
      }),
      this.prisma.fileRecord.groupBy({
        by: ['bufferNodeId'],
        where: {
          bufferNodeId: { not: null },
          deletedAt: null,
          status: { in: ['uploading', 'buffered', 'buffer_failed'] },
        },
        _count: { _all: true },
      }),
      this.prisma.downloadJob.groupBy({
        by: ['assignedNodeId'],
        where: {
          assignedNodeId: { not: null },
          status: {
            in: ['pending', 'collecting', 'zipping', 'splitting', 'ready'],
          },
        },
        _count: { _all: true },
      }),
    ]);

    const bufMap = new Map<string, number>();
    for (const row of bufferedCounts) {
      if (row.bufferNodeId) bufMap.set(row.bufferNodeId, row._count._all);
    }
    const zipMap = new Map<string, number>();
    for (const row of zipCounts) {
      if (row.assignedNodeId) zipMap.set(row.assignedNodeId, row._count._all);
    }

    return nodes.map((node) =>
      formatTransferNodeItem(
        node,
        this.registry,
        bufMap.get(node.id) ?? 0,
        zipMap.get(node.id) ?? 0,
      ),
    );
  }

  async getClusterSummary(): Promise<{
    aggregate: TransferNodeClusterAggregate;
    nodes: TransferNodeItem[];
  }> {
    const nodes = await this.listNodes();
    return { aggregate: computeClusterAggregate(nodes), nodes };
  }

  async createNode(
    dto: CreateTransferNodeDto,
  ): Promise<TransferNodeProvisionResult> {
    const rawToken = generateNodeToken();
    const publicUrl = normalizePublicUrl(dto.publicUrl);
    const created = await this.prisma.transferNode.create({
      data: {
        name: dto.name.trim(),
        tokenHash: hashNodeToken(rawToken),
        tokenPrefix: formatNodeTokenPrefix(rawToken),
        publicUrl,
        region: dto.region?.trim() || null,
        weight: dto.weight ?? 100,
        isBootstrap: false,
        desiredState: 'ACTIVE',
        workerPoolSize: dto.workerPoolSize ?? null,
        maxBufferDiskMb: dto.maxBufferDiskMb ?? null,
        logLevel: dto.logLevel ?? null,
      },
    });

    this.logger.log(
      `Created transfer node "${created.name}" (id=${created.id}, publicUrl=${created.publicUrl ?? 'same-origin'})`,
    );

    return {
      node: formatTransferNodeItem(created, this.registry, 0, 0),
      rawToken,
      ...this.buildSnippets(created.name, rawToken, publicUrl),
    };
  }

  async updateNode(
    id: string,
    dto: UpdateTransferNodeDto,
  ): Promise<TransferNodeItem> {
    await this.ensureExists(id);
    const updated = await this.prisma.transferNode.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.publicUrl !== undefined
          ? { publicUrl: normalizePublicUrl(dto.publicUrl) }
          : {}),
        ...(dto.region !== undefined
          ? { region: dto.region?.trim() || null }
          : {}),
        ...(dto.weight !== undefined ? { weight: dto.weight } : {}),
        ...(dto.workerPoolSize !== undefined
          ? { workerPoolSize: dto.workerPoolSize }
          : {}),
        ...(dto.maxBufferDiskMb !== undefined
          ? { maxBufferDiskMb: dto.maxBufferDiskMb }
          : {}),
        ...(dto.logLevel !== undefined ? { logLevel: dto.logLevel } : {}),
      },
    });

    this.invalidateTokenCache();
    await this.registry.broadcastConfigSnapshot(id);
    this.logger.log(`Updated transfer node config: "${updated.name}" (${id})`);
    return this.getSingleNodeItem(updated);
  }

  async setNodeState(
    id: string,
    desiredState: NodeDesiredState,
  ): Promise<TransferNodeItem> {
    await this.ensureExists(id);
    const updated = await this.prisma.transferNode.update({
      where: { id },
      data: { desiredState },
    });

    this.invalidateTokenCache();
    this.registry.pushCommand(id, { setDrainMode: { desiredState } });
    await this.registry.broadcastConfigSnapshot(id);

    this.logger.log(
      `Transfer node state updated: "${updated.name}" (${id}) -> ${desiredState}`,
    );
    return this.getSingleNodeItem(updated);
  }

  async rotateToken(id: string): Promise<TransferNodeProvisionResult> {
    await this.ensureExists(id);
    const rawToken = generateNodeToken();
    const updated = await this.prisma.transferNode.update({
      where: { id },
      data: {
        tokenHash: hashNodeToken(rawToken),
        tokenPrefix: formatNodeTokenPrefix(rawToken),
      },
    });

    this.invalidateTokenCache();
    this.registry.disconnectNode(id, 'Node token rotated by administrator');
    this.logger.warn(
      `Rotated API token for transfer node "${updated.name}" (${id}); closed old tunnel session`,
    );

    return {
      node: await this.getSingleNodeItem(updated),
      rawToken,
      ...this.buildSnippets(updated.name, rawToken, updated.publicUrl),
    };
  }

  async forceEvictNode(id: string) {
    const node = await this.ensureExists(id);
    return executeForceEvictNode(this.prisma, node, this.logger);
  }

  async retryNodeBuffers(id: string) {
    const node = await this.ensureExists(id);
    return executeRetryNodeBuffers(
      this.prisma,
      this.registry,
      node,
      this.logger,
    );
  }

  async clearNodeAlerts(id: string): Promise<TransferNodeItem> {
    await this.ensureExists(id);
    const updated = await this.prisma.transferNode.update({
      where: { id },
      data: { recentAlerts: [] },
    });
    this.logger.log(
      `Cleared recent alerts on transfer node "${updated.name}" (${id})`,
    );
    return this.getSingleNodeItem(updated);
  }

  async deleteNode(id: string): Promise<{ deleted: true }> {
    const node = await this.ensureExists(id);
    if (node.isBootstrap) {
      throw new BadRequestException(
        `Bootstrap node "${node.name}" is managed via LOCAL_NODE_BOOTSTRAP_TOKEN and cannot be deleted; pause or drain it instead.`,
      );
    }
    const activeBuffered = await this.prisma.fileRecord.count({
      where: {
        bufferNodeId: id,
        deletedAt: null,
        status: { in: ['uploading', 'buffered'] },
      },
    });
    if (activeBuffered > 0) {
      throw new BadRequestException(
        `Cannot delete node "${node.name}" while ${activeBuffered} buffered file(s) remain pinned. Drain or Force Evict first.`,
      );
    }

    this.registry.disconnectNode(id, 'Transfer node deleted');
    this.invalidateTokenCache();
    await this.prisma.transferNode.delete({ where: { id } });
    this.logger.log(`Deleted transfer node "${node.name}" (${id})`);
    return { deleted: true };
  }

  private async ensureExists(id: string): Promise<TransferNode> {
    const node = await this.prisma.transferNode.findUnique({ where: { id } });
    if (!node) throw new NotFoundException(`Transfer node not found: ${id}`);
    return node;
  }

  private async getSingleNodeItem(
    node: TransferNode,
  ): Promise<TransferNodeItem> {
    const [bufferedCount, zipCount] = await Promise.all([
      this.prisma.fileRecord.count({
        where: {
          bufferNodeId: node.id,
          deletedAt: null,
          status: { in: ['uploading', 'buffered', 'buffer_failed'] },
        },
      }),
      this.prisma.downloadJob.count({
        where: {
          assignedNodeId: node.id,
          status: {
            in: ['pending', 'collecting', 'zipping', 'splitting', 'ready'],
          },
        },
      }),
    ]);
    return formatTransferNodeItem(node, this.registry, bufferedCount, zipCount);
  }

  private buildSnippets(
    nodeName: string,
    rawToken: string,
    publicUrl: string | null,
  ) {
    const corePublicOrigin =
      this.configService?.get<string>('CORE_PUBLIC_URL') ??
      this.configService?.get<string>('APP_DOMAIN') ??
      this.configService?.get<string>('CORS_ORIGIN') ??
      process.env.CORE_PUBLIC_URL ??
      process.env.APP_DOMAIN ??
      process.env.CORS_ORIGIN ??
      null;
    const s3Domain =
      this.configService?.get<string>('S3_DOMAIN') ??
      process.env.S3_DOMAIN ??
      null;
    return buildTransferNodeSnippets({
      nodeName,
      rawToken,
      publicUrl,
      corePublicOrigin,
      s3Domain,
    });
  }
}
