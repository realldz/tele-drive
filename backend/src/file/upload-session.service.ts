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
import {
  NameConflictService,
  type ConflictAction,
} from '../common/name-conflict.service';
import { getPublicTransferOrigin } from '../common/transfer-url.util';
import { resolveMimeType } from '../common/utils/resolve-mime-type';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  TransferNodeRegistryService,
  TransferNodeSchedulerService,
} from '../transfer-node';
import { FileLifecycleService } from './file-lifecycle.service';

interface FlushAndConfirmJsonPayload {
  allComplete?: boolean;
  totalChunks?: number;
  completedChunks?: number;
  receivedChunks?: number;
  allReceived?: boolean;
}

@Injectable()
export class UploadSessionService {
  private readonly logger = new Logger(UploadSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cryptoService: CryptoService,
    private readonly settingsService: SettingsService,
    private readonly nameConflictService: NameConflictService,
    @Optional() private readonly fileLifecycleService?: FileLifecycleService,
    @Optional() private readonly nodeScheduler?: TransferNodeSchedulerService,
    @Optional() private readonly nodeRegistry?: TransferNodeRegistryService,
  ) {}

  async getMaxConcurrentChunks(): Promise<number> {
    return this.settingsService.getCachedSetting(
      'MAX_CONCURRENT_CHUNKS',
      3,
      (v) => parseInt(v, 10),
    );
  }

  private async checkQuota(userId: string, fileSize: number): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { usedSpace: true, quota: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const size = BigInt(fileSize);
    if (user.usedSpace + size > user.quota) {
      const usedMB = Number(user.usedSpace) / (1024 * 1024);
      const quotaMB = Number(user.quota) / (1024 * 1024);
      throw new HttpException(
        `Storage quota exceeded. Used: ${usedMB.toFixed(1)}MB, Quota: ${quotaMB.toFixed(1)}MB`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  async initChunkedUpload(
    filename: string,
    size: number,
    mimeType: string,
    totalChunks: number,
    userId: string,
    folderId?: string,
    conflictAction?: ConflictAction,
    preferredRegion?: string | null,
  ) {
    await this.checkQuota(userId, size);

    const conflict = await this.nameConflictService.checkFileConflict(
      folderId || null,
      filename,
      userId,
    );

    let targetFilename = filename;
    if (conflict) {
      if (!conflictAction || conflictAction === 'skip') {
        throw new ConflictException({
          message:
            'A file or folder with this name already exists in the destination folder',
          type: 'file' as const,
          id: conflict.id,
          name: conflict.filename,
          suggestedName: this.nameConflictService.generateUniqueName(
            filename,
            await this.nameConflictService.getExistingNames(
              folderId || null,
              userId,
            ),
          ),
        });
      }

      if (conflictAction === 'overwrite') {
        await this.prisma.fileRecord.update({
          where: { id: conflict.id },
          data: { deletedAt: new Date() },
        });
        this.logger.log(
          `File overwritten during chunked upload init: "${conflict.filename}" (id=${conflict.id}) soft-deleted`,
        );
      }

      if (conflictAction === 'rename') {
        const existingNames = await this.nameConflictService.getExistingNames(
          folderId || null,
          userId,
        );
        targetFilename = this.nameConflictService.generateUniqueName(
          filename,
          existingNames,
        );
      }
    }

    const scheduledNode = await this.nodeScheduler?.resolveNodeForUpload({
      preferredRegion,
      sizeBytes: size,
    });

    if (this.nodeScheduler && !scheduledNode) {
      this.logger.warn(
        `Upload init rejected: zero healthy Transfer Nodes available (userId=${userId}, filename="${targetFilename}")`,
      );
      throw new HttpException(
        {
          error: 'transfer_unavailable',
          message:
            'No healthy Transfer Node is currently online to accept uploads. Please retry shortly.',
          retryAfter: 5,
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const dek = this.cryptoService.generateFileKey();
    const iv = this.cryptoService.generateIv();
    const encryptedKey = this.cryptoService.encryptKey(dek);

    const record = await this.prisma.fileRecord.create({
      data: {
        filename: targetFilename,
        size,
        mimeType: resolveMimeType(targetFilename, mimeType),
        telegramFileId: null,
        telegramMessageId: null,
        isChunked: true,
        totalChunks,
        status: 'uploading',
        bufferNodeId: scheduledNode?.nodeId ?? null,
        isEncrypted: true,
        encryptionAlgo: 'aes-256-ctr',
        encryptionIv: iv.toString('hex'),
        encryptedKey,
        folderId: folderId || null,
        userId,
      },
    });

    const transferBaseUrl =
      scheduledNode?.publicUrl ?? getPublicTransferOrigin();

    this.logger.log(
      `Chunked upload initialized: "${targetFilename}" (${size} bytes, ${totalChunks} chunks, userId=${userId}, fileId=${record.id}, nodeId=${scheduledNode?.nodeId ?? 'none'}, transferBaseUrl=${transferBaseUrl ?? 'same-origin'})`,
    );

    return {
      ...record,
      transferBaseUrl,
    };
  }

  async abortUpload(fileId: string, userId: string) {
    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: fileId, userId, deletedAt: null },
      include: { chunks: true },
    });
    if (!fileRecord) throw new NotFoundException('File record not found');
    if (fileRecord.status === 'complete') {
      throw new BadRequestException(
        'Cannot abort a completed upload. Use DELETE instead.',
      );
    }

    await this.prisma.fileRecord.update({
      where: { id: fileId },
      data: { status: 'aborted' },
    });

    if (this.fileLifecycleService) {
      await this.fileLifecycleService.purgeFilesFromTelegram([fileRecord]);
      await this.fileLifecycleService.purgeTempFiles([fileRecord]);
    }

    await this.prisma.fileRecord.delete({ where: { id: fileId } });

    this.logger.warn(
      `Upload aborted: "${fileRecord.filename}" (fileId=${fileId}, cleaned ${fileRecord.chunks.length} chunk(s))`,
    );
    return { success: true, deletedChunks: fileRecord.chunks.length };
  }

  async completeChunkedUpload(fileId: string, userId: string) {
    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: fileId, userId, deletedAt: null },
      include: { chunks: true },
    });
    if (!fileRecord) throw new NotFoundException('File record not found');
    if (fileRecord.status === 'complete') return fileRecord;

    let allReceived = fileRecord.chunks.length >= fileRecord.totalChunks;
    let receivedCount = fileRecord.chunks.length;

    const targetNodeId =
      fileRecord.bufferNodeId ??
      this.nodeRegistry?.getConnectedNodeIds()[0] ??
      null;

    if (
      !allReceived ||
      (targetNodeId && this.nodeRegistry?.isNodeOnline(targetNodeId))
    ) {
      if (!targetNodeId || !this.nodeRegistry) {
        if (!allReceived) {
          throw new HttpException(
            'Assigned transfer node is offline; unable to confirm buffered chunks.',
            HttpStatus.SERVICE_UNAVAILABLE,
          );
        }
      } else {
        try {
          const resp = await this.nodeRegistry.sendCommand(targetNodeId, {
            flushAndConfirm: { fileId },
          });
          const payload = resp.jsonPayload
            ? (JSON.parse(resp.jsonPayload) as FlushAndConfirmJsonPayload)
            : {};
          if (payload.allReceived !== undefined) {
            allReceived = Boolean(payload.allReceived) || allReceived;
          }
          if (typeof payload.receivedChunks === 'number') {
            receivedCount = Math.max(receivedCount, payload.receivedChunks);
          }
        } catch (err) {
          if (!allReceived) {
            this.logger.error(
              `FlushAndConfirmCmd failed for file ${fileId} on node ${targetNodeId}: ${err instanceof Error ? err.message : String(err)}`,
            );
            throw new HttpException(
              'Failed to synchronize with transfer node. Please try again.',
              HttpStatus.SERVICE_UNAVAILABLE,
            );
          }
        }
      }
    }

    if (!allReceived && receivedCount < fileRecord.totalChunks) {
      this.logger.warn(
        `Chunked upload incomplete for ${fileId}: received ${receivedCount}/${fileRecord.totalChunks} chunks`,
      );
      throw new HttpException(
        `Upload incomplete. Expected ${fileRecord.totalChunks} chunks, got ${receivedCount}.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    const record = await this.prisma.fileRecord.findFirst({
      where: { id: fileId, userId, deletedAt: null },
      include: { chunks: true },
    });
    if (!record) throw new NotFoundException('File record not found');
    if (record.status === 'complete') return record;

    const landed = record.chunks.filter((c) => c.telegramFileId).length;
    if (landed >= record.totalChunks) {
      const flip = await this.prisma.fileRecord.updateMany({
        where: { id: fileId, status: { in: ['uploading', 'buffered'] } },
        data: { status: 'complete', bufferNodeId: null, tempStorageKey: null },
      });
      if (flip.count === 1) {
        await this.prisma.user.update({
          where: { id: userId },
          data: { usedSpace: { increment: record.size } },
        });
      }
      this.logger.log(
        `Chunked upload completed: "${record.filename}" (fileId=${fileId}, ${record.totalChunks} chunks, ${record.size} bytes)`,
      );
    } else {
      await this.prisma.fileRecord.updateMany({
        where: { id: fileId, status: 'uploading' },
        data: { status: 'buffered' },
      });
      this.logger.log(
        `Chunked upload accepted (draining on node ${record.bufferNodeId ?? 'unknown'}): "${record.filename}" (fileId=${fileId}, ${landed}/${record.totalChunks} chunks landed)`,
      );
    }

    return this.prisma.fileRecord.findFirstOrThrow({
      where: { id: fileId },
      include: { chunks: true },
    });
  }

  async getUploadedChunks(fileId: string, userId: string) {
    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: fileId, userId, deletedAt: null },
    });
    if (!fileRecord) throw new NotFoundException('File record not found');

    const chunks = await this.prisma.fileChunk.findMany({
      where: { fileId },
      select: { chunkIndex: true },
      orderBy: { chunkIndex: 'asc' },
    });

    return {
      fileId,
      totalChunks: fileRecord.totalChunks,
      uploadedIndexes: chunks.map((c: { chunkIndex: number }) => c.chunkIndex),
      status: fileRecord.status,
    };
  }
}
