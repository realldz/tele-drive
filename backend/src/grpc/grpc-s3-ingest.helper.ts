import type { Logger } from '@nestjs/common';
import type { FileRecord } from '@prisma/client';
import { resolveMimeType } from '../common/utils/resolve-mime-type';
import type { CryptoService } from '../crypto/crypto.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { S3Service } from '../s3/s3.service';

export function assertNoActiveKeyConflict(err: unknown, logger: Logger): never {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  ) {
    logger.warn(
      'gRPC PrepareS3Put rejected duplicate active FileRecord (unique constraint)',
    );
    const conflict = new Error(
      'An object with this key already exists. Overwrite the existing object or delete it first.',
    ) as Error & { status: number; code: string };
    conflict.status = 409;
    conflict.code = 'Conflict';
    throw conflict;
  }
  throw err instanceof Error ? err : new Error(String(err));
}

export async function handlePrepareS3Put(
  deps: {
    prisma: PrismaService;
    s3Service: S3Service;
    cryptoService: CryptoService;
    logger: Logger;
  },
  data: {
    userId: string;
    bucket: string;
    key: string;
    mimeType: string;
    contentLength: number;
  },
) {
  const { prisma, s3Service, cryptoService, logger } = deps;

  if (data.key.endsWith('/')) {
    const folderId = await s3Service.resolveKeyAsFolder(
      data.userId,
      data.bucket,
      data.key,
    );
    logger.log(
      `gRPC PrepareS3Put folder marker: userId=${data.userId} bucket=${data.bucket} key=${data.key}`,
    );
    return {
      fileId: '',
      folderId,
      encryptedKey: '',
      isEncrypted: false,
      isEmptyObject: false,
    };
  }

  const filename = data.key.split('/').pop() || data.key;

  if (!data.contentLength || data.contentLength <= 0) {
    const { folderId } = await s3Service.resolveKey(
      data.userId,
      data.bucket,
      data.key,
      true,
    );
    const emptyRecord = await prisma.$transaction(async (tx) => {
      let created: FileRecord;
      try {
        created = await tx.fileRecord.create({
          data: {
            filename,
            size: 0n,
            mimeType: resolveMimeType(filename, data.mimeType),
            status: 'complete',
            etag: '"d41d8cd98f00b204e9800998ecf8427e"',
            isEncrypted: false,
            folderId: folderId || null,
            userId: data.userId,
          },
        });
      } catch (err) {
        assertNoActiveKeyConflict(err, logger);
      }

      const stale = await tx.fileRecord.findMany({
        where: {
          userId: data.userId,
          folderId: folderId || null,
          filename,
          id: { not: created.id },
          deletedAt: null,
        },
        select: { id: true, size: true, status: true },
      });
      if (stale.length > 0) {
        await tx.fileRecord.updateMany({
          where: { id: { in: stale.map((f) => f.id) } },
          data: { deletedAt: new Date() },
        });
        const reclaimed = stale.reduce(
          (sum, f) => (f.status === 'complete' ? sum + f.size : sum),
          0n,
        );
        if (reclaimed > 0n) {
          await tx.$executeRaw`
            UPDATE "User"
            SET "usedSpace" = GREATEST(0::bigint, "usedSpace" - ${reclaimed}::bigint)
            WHERE id = ${data.userId}
          `;
        }
        logger.log(
          `gRPC PrepareS3Put empty object overwrite: moved ${stale.length} prior version(s) to trash for key=${data.key}, reclaiming ${reclaimed} bytes`,
        );
      }
      return created;
    });

    logger.log(
      `gRPC PrepareS3Put empty object: userId=${data.userId} bucket=${data.bucket} key=${data.key} fileId=${emptyRecord.id} (0 bytes)`,
    );
    return {
      fileId: '',
      folderId: folderId || '',
      encryptedKey: '',
      isEncrypted: false,
      isEmptyObject: true,
    };
  }

  const { folderId } = await s3Service.resolveKey(
    data.userId,
    data.bucket,
    data.key,
    true,
  );

  const encryptedKey = cryptoService.encryptKey(
    cryptoService.generateFileKey(),
  );
  let fileRecord: FileRecord;
  try {
    fileRecord = await prisma.fileRecord.create({
      data: {
        filename,
        size: BigInt(data.contentLength),
        mimeType: resolveMimeType(filename, data.mimeType),
        status: 'uploading',
        isEncrypted: true,
        encryptionAlgo: 'aes-256-ctr',
        encryptedKey,
        folderId: folderId || null,
        userId: data.userId,
      },
    });
  } catch (err) {
    assertNoActiveKeyConflict(err, logger);
  }

  logger.log(
    `gRPC PrepareS3Put: userId=${data.userId} bucket=${data.bucket} key=${data.key} fileId=${fileRecord.id} (${data.contentLength} bytes)`,
  );
  return {
    fileId: fileRecord.id,
    folderId: folderId || '',
    encryptedKey,
    isEncrypted: true,
  };
}

export async function handleReportS3PutComplete(
  prisma: PrismaService,
  logger: Logger,
  data: {
    fileId: string;
    telegramFileId: string;
    telegramMessageId: number;
    botId: number;
    encryptionIv: string;
    size: number;
    etag: string;
    isChunked: boolean;
    totalChunks: number;
  },
) {
  const record = await prisma.fileRecord.findUnique({
    where: { id: data.fileId },
  });
  if (!record) {
    logger.warn(
      `gRPC ReportS3PutComplete: file record ${data.fileId} not found`,
    );
    return {};
  }
  if (record.status === 'complete') {
    return {};
  }

  await prisma.$transaction(async (tx) => {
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
        size: BigInt(data.size),
        isChunked: data.isChunked,
        totalChunks: data.totalChunks,
        tempStorageKey: null,
        bufferNodeId: null,
      },
    });

    let reclaimed = 0n;
    if (record.filename) {
      const stale = await tx.fileRecord.findMany({
        where: {
          userId: record.userId,
          folderId: record.folderId,
          filename: record.filename,
          id: { not: record.id },
          deletedAt: null,
        },
        select: { id: true, size: true, status: true },
      });
      if (stale.length > 0) {
        await tx.fileRecord.updateMany({
          where: { id: { in: stale.map((f) => f.id) } },
          data: { deletedAt: new Date() },
        });
        reclaimed = stale.reduce(
          (sum, f) => (f.status === 'complete' ? sum + f.size : sum),
          0n,
        );
      }
    }

    await tx.user.update({
      where: { id: record.userId },
      data: { usedSpace: { increment: BigInt(data.size) } },
    });

    if (reclaimed > 0n) {
      await tx.$executeRaw`
        UPDATE "User"
        SET "usedSpace" = GREATEST(0::bigint, "usedSpace" - ${reclaimed}::bigint)
        WHERE id = ${record.userId}
      `;
    }
  });

  logger.log(
    `gRPC ReportS3PutComplete: "${record.filename}" finalized (${data.size} bytes, fileId=${data.fileId})`,
  );
  return {};
}
