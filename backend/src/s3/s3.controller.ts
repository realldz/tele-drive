import {
  Controller,
  Delete,
  Get,
  Head,
  Logger,
  Param,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import * as crypto from 'crypto';
import type { Response } from 'express';
import { Readable } from 'stream';
import { Public } from '../auth/public.decorator';
import type { S3AuthenticatedRequest } from '../common/types/request';
import { resolveMimeType } from '../common/utils/resolve-mime-type';
import { FileLifecycleService } from '../file/file-lifecycle.service';
import { PrismaService } from '../prisma/prisma.service';
import { S3AuthGuard } from './s3-auth.guard';
import { S3_STATUS_MAP, splitS3ErrorCode } from './s3-error.util';
import { parseMaxKeys, resolveListStartAfter } from './s3-list-pagination.util';
import { S3MultipartService } from './s3-multipart.service';
import { wrapRequestStream } from './s3-stream.utils';
import { S3Service } from './s3.service';

const RETRYABLE_UPSTREAM_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
]);

function isRetryableUpstreamError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code =
    'code' in err && typeof err.code === 'string'
      ? err.code
      : 'cause' in err &&
          err.cause &&
          typeof err.cause === 'object' &&
          'code' in err.cause &&
          typeof err.cause.code === 'string'
        ? err.cause.code
        : undefined;
  if (code && RETRYABLE_UPSTREAM_CODES.has(code)) return true;

  const message =
    'message' in err && typeof err.message === 'string' ? err.message : '';
  const normalized = message.toLowerCase();
  return (
    normalized.includes('socket hang up') ||
    normalized.includes('fetch failed') ||
    normalized.includes('terminated') ||
    normalized.includes('econnreset')
  );
}

/**
 * S3Controller — Control-Plane S3 Metadata & Multipart Manifest Gateway.
 *
 * Binary object I/O (`GetObject`, `PutObject`, `UploadPart`) lives exclusively
 * on Go Transfer Nodes (edge S3 router). This controller handles bucket/object
 * metadata operations when `/s3/*` control requests hit Core directly.
 */
@Public()
@SkipThrottle()
@Controller({ path: 's3', version: VERSION_NEUTRAL })
export class S3Controller {
  private readonly logger = new Logger(S3Controller.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly s3Multipart: S3MultipartService,
    private readonly fileLifecycleService: FileLifecycleService,
    private readonly prisma: PrismaService,
  ) {}

  @UseGuards(S3AuthGuard)
  @Get()
  async listBuckets(@Req() req: S3AuthenticatedRequest, @Res() res: Response) {
    const userId = req.s3UserId as string;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { username: true },
    });
    const buckets = await this.s3Service.listBuckets(userId);
    const xml = this.s3Service.buildListBucketsXml(
      buckets.map((b) => ({ name: b.name, createdAt: b.createdAt })),
      user?.username || userId,
    );
    this.setRequestId(res);
    res.setHeader('Content-Type', 'application/xml');
    res.status(200).send(xml);
  }

  @UseGuards(S3AuthGuard)
  @Put(':bucket')
  async createBucket(
    @Param('bucket') bucket: string,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    await this.s3Service.createBucket(userId, bucket);
    this.setRequestId(res);
    res.setHeader('Location', this.safeBucketLocation(bucket));
    res.status(200).end();
  }

  @UseGuards(S3AuthGuard)
  @Head(':bucket')
  async headBucket(
    @Param('bucket') bucket: string,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const exists = await this.prisma.folder.findFirst({
      where: { userId, name: bucket, parentId: null, deletedAt: null },
      select: { id: true },
    });
    this.setRequestId(res);
    res.status(exists ? 200 : 404).end();
  }

  @UseGuards(S3AuthGuard)
  @Delete(':bucket')
  async deleteBucket(
    @Param('bucket') bucket: string,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    this.setRequestId(res);
    try {
      await this.s3Service.deleteBucket(userId, bucket);
      res.status(204).end();
    } catch (err: unknown) {
      this.sendS3Error(res, err);
    }
  }

  @UseGuards(S3AuthGuard)
  @Get(':bucket')
  async listObjects(
    @Param('bucket') bucket: string,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const unsupported = [
      'versions',
      'uploads',
      'location',
      'versioning',
      'acl',
      'policy',
      'cors',
      'lifecycle',
      'tagging',
      'encryption',
      'object-lock',
    ];
    if (unsupported.some((name) => name in req.query)) {
      this.setRequestId(res);
      return this.sendS3Error(res, { status: 501, message: 'NotImplemented' });
    }

    const prefix = this.qstr(req.query['prefix']);
    const delimiter = this.qstr(req.query['delimiter']);
    const encodingType = this.qstr(req.query['encoding-type']);
    const listVersion = this.qstr(req.query['list-type']) === '2' ? 2 : 1;
    const marker = this.qstr(req.query['marker']);
    const continuationToken = this.qstr(req.query['continuation-token']);
    const startAfterParam = this.qstr(req.query['start-after']);
    const maxKeys = parseMaxKeys(this.qstr(req.query['max-keys']));

    this.setRequestId(res);
    if (maxKeys === undefined) {
      return this.sendS3Error(res, { status: 400, message: 'InvalidArgument' });
    }

    let startAfter: string | undefined;
    try {
      startAfter = resolveListStartAfter(
        listVersion === 2 ? continuationToken : '',
        listVersion === 2 ? startAfterParam : marker,
      );
    } catch {
      return this.sendS3Error(res, { status: 400, message: 'InvalidArgument' });
    }

    try {
      const { objects, commonPrefixes, isTruncated, nextContinuationToken } =
        await this.s3Service.listObjects(
          userId,
          bucket,
          prefix,
          delimiter || undefined,
          maxKeys,
          startAfter,
        );
      const xml = this.s3Service.buildListObjectsV2Xml(
        bucket,
        objects,
        commonPrefixes,
        prefix,
        delimiter,
        maxKeys,
        isTruncated,
        encodingType,
        {
          ...(listVersion === 1 ? { listVersion, marker } : {}),
          nextContinuationToken,
          continuationToken: continuationToken || undefined,
          startAfter: startAfterParam || undefined,
        },
      );
      res.setHeader('Content-Type', 'application/xml');
      res.status(200).send(xml);
    } catch (err: unknown) {
      this.sendS3Error(res, err);
    }
  }

  @UseGuards(S3AuthGuard)
  @Post(':bucket')
  async handleBucketPost(
    @Param('bucket') bucket: string,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    this.setRequestId(res);

    if ('delete' in req.query) {
      try {
        const { stream } = wrapRequestStream(req);
        const bodyBuf = await this.readBody(stream);
        const { quiet, keys } = this.s3Service.parseDeleteObjectsXml(
          bodyBuf.toString('utf8'),
        );
        const deleted: Array<{ key: string }> = [];
        const errors: Array<{ key: string; code: string; message: string }> =
          [];

        for (const key of keys) {
          try {
            if (key.endsWith('/')) {
              await this.s3Service.deleteFolderMarker(userId, bucket, key);
              deleted.push({ key });
              continue;
            }
            const file = await this.s3Service.findObject(userId, bucket, key);
            await this.fileLifecycleService.delete(file.id, userId);
            await this.s3Service.cleanupEmptyFolders(userId, file.folderId);
            deleted.push({ key });
          } catch (err: unknown) {
            const status = (err as { status?: number }).status;
            const message = err instanceof Error ? err.message : String(err);
            if (status === 404 || message.startsWith('NoSuchKey')) {
              deleted.push({ key });
            } else {
              errors.push({
                key,
                code: message || 'InternalError',
                message: message || 'An internal error occurred.',
              });
            }
          }
        }
        const xml = this.s3Service.buildDeleteResultXml(deleted, errors, quiet);
        res.setHeader('Content-Type', 'application/xml');
        res.status(200).send(xml);
      } catch (err: unknown) {
        this.sendS3Error(res, err);
      }
      return;
    }

    res
      .status(400)
      .setHeader('Content-Type', 'application/xml')
      .send(
        this.s3Service.buildErrorXml(
          'InvalidRequest',
          'Unknown POST operation on bucket',
        ),
      );
  }

  @UseGuards(S3AuthGuard)
  @Put(':bucket/*key')
  async handlePut(
    @Param('bucket') bucket: string,
    @Param() params: Record<string, string>,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const key = this.getObjectKey(bucket, params, req);
    this.setRequestId(res);

    const rawCopySource = req.headers['x-amz-copy-source'] as
      | string
      | undefined;
    if (rawCopySource) {
      return this.doCopyObject(
        userId,
        bucket,
        key,
        decodeURIComponent(rawCopySource),
        res,
      );
    }

    this.logger.error(
      `S3 binary PUT reached NestJS control plane directly; route S3 traffic to Transfer Node edge. s3://${bucket}/${key}`,
    );
    return this.sendS3Error(res, {
      status: 500,
      message: 'InternalError: S3 binary I/O must be routed to Transfer Nodes.',
    });
  }

  @UseGuards(S3AuthGuard)
  @Post(':bucket/*key')
  async handlePost(
    @Param('bucket') bucket: string,
    @Param() params: Record<string, string>,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const key = this.getObjectKey(bucket, params, req);
    this.setRequestId(res);

    if ('uploads' in req.query) {
      const filename = key.split('/').pop() || key;
      const contentType = resolveMimeType(
        filename,
        req.headers['content-type'],
      );
      try {
        const { uploadId } = await this.s3Multipart.createMultipartUpload(
          userId,
          bucket,
          key,
          contentType,
        );
        res.setHeader('Content-Type', 'application/xml');
        res
          .status(200)
          .send(
            this.s3Multipart.buildInitiateMultipartUploadXml(
              bucket,
              key,
              uploadId,
            ),
          );
      } catch (err: unknown) {
        this.sendS3Error(res, err);
      }
      return;
    }

    const uploadId = this.qstr(req.query['uploadId']);
    if (uploadId) {
      try {
        const { stream: bodyStream } = wrapRequestStream(req);
        const bodyBuf = await this.readBody(bodyStream);
        const declaredParts = this.s3Multipart.parseCompleteMultipartXml(
          bodyBuf.toString('utf8'),
        );
        const { location, etag } =
          await this.s3Multipart.completeMultipartUpload(
            uploadId,
            userId,
            bucket,
            key,
            declaredParts,
          );
        res.setHeader('Content-Type', 'application/xml');
        res.setHeader('ETag', etag);
        res
          .status(200)
          .send(
            this.s3Multipart.buildCompleteMultipartUploadXml(
              bucket,
              key,
              location,
              etag,
            ),
          );
      } catch (err: unknown) {
        this.sendS3Error(res, err);
      }
      return;
    }

    res
      .status(400)
      .setHeader('Content-Type', 'application/xml')
      .send(
        this.s3Service.buildErrorXml(
          'InvalidRequest',
          'Unknown POST operation',
        ),
      );
  }

  @UseGuards(S3AuthGuard)
  @Head(':bucket/*key')
  async headObject(
    @Param('bucket') bucket: string,
    @Param() params: Record<string, string>,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const key = this.getObjectKey(bucket, params, req);
    this.setRequestId(res);

    try {
      const file = await this.s3Service.findObject(userId, bucket, key);
      res.setHeader(
        'Content-Type',
        file.mimeType || 'application/octet-stream',
      );
      res.setHeader('Content-Length', file.size.toString());
      res.setHeader('ETag', file.etag || `"${file.id}"`);
      res.setHeader('Last-Modified', file.createdAt.toUTCString());
      res.setHeader('Accept-Ranges', 'bytes');
      res.status(200).end();
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      res
        .status(status || 404)
        .setHeader('Content-Type', 'application/xml')
        .send(
          this.s3Service.buildErrorXml(
            'NoSuchKey',
            'The specified key does not exist.',
          ),
        );
    }
  }

  @UseGuards(S3AuthGuard)
  @Get(':bucket/*key')
  async handleGet(
    @Param('bucket') bucket: string,
    @Param() params: Record<string, string>,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const key = this.getObjectKey(bucket, params, req);
    this.setRequestId(res);

    const uploadId = this.qstr(req.query['uploadId']);
    if (uploadId) {
      try {
        const parts = await this.s3Multipart.listParts(uploadId, userId);
        res.setHeader('Content-Type', 'application/xml');
        res
          .status(200)
          .send(
            this.s3Multipart.buildListPartsXml(bucket, key, uploadId, parts),
          );
      } catch (err: unknown) {
        this.sendS3Error(res, err);
      }
      return;
    }

    this.logger.error(
      `S3 GetObject reached NestJS control plane directly; route S3 traffic to Transfer Node edge. s3://${bucket}/${key}`,
    );
    return this.sendS3Error(res, {
      status: 500,
      message: 'InternalError: S3 binary I/O must be routed to Transfer Nodes.',
    });
  }

  @UseGuards(S3AuthGuard)
  @Delete(':bucket/*key')
  async handleDelete(
    @Param('bucket') bucket: string,
    @Param() params: Record<string, string>,
    @Req() req: S3AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const userId = req.s3UserId as string;
    const key = this.getObjectKey(bucket, params, req);
    this.setRequestId(res);

    const uploadId = this.qstr(req.query['uploadId']);
    if (uploadId) {
      try {
        await this.s3Multipart.abortMultipartUpload(uploadId, userId);
        res.status(204).end();
      } catch (err: unknown) {
        this.sendS3Error(res, err);
      }
      return;
    }

    try {
      if (key.endsWith('/')) {
        await this.s3Service.deleteFolderMarker(userId, bucket, key);
        return res.status(204).end();
      }
      const file = await this.s3Service.findObject(userId, bucket, key);
      await this.fileLifecycleService.delete(file.id, userId);
      await this.s3Service.cleanupEmptyFolders(userId, file.folderId);
      res.status(204).end();
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      const message = err instanceof Error ? err.message : String(err);
      if (status === 404 || message.startsWith('NoSuchKey')) {
        res.status(204).end();
      } else {
        this.sendS3Error(res, err);
      }
    }
  }

  private async doCopyObject(
    userId: string,
    destBucket: string,
    destKey: string,
    copySource: string,
    res: Response,
  ) {
    const cleanSource = copySource.startsWith('/')
      ? copySource.slice(1)
      : copySource;
    const slashIdx = cleanSource.indexOf('/');
    if (slashIdx === -1) {
      return this.sendS3Error(res, { status: 400, message: 'InvalidArgument' });
    }

    const sourceBucket = cleanSource.slice(0, slashIdx);
    const sourceKey = cleanSource.slice(slashIdx + 1);

    try {
      const sourceFile = await this.s3Service.findObject(
        userId,
        sourceBucket,
        sourceKey,
      );
      const inheritedEtag = sourceFile.etag || `"${sourceFile.id}"`;

      if (sourceBucket === destBucket && sourceKey === destKey) {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <LastModified>${sourceFile.createdAt.toISOString()}</LastModified>\n  <ETag>${inheritedEtag}</ETag>\n</CopyObjectResult>`;
        res.setHeader('Content-Type', 'application/xml');
        res.setHeader('ETag', inheritedEtag);
        return res.status(200).send(xml);
      }

      const { folderId } = await this.s3Service.resolveKey(
        userId,
        destBucket,
        destKey,
        true,
      );
      const filename = destKey.split('/').pop() || destKey;
      const newRecord = await this.prisma.fileRecord.create({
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
      await this.prisma.user.update({
        where: { id: userId },
        data: { usedSpace: { increment: sourceFile.size } },
      });

      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <LastModified>${newRecord.createdAt.toISOString()}</LastModified>\n  <ETag>${inheritedEtag}</ETag>\n</CopyObjectResult>`;
      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('ETag', inheritedEtag);
      res.status(200).send(xml);
    } catch (err: unknown) {
      this.sendS3Error(res, err);
    }
  }

  private readBody(stream: Readable): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }

  private setRequestId(res: Response) {
    res.setHeader(
      'x-amz-request-id',
      crypto.randomBytes(8).toString('hex').toUpperCase(),
    );
    res.setHeader('x-amz-id-2', crypto.randomBytes(16).toString('base64'));
  }

  private getObjectKey(
    bucket: string,
    params: Record<string, string>,
    req: S3AuthenticatedRequest,
  ): string {
    const fromParams = Array.isArray(params['key'])
      ? params['key'].join('/')
      : String(params['key'] || '');
    const path = req.path || '';
    const base = `/s3/${bucket}/`;
    if (path.startsWith(base)) {
      const rawKey = path.slice(base.length);
      if (rawKey.length > 0) return decodeURIComponent(rawKey);
    }
    return fromParams;
  }

  private sendS3Error(res: Response, err: unknown) {
    const asRecord =
      typeof err === 'object' && err !== null
        ? (err as Record<string, unknown>)
        : undefined;
    const rawMessage =
      err instanceof Error
        ? err.message
        : asRecord
          ? typeof asRecord.message === 'string'
            ? asRecord.message
            : ''
          : String(err);
    const explicitStatus = asRecord?.status;
    const { code, message: splitMessage } = splitS3ErrorCode(
      rawMessage,
      S3_STATUS_MAP,
    );

    const normalized = isRetryableUpstreamError(err)
      ? {
          code: 'ServiceUnavailable',
          message: 'A temporary upstream error occurred. Please retry.',
          status: 503,
        }
      : {
          code: code || 'InternalError',
          message: splitMessage || 'An internal error occurred.',
          status:
            typeof explicitStatus === 'number'
              ? explicitStatus
              : S3_STATUS_MAP[code] || 500,
        };

    res
      .status(normalized.status)
      .setHeader('Content-Type', 'application/xml')
      .send(this.s3Service.buildErrorXml(normalized.code, normalized.message));
  }

  private qstr(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (Array.isArray(value)) return String(value[0] ?? '');
    return typeof value === 'string' ? value : '';
  }

  private safeBucketLocation(bucket: string): string {
    const trimmed = (bucket || '').replace(/^[/\\]+/, '').trim();
    if (!trimmed || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed)) {
      return '/';
    }
    return `/${trimmed}`;
  }
}
