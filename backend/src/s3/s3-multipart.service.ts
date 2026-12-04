import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { escapeXml } from '../common/utils/xml';
import { CryptoService } from '../crypto/crypto.service';
import { FileLifecycleService } from '../file/file-lifecycle.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  parseMultipartManifest,
  validateMultipartManifest,
  type CompletedS3Part,
} from './s3-multipart-manifest.util';
import { S3Service } from './s3.service';

export interface PrepareUploadPartResult {
  alreadyUploaded: boolean;
  existingEtag: string;
  existingSize: number;
  fileId: string;
  chunkIndex: number;
  encryptedKey: string;
  isEncrypted: boolean;
}

export interface RecordPartCompleteInput {
  uploadId: string;
  partNumber: number;
  chunkIndex?: number;
  size: number;
  telegramFileId: string;
  telegramMessageId: number;
  botId: number | bigint | string;
  encryptionIv: string;
  etag: string;
}

/**
 * Pure Control-Plane S3 Multipart Service.
 *
 * Binary part ingestion (`UploadPart`) runs on Go Transfer Nodes via
 * `PrepareS3UploadPart` + `ReportS3PartComplete`. This service owns metadata,
 * manifest validation, ETag assembly, and XML serialization with zero
 * `TelegramService` dependency.
 */
@Injectable()
export class S3MultipartService {
  private readonly logger = new Logger(S3MultipartService.name);
  private readonly SENTINEL_TOTAL_CHUNKS = 10_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cryptoService: CryptoService,
    private readonly s3Service: S3Service,
    @Optional() private readonly fileLifecycleService?: FileLifecycleService,
  ) {}

  async createMultipartUpload(
    userId: string,
    bucket: string,
    key: string,
    contentType: string,
  ): Promise<{ uploadId: string }> {
    this.logger.log(
      `S3 CreateMultipartUpload: s3://${bucket}/${key} (userId: ${userId})`,
    );

    const filename = key.split('/').pop() || key;
    const { folderId } = await this.s3Service.resolveKey(
      userId,
      bucket,
      key,
      true,
    );

    const dek = this.cryptoService.generateFileKey();
    const iv = this.cryptoService.generateIv();
    const encryptedKey = this.cryptoService.encryptKey(dek);

    const record = await this.prisma.fileRecord.create({
      data: {
        filename,
        size: 0,
        mimeType: contentType || 'application/octet-stream',
        isChunked: true,
        totalChunks: this.SENTINEL_TOTAL_CHUNKS,
        status: 'uploading',
        isEncrypted: true,
        encryptionAlgo: 'aes-256-ctr',
        encryptionIv: iv.toString('hex'),
        encryptedKey,
        folderId: folderId || null,
        userId,
      },
    });

    this.logger.log(
      `S3 Multipart initiated: uploadId=${record.id}, s3://${bucket}/${key}`,
    );
    return { uploadId: record.id };
  }

  async prepareUploadPart(
    uploadId: string,
    partNumber: number,
    userId: string,
  ): Promise<PrepareUploadPartResult> {
    if (partNumber < 1 || partNumber > 10_000) {
      throw new BadRequestException(
        `Invalid part number ${partNumber}. Must be 1-10000.`,
      );
    }

    const chunkIndex = partNumber - 1;
    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: uploadId, userId, status: 'uploading', deletedAt: null },
    });
    if (!fileRecord) {
      throw new NotFoundException(`NoSuchUpload: uploadId=${uploadId}`);
    }

    await this.prisma.fileRecord.update({
      where: { id: uploadId },
      data: { updatedAt: new Date() },
    });

    const existing = await this.prisma.fileChunk.findUnique({
      where: { fileId_chunkIndex: { fileId: uploadId, chunkIndex } },
    });
    if (existing && existing.telegramFileId) {
      const storedEtag =
        existing.etag ||
        `"${crypto.createHash('md5').update(String(chunkIndex)).digest('hex')}"`;
      return {
        alreadyUploaded: true,
        existingEtag: storedEtag,
        existingSize: existing.size,
        fileId: uploadId,
        chunkIndex,
        encryptedKey: '',
        isEncrypted: false,
      };
    }

    return {
      alreadyUploaded: false,
      existingEtag: '',
      existingSize: 0,
      fileId: uploadId,
      chunkIndex,
      encryptedKey: fileRecord.encryptedKey || '',
      isEncrypted: fileRecord.isEncrypted,
    };
  }

  async recordPartComplete(input: RecordPartCompleteInput): Promise<void> {
    const chunkIndex =
      input.chunkIndex !== undefined && input.chunkIndex >= 0
        ? input.chunkIndex
        : input.partNumber - 1;
    const normalizedEtag = input.etag.startsWith('"')
      ? input.etag
      : `"${input.etag}"`;

    await this.prisma.fileChunk.upsert({
      where: {
        fileId_chunkIndex: {
          fileId: input.uploadId,
          chunkIndex,
        },
      },
      update: {
        size: input.size,
        telegramFileId: input.telegramFileId,
        telegramMessageId: input.telegramMessageId,
        botId: BigInt(input.botId),
        encryptionIv: input.encryptionIv,
        etag: normalizedEtag,
        status: 'complete',
        tempStorageKey: null,
        bufferNodeId: null,
      },
      create: {
        fileId: input.uploadId,
        chunkIndex,
        size: input.size,
        telegramFileId: input.telegramFileId,
        telegramMessageId: input.telegramMessageId,
        botId: BigInt(input.botId),
        encryptionIv: input.encryptionIv,
        etag: normalizedEtag,
        status: 'complete',
        tempStorageKey: null,
        bufferNodeId: null,
      },
    });

    this.logger.log(
      `S3 UploadPart recorded complete: uploadId=${input.uploadId}, part=${input.partNumber}, size=${input.size}, etag=${normalizedEtag}`,
    );
  }

  async completeMultipartUpload(
    uploadId: string,
    userId: string,
    bucket: string,
    key: string,
    declaredParts: CompletedS3Part[],
  ): Promise<{ location: string; etag: string }> {
    this.logger.log(
      `S3 CompleteMultipartUpload: uploadId=${uploadId}, declaredParts=${declaredParts.length}`,
    );

    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: uploadId, userId },
      include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
    });
    if (!fileRecord) {
      throw new NotFoundException(`NoSuchUpload: uploadId=${uploadId}`);
    }

    const target = await this.s3Service.resolveKey(userId, bucket, key, false);
    if (
      fileRecord.deletedAt ||
      fileRecord.folderId !== target.folderId ||
      fileRecord.filename !== target.filename
    ) {
      throw new NotFoundException('NoSuchUpload');
    }

    validateMultipartManifest(declaredParts, fileRecord.chunks);

    if (fileRecord.status === 'complete') {
      const storedEtag = fileRecord.etag || `"${uploadId}"`;
      return { location: `/${uploadId}`, etag: storedEtag };
    }

    const uploadedCount = fileRecord.chunks.length;
    const totalSize = fileRecord.chunks.reduce(
      (sum: bigint, c) => sum + BigInt(c.size),
      0n,
    );

    const partMd5Buffers = fileRecord.chunks.map((c) => {
      const hexMd5 = (c.etag || '').replace(/"/g, '');
      if (!hexMd5 || hexMd5.length !== 32) {
        return crypto.createHash('md5').update(String(c.chunkIndex)).digest();
      }
      return Buffer.from(hexMd5, 'hex');
    });
    const multipartMd5 = crypto
      .createHash('md5')
      .update(Buffer.concat(partMd5Buffers))
      .digest('hex');
    const finalEtag = `"${multipartMd5}-${uploadedCount}"`;

    const existingRecords = await this.s3Service.findObjectRecords(
      userId,
      bucket,
      key,
    );
    const replacedRecordIds = existingRecords
      .map((f) => f.id)
      .filter((id) => id !== uploadId);

    await this.prisma.$transaction(async (tx) => {
      await tx.fileRecord.update({
        where: { id: uploadId },
        data: {
          status: 'complete',
          totalChunks: uploadedCount,
          size: totalSize,
          etag: finalEtag,
          bufferNodeId: null,
          tempStorageKey: null,
        },
      });

      await tx.user.update({
        where: { id: userId },
        data: { usedSpace: { increment: totalSize } },
      });

      if (replacedRecordIds.length > 0) {
        await tx.fileRecord.updateMany({
          where: {
            id: { in: replacedRecordIds },
            userId,
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }
    });

    this.logger.log(
      `S3 CompleteMultipartUpload done: uploadId=${uploadId}, parts=${uploadedCount}, size=${totalSize}, ETag=${finalEtag}`,
    );
    return { location: `/${uploadId}`, etag: finalEtag };
  }

  async abortMultipartUpload(uploadId: string, userId: string): Promise<void> {
    this.logger.log(`S3 AbortMultipartUpload: uploadId=${uploadId}`);

    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: uploadId, userId },
      include: { chunks: true },
    });
    if (!fileRecord) return;

    if (fileRecord.status === 'complete') {
      throw new BadRequestException(
        'Cannot abort a completed upload. Use DeleteObject instead.',
      );
    }

    if (this.fileLifecycleService) {
      await this.fileLifecycleService.purgeFilesFromTelegram([fileRecord]);
      await this.fileLifecycleService.purgeTempFiles([fileRecord]);
    }

    await this.prisma.fileRecord.delete({ where: { id: uploadId } });
    this.logger.log(
      `S3 AbortMultipartUpload done: uploadId=${uploadId}, cleaned ${fileRecord.chunks.length} part(s)`,
    );
  }

  async listParts(
    uploadId: string,
    userId: string,
  ): Promise<Array<{ partNumber: number; size: number; etag: string }>> {
    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: uploadId, userId },
      include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
    });
    if (!fileRecord) {
      throw new NotFoundException(`NoSuchUpload: uploadId=${uploadId}`);
    }

    return fileRecord.chunks.map((c) => ({
      partNumber: c.chunkIndex + 1,
      size: c.size,
      etag:
        c.etag ||
        `"${crypto.createHash('md5').update(String(c.chunkIndex)).digest('hex')}"`,
    }));
  }

  buildInitiateMultipartUploadXml(
    bucket: string,
    key: string,
    uploadId: string,
  ): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${escapeXml(bucket)}</Bucket>
  <Key>${escapeXml(key)}</Key>
  <UploadId>${escapeXml(uploadId)}</UploadId>
</InitiateMultipartUploadResult>`;
  }

  buildCompleteMultipartUploadXml(
    bucket: string,
    key: string,
    location: string,
    etag: string,
  ): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Location>${escapeXml(location)}</Location>
  <Bucket>${escapeXml(bucket)}</Bucket>
  <Key>${escapeXml(key)}</Key>
  <ETag>${escapeXml(etag)}</ETag>
</CompleteMultipartUploadResult>`;
  }

  buildListPartsXml(
    bucket: string,
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; size: number; etag: string }>,
  ): string {
    const partsXml = parts
      .map(
        (p) => `
  <Part>
    <PartNumber>${p.partNumber}</PartNumber>
    <Size>${p.size}</Size>
    <ETag>${escapeXml(p.etag)}</ETag>
  </Part>`,
      )
      .join('');

    return `<?xml version="1.0" encoding="UTF-8"?>
<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${escapeXml(bucket)}</Bucket>
  <Key>${escapeXml(key)}</Key>
  <UploadId>${escapeXml(uploadId)}</UploadId>
  <IsTruncated>false</IsTruncated>${partsXml}
</ListPartsResult>`;
  }

  parseCompleteMultipartXml(body: string): CompletedS3Part[] {
    return parseMultipartManifest(body);
  }
}
