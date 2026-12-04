import { Injectable, Logger, Optional } from '@nestjs/common';
import { resolveMimeType } from '../common/utils/resolve-mime-type';
import { FileLifecycleService } from '../file/file-lifecycle.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildS3BaseHeaders,
  buildS3XmlError,
  buildS3XmlOk,
  deleteSingleS3Key,
  executeBatchDeleteS3Objects,
  executeS3CopyObject,
  mapExceptionToS3ControlError,
  normalizeS3Headers,
  s3BodyToString,
  safeS3BucketLocation,
} from './s3-control-op.helper';
import { parseMaxKeys, resolveListStartAfter } from './s3-list-pagination.util';
import { S3MultipartService } from './s3-multipart.service';
import { S3Service } from './s3.service';

export interface S3ControlRequestInput {
  userId?: string;
  method: string;
  bucket?: string;
  key?: string;
  rawQuery?: string;
  headers?: Record<string, string>;
  body?: Buffer | Uint8Array | string;
  requestId?: string;
}

export interface S3ControlResponseOutput {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

const UNSUPPORTED_BUCKET_SUBRESOURCES = [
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

@Injectable()
export class S3ControlOpService {
  private readonly logger = new Logger(S3ControlOpService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly s3Multipart: S3MultipartService,
    @Optional() private readonly fileLifecycleService?: FileLifecycleService,
  ) {}

  async execute(
    input: S3ControlRequestInput,
  ): Promise<S3ControlResponseOutput> {
    const method = (input.method || 'GET').toUpperCase();
    const bucket = (input.bucket || '').trim();
    const key = input.key || '';
    const userId = (input.userId || '').trim();
    const query = new URLSearchParams(input.rawQuery || '');
    const headers = normalizeS3Headers(input.headers);
    const baseHeaders = buildS3BaseHeaders(input.requestId);

    try {
      if (!userId) {
        return await this.handleAnonymousRequest(
          method,
          bucket,
          key,
          query,
          baseHeaders,
        );
      }

      if (!bucket) {
        if (method === 'GET') {
          return await this.handleListBuckets(userId, baseHeaders);
        }
        return buildS3XmlError(
          this.s3Service,
          baseHeaders,
          400,
          'InvalidRequest',
          'Invalid root operation',
        );
      }

      if (!key) {
        return await this.handleBucketOp(
          userId,
          method,
          bucket,
          query,
          s3BodyToString(input.body),
          baseHeaders,
        );
      }

      return await this.handleObjectControlOp(
        userId,
        method,
        bucket,
        key,
        query,
        headers,
        s3BodyToString(input.body),
        baseHeaders,
      );
    } catch (err: unknown) {
      return mapExceptionToS3ControlError(this.s3Service, baseHeaders, err);
    }
  }

  private async handleAnonymousRequest(
    method: string,
    bucket: string,
    key: string,
    query: URLSearchParams,
    baseHeaders: Record<string, string>,
  ): Promise<S3ControlResponseOutput> {
    if (method === 'GET' && bucket === 'public' && key) {
      const parts = key.replace(/^\/+/, '').split('/');
      if (parts.length === 2 && parts[0] && parts[1]) {
        return this.runListObjects(
          parts[0],
          parts[1],
          query,
          baseHeaders,
          true,
        );
      }
    }

    if (method === 'GET' && bucket && !key) {
      const publicFolder = await this.prisma.folder.findFirst({
        where: {
          name: bucket,
          parentId: null,
          deletedAt: null,
          s3PublicAccess: true,
          s3PublicListObjects: true,
        },
        select: { userId: true },
      });
      if (publicFolder) {
        return this.runListObjects(
          publicFolder.userId,
          bucket,
          query,
          baseHeaders,
          true,
        );
      }
    }

    return buildS3XmlError(
      this.s3Service,
      baseHeaders,
      403,
      'AccessDenied',
      'Access Denied',
    );
  }

  private async handleListBuckets(
    userId: string,
    baseHeaders: Record<string, string>,
  ): Promise<S3ControlResponseOutput> {
    const [user, buckets] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { username: true },
      }),
      this.s3Service.listBuckets(userId),
    ]);
    const xml = this.s3Service.buildListBucketsXml(
      buckets.map((b) => ({ name: b.name, createdAt: b.createdAt })),
      user?.username || userId,
    );
    return buildS3XmlOk(baseHeaders, xml);
  }

  private async handleBucketOp(
    userId: string,
    method: string,
    bucket: string,
    query: URLSearchParams,
    bodyStr: string,
    baseHeaders: Record<string, string>,
  ): Promise<S3ControlResponseOutput> {
    if (method === 'PUT') {
      await this.s3Service.createBucket(userId, bucket);
      return {
        statusCode: 200,
        headers: { ...baseHeaders, Location: safeS3BucketLocation(bucket) },
        body: Buffer.alloc(0),
      };
    }

    if (method === 'HEAD') {
      const exists = await this.prisma.folder.findFirst({
        where: { userId, name: bucket, parentId: null, deletedAt: null },
        select: { id: true },
      });
      return {
        statusCode: exists ? 200 : 404,
        headers: baseHeaders,
        body: Buffer.alloc(0),
      };
    }

    if (method === 'DELETE') {
      await this.s3Service.deleteBucket(userId, bucket);
      return { statusCode: 204, headers: baseHeaders, body: Buffer.alloc(0) };
    }

    if (method === 'GET') {
      if (UNSUPPORTED_BUCKET_SUBRESOURCES.some((name) => query.has(name))) {
        return buildS3XmlError(
          this.s3Service,
          baseHeaders,
          501,
          'NotImplemented',
          'NotImplemented',
        );
      }
      return this.runListObjects(userId, bucket, query, baseHeaders, false);
    }

    if (method === 'POST' && query.has('delete')) {
      return executeBatchDeleteS3Objects({
        prisma: this.prisma,
        s3Service: this.s3Service,
        fileLifecycleService: this.fileLifecycleService,
        userId,
        bucket,
        bodyStr,
        baseHeaders,
      });
    }

    return buildS3XmlError(
      this.s3Service,
      baseHeaders,
      400,
      'InvalidRequest',
      'Unknown bucket operation',
    );
  }

  private async handleObjectControlOp(
    userId: string,
    method: string,
    bucket: string,
    key: string,
    query: URLSearchParams,
    headers: Record<string, string>,
    bodyStr: string,
    baseHeaders: Record<string, string>,
  ): Promise<S3ControlResponseOutput> {
    const uploadId = query.get('uploadId') || '';

    if (method === 'PUT' && headers['x-amz-copy-source']) {
      return executeS3CopyObject({
        prisma: this.prisma,
        s3Service: this.s3Service,
        logger: this.logger,
        userId,
        destBucket: bucket,
        destKey: key,
        copySource: decodeURIComponent(headers['x-amz-copy-source']),
        baseHeaders,
      });
    }

    if (method === 'POST' && query.has('uploads')) {
      const filename = key.split('/').pop() || key;
      const contentType = resolveMimeType(filename, headers['content-type']);
      const { uploadId: newId } = await this.s3Multipart.createMultipartUpload(
        userId,
        bucket,
        key,
        contentType,
      );
      return buildS3XmlOk(
        baseHeaders,
        this.s3Multipart.buildInitiateMultipartUploadXml(bucket, key, newId),
      );
    }

    if (method === 'POST' && uploadId) {
      const declared = this.s3Multipart.parseCompleteMultipartXml(bodyStr);
      const { location, etag } = await this.s3Multipart.completeMultipartUpload(
        uploadId,
        userId,
        bucket,
        key,
        declared,
      );
      return buildS3XmlOk(
        { ...baseHeaders, ETag: etag },
        this.s3Multipart.buildCompleteMultipartUploadXml(
          bucket,
          key,
          location,
          etag,
        ),
      );
    }

    if (method === 'GET' && uploadId) {
      const parts = await this.s3Multipart.listParts(uploadId, userId);
      return buildS3XmlOk(
        baseHeaders,
        this.s3Multipart.buildListPartsXml(bucket, key, uploadId, parts),
      );
    }

    if (method === 'DELETE' && uploadId) {
      await this.s3Multipart.abortMultipartUpload(uploadId, userId);
      return { statusCode: 204, headers: baseHeaders, body: Buffer.alloc(0) };
    }

    if (method === 'DELETE') {
      try {
        await deleteSingleS3Key({
          prisma: this.prisma,
          s3Service: this.s3Service,
          fileLifecycleService: this.fileLifecycleService,
          userId,
          bucket,
          key,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const status = (err as { status?: number }).status;
        if (status !== 404 && !message.startsWith('NoSuchKey')) {
          throw err;
        }
      }
      return { statusCode: 204, headers: baseHeaders, body: Buffer.alloc(0) };
    }

    if (method === 'HEAD') {
      const file = await this.s3Service.findObject(userId, bucket, key);
      return {
        statusCode: 200,
        headers: {
          ...baseHeaders,
          'Content-Type': file.mimeType || 'application/octet-stream',
          'Content-Length': file.size.toString(),
          ETag: file.etag || `"${file.id}"`,
          'Last-Modified': file.createdAt.toUTCString(),
          'Accept-Ranges': 'bytes',
        },
        body: Buffer.alloc(0),
      };
    }

    return buildS3XmlError(
      this.s3Service,
      baseHeaders,
      501,
      'NotImplemented',
      `Unsupported S3 control operation: ${method} /${bucket}/${key}`,
    );
  }

  private async runListObjects(
    userId: string,
    bucket: string,
    query: URLSearchParams,
    baseHeaders: Record<string, string>,
    isPublic: boolean,
  ): Promise<S3ControlResponseOutput> {
    const prefix = query.get('prefix') ?? '';
    const delimiter = query.get('delimiter') ?? '';
    const encodingType = query.get('encoding-type') ?? '';
    const listVersion = query.get('list-type') === '2' ? 2 : 1;
    const marker = query.get('marker') ?? '';
    const continuationToken = query.get('continuation-token') ?? '';
    const startAfterParam = query.get('start-after') ?? '';
    const maxKeys = parseMaxKeys(query.get('max-keys') ?? '');

    if (maxKeys === undefined) {
      return buildS3XmlError(
        this.s3Service,
        baseHeaders,
        400,
        'InvalidArgument',
        'InvalidArgument',
      );
    }

    let startAfter: string | undefined;
    try {
      startAfter = resolveListStartAfter(
        listVersion === 2 ? continuationToken : '',
        listVersion === 2 ? startAfterParam : marker,
      );
    } catch {
      return buildS3XmlError(
        this.s3Service,
        baseHeaders,
        400,
        'InvalidArgument',
        'InvalidArgument',
      );
    }

    const page = isPublic
      ? await this.s3Service.listObjectsPublic(
          userId,
          bucket,
          prefix,
          delimiter || undefined,
          maxKeys,
          startAfter,
        )
      : await this.s3Service.listObjects(
          userId,
          bucket,
          prefix,
          delimiter || undefined,
          maxKeys,
          startAfter,
        );

    const xml = this.s3Service.buildListObjectsV2Xml(
      bucket,
      page.objects,
      page.commonPrefixes,
      prefix,
      delimiter,
      maxKeys,
      page.isTruncated,
      encodingType,
      {
        ...(listVersion === 1 ? { listVersion, marker } : {}),
        nextContinuationToken: page.nextContinuationToken,
        continuationToken: continuationToken || undefined,
        startAfter: startAfterParam || undefined,
      },
    );
    return buildS3XmlOk(baseHeaders, xml);
  }
}
