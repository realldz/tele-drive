import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import {
  buildTransferUrl,
  getPublicTransferOrigin,
} from '../common/transfer-url.util';
import type { PrismaService } from '../prisma/prisma.service';
import type { TransferNodeSchedulerService } from '../transfer-node';

export async function validateSharedFolderFile(params: {
  prisma: PrismaService;
  shareToken: string;
  fileId: string;
  isDescendantOf: (folderId: string, ancestorId: string) => Promise<boolean>;
}): Promise<{
  id: string;
  folderId: string;
  status: string;
  bufferNodeId: string | null;
}> {
  const { prisma, shareToken, fileId, isDescendantOf } = params;
  const rootSharedFolder = await prisma.folder.findUnique({
    where: { shareToken },
    select: { id: true, deletedAt: true },
  });
  if (!rootSharedFolder || rootSharedFolder.deletedAt) {
    throw new NotFoundException('Shared folder not found');
  }

  const fileRecord = await prisma.fileRecord.findFirst({
    where: { id: fileId, deletedAt: null },
    select: { id: true, folderId: true, status: true, bufferNodeId: true },
  });
  if (!fileRecord) throw new NotFoundException('File not found');
  if (fileRecord.status !== 'complete') {
    throw new BadRequestException('File upload not completed yet');
  }
  if (!fileRecord.folderId) {
    throw new BadRequestException('File is not part of this shared link');
  }

  const isChild = await isDescendantOf(
    fileRecord.folderId,
    rootSharedFolder.id,
  );
  if (!isChild) {
    throw new BadRequestException('File is not part of this shared link');
  }

  return {
    id: fileRecord.id,
    folderId: fileRecord.folderId,
    status: fileRecord.status,
    bufferNodeId: fileRecord.bufferNodeId,
  };
}

export async function resolveSharedFolderNodeRedirect(params: {
  prisma: PrismaService;
  nodeScheduler?: TransferNodeSchedulerService;
  logger: Logger;
  shareToken: string;
  fileId: string;
  action: 'download' | 'stream';
  isDescendantOf: (folderId: string, ancestorId: string) => Promise<boolean>;
}): Promise<string | null> {
  const {
    prisma,
    nodeScheduler,
    logger,
    shareToken,
    fileId,
    action,
    isDescendantOf,
  } = params;

  const fileRecord = await validateSharedFolderFile({
    prisma,
    shareToken,
    fileId,
    isDescendantOf,
  });

  const selectedNode = await nodeScheduler?.resolveNodeForDownload({
    status: fileRecord.status,
    bufferNodeId: fileRecord.bufferNodeId,
  });

  const hasExternalOrigin = Boolean(
    selectedNode?.publicUrl?.trim() || getPublicTransferOrigin(),
  );
  if (!hasExternalOrigin) {
    return null;
  }

  const redirectUrl = buildTransferUrl(
    `/folders/share/${encodeURIComponent(shareToken)}/${action}/${encodeURIComponent(fileId)}`,
    selectedNode?.publicUrl,
  );
  logger.debug(
    `Redirecting shared folder ${action} to transfer node: fileId=${fileId}, nodeId=${selectedNode?.nodeId ?? 'env-fallback'}`,
  );
  return redirectUrl;
}
