import type { Metadata } from '@grpc/grpc-js';
import { Controller, Logger, Optional } from '@nestjs/common';
import { GrpcMethod, GrpcStreamMethod } from '@nestjs/microservices';
import { randomUUID } from 'crypto';
import type { Observable } from 'rxjs';
import { BandwidthLockService } from '../common/bandwidth-lock.service';
import { CryptoService } from '../crypto/crypto.service';
import { DownloadZipService } from '../download-zip/download-zip.service';
import { FolderService } from '../folder/folder.service';
import { PrismaService } from '../prisma/prisma.service';
import { S3AuthService } from '../s3/s3-auth.service';
import { S3ControlOpService } from '../s3/s3-control-op.service';
import { S3MultipartService } from '../s3/s3-multipart.service';
import { S3Service } from '../s3/s3.service';
import {
  BotLeaseService,
  TelegramBotVaultService,
  TransferNodeService,
  type ProtoCoreCommand,
  type ProtoNodeEvent,
} from '../transfer-node';
import { GrpcNodeStreamService } from './grpc-node-stream.service';
import {
  handlePrepareS3Put,
  handleReportS3PutComplete,
} from './grpc-s3-ingest.helper';

@Controller()
export class GrpcCoreController {
  private readonly logger = new Logger(GrpcCoreController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly folderService: FolderService,
    private readonly bandwidthLockService: BandwidthLockService,
    private readonly downloadZipService: DownloadZipService,
    private readonly s3AuthService: S3AuthService,
    private readonly s3Service: S3Service,
    private readonly cryptoService: CryptoService,
    @Optional() private readonly s3Multipart?: S3MultipartService,
    @Optional() private readonly s3ControlOp?: S3ControlOpService,
    @Optional() private readonly botLeaseService?: BotLeaseService,
    @Optional() private readonly botVaultService?: TelegramBotVaultService,
    @Optional() private readonly nodeService?: TransferNodeService,
    @Optional() private readonly grpcNodeStream?: GrpcNodeStreamService,
  ) {}

  @GrpcMethod('CoreService', 'Ping')
  ping() {
    return { timestamp: Date.now() };
  }

  @GrpcStreamMethod('CoreService', 'ConnectNode')
  connectNode(
    events$: Observable<ProtoNodeEvent>,
    metadata?: Metadata,
  ): Observable<ProtoCoreCommand> {
    if (!this.grpcNodeStream) {
      throw new Error('GrpcNodeStreamService is not initialized');
    }
    return this.grpcNodeStream.connectNode(events$, metadata);
  }

  @GrpcMethod('CoreService', 'AcquireUploadBotLease')
  async acquireUploadBotLease(
    data: {
      nodeId?: string;
      timeoutMs?: number;
      excludeBotIds?: Array<string | number>;
    },
    metadata?: Metadata,
  ) {
    if (!this.botLeaseService) {
      throw new Error('BotLeaseService is not initialized');
    }
    let resolvedNodeId = data.nodeId;
    if (!resolvedNodeId && this.nodeService && metadata) {
      const node = await this.nodeService.authenticateGrpcMetadata(metadata);
      resolvedNodeId = node?.id;
    }
    const res = await this.botLeaseService.acquireUploadLease({
      nodeId: resolvedNodeId,
      timeoutMs: data.timeoutMs,
      excludeBotIds: data.excludeBotIds,
    });
    return {
      granted: res.granted,
      botId: res.botId,
      waitMs: res.waitMs,
    };
  }

  @GrpcMethod('CoreService', 'PrepareS3UploadPart')
  async prepareS3UploadPart(data: {
    userId: string;
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength?: number;
  }) {
    if (!this.s3Multipart) {
      throw new Error('S3MultipartService is not initialized');
    }
    return this.s3Multipart.prepareUploadPart(
      data.uploadId,
      data.partNumber,
      data.userId,
    );
  }

  @GrpcMethod('CoreService', 'ReportS3PartComplete')
  async reportS3PartComplete(data: {
    uploadId: string;
    partNumber: number;
    chunkIndex?: number;
    size: number;
    telegramFileId: string;
    telegramMessageId: number;
    botId: number | string;
    encryptionIv: string;
    etag: string;
  }) {
    if (!this.s3Multipart) {
      throw new Error('S3MultipartService is not initialized');
    }
    await this.s3Multipart.recordPartComplete(data);
    return {};
  }

  @GrpcMethod('CoreService', 'ForwardS3ControlOp')
  async forwardS3ControlOp(data: {
    userId?: string;
    method: string;
    bucket?: string;
    key?: string;
    rawQuery?: string;
    headers?: Record<string, string>;
    body?: Buffer | Uint8Array;
    requestId?: string;
  }) {
    if (!this.s3ControlOp) {
      throw new Error('S3ControlOpService is not initialized');
    }
    return this.s3ControlOp.execute(data);
  }

  @GrpcMethod('CoreService', 'ReportChunkResults')
  async reportChunkResults(data: {
    results: Array<{
      fileId: string;
      chunkIndex: number;
      telegramFileId: string;
      telegramMessageId: number;
      botId: number | string;
      encryptionIv: string;
      size: number;
      etag: string;
      chunkId: string;
    }>;
  }) {
    if (!data.results || data.results.length === 0) {
      return { accepted: 0 };
    }

    let accepted = 0;
    const touchedFileIds = new Set<string>();
    for (const chunk of data.results) {
      try {
        await this.prisma.fileChunk.upsert({
          where: {
            fileId_chunkIndex: {
              fileId: chunk.fileId,
              chunkIndex: chunk.chunkIndex,
            },
          },
          update: {
            telegramFileId: chunk.telegramFileId,
            telegramMessageId: chunk.telegramMessageId,
            botId: BigInt(chunk.botId),
            encryptionIv: chunk.encryptionIv,
            etag: chunk.etag,
            size: chunk.size,
            status: 'complete',
            tempStorageKey: null,
            bufferNodeId: null,
          },
          create: {
            id: chunk.chunkId || randomUUID(),
            fileId: chunk.fileId,
            chunkIndex: chunk.chunkIndex,
            telegramFileId: chunk.telegramFileId,
            telegramMessageId: chunk.telegramMessageId,
            botId: BigInt(chunk.botId),
            encryptionIv: chunk.encryptionIv,
            etag: chunk.etag,
            size: chunk.size,
            status: 'complete',
            tempStorageKey: null,
            bufferNodeId: null,
          },
        });
        accepted++;
        touchedFileIds.add(chunk.fileId);
      } catch (err) {
        this.logger.error(
          `Failed to upsert chunk ${chunk.chunkIndex} for file ${chunk.fileId}`,
          err,
        );
      }
    }

    for (const fileId of touchedFileIds) {
      await this.finalizeChunkedFileIfLanded(fileId);
    }

    return { accepted };
  }

  @GrpcMethod('CoreService', 'ReportChunkBuffered')
  async reportChunkBuffered(
    data: {
      chunks: Array<{
        fileId: string;
        chunkIndex: number;
        size: number;
        tempStorageKey: string;
        encryptionIv: string;
        etag: string;
        chunkId: string;
        bufferNodeId?: string;
      }>;
    },
    metadata?: Metadata,
  ) {
    if (!data.chunks || data.chunks.length === 0) {
      return { accepted: 0 };
    }

    let authNodeId: string | null = null;
    if (this.nodeService && metadata) {
      const node = await this.nodeService.authenticateGrpcMetadata(metadata);
      authNodeId = node?.id ?? null;
    }

    let accepted = 0;
    for (const chunk of data.chunks) {
      const resolvedNodeId = chunk.bufferNodeId || authNodeId || null;
      try {
        await this.prisma.fileChunk.upsert({
          where: {
            fileId_chunkIndex: {
              fileId: chunk.fileId,
              chunkIndex: chunk.chunkIndex,
            },
          },
          update: resolvedNodeId ? { bufferNodeId: resolvedNodeId } : {},
          create: {
            id: chunk.chunkId || randomUUID(),
            fileId: chunk.fileId,
            chunkIndex: chunk.chunkIndex,
            size: chunk.size,
            telegramFileId: null,
            tempStorageKey: chunk.tempStorageKey,
            bufferNodeId: resolvedNodeId,
            encryptionIv: chunk.encryptionIv || null,
            etag: chunk.etag || null,
            status: 'buffered',
          },
        });
        accepted++;
      } catch (err) {
        this.logger.error(
          `Failed to persist buffered chunk ${chunk.chunkIndex} for file ${chunk.fileId}`,
          err,
        );
      }
    }

    return { accepted };
  }

  private async finalizeChunkedFileIfLanded(fileId: string): Promise<void> {
    try {
      const record = await this.prisma.fileRecord.findUnique({
        where: { id: fileId },
        select: {
          status: true,
          totalChunks: true,
          size: true,
          userId: true,
          filename: true,
        },
      });
      if (!record) return;
      if (record.status === 'complete' || record.status === 'aborted') return;

      const landed = await this.prisma.fileChunk.count({
        where: { fileId, telegramFileId: { not: null } },
      });
      if (landed < record.totalChunks) return;

      const flip = await this.prisma.fileRecord.updateMany({
        where: { id: fileId, status: { in: ['uploading', 'buffered'] } },
        data: { status: 'complete', bufferNodeId: null, tempStorageKey: null },
      });
      if (flip.count !== 1) return;

      await this.prisma.user.update({
        where: { id: record.userId },
        data: { usedSpace: { increment: record.size } },
      });

      this.logger.log(
        `Chunked file completed via chunk report: "${record.filename}" (fileId=${fileId}, ${landed}/${record.totalChunks} chunks, ${record.size} bytes)`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to finalize chunked file ${fileId} after chunk report`,
        err,
      );
    }
  }

  @GrpcMethod('CoreService', 'ReportFileComplete')
  async reportFileComplete(data: {
    fileId: string;
    telegramFileId: string;
    telegramMessageId: number;
    botId: number | string;
    encryptionIv: string;
    size: number;
    etag: string;
  }) {
    const record = await this.prisma.fileRecord.findUnique({
      where: { id: data.fileId },
    });
    if (!record || record.status === 'complete') {
      return {};
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.fileRecord.update({
        where: { id: data.fileId },
        data: {
          status: 'complete',
          telegramFileId: data.telegramFileId,
          telegramMessageId: data.telegramMessageId,
          botId: BigInt(data.botId),
          isEncrypted: true,
          encryptionAlgo: 'aes-256-ctr',
          encryptionIv: data.encryptionIv,
          etag: data.etag || record.etag,
          tempStorageKey: null,
          bufferNodeId: null,
        },
      });

      await tx.user.update({
        where: { id: record.userId },
        data: { usedSpace: { increment: BigInt(data.size) } },
      });
    });

    this.logger.log(
      `File dispatched by Transfer Node: "${record.filename}" (${data.size} bytes, fileId=${data.fileId})`,
    );
    return {};
  }

  @GrpcMethod('CoreService', 'GetFileMetadata')
  async getFileMetadata(data: { fileId: string }) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        data.fileId,
      );

    const record = await this.prisma.fileRecord.findFirst({
      where: isUuid
        ? { id: data.fileId, deletedAt: null }
        : {
            shareToken: data.fileId,
            visibility: 'PUBLIC_LINK',
            deletedAt: null,
          },
      include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
    });

    if (!record) {
      throw new Error(`File not found: ${data.fileId}`);
    }

    return {
      id: record.id,
      userId: record.userId,
      size: Number(record.size),
      mimeType: record.mimeType,
      filename: record.filename,
      isEncrypted: record.isEncrypted,
      encryptionAlgo: record.encryptionAlgo || '',
      encryptionIv: record.encryptionIv || '',
      encryptedKey: record.encryptedKey || '',
      botId: Number(record.botId),
      isChunked: record.isChunked,
      telegramFileId: record.telegramFileId || '',
      telegramMessageId: record.telegramMessageId || 0,
      totalChunks: record.totalChunks,
      status: record.status,
      visibility: record.visibility,
      tempStorageKey: record.tempStorageKey || '',
      bufferNodeId: record.bufferNodeId || '',
      chunks: record.chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        size: c.size,
        telegramFileId: c.telegramFileId || '',
        telegramMessageId: c.telegramMessageId || 0,
        botId: Number(c.botId),
        encryptionIv: c.encryptionIv || '',
        etag: c.etag || '',
        tempStorageKey: c.tempStorageKey || '',
        bufferNodeId: c.bufferNodeId || '',
      })),
    };
  }

  @GrpcMethod('CoreService', 'GetS3Credential')
  async getS3Credential(data: { accessKeyId: string }) {
    const cred = await this.prisma.s3Credential.findUnique({
      where: { accessKeyId: data.accessKeyId },
    });
    if (!cred || !cred.isActive) {
      return { found: false, isActive: false, userId: '', secretAccessKey: '' };
    }
    const secretAccessKey = this.s3AuthService.decryptSecretPublic(
      cred.secretAccessKey,
    );
    return {
      found: true,
      isActive: true,
      userId: cred.userId,
      secretAccessKey,
    };
  }

  @GrpcMethod('CoreService', 'ResolveS3Object')
  async resolveS3Object(data: { userId: string; bucket: string; key: string }) {
    try {
      const file = await this.s3Service.findObject(
        data.userId,
        data.bucket,
        data.key,
      );
      return {
        found: true,
        fileId: file.id,
        mimeType: file.mimeType,
        size: Number(file.size),
        etag: file.etag || `"${file.id}"`,
        lastModified: file.createdAt.toUTCString(),
      };
    } catch {
      return {
        found: false,
        fileId: '',
        mimeType: '',
        size: 0,
        etag: '',
        lastModified: '',
      };
    }
  }

  @GrpcMethod('CoreService', 'PrepareS3Put')
  prepareS3Put(data: {
    userId: string;
    bucket: string;
    key: string;
    mimeType: string;
    contentLength: number;
  }) {
    return handlePrepareS3Put(
      {
        prisma: this.prisma,
        s3Service: this.s3Service,
        cryptoService: this.cryptoService,
        logger: this.logger,
      },
      data,
    );
  }

  @GrpcMethod('CoreService', 'ReportS3PutComplete')
  reportS3PutComplete(data: {
    fileId: string;
    telegramFileId: string;
    telegramMessageId: number;
    botId: number;
    encryptionIv: string;
    size: number;
    etag: string;
    isChunked: boolean;
    totalChunks: number;
  }) {
    return handleReportS3PutComplete(this.prisma, this.logger, data);
  }

  @GrpcMethod('CoreService', 'VerifyFolderShare')
  async verifyFolderShare(data: { shareToken: string; fileId: string }) {
    const rootSharedFolder = await this.prisma.folder.findFirst({
      where: { shareToken: data.shareToken, deletedAt: null },
    });
    if (!rootSharedFolder) return { isValid: false };

    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: data.fileId, deletedAt: null },
    });
    if (!fileRecord || !fileRecord.folderId) return { isValid: false };

    const isValid = await this.folderService.isDescendantOf(
      fileRecord.folderId,
      rootSharedFolder.id,
    );
    return { isValid };
  }

  @GrpcMethod('CoreService', 'BatchCheckChunkStatus')
  batchCheckChunkStatus() {
    return { entries: [] };
  }

  @GrpcMethod('CoreService', 'ReportUploadFailed')
  async reportUploadFailed(data: {
    fileId: string;
    chunkIndex: number;
    reason: string;
    isChunk: boolean;
  }) {
    this.logger.warn(
      `File ${data.fileId} chunk ${data.chunkIndex} failed on Transfer Node: ${data.reason}`,
    );
    await this.prisma.fileRecord.updateMany({
      where: { id: data.fileId },
      data: { status: 'buffer_failed' },
    });
    return {};
  }

  @GrpcMethod('CoreService', 'ReportBandwidthUsage')
  async reportBandwidthUsage(data: {
    entries: Array<{
      userId: string;
      fileId: string;
      actualBytes: number;
      countDownload: boolean;
    }>;
  }) {
    if (!data.entries || data.entries.length === 0) return {};

    const entries = data.entries.map((e) => ({
      userId: e.userId ?? '',
      fileId: e.fileId ?? '',
      actualBytes: BigInt(e.actualBytes ?? 0),
      countDownload: e.countDownload ?? false,
    }));

    await this.bandwidthLockService.reconcileFromReport(entries);
    return {};
  }

  @GrpcMethod('CoreService', 'GetBandwidthQuota')
  async getBandwidthQuota(data: {
    userId?: string;
    ip?: string;
    fileId?: string;
  }) {
    const snap = await this.bandwidthLockService.getQuotaSnapshot(
      data.userId ?? '',
      data.ip ?? '',
      data.fileId ?? '',
    );
    return {
      dailyUsed: Number(snap.dailyUsed),
      dailyLimit: Number(snap.dailyLimit ?? 0n),
      lastReset: snap.lastReset.toISOString(),
      isGuest: snap.isGuest,
      fileDownloads24h: snap.file?.downloads24h ?? 0,
      fileDownloadLimit24h: snap.file?.downloadLimit24h ?? 0,
      fileBandwidthUsed24h: Number(snap.file?.bandwidthUsed24h ?? 0n),
      fileBandwidthLimit24h: Number(snap.file?.bandwidthLimit24h ?? 0n),
      fileLastDownloadReset: (
        snap.file?.lastDownloadReset ?? snap.lastReset
      ).toISOString(),
    };
  }

  @GrpcMethod('CoreService', 'GetSystemSettings')
  async getSystemSettings(data: { keys?: string[] }) {
    const where =
      data.keys && data.keys.length > 0
        ? { key: { in: data.keys } }
        : undefined;
    const rows = await this.prisma.systemSetting.findMany({ where });
    const settings: Record<string, string> = {};
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    return { settings };
  }

  @GrpcMethod('CoreService', 'ReportDeleteSuccess')
  async reportDeleteSuccess(data: { fileId: string }) {
    await this.prisma.fileRecord
      .updateMany({
        where: { id: data.fileId },
        data: { telegram_deleted: true, telegram_delete_failed: false },
      })
      .catch((err: unknown) => {
        this.logger.error(
          `Failed to update telegram_deleted for file ${data.fileId}`,
          err,
        );
      });
    return {};
  }

  @GrpcMethod('CoreService', 'ReportDeleteFailed')
  async reportDeleteFailed(data: { fileId: string; reason: string }) {
    try {
      const result = await this.prisma.fileRecord.updateMany({
        where: { id: data.fileId },
        data: { telegram_delete_failed: true },
      });
      this.logger.warn(
        result.count === 0
          ? `Telegram deletion failed after file ${data.fileId} was removed: ${data.reason}`
          : `Failed to delete file ${data.fileId} from Telegram: ${data.reason}`,
      );
    } catch (err) {
      this.logger.error(
        `Failed to update telegram_delete_failed for file ${data.fileId}`,
        err,
      );
    }
    return {};
  }

  @GrpcMethod('CoreService', 'ReportFileCorrupted')
  reportFileCorrupted() {
    return {};
  }

  @GrpcMethod('CoreService', 'CollectZipEntries')
  async collectZipEntries(data: { jobId: string }) {
    const entries = await this.downloadZipService.collectEntries(data.jobId);
    return {
      entries: entries.map((e) => ({
        fileRecordId: e.fileRecordId,
        relativePath: e.relativePath,
        size: Number(e.size),
      })),
    };
  }

  @GrpcMethod('CoreService', 'ReportZipProgress')
  async reportZipProgress(data: { jobId: string; processedFiles: number }) {
    await this.downloadZipService.reportProgress(
      data.jobId,
      data.processedFiles ?? 0,
    );
    return {};
  }

  @GrpcMethod('CoreService', 'GetZipJob')
  async getZipJob(data: { jobId: string }) {
    const info = await this.downloadZipService.getServeInfo(data.jobId);
    return {
      found: info.found,
      status: info.status,
      createdAt: info.createdAt,
      expiresAt: info.expiresAt,
      parts: info.parts.map((p) => ({
        key: p.key,
        size: Number(p.size),
        index: p.index,
      })),
    };
  }

  @GrpcMethod('CoreService', 'ReportZipReady')
  async reportZipReady(data: {
    jobId: string;
    parts: Array<{ key: string; size: number; index: number }>;
    totalSize: number;
    streaming: boolean;
  }) {
    await this.downloadZipService.markReady(
      data.jobId,
      data.parts || [],
      data.totalSize ?? 0,
    );
    this.logger.log(
      `ZIP ready (assembled by Transfer Node): jobId=${data.jobId}, parts=${(data.parts || []).length}`,
    );
    return {};
  }

  @GrpcMethod('CoreService', 'ReportZipFailed')
  async reportZipFailed(data: { jobId: string; reason: string }) {
    await this.downloadZipService.markFailed(
      data.jobId,
      data.reason || 'unknown',
    );
    this.logger.warn(
      `ZIP failed (reported by Transfer Node): jobId=${data.jobId}, reason=${data.reason}`,
    );
    return {};
  }

  @GrpcMethod('CoreService', 'ReportBotUnauthorized')
  async reportBotUnauthorized(data: { botId: number | string }) {
    if (this.botVaultService && data.botId) {
      await this.botVaultService.markBotUnauthorized(data.botId);
    }
    return {};
  }

  @GrpcMethod('CoreService', 'ReportEmergencyCleanup')
  reportEmergencyCleanup() {
    return {};
  }

  @GrpcMethod('CoreService', 'CheckDiskSpace')
  checkDiskSpace() {
    return { freeBytes: 0, totalBytes: 0, usagePercent: 0 };
  }

  @GrpcMethod('CoreService', 'ReportCronStats')
  reportCronStats() {
    return {};
  }
}
