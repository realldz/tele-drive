import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { CdnPurgeService } from '../common/cdn-purge.service';
import type { TempStorage } from '../common/temp-storage';
import { TEMP_STORAGE } from '../common/temp-storage';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis';
import { TelegramService } from '../telegram/telegram.service';
import {
  TransferNodeRegistryService,
  TransferNodeSchedulerService,
  type ProtoTelegramMessageRef,
} from '../transfer-node';

const DELETE_BATCH_SIZE = 200;

@Injectable()
export class FileLifecycleService {
  private readonly logger = new Logger(FileLifecycleService.name);
  private readonly deletionLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly _telegram?: TelegramService,
    @Optional()
    @Inject(TEMP_STORAGE)
    private readonly tempStorage?: TempStorage,
    @Optional() @Inject(REDIS_CLIENT) private readonly _redis?: Redis,
    @Optional() private readonly cdnPurge?: CdnPurgeService,
    @Optional() private readonly nodeRegistry?: TransferNodeRegistryService,
    @Optional() private readonly nodeScheduler?: TransferNodeSchedulerService,
  ) {}

  private async acquireDeletionLock(userId: string): Promise<() => void> {
    while (this.deletionLocks.has(userId)) {
      await this.deletionLocks.get(userId);
    }

    let releaseLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = () => {
        this.deletionLocks.delete(userId);
        resolve();
      };
    });
    this.deletionLocks.set(userId, lockPromise);
    return releaseLock;
  }

  private broadcastFileCacheInvalidation(fileIds: string[]): void {
    if (!this.nodeRegistry || fileIds.length === 0) return;
    for (const nodeId of this.nodeRegistry.getConnectedNodeIds()) {
      this.nodeRegistry.pushCommand(nodeId, {
        invalidateCache: { fileIds },
      });
    }
  }

  async purgeFilesFromTelegram(
    files: Array<{
      id?: string;
      telegramMessageId: number | null;
      chunks?: Array<{
        telegramMessageId: number | null;
        botId?: bigint | null;
      }>;
      botId?: bigint | null;
    }>,
  ): Promise<void> {
    const messages: ProtoTelegramMessageRef[] = [];
    const fileIds: string[] = [];

    for (const file of files) {
      if (file.id) fileIds.push(file.id);
      if (file.telegramMessageId) {
        messages.push({
          messageId: file.telegramMessageId,
          botId: file.botId ? file.botId.toString() : '0',
        });
      }
      for (const chunk of file.chunks ?? []) {
        if (chunk.telegramMessageId) {
          messages.push({
            messageId: chunk.telegramMessageId,
            botId: chunk.botId ? chunk.botId.toString() : '0',
          });
        }
      }
    }

    this.broadcastFileCacheInvalidation(fileIds);
    if (messages.length === 0 || !this.nodeRegistry) return;

    const scheduled = await this.nodeScheduler?.pickLeastLoadedNode();
    const targetNodeId =
      scheduled?.nodeId ?? this.nodeRegistry.getConnectedNodeIds()[0];

    if (!targetNodeId) {
      this.logger.warn(
        `Skipped immediate Telegram purge of ${messages.length} message(s): no Transfer Node currently online`,
      );
      return;
    }

    const sent = this.nodeRegistry.pushCommand(targetNodeId, {
      purgeTelegramMessages: { messages },
    });
    if (sent) {
      this.logger.log(
        `Dispatched PurgeTelegramMessagesCmd (${messages.length} msg) to node ${targetNodeId}`,
      );
    }
  }

  async purgeTempFiles(
    files: Array<{
      bufferNodeId?: string | null;
      tempStorageKey: string | null;
      chunks?: Array<{
        bufferNodeId?: string | null;
        tempStorageKey: string | null;
      }>;
    }>,
  ): Promise<void> {
    const keysByNode = new Map<string, string[]>();
    const unpinnedKeys: string[] = [];

    const recordKey = (key: string | null, nodeId?: string | null) => {
      if (!key) return;
      if (nodeId) {
        const arr = keysByNode.get(nodeId) ?? [];
        arr.push(key);
        keysByNode.set(nodeId, arr);
      } else {
        unpinnedKeys.push(key);
      }
    };

    for (const file of files) {
      recordKey(file.tempStorageKey, file.bufferNodeId);
      for (const chunk of file.chunks ?? []) {
        recordKey(
          chunk.tempStorageKey,
          chunk.bufferNodeId ?? file.bufferNodeId,
        );
      }
    }

    if (this.nodeRegistry) {
      for (const [nodeId, keys] of keysByNode.entries()) {
        if (keys.length === 0) continue;
        const sent = this.nodeRegistry.pushCommand(nodeId, {
          deleteTempKeys: { keys },
        });
        if (!sent) {
          this.logger.debug(
            `Node ${nodeId} offline when deleting ${keys.length} temp key(s); orphan reconciliation will clean on reconnect`,
          );
        }
      }

      if (unpinnedKeys.length > 0) {
        for (const nodeId of this.nodeRegistry.getConnectedNodeIds()) {
          this.nodeRegistry.pushCommand(nodeId, {
            deleteTempKeys: { keys: unpinnedKeys },
          });
        }
      }
    }

    if (this.tempStorage) {
      for (const key of unpinnedKeys) {
        await this.tempStorage.delete(key).catch(() => {});
      }
    }
  }

  async publishDeleteEvent(fileRecord: {
    id: string;
    telegramMessageId: number | null;
    botId?: bigint | null;
    chunks?: Array<{
      telegramMessageId: number | null;
      botId?: bigint | null;
    }>;
  }): Promise<void> {
    await this.purgeFilesFromTelegram([fileRecord]);
    if (
      this.nodeRegistry &&
      this.nodeRegistry.getConnectedNodeIds().length > 0
    ) {
      await this.prisma.fileRecord
        .updateMany({
          where: { id: fileRecord.id },
          data: { telegram_deleted: true, telegram_delete_failed: false },
        })
        .catch(() => {});
    }
  }

  async delete(id: string, userId?: string) {
    const where: Record<string, unknown> = { id };
    if (userId) {
      where.userId = userId;
      where.deletedAt = null;
    }

    const fileRecord = await this.prisma.fileRecord.findFirst({
      where,
      include: { chunks: true },
    });
    if (!fileRecord) return;

    await this.purgeFilesFromTelegram([fileRecord]);
    await this.purgeTempFiles([fileRecord]);

    await this.prisma.$transaction(async (tx) => {
      await tx.fileRecord.delete({ where: { id } });

      if (fileRecord.status === 'complete') {
        await tx.user.update({
          where: { id: fileRecord.userId },
          data: { usedSpace: { decrement: fileRecord.size } },
        });
      }
    });

    this.logger.log(
      `File deleted: "${fileRecord.filename}" (fileId=${id}, chunks=${fileRecord.chunks.length}, freed=${fileRecord.size} bytes)`,
    );
  }

  private async buildPublicS3Path(fileRecord: {
    userId: string;
    folderId: string | null;
    filename: string;
  }): Promise<string | null> {
    if (!fileRecord.folderId) return null;
    const segments: string[] = [];
    let folderId: string | null = fileRecord.folderId;
    let rootPublic = false;
    let depth = 0;
    while (folderId && depth++ < 32) {
      const folder = (await this.prisma.folder.findUnique({
        where: { id: folderId },
        select: { name: true, parentId: true, s3PublicAccess: true },
      })) as {
        name: string;
        parentId: string | null;
        s3PublicAccess: boolean;
      } | null;
      if (!folder) return null;
      segments.unshift(folder.name);
      if (!folder.parentId) {
        rootPublic = folder.s3PublicAccess;
        break;
      }
      folderId = folder.parentId;
    }
    if (depth > 32 && folderId) return null;
    if (!rootPublic) return null;
    const encoded = [
      ...segments.map(encodeURIComponent),
      encodeURIComponent(fileRecord.filename),
    ].join('/');
    return '/public/' + fileRecord.userId + '/' + encoded;
  }

  async permanentDelete(id: string, userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isCleaningTrash: true },
    });
    if (user?.isCleaningTrash) {
      throw new ConflictException('Trash cleanup is in progress');
    }

    const releaseLock = await this.acquireDeletionLock(userId);
    try {
      const fileRecord = await this.prisma.fileRecord.findFirst({
        where: { id, userId, deletedAt: { not: null } },
        include: { chunks: true },
      });
      if (!fileRecord) throw new NotFoundException('File not found in trash');

      await this.publishDeleteEvent(fileRecord);
      await this.purgeTempFiles([fileRecord]);

      await this.prisma.$transaction(async (tx) => {
        await tx.fileRecord.delete({ where: { id } });

        if (fileRecord.status === 'complete') {
          await tx.user.update({
            where: { id: fileRecord.userId },
            data: { usedSpace: { decrement: fileRecord.size } },
          });
        }
      });

      if (this.cdnPurge) {
        await this.cdnPurge.purgeDeletedFiles([
          {
            ...fileRecord,
            publicS3Path: await this.buildPublicS3Path(fileRecord),
          },
        ]);
      }

      this.logger.log(
        `File permanently deleted: "${fileRecord.filename}" (fileId=${id}, freed=${fileRecord.size} bytes)`,
      );
    } finally {
      releaseLock();
    }
  }

  async bulkPermanentDeleteFiles(fileIds: string[], userId: string) {
    if (fileIds.length === 0) return 0n;

    const releaseLock = await this.acquireDeletionLock(userId);
    try {
      let freedSize = 0n;
      for (
        let offset = 0;
        offset < fileIds.length;
        offset += DELETE_BATCH_SIZE
      ) {
        freedSize += await this.permanentDeleteBatch(
          fileIds.slice(offset, offset + DELETE_BATCH_SIZE),
          userId,
        );
      }
      this.logger.log(
        `Bulk deletion completed: userId=${userId}, requested=${fileIds.length}, freed=${freedSize}`,
      );
      return freedSize;
    } finally {
      releaseLock();
    }
  }

  private async permanentDeleteBatch(
    fileIds: string[],
    userId: string,
  ): Promise<bigint> {
    const files = await this.prisma.fileRecord.findMany({
      where: { id: { in: fileIds }, userId },
      include: { chunks: true },
    });
    if (!files.length) return 0n;

    if (process.env.ENABLE_EVENT_DRIVEN_DELETE === 'true') {
      for (const file of files) await this.publishDeleteEvent(file);
    } else {
      await this.purgeFilesFromTelegram(files);
    }
    await this.purgeTempFiles(files);

    const freedSize = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.$queryRaw<
        Array<{ size: bigint; status: string }>
      >(Prisma.sql`
        DELETE FROM "FileRecord"
        WHERE "id" IN (${Prisma.join(files.map((file) => file.id))}) AND "userId" = ${userId}
        RETURNING "size", "status"
      `);
      const freed = deleted.reduce(
        (total, file) => total + (file.status === 'complete' ? file.size : 0n),
        0n,
      );
      if (freed > 0n) {
        await tx.user.update({
          where: { id: userId },
          data: { usedSpace: { decrement: freed } },
        });
      }
      return freed;
    });

    if (this.cdnPurge && this.cdnPurge.purgeProviders() !== 'none') {
      const prefixes = new Map<string, Promise<string | null>>();
      const targets = await Promise.all(
        files.map(async (file) => {
          const key = file.folderId ?? '';
          if (!prefixes.has(key)) {
            prefixes.set(
              key,
              this.buildPublicS3Path({ ...file, filename: '' }),
            );
          }
          const prefix = await prefixes.get(key);
          return {
            ...file,
            publicS3Path: prefix
              ? prefix + encodeURIComponent(file.filename)
              : null,
          };
        }),
      );
      await this.cdnPurge.purgeDeletedFiles(targets);
    }

    this.logger.log(
      `Deletion batch committed: userId=${userId}, files=${files.length}, freed=${freedSize}`,
    );
    return freedSize;
  }

  async emptyTrash(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isCleaningTrash: true },
    });
    if (user?.isCleaningTrash) {
      throw new ConflictException('Trash cleanup is in progress');
    }

    const releaseLock = await this.acquireDeletionLock(userId);
    try {
      const files = await this.prisma.fileRecord.findMany({
        where: { userId, deletedAt: { not: null } },
        include: { chunks: true },
      });

      const folders = await this.prisma.folder.findMany({
        where: { userId, deletedAt: { not: null } },
        select: { id: true },
      });

      if (files.length === 0 && folders.length === 0) {
        return { success: true, count: 0, freedSize: 0 };
      }

      let freedSize = 0n;
      const fileIds = files.map((file) => file.id);
      const folderIds = folders.map((folder) => folder.id);

      for (const file of files) {
        if (file.status === 'complete') {
          freedSize += file.size;
        }
      }

      await this.purgeFilesFromTelegram(files);
      await this.purgeTempFiles(files);

      await this.prisma.$transaction(async (tx) => {
        if (fileIds.length > 0) {
          await tx.fileRecord.deleteMany({ where: { id: { in: fileIds } } });
        }
        if (folderIds.length > 0) {
          await tx.folder.deleteMany({ where: { id: { in: folderIds } } });
        }
        if (freedSize > 0n) {
          await tx.user.update({
            where: { id: userId },
            data: { usedSpace: { decrement: freedSize } },
          });
        }
      });

      if (this.cdnPurge) {
        const purgeTargets = await Promise.all(
          files.map(async (f) => ({
            ...f,
            publicS3Path: await this.buildPublicS3Path(f),
          })),
        );
        await this.cdnPurge.purgeDeletedFiles(purgeTargets);
      }

      this.logger.log(
        `Emptied trash for userId=${userId}: ${files.length} files, ${folders.length} folders, freed=${freedSize} bytes`,
      );
      return {
        success: true,
        count: files.length + folders.length,
        freedSize: freedSize.toString(),
      };
    } finally {
      releaseLock();
    }
  }
}
