import { Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import type { FileLifecycleService } from '../file/file-lifecycle.service';
import type { PrismaService } from '../prisma/prisma.service';
import { S3_STATUS_MAP, splitS3ErrorCode } from './s3-error.util';
import type { S3Service } from './s3.service';
import type { S3ControlResponseOutput } from './s3-control-op.service';

export function normalizeS3Headers(
  raw?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

export function buildS3BaseHeaders(requestId?: string): Record<string, string> {
  return {
    'x-amz-request-id':
      requestId || crypto.randomBytes(8).toString('hex').toUpperCase(),
    'x-amz-id-2': crypto.randomBytes(16).toString('base64'),
  };
}

export function s3BodyToString(body?: Buffer | Uint8Array | string): string {
  if (!body) return '';
  if (typeof body === 'string') return body;
  return Buffer.from(body).toString('utf8');
}

export function safeS3BucketLocation(bucket: string): string {
  const trimmed = (bucket || '').replace(/^[/\\]+/, '').trim();
  if (!trimmed || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed)) {
    return '/';
  }
  return `/${trimmed}`;
}

export function buildS3XmlOk(
  headers: Record<string, string>,
  xml: string,
): S3ControlResponseOutput {
  return {
    statusCode: 200,
    headers: { ...headers, 'Content-Type': 'application/xml' },
    body: Buffer.from(xml, 'utf8'),
  };
}

export function buildS3XmlError(
  s3Service: S3Service,
  headers: Record<string, string>,
  statusCode: number,
  code: string,
  message: string,
): S3ControlResponseOutput {
  return {
    statusCode,
    headers: { ...headers, 'Content-Type': 'application/xml' },
    body: Buffer.from(s3Service.buildErrorXml(code, message), 'utf8'),
  };
}

export function mapExceptionToS3ControlError(
  s3Service: S3Service,
  headers: Record<string, string>,
  err: unknown,
): S3ControlResponseOutput {
  const asRecord =
    typeof err === 'object' && err !== null
      ? (err as Record<string, unknown>)
      : undefined;
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof asRecord?.message === 'string'
        ? asRecord.message
        : '';
  const explicitStatus = asRecord?.status;
  const { code, message } = splitS3ErrorCode(rawMessage, S3_STATUS_MAP);
  const resolvedCode = code || 'InternalError';
  const resolvedStatus =
    typeof explicitStatus === 'number'
      ? explicitStatus
      : S3_STATUS_MAP[resolvedCode] || 500;
  return buildS3XmlError(
    s3Service,
    headers,
    resolvedStatus,
    resolvedCode,
    message || 'An internal error occurred.',
  );
}

export async function deleteSingleS3Key(params: {
  prisma: PrismaService;
  s3Service: S3Service;
  fileLifecycleService?: FileLifecycleService;
  userId: string;
  bucket: string;
  key: string;
}): Promise<void> {
  const { prisma, s3Service, fileLifecycleService, userId, bucket, key } =
    params;
  if (key.endsWith('/')) {
    await s3Service.deleteFolderMarker(userId, bucket, key);
    return;
  }
  const file = await s3Service.findObject(userId, bucket, key);
  if (fileLifecycleService) {
    await fileLifecycleService.delete(file.id, userId);
  } else {
    await prisma.fileRecord.delete({ where: { id: file.id } });
  }
  await s3Service.cleanupEmptyFolders(userId, file.folderId);
}

export async function executeBatchDeleteS3Objects(params: {
  prisma: PrismaService;
  s3Service: S3Service;
  fileLifecycleService?: FileLifecycleService;
  userId: string;
  bucket: string;
  bodyStr: string;
  baseHeaders: Record<string, string>;
}): Promise<S3ControlResponseOutput> {
  const {
    prisma,
    s3Service,
    fileLifecycleService,
    userId,
    bucket,
    bodyStr,
    baseHeaders,
  } = params;
  const { quiet, keys } = s3Service.parseDeleteObjectsXml(bodyStr);
  const deleted: Array<{ key: string }> = [];
  const errors: Array<{ key: string; code: string; message: string }> = [];

  for (const k of keys) {
    try {
      await deleteSingleS3Key({
        prisma,
        s3Service,
        fileLifecycleService,
        userId,
        bucket,
        key: k,
      });
      deleted.push({ key: k });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const status = (err as { status?: number }).status;
      if (status === 404 || message.startsWith('NoSuchKey')) {
        deleted.push({ key: k });
      } else {
        errors.push({
          key: k,
          code: message || 'InternalError',
          message: message || 'An internal error occurred.',
        });
      }
    }
  }

  const xml = s3Service.buildDeleteResultXml(deleted, errors, quiet);
  return buildS3XmlOk(baseHeaders, xml);
}

function buildCopyResultXml(lastModified: Date, etag: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <LastModified>${lastModified.toISOString()}</LastModified>
  <ETag>${etag}</ETag>
</CopyObjectResult>`;
}

export async function executeS3CopyObject(params: {
  prisma: PrismaService;
  s3Service: S3Service;
  logger: Logger;
  userId: string;
  destBucket: string;
  destKey: string;
  copySource: string;
  baseHeaders: Record<string, string>;
}): Promise<S3ControlResponseOutput> {
  const {
    prisma,
    s3Service,
    logger,
    userId,
    destBucket,
    destKey,
    copySource,
    baseHeaders,
  } = params;
  const cleanSource = copySource.startsWith('/')
    ? copySource.slice(1)
    : copySource;
  const slashIdx = cleanSource.indexOf('/');
  if (slashIdx === -1) {
    return buildS3XmlError(
      s3Service,
      baseHeaders,
      400,
      'InvalidArgument',
      'InvalidArgument',
    );
  }

  const sourceBucket = cleanSource.slice(0, slashIdx);
  const sourceKey = cleanSource.slice(slashIdx + 1);

  if (sourceBucket === destBucket && sourceKey === destKey) {
    const file = await s3Service.findObject(userId, sourceBucket, sourceKey);
    const etag = file.etag || `"${file.id}"`;
    return buildS3XmlOk(
      { ...baseHeaders, ETag: etag },
      buildCopyResultXml(file.createdAt, etag),
    );
  }

  const sourceFile = await s3Service.findObject(
    userId,
    sourceBucket,
    sourceKey,
  );
  const sourceChunks = sourceFile.isChunked
    ? await prisma.fileChunk.findMany({
        where: { fileId: sourceFile.id },
        orderBy: { chunkIndex: 'asc' },
      })
    : [];

  const { folderId } = await s3Service.resolveKey(
    userId,
    destBucket,
    destKey,
    true,
  );
  const filename = destKey.split('/').pop() || destKey;
  const inheritedEtag = sourceFile.etag || `"${sourceFile.id}"`;

  const created = await prisma.$transaction(async (tx) => {
    const rec = await tx.fileRecord.create({
      data: {
        filename,
        size: sourceFile.size,
        mimeType: sourceFile.mimeType,
        telegramFileId: sourceFile.telegramFileId,
        telegramMessageId: sourceFile.telegramMessageId,
        botId: sourceFile.botId,
        isChunked: sourceFile.isChunked,
        totalChunks: sourceFile.totalChunks,
        status: 'complete',
        isEncrypted: sourceFile.isEncrypted,
        encryptionAlgo: sourceFile.encryptionAlgo,
        encryptionIv: sourceFile.encryptionIv,
        encryptedKey: sourceFile.encryptedKey,
        etag: inheritedEtag,
        folderId: folderId || null,
        userId,
      },
    });
    if (sourceChunks.length > 0) {
      await tx.fileChunk.createMany({
        data: sourceChunks.map((c) => ({
          fileId: rec.id,
          chunkIndex: c.chunkIndex,
          size: c.size,
          telegramFileId: c.telegramFileId,
          telegramMessageId: c.telegramMessageId,
          botId: c.botId,
          encryptionIv: c.encryptionIv,
          etag: c.etag,
          status: 'complete',
        })),
      });
    }
    await tx.user.update({
      where: { id: userId },
      data: { usedSpace: { increment: sourceFile.size } },
    });
    return rec;
  });

  logger.log(
    `S3 CopyObject: s3://${sourceBucket}/${sourceKey} -> s3://${destBucket}/${destKey} (userId=${userId})`,
  );
  return buildS3XmlOk(
    { ...baseHeaders, ETag: inheritedEtag },
    buildCopyResultXml(created.createdAt, inheritedEtag),
  );
}
