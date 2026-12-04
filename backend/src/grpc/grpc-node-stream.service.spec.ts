import { Metadata, status as GrpcStatus } from '@grpc/grpc-js';
import { Subject, firstValueFrom } from 'rxjs';
import type { PrismaService } from '../prisma/prisma.service';
import { S3ControlOpService } from '../s3/s3-control-op.service';
import type { S3MultipartService } from '../s3/s3-multipart.service';
import type { S3Service } from '../s3/s3.service';
import type {
  ProtoCoreCommand,
  ProtoNodeEvent,
  TransferNodeRegistryService,
  TransferNodeService,
} from '../transfer-node';
import { GrpcNodeStreamService } from './grpc-node-stream.service';

describe('GrpcNodeStreamService & S3ControlOpService', () => {
  it('rejects ConnectNode with UNAUTHENTICATED when NODE_TOKEN metadata is invalid', async () => {
    const nodeService = {
      authenticateGrpcMetadata: jest.fn().mockResolvedValue(null),
    } as unknown as TransferNodeService;

    const svc = new GrpcNodeStreamService(
      {} as PrismaService,
      nodeService,
      {} as TransferNodeRegistryService,
    );

    const events$ = new Subject<ProtoNodeEvent>();
    const out$ = svc.connectNode(events$.asObservable(), new Metadata());

    await expect(firstValueFrom(out$)).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });
  });

  it('reconciles NodeHello temp keys: deletes orphans and resumes buffered items', async () => {
    const pushed: ProtoCoreCommand[] = [];
    const prisma = {
      fileRecord: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'f-valid',
            userId: 'u1',
            size: 512n,
            status: 'buffered',
            isChunked: false,
            tempStorageKey: 'buf/valid.tmp',
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      fileChunk: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaService;

    const registry = {
      handleNodeHello: jest.fn().mockResolvedValue(undefined),
      pushCommand: jest.fn((_nodeId: string, cmd: ProtoCoreCommand) => {
        pushed.push(cmd);
        return true;
      }),
    } as unknown as TransferNodeRegistryService;

    const svc = new GrpcNodeStreamService(
      prisma,
      {} as TransferNodeService,
      registry,
    );

    const res = await svc.reconcileNodeHello('node-1', {
      hostname: 'sg-vps-1',
      version: '2.0.0',
      existingTempKeys: ['buf/valid.tmp', 'buf/orphan-1.tmp'],
    });

    expect(res).toEqual({
      orphanKeysDeleted: 1,
      bufferedItemsResumed: 1,
    });
    expect(pushed.find((c) => c.deleteTempKeys)?.deleteTempKeys?.keys).toEqual([
      'buf/orphan-1.tmp',
    ]);
    expect(
      pushed.find((c) => c.enqueueBufferedRetry)?.enqueueBufferedRetry?.items,
    ).toHaveLength(1);
  });

  it('executes ForwardS3ControlOp for ListBuckets, CreateMultipartUpload, and ListParts', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ username: 'alice' }),
      },
    } as unknown as PrismaService;

    const s3Service = {
      listBuckets: jest
        .fn()
        .mockResolvedValue([{ name: 'photos', createdAt: new Date() }]),
      buildListBucketsXml: jest
        .fn()
        .mockReturnValue('<ListAllMyBucketsResult/>'),
      buildErrorXml: jest.fn(
        (code: string, msg: string) => `<Error>${code}:${msg}</Error>`,
      ),
    } as unknown as S3Service;

    const s3Multipart = {
      createMultipartUpload: jest
        .fn()
        .mockResolvedValue({ uploadId: 'up-123' }),
      buildInitiateMultipartUploadXml: jest
        .fn()
        .mockReturnValue('<InitiateMultipartUploadResult/>'),
      listParts: jest
        .fn()
        .mockResolvedValue([{ partNumber: 1, size: 10, etag: '"e1"' }]),
      buildListPartsXml: jest.fn().mockReturnValue('<ListPartsResult/>'),
    } as unknown as S3MultipartService;

    const controlOp = new S3ControlOpService(prisma, s3Service, s3Multipart);

    const listRes = await controlOp.execute({
      userId: 'u1',
      method: 'GET',
      bucket: '',
      key: '',
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.toString('utf8')).toBe('<ListAllMyBucketsResult/>');

    const initRes = await controlOp.execute({
      userId: 'u1',
      method: 'POST',
      bucket: 'photos',
      key: 'clip.mp4',
      rawQuery: 'uploads=',
      headers: { 'content-type': 'video/mp4' },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.body.toString('utf8')).toBe(
      '<InitiateMultipartUploadResult/>',
    );

    const partsRes = await controlOp.execute({
      userId: 'u1',
      method: 'GET',
      bucket: 'photos',
      key: 'clip.mp4',
      rawQuery: 'uploadId=up-123',
    });
    expect(partsRes.statusCode).toBe(200);
    expect(partsRes.body.toString('utf8')).toBe('<ListPartsResult/>');
  });
});
