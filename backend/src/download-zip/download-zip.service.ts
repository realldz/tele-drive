import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { BandwidthLockService } from '../common/bandwidth-lock.service';
import { buildTransferUrl } from '../common/transfer-url.util';
import { FolderService } from '../folder/folder.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  TransferNodeRegistryService,
  TransferNodeSchedulerService,
} from '../transfer-node';

interface ZipPart {
  index: number;
  size: number | string;
  key: string;
}

export interface DownloadZipPartResponse {
  index: number;
  size: string;
  downloadUrl: string;
}

export interface DownloadZipStatusResponse {
  jobId: string;
  status: string;
  totalFiles: number;
  processedFiles: number;
  totalSize: string;
  parts: DownloadZipPartResponse[];
  expiresAt: string | null;
  error: string | null;
}

@Injectable()
export class DownloadZipService {
  private readonly logger = new Logger(DownloadZipService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bandwidthLockService: BandwidthLockService,
    private readonly folderService: FolderService,
    @Optional() private readonly nodeScheduler?: TransferNodeSchedulerService,
    @Optional() private readonly nodeRegistry?: TransferNodeRegistryService,
  ) {}

  private async assignAndDispatchZipJob(
    jobId: string,
    totalSize: bigint,
  ): Promise<string | null> {
    const targetNode = await this.nodeScheduler?.resolveNodeForZipJob({
      requiredBytes: Number(totalSize),
    });

    if (!targetNode) {
      this.logger.warn(
        `No healthy Transfer Node currently online for ZIP job ${jobId}; left pending for failover/poll dispatch`,
      );
      return null;
    }

    await this.prisma.downloadJob.update({
      where: { id: jobId },
      data: { assignedNodeId: targetNode.nodeId },
    });

    const dispatched = this.nodeRegistry?.pushCommand(targetNode.nodeId, {
      dispatchZipJob: { jobId },
    });
    if (dispatched) {
      this.logger.log(
        `Dispatched ZIP job ${jobId} (${totalSize} bytes) to Transfer Node "${targetNode.name}" (${targetNode.nodeId})`,
      );
    }
    return targetNode.nodeId;
  }

  async createJob(
    userId: string,
    fileIds?: string[],
    folderIds?: string[],
    ip?: string,
  ): Promise<{ jobId: string; status: string }> {
    const effectiveFileIds = fileIds || [];
    const effectiveFolderIds = folderIds || [];

    if (effectiveFileIds.length === 0 && effectiveFolderIds.length === 0) {
      throw new BadRequestException('At least one fileId or folderId required');
    }

    const existing = await this.prisma.downloadJob.findFirst({
      where: {
        userId,
        status: { in: ['pending', 'collecting', 'zipping', 'splitting'] },
      },
    });
    if (existing) {
      throw new ConflictException('A download job is already in progress');
    }

    if (effectiveFileIds.length > 0) {
      const count = await this.prisma.fileRecord.count({
        where: {
          id: { in: effectiveFileIds },
          userId,
          deletedAt: null,
          status: 'complete',
        },
      });
      if (count !== effectiveFileIds.length) {
        throw new BadRequestException('Some files not found or not accessible');
      }
    }
    if (effectiveFolderIds.length > 0) {
      const count = await this.prisma.folder.count({
        where: { id: { in: effectiveFolderIds }, userId, deletedAt: null },
      });
      if (count !== effectiveFolderIds.length) {
        throw new BadRequestException(
          'Some folders not found or not accessible',
        );
      }
    }

    const { totalSize, totalFiles } = await this.calculateSizeAndCount(
      effectiveFileIds,
      effectiveFolderIds,
      userId,
    );

    if (ip) {
      try {
        await this.bandwidthLockService.lockBandwidth(userId, totalSize, ip);
      } catch (err: unknown) {
        if (err instanceof Error && err.message.includes('BANDWIDTH_LIMIT')) {
          const [code, resetAt] = err.message.split(':');
          throw new HttpException(
            { code, message: 'Bandwidth limit exceeded', resetAt },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw err;
      }
    }

    const job = await this.prisma.downloadJob.create({
      data: {
        userId,
        fileIds: effectiveFileIds,
        folderIds: effectiveFolderIds,
        totalFiles,
        totalSize,
      },
    });

    await this.assignAndDispatchZipJob(job.id, totalSize);
    return { jobId: job.id, status: 'pending' };
  }

  async createSharedJob(
    shareToken: string,
    fileIds?: string[],
    folderIds?: string[],
    ip?: string,
  ): Promise<{ jobId: string; status: string }> {
    const rootFolder = await this.prisma.folder.findUnique({
      where: { shareToken },
    });
    if (!rootFolder || rootFolder.deletedAt) {
      throw new NotFoundException('Shared folder not found');
    }

    const effectiveFolderIds =
      !fileIds?.length && !folderIds?.length
        ? [rootFolder.id]
        : folderIds || [];
    const effectiveFileIds = fileIds || [];

    for (const fid of effectiveFileIds) {
      const file = await this.prisma.fileRecord.findFirst({
        where: { id: fid, deletedAt: null, status: 'complete' },
        select: { folderId: true },
      });
      if (!file?.folderId) throw new BadRequestException('File not accessible');

      const isDescendant = await this.folderService.isDescendantOf(
        file.folderId,
        rootFolder.id,
      );
      if (!isDescendant) {
        throw new BadRequestException('File is not in the shared folder');
      }
    }

    for (const fid of effectiveFolderIds) {
      if (fid === rootFolder.id) continue;
      const isDescendant = await this.folderService.isDescendantOf(
        fid,
        rootFolder.id,
      );
      if (!isDescendant) {
        throw new BadRequestException('Folder is not in the shared folder');
      }
    }

    const { totalSize, totalFiles } = await this.calculateSizeAndCount(
      effectiveFileIds,
      effectiveFolderIds,
      rootFolder.userId,
    );

    if (ip) {
      try {
        await this.bandwidthLockService.lockBandwidth(undefined, totalSize, ip);
      } catch (err: unknown) {
        if (err instanceof Error && err.message.includes('BANDWIDTH_LIMIT')) {
          const [code, resetAt] = err.message.split(':');
          throw new HttpException(
            { code, message: 'Bandwidth limit exceeded', resetAt },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        throw err;
      }
    }

    const existing = await this.prisma.downloadJob.findFirst({
      where: {
        shareToken,
        status: { in: ['pending', 'collecting', 'zipping', 'splitting'] },
      },
    });
    if (existing) {
      throw new ConflictException(
        'A download job is already in progress for this share',
      );
    }

    const job = await this.prisma.downloadJob.create({
      data: {
        shareToken,
        userId: rootFolder.userId,
        fileIds: effectiveFileIds,
        folderIds: effectiveFolderIds,
        totalFiles,
        totalSize,
      },
    });

    await this.assignAndDispatchZipJob(job.id, totalSize);
    return { jobId: job.id, status: 'pending' };
  }

  async getJobStatus(jobId: string): Promise<DownloadZipStatusResponse> {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id: jobId },
    });
    if (!job) throw new NotFoundException('Job not found');

    let assignedNodeId = job.assignedNodeId;
    if (job.status === 'pending' && !assignedNodeId) {
      assignedNodeId = await this.assignAndDispatchZipJob(
        job.id,
        job.totalSize,
      );
    }

    let nodePublicUrl: string | null = null;
    if (assignedNodeId) {
      const assignedNode = await this.prisma.transferNode.findUnique({
        where: { id: assignedNodeId },
        select: { publicUrl: true },
      });
      nodePublicUrl = assignedNode?.publicUrl ?? null;
    }

    const rawParts = (job.zipParts as unknown as ZipPart[]) || [];
    const parts = rawParts.map((p, i) => {
      const idx = p.index ?? i;
      const downloadUrl = buildTransferUrl(
        `/transfer/download-zip/${jobId}/file/${idx}`,
        nodePublicUrl,
      );
      return { index: idx, size: String(p.size), downloadUrl };
    });

    return {
      jobId: job.id,
      status: job.status,
      totalFiles: job.totalFiles,
      processedFiles: job.processedFiles,
      totalSize: String(job.totalSize),
      parts,
      expiresAt: job.expiresAt?.toISOString() || null,
      error: job.errorMessage,
    };
  }

  async getServeInfo(jobId: string): Promise<{
    found: boolean;
    status: string;
    createdAt: string;
    expiresAt: string;
    parts: Array<{ key: string; size: string; index: number }>;
  }> {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id: jobId },
    });
    if (!job) {
      return {
        found: false,
        status: '',
        createdAt: '',
        expiresAt: '',
        parts: [],
      };
    }

    const rawParts = (job.zipParts as unknown as ZipPart[]) || [];
    return {
      found: true,
      status: job.status,
      createdAt: job.createdAt.toISOString(),
      expiresAt: job.expiresAt?.toISOString() || '',
      parts: rawParts.map((p, i) => ({
        key: p.key,
        size: String(p.size),
        index: p.index ?? i,
      })),
    };
  }

  async collectEntries(
    jobId: string,
  ): Promise<
    Array<{ fileRecordId: string; relativePath: string; size: string }>
  > {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id: jobId },
    });
    if (!job) throw new NotFoundException('Job not found');

    const fileIds = (job.fileIds as string[]) || [];
    const folderIds = (job.folderIds as string[]) || [];
    const entries: Array<{
      fileRecordId: string;
      relativePath: string;
      size: bigint;
    }> = [];

    if (fileIds.length > 0) {
      const files = await this.prisma.fileRecord.findMany({
        where: { id: { in: fileIds }, deletedAt: null, status: 'complete' },
        select: { id: true, filename: true, size: true },
      });
      for (const f of files) {
        entries.push({
          fileRecordId: f.id,
          relativePath: f.filename,
          size: f.size,
        });
      }
    }

    for (const folderId of folderIds) {
      const folder = await this.prisma.folder.findUnique({
        where: { id: folderId },
        select: { name: true, userId: true },
      });
      if (!folder) continue;
      await this.collectFolderEntriesRecursive(
        folderId,
        folder.name,
        folder.userId,
        entries,
      );
    }

    const totalSize = entries.reduce((sum, e) => sum + e.size, 0n);
    await this.prisma.downloadJob.update({
      where: { id: jobId },
      data: { totalFiles: entries.length, totalSize, status: 'zipping' },
    });

    return entries.map((e) => ({
      fileRecordId: e.fileRecordId,
      relativePath: e.relativePath,
      size: String(e.size),
    }));
  }

  private async collectFolderEntriesRecursive(
    folderId: string,
    currentPath: string,
    userId: string,
    entries: Array<{
      fileRecordId: string;
      relativePath: string;
      size: bigint;
    }>,
  ): Promise<void> {
    const files = await this.prisma.fileRecord.findMany({
      where: { folderId, userId, deletedAt: null, status: 'complete' },
      select: { id: true, filename: true, size: true },
    });
    for (const f of files) {
      entries.push({
        fileRecordId: f.id,
        relativePath: `${currentPath}/${f.filename}`,
        size: f.size,
      });
    }

    const subfolders = await this.prisma.folder.findMany({
      where: { parentId: folderId, deletedAt: null },
      select: { id: true, name: true, userId: true },
    });
    for (const sub of subfolders) {
      await this.collectFolderEntriesRecursive(
        sub.id,
        `${currentPath}/${sub.name}`,
        userId,
        entries,
      );
    }
  }

  async reportProgress(jobId: string, processedFiles: number): Promise<void> {
    await this.prisma.downloadJob
      .update({
        where: { id: jobId },
        data: { processedFiles },
      })
      .catch(() => {});
  }

  async markReady(
    jobId: string,
    parts: Array<{ key: string; size: number | string; index: number }>,
    totalSize: number | string,
  ): Promise<void> {
    const ZIP_EXPIRY_MS = 30 * 60 * 1000;
    await this.prisma.downloadJob.update({
      where: { id: jobId },
      data: {
        status: 'ready',
        zipParts: parts.map((p) => ({
          key: p.key,
          size: String(p.size),
          index: p.index,
        })),
        totalSize: BigInt(totalSize),
        expiresAt: new Date(Date.now() + ZIP_EXPIRY_MS),
      },
    });
  }

  async markFailed(jobId: string, reason: string): Promise<void> {
    await this.prisma.downloadJob
      .update({
        where: { id: jobId },
        data: { status: 'failed', errorMessage: reason },
      })
      .catch(() => {});
  }

  private async calculateSizeAndCount(
    fileIds: string[],
    folderIds: string[],
    userId: string,
  ): Promise<{ totalSize: bigint; totalFiles: number }> {
    let totalSize = 0n;
    let totalFiles = 0;

    if (fileIds.length > 0) {
      const files = await this.prisma.fileRecord.findMany({
        where: {
          id: { in: fileIds },
          userId,
          deletedAt: null,
          status: 'complete',
        },
        select: { size: true },
      });
      totalFiles += files.length;
      for (const f of files) totalSize += f.size;
    }

    for (const folderId of folderIds) {
      const res = await this.calculateFolderSizeRecursive(folderId, userId);
      totalSize += res.size;
      totalFiles += res.count;
    }

    return { totalSize, totalFiles };
  }

  private async calculateFolderSizeRecursive(
    folderId: string,
    userId: string,
  ): Promise<{ size: bigint; count: number }> {
    let size = 0n;
    let count = 0;

    const files = await this.prisma.fileRecord.findMany({
      where: { folderId, userId, deletedAt: null, status: 'complete' },
      select: { size: true },
    });
    count += files.length;
    for (const f of files) size += f.size;

    const subfolders = await this.prisma.folder.findMany({
      where: { parentId: folderId, deletedAt: null },
      select: { id: true },
    });
    for (const sub of subfolders) {
      const subRes = await this.calculateFolderSizeRecursive(sub.id, userId);
      size += subRes.size;
      count += subRes.count;
    }

    return { size, count };
  }
}
