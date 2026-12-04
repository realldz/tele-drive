import { status as GrpcStatus, type Metadata } from '@grpc/grpc-js';
import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Observable } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import {
  TransferNodeRegistryService,
  TransferNodeService,
  type ProtoBufferedRetryItem,
  type ProtoCoreCommand,
  type ProtoNodeEvent,
  type ProtoNodeHello,
} from '../transfer-node';

@Injectable()
export class GrpcNodeStreamService {
  private readonly logger = new Logger(GrpcNodeStreamService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly nodeService: TransferNodeService,
    private readonly registry: TransferNodeRegistryService,
  ) {}

  connectNode(
    events$: Observable<ProtoNodeEvent>,
    metadata?: Metadata,
  ): Observable<ProtoCoreCommand> {
    return new Observable<ProtoCoreCommand>((subscriber) => {
      let activeNodeId: string | null = null;
      let activeSessionId: string | null = null;
      let inboundSub: { unsubscribe: () => void } | null = null;
      let cancelled = false;

      void (async () => {
        const node = await this.nodeService.authenticateGrpcMetadata(metadata);
        if (!node) {
          this.logger.warn(
            'Rejected ConnectNode gRPC stream: invalid or missing Bearer NODE_TOKEN metadata',
          );
          subscriber.error({
            code: GrpcStatus.UNAUTHENTICATED,
            message: 'Invalid or missing NODE_TOKEN',
          });
          return;
        }
        if (cancelled) return;

        activeNodeId = node.id;
        const session = this.registry.registerSession(
          node.id,
          node.desiredState,
          (cmd) => {
            if (!subscriber.closed) {
              subscriber.next(cmd);
            }
          },
          () => {
            if (!subscriber.closed) {
              subscriber.complete();
            }
          },
        );
        activeSessionId = session.sessionId;

        await this.registry.broadcastConfigSnapshot(node.id);

        inboundSub = events$.subscribe({
          next: (evt) => {
            void this.processInboundEvent(node.id, session.sessionId, evt);
          },
          error: (err: unknown) => {
            this.logger.warn(
              `ConnectNode stream error for "${node.name}" (${node.id}): ${err instanceof Error ? err.message : String(err)}`,
            );
            this.registry.unregisterSession(node.id, session.sessionId);
            if (!subscriber.closed) subscriber.complete();
          },
          complete: () => {
            this.registry.unregisterSession(node.id, session.sessionId);
            if (!subscriber.closed) subscriber.complete();
          },
        });
      })().catch((err: unknown) => {
        this.logger.error(
          `Unexpected error bootstrapping ConnectNode stream: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!subscriber.closed) {
          subscriber.error(err);
        }
      });

      return () => {
        cancelled = true;
        inboundSub?.unsubscribe();
        if (activeNodeId && activeSessionId) {
          this.registry.unregisterSession(activeNodeId, activeSessionId);
        }
      };
    });
  }

  async reconcileNodeHello(
    nodeId: string,
    hello: ProtoNodeHello,
  ): Promise<{ orphanKeysDeleted: number; bufferedItemsResumed: number }> {
    await this.registry.handleNodeHello(nodeId, hello);

    const diskKeys = (hello.existingTempKeys ?? []).filter(
      (k) => typeof k === 'string' && k.length > 0,
    );
    const diskKeySet = new Set<string>(diskKeys);

    const [nodeFiles, nodeChunks] = await Promise.all([
      this.prisma.fileRecord.findMany({
        where: {
          bufferNodeId: nodeId,
          deletedAt: null,
          status: { in: ['uploading', 'buffered', 'buffer_failed'] },
        },
        select: {
          id: true,
          userId: true,
          size: true,
          status: true,
          isChunked: true,
          tempStorageKey: true,
        },
      }),
      this.prisma.fileChunk.findMany({
        where: {
          OR: [{ bufferNodeId: nodeId }, { file: { bufferNodeId: nodeId } }],
          telegramFileId: null,
          tempStorageKey: { not: null },
        },
        include: {
          file: {
            select: {
              id: true,
              userId: true,
              status: true,
              deletedAt: true,
            },
          },
        },
      }),
    ]);

    const validKeySet = new Set<string>();
    const retryItems: ProtoBufferedRetryItem[] = [];
    const resumedFileIds = new Set<string>();

    for (const f of nodeFiles) {
      if (f.tempStorageKey) {
        validKeySet.add(f.tempStorageKey);
        if (
          !f.isChunked &&
          (f.status === 'buffered' || f.status === 'buffer_failed') &&
          diskKeySet.has(f.tempStorageKey)
        ) {
          retryItems.push({
            fileId: f.id,
            tempStorageKey: f.tempStorageKey,
            userId: f.userId,
            isChunk: false,
            chunkIndex: 0,
            size: Number(f.size),
          });
          resumedFileIds.add(f.id);
        }
      }
    }

    for (const c of nodeChunks) {
      if (!c.tempStorageKey || c.file.deletedAt) continue;
      validKeySet.add(c.tempStorageKey);
      if (diskKeySet.has(c.tempStorageKey)) {
        retryItems.push({
          fileId: c.fileId,
          tempStorageKey: c.tempStorageKey,
          userId: c.file.userId,
          isChunk: true,
          chunkIndex: c.chunkIndex,
          size: c.size,
          chunkId: c.id,
        });
        if (c.file.status === 'buffer_failed') {
          resumedFileIds.add(c.fileId);
        }
      }
    }

    const orphanKeys = diskKeys.filter((k) => !validKeySet.has(k));
    if (orphanKeys.length > 0) {
      this.registry.pushCommand(nodeId, {
        correlationId: randomUUID(),
        deleteTempKeys: { keys: orphanKeys },
      });
    }

    if (resumedFileIds.size > 0) {
      await this.prisma.fileRecord.updateMany({
        where: { id: { in: Array.from(resumedFileIds) } },
        data: { status: 'buffered' },
      });
    }

    if (retryItems.length > 0) {
      this.registry.pushCommand(nodeId, {
        correlationId: randomUUID(),
        enqueueBufferedRetry: { items: retryItems },
      });
    }

    this.logger.log(
      `Reconciled NodeHello for nodeId=${nodeId}: diskKeys=${diskKeys.length}, orphanDeleted=${orphanKeys.length}, resumedItems=${retryItems.length}`,
    );

    return {
      orphanKeysDeleted: orphanKeys.length,
      bufferedItemsResumed: retryItems.length,
    };
  }

  private async processInboundEvent(
    nodeId: string,
    sessionId: string,
    evt: ProtoNodeEvent,
  ): Promise<void> {
    if (evt.hello) {
      await this.reconcileNodeHello(nodeId, evt.hello);
      return;
    }
    await this.registry.handleNodeEvent(nodeId, sessionId, evt);
  }
}
