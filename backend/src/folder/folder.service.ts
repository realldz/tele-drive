import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TransferReadService } from '../file/transfer-read.service';
import { FileLifecycleService } from '../file/file-lifecycle.service';
import { CryptoService } from '../crypto/crypto.service';
import { NameConflictService } from '../common/name-conflict.service';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { PaginatedResponse } from '../common/types/paginated-response.type';
import { PaginatedFolderContent } from '../common/types/paginated-folder-content.type';
import { buildFormatWhere } from './file-format-category';
import {
  buildSharedFolderWhere,
  buildSharedFileWhere,
} from './shared-items-where';
import type { ConflictAction } from '../common/name-conflict.service';
import { buildTransferUrl } from '../common/transfer-url.util';
import {
  signTransferToken,
  TransferNodeSchedulerService,
} from '../transfer-node';
import * as crypto from 'crypto';
import {
  collectFolderFileIds,
  softDeleteFolderTree,
} from './folder-deletion-queries';
import {
  resolveSharedFolderNodeRedirect,
  validateSharedFolderFile,
} from './folder-shared-transfer.helper';

// Public share responses must never serialize Prisma's full storage records.
const publicFolderSelect = { id: true, name: true, createdAt: true } as const;
const publicFileSelect = {
  id: true,
  filename: true,
  size: true,
  mimeType: true,
  createdAt: true,
} as const;

interface SharedListCursor {
  f?: string;
  fc?: string;
  fd?: boolean;
}

type PaginatedSharedContent = Omit<
  PaginatedFolderContent,
  'totalFolders' | 'totalFiles'
> &
  Partial<Pick<PaginatedFolderContent, 'totalFolders' | 'totalFiles'>>;

function encodeSharedListCursor(cursor: SharedListCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64');
}

function decodeSharedListCursor(cursor?: string): SharedListCursor {
  if (!cursor) return {};
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64').toString('utf-8'),
    ) as Record<string, unknown>;
    return {
      f: typeof parsed.f === 'string' ? parsed.f : undefined,
      fc: typeof parsed.fc === 'string' ? parsed.fc : undefined,
      fd: parsed.fd === true ? true : undefined,
    };
  } catch {
    return {};
  }
}

@Injectable()
export class FolderService {
  private readonly logger = new Logger(FolderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly transferReadService: TransferReadService,
    private readonly fileLifecycleService: FileLifecycleService,
    private readonly cryptoService: CryptoService,
    private readonly nameConflictService: NameConflictService,
    @Optional() private readonly nodeScheduler?: TransferNodeSchedulerService,
  ) {}

  /**
   * Tạo folder mới — userId lấy từ JWT
   */
  async create(
    name: string,
    userId: string,
    parentId?: string,
    conflictAction?: ConflictAction,
  ) {
    // Nếu có parentId, kiểm tra folder cha thuộc về user
    if (parentId) {
      const parentFolder = await this.prisma.folder.findFirst({
        where: { id: parentId, userId, deletedAt: null },
      });
      if (!parentFolder) throw new NotFoundException('Parent folder not found');
    }

    // Check name conflict at parent
    const conflict = await this.nameConflictService.checkFolderConflict(
      parentId || null,
      name,
      userId,
    );

    if (conflict) {
      if (!conflictAction || conflictAction === 'skip') {
        throw new ConflictException({
          message:
            'A file or folder with this name already exists in the current folder',
          type: 'folder' as const,
          id: conflict.id,
          name: conflict.name,
        });
      }

      if (conflictAction === 'merge') {
        // Trộn nội dung vào folder có sẵn (dùng create folder làm source rỗng,
        // thực tế là upload files mới vào folder conflict — nhưng vì create chỉ tạo folder,
        // ta coi như "merge" nghĩa là không tạo folder mới, trả về folder cũ).
        // Tuy nhiên, nếu caller muốn tạo folder mới để chứa files upload kèm →
        // ta auto-rename folder mới.
        // Theo design: merge = dùng folder cũ, không tạo mới.
        this.logger.log(
          `Folder create merged into existing: "${name}" into "${conflict.name}" (id: ${conflict.id})`,
        );
        return conflict;
      }
    }

    const folder = await this.prisma.folder.create({
      data: {
        name,
        parentId,
        userId,
      },
    });

    this.logger.log(
      `Folder created: "${name}" (id: ${folder.id}, parentId: ${parentId || 'root'}, userId: ${userId})`,
    );
    return folder;
  }

  /**
   * Tạo nhiều folder hàng loạt (dùng cho upload thư mục con)
   */
  async createBatch(
    paths: string[],
    userId: string,
    parentId?: string,
  ): Promise<Record<string, string>> {
    const sortedPaths = [...paths].sort(
      (a, b) => a.split('/').length - b.split('/').length,
    );

    const folderMap = new Map<string, string>();
    const result: Record<string, string> = {};

    for (const dir of sortedPaths) {
      const parts = dir.split('/');
      const name = parts[parts.length - 1];
      const parentPath = parts.slice(0, -1).join('/');
      const currentParentId = parentPath ? folderMap.get(parentPath) : parentId;

      if (parentPath && !currentParentId) {
        this.logger.warn(
          `Skipped batch folder "${dir}": parent "${parentPath}" was not created`,
        );
        result[dir] = '';
        continue;
      }

      try {
        const folder = await this.create(
          name,
          userId,
          currentParentId,
          'merge',
        );
        folderMap.set(dir, folder.id);
        result[dir] = folder.id;
      } catch (error: unknown) {
        this.logger.warn(
          `Failed to create batch folder "${dir}": ${error instanceof Error ? error.message : String(error)}`,
        );
        result[dir] = '';
      }
    }

    return result;
  }

  /**
   * Danh sách folders — scope theo userId, ẩn soft-deleted
   */
  async findAll(userId: string, parentId?: string) {
    return this.prisma.folder.findMany({
      where: { parentId: parentId || null, userId, deletedAt: null },
      select: {
        id: true,
        name: true,
        parentId: true,
        userId: true,
        visibility: true,
        shareToken: true,
        s3PublicAccess: true,
        createdAt: true,
        updatedAt: true,
        children: {
          where: { deletedAt: null },
          select: { id: true, name: true },
        },
        files: {
          where: { deletedAt: null },
          select: { id: true, filename: true },
        },
      },
    });
  }

  /**
   * Lấy nội dung folder (folders + files) — scope theo userId, ẩn soft-deleted
   * Hỗ trợ pagination với cursor riêng cho folders và files
   */
  async getContent(
    userId: string,
    folderId: string | undefined,
    pagination: PaginationQueryDto,
  ): Promise<PaginatedFolderContent> {
    const limit = pagination.limit ?? 50;
    const sortField = pagination.sortField || 'createdAt';
    const sortDirection = pagination.sortDirection || 'desc';

    const parentWhere: Record<string, unknown> = {
      parentId: folderId || null,
      userId,
      deletedAt: null,
    };
    const filesWhere: Record<string, unknown> = {
      folderId: folderId || null,
      userId,
      status: {
        in: ['complete', 'uploading', 'buffered', 'buffer_failed'] as const,
      },
      deletedAt: null,
    };

    if (pagination.search) {
      parentWhere['name'] = {
        contains: pagination.search,
        mode: 'insensitive' as const,
      };
      filesWhere['filename'] = {
        contains: pagination.search,
        mode: 'insensitive' as const,
      };
    }

    let parsedCursor: { f?: string; fc?: string } = {};
    if (pagination.cursor) {
      try {
        const decoded = Buffer.from(pagination.cursor, 'base64').toString(
          'utf-8',
        );
        const parsed = JSON.parse(decoded) as Record<string, unknown>;
        parsedCursor = {
          f: typeof parsed.f === 'string' ? parsed.f : undefined,
          fc: typeof parsed.fc === 'string' ? parsed.fc : undefined,
        };
      } catch {
        // ignore
      }
    }

    const isQueryNextFile = !!(parsedCursor.fc && !parsedCursor.f);
    const isQueryNextFolder = !!parsedCursor.f;

    let folderOrderBy: any[] = [
      { createdAt: sortDirection },
      { id: sortDirection },
    ];
    if (sortField === 'name')
      folderOrderBy = [{ name: sortDirection }, { id: sortDirection }];

    let fileOrderBy: any[] = [
      { createdAt: sortDirection },
      { id: sortDirection },
    ];
    if (sortField === 'name')
      fileOrderBy = [{ filename: sortDirection }, { id: sortDirection }];

    const folders = isQueryNextFile
      ? []
      : await this.prisma.folder.findMany({
          where: parentWhere,
          orderBy: folderOrderBy,
          cursor: parsedCursor.f ? { id: parsedCursor.f } : undefined,
          skip: parsedCursor.f ? 1 : 0,
          select: {
            id: true,
            name: true,
            parentId: true,
            userId: true,
            visibility: true,
            shareToken: true,
            s3PublicAccess: true,
            createdAt: true,
            updatedAt: true,
          },
          take: limit + 1,
        });

    const folderHasNext = folders.length > limit;
    const folderItems = folderHasNext ? folders.slice(0, -1) : folders;
    const nextFolderCursor = folderHasNext
      ? Buffer.from(
          JSON.stringify({
            f: (folderItems[folderItems.length - 1] as { id: string }).id,
            fc: parsedCursor.fc,
          }),
        ).toString('base64')
      : null;

    const shouldFetchFiles = !isQueryNextFolder || !folderHasNext;
    const files = shouldFetchFiles
      ? await this.prisma.fileRecord.findMany({
          where: filesWhere,
          orderBy: fileOrderBy,
          cursor: parsedCursor.fc ? { id: parsedCursor.fc } : undefined,
          skip: parsedCursor.fc ? 1 : 0,
          select: {
            id: true,
            filename: true,
            size: true,
            mimeType: true,
            status: true,
            totalChunks: true,
            folderId: true,
            userId: true,
            visibility: true,
            shareToken: true,
            createdAt: true,
            updatedAt: true,
          },
          take: limit + 1,
        })
      : [];

    const fileHasNext = files.length > limit;
    const fileItems = fileHasNext ? files.slice(0, -1) : files;
    const nextFileCursor = fileHasNext
      ? Buffer.from(
          JSON.stringify({
            fc: (fileItems[fileItems.length - 1] as { id: string }).id,
          }),
        ).toString('base64')
      : null;

    // Count totals
    const [totalFolders, totalFiles] = await Promise.all([
      this.prisma.folder.count({ where: parentWhere }),
      this.prisma.fileRecord.count({ where: filesWhere }),
    ]);

    return {
      folders: folderItems,
      files: fileItems,
      nextFolderCursor,
      nextFileCursor,
      totalFolders,
      totalFiles,
    };
  }

  /**
   * Global search across ALL of the user's folders + files (any depth, không
   * scope theo parentId). Ẩn soft-deleted. Lọc theo type / format-category /
   * time-range. Dùng lại dual-cursor base64 giống hệt getContent để frontend
   * tái sử dụng pagination infra.
   */
  async searchAll(
    userId: string,
    dto: SearchQueryDto,
  ): Promise<PaginatedFolderContent> {
    const limit = dto.limit ?? 50;
    const sortField = dto.sortField || 'createdAt';
    const sortDirection = dto.sortDirection || 'desc';
    const type = dto.type || 'all';

    // Time-range fragment applied to both folders + files via createdAt.
    const createdAtRange: Record<string, Date> = {};
    if (dto.createdFrom) createdAtRange.gte = new Date(dto.createdFrom);
    if (dto.createdTo) createdAtRange.lte = new Date(dto.createdTo);
    const hasRange = Object.keys(createdAtRange).length > 0;

    // Folder where — global (no parentId gate).
    const folderWhere: Record<string, unknown> = { userId, deletedAt: null };
    if (dto.q)
      folderWhere.name = { contains: dto.q, mode: 'insensitive' as const };
    if (hasRange) folderWhere.createdAt = createdAtRange;

    // File where — global. Format filter merges an AND fragment so it composes
    // with the name/time filters (buildFormatWhere returns its own OR/NOT).
    const fileWhere: Record<string, unknown> = {
      userId,
      status: {
        in: ['complete', 'uploading', 'buffered', 'buffer_failed'] as const,
      },
      deletedAt: null,
    };
    if (dto.q)
      fileWhere.filename = { contains: dto.q, mode: 'insensitive' as const };
    if (hasRange) fileWhere.createdAt = createdAtRange;
    const formatWhere = buildFormatWhere(dto.format);
    if (formatWhere) fileWhere.AND = [formatWhere];

    // type filter decides which side runs. A format filter implies files-only
    // ONLY when type is 'all' (folders have no format); an explicit type=folder
    // must still search folders even if a stale format lingers in the query.
    const searchFolders = type === 'folder' || (type === 'all' && !dto.format);
    const searchFiles = type !== 'folder';

    let parsedCursor: { f?: string; fc?: string } = {};
    if (dto.cursor) {
      try {
        const decoded = Buffer.from(dto.cursor, 'base64').toString('utf-8');
        const parsed = JSON.parse(decoded) as Record<string, unknown>;
        parsedCursor = {
          f: typeof parsed.f === 'string' ? parsed.f : undefined,
          fc: typeof parsed.fc === 'string' ? parsed.fc : undefined,
        };
      } catch {
        // ignore malformed cursor
      }
    }

    const isQueryNextFile = !!(parsedCursor.fc && !parsedCursor.f);
    const isQueryNextFolder = !!parsedCursor.f;

    let folderOrderBy: any[] = [
      { createdAt: sortDirection },
      { id: sortDirection },
    ];
    if (sortField === 'name')
      folderOrderBy = [{ name: sortDirection }, { id: sortDirection }];

    let fileOrderBy: any[] = [
      { createdAt: sortDirection },
      { id: sortDirection },
    ];
    if (sortField === 'name')
      fileOrderBy = [{ filename: sortDirection }, { id: sortDirection }];

    const folders =
      !searchFolders || isQueryNextFile
        ? []
        : await this.prisma.folder.findMany({
            where: folderWhere,
            orderBy: folderOrderBy,
            cursor: parsedCursor.f ? { id: parsedCursor.f } : undefined,
            skip: parsedCursor.f ? 1 : 0,
            select: {
              id: true,
              name: true,
              parentId: true,
              userId: true,
              visibility: true,
              shareToken: true,
              s3PublicAccess: true,
              createdAt: true,
              updatedAt: true,
            },
            take: limit + 1,
          });

    const folderHasNext = folders.length > limit;
    const folderItems = folderHasNext ? folders.slice(0, -1) : folders;
    const nextFolderCursor = folderHasNext
      ? Buffer.from(
          JSON.stringify({
            f: (folderItems[folderItems.length - 1] as { id: string }).id,
            fc: parsedCursor.fc,
          }),
        ).toString('base64')
      : null;

    const shouldFetchFiles =
      searchFiles && (!isQueryNextFolder || !folderHasNext);
    const files = shouldFetchFiles
      ? await this.prisma.fileRecord.findMany({
          where: fileWhere,
          orderBy: fileOrderBy,
          cursor: parsedCursor.fc ? { id: parsedCursor.fc } : undefined,
          skip: parsedCursor.fc ? 1 : 0,
          select: {
            id: true,
            filename: true,
            size: true,
            mimeType: true,
            status: true,
            totalChunks: true,
            folderId: true,
            userId: true,
            visibility: true,
            shareToken: true,
            createdAt: true,
            updatedAt: true,
          },
          take: limit + 1,
        })
      : [];

    const fileHasNext = files.length > limit;
    const fileItems = fileHasNext ? files.slice(0, -1) : files;
    const nextFileCursor = fileHasNext
      ? Buffer.from(
          JSON.stringify({
            fc: (fileItems[fileItems.length - 1] as { id: string }).id,
          }),
        ).toString('base64')
      : null;

    const [totalFolders, totalFiles] = await Promise.all([
      searchFolders
        ? this.prisma.folder.count({ where: folderWhere })
        : Promise.resolve(0),
      searchFiles
        ? this.prisma.fileRecord.count({ where: fileWhere })
        : Promise.resolve(0),
    ]);

    this.logger.log(
      `search q="${dto.q ?? ''}" type=${type} format=${dto.format ?? '-'} ` +
        `range=[${dto.createdFrom ?? ''},${dto.createdTo ?? ''}] ` +
        `→ folders=${totalFolders} files=${totalFiles}`,
    );

    return {
      folders: folderItems,
      files: fileItems,
      nextFolderCursor,
      nextFileCursor,
      totalFolders,
      totalFiles,
    };
  }

  /**
   * List everything the user is CURRENTLY sharing publicly (any depth):
   *  - folders with a share link OR S3 public access
   *  - files with a share link
   * Reuses the getContent/searchAll dual-cursor shape so the frontend renders it
   * like a folder listing. where-fragments live in shared-items-where.ts (pure,
   * unit-tested). Sort createdAt desc (most-recent share-eligible first).
   */
  async listShared(
    userId: string,
    pagination: PaginationQueryDto,
  ): Promise<PaginatedSharedContent> {
    const limit = pagination.limit ?? 50;

    const folderWhere = buildSharedFolderWhere(userId);
    const fileWhere = buildSharedFileWhere(userId);

    const parsedCursor = decodeSharedListCursor(pagination.cursor);

    const isQueryNextFile = !!(parsedCursor.fc && !parsedCursor.f);
    const isQueryNextFolder = !!parsedCursor.f;

    const folders = isQueryNextFile
      ? []
      : await this.prisma.folder.findMany({
          where: folderWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          cursor: parsedCursor.f ? { id: parsedCursor.f } : undefined,
          skip: parsedCursor.f ? 1 : 0,
          select: {
            id: true,
            name: true,
            parentId: true,
            userId: true,
            visibility: true,
            shareToken: true,
            s3PublicAccess: true,
            createdAt: true,
            updatedAt: true,
          },
          take: limit + 1,
        });

    const folderHasNext = folders.length > limit;
    const folderItems = folderHasNext ? folders.slice(0, -1) : folders;
    const shouldFetchFiles =
      parsedCursor.fd !== true && (!isQueryNextFolder || !folderHasNext);
    const files = shouldFetchFiles
      ? await this.prisma.fileRecord.findMany({
          where: fileWhere,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          cursor: parsedCursor.fc ? { id: parsedCursor.fc } : undefined,
          skip: parsedCursor.fc ? 1 : 0,
          select: {
            id: true,
            filename: true,
            size: true,
            mimeType: true,
            status: true,
            totalChunks: true,
            folderId: true,
            userId: true,
            visibility: true,
            shareToken: true,
            createdAt: true,
            updatedAt: true,
          },
          take: limit + 1,
        })
      : [];

    const fileHasNext = files.length > limit;
    const fileItems = fileHasNext ? files.slice(0, -1) : files;
    const totals =
      pagination.includeTotals === false
        ? null
        : await Promise.all([
            this.prisma.folder.count({ where: folderWhere }),
            this.prisma.fileRecord.count({ where: fileWhere }),
          ]);

    const carriedFileCursor = shouldFetchFiles
      ? fileHasNext
        ? (fileItems[fileItems.length - 1] as { id: string }).id
        : undefined
      : parsedCursor.fc;
    const filesDone = shouldFetchFiles
      ? !fileHasNext
      : parsedCursor.fd === true;

    const nextFolderCursor = folderHasNext
      ? encodeSharedListCursor({
          f: (folderItems[folderItems.length - 1] as { id: string }).id,
          fc: carriedFileCursor,
          fd: filesDone || undefined,
        })
      : null;

    const nextFileCursor = fileHasNext
      ? encodeSharedListCursor({
          fc: carriedFileCursor,
        })
      : !shouldFetchFiles && parsedCursor.fc
        ? encodeSharedListCursor({
            fc: parsedCursor.fc,
          })
        : null;

    this.logger.log(
      `listShared user=${userId} → pageFolders=${folderItems.length} pageFiles=${fileItems.length}` +
        (totals ? ` totalFolders=${totals[0]} totalFiles=${totals[1]}` : ''),
    );

    return {
      folders: folderItems,
      files: fileItems,
      nextFolderCursor,
      nextFileCursor,
      ...(totals ? { totalFolders: totals[0], totalFiles: totals[1] } : {}),
    };
  }

  /**
   * Đổi tên folder
   */
  async rename(id: string, newName: string, userId: string) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
      select: { id: true, name: true, parentId: true },
    });
    if (!folder) throw new NotFoundException('Folder not found');

    const conflict = await this.nameConflictService.checkFolderConflict(
      folder.parentId,
      newName,
      userId,
      id,
    );
    if (conflict) {
      throw new ConflictException({
        message:
          'A file or folder with this name already exists in the current folder',
        type: 'folder' as const,
      });
    }

    const updated = await this.prisma.folder.update({
      where: { id },
      data: { name: newName },
    });

    this.logger.log(
      `Folder renamed: "${folder.name}" to "${newName}" (id: ${id})`,
    );
    return updated;
  }

  /**
   * Di chuyển folder (chống circular reference)
   */
  async move(
    id: string,
    newParentId: string | null,
    userId: string,
    conflictAction?: ConflictAction,
  ) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
      select: { id: true, name: true, parentId: true },
    });
    if (!folder) throw new NotFoundException('Folder not found');

    if (newParentId) {
      // 1. Không move vào chính mình
      if (id === newParentId) {
        throw new BadRequestException('Cannot move folder into itself');
      }

      // 2. Không move vào subfolder (circular reference check)
      let currentParentId: string | null = newParentId;
      while (currentParentId) {
        if (currentParentId === id) {
          throw new BadRequestException(
            'Cannot move folder into a subfolder of itself',
          );
        }
        const parentFolder: { parentId: string | null } | null =
          await this.prisma.folder.findUnique({
            where: { id: currentParentId },
            select: { parentId: true },
          });
        currentParentId = parentFolder?.parentId || null;
      }

      // 3. Dest folder phải tồn tại và thuộc về user
      const newParent = await this.prisma.folder.findFirst({
        where: { id: newParentId, userId, deletedAt: null },
        select: { id: true },
      });
      if (!newParent)
        throw new NotFoundException('Destination folder not found');
    }

    // Check conflict at destination
    const conflict = await this.nameConflictService.checkFolderConflict(
      newParentId,
      folder.name,
      userId,
      id,
    );

    if (conflict) {
      if (!conflictAction || conflictAction === 'skip') {
        throw new ConflictException({
          message:
            'A file or folder with this name already exists in the destination folder',
          type: 'folder' as const,
          id: conflict.id,
          name: conflict.name,
        });
      }

      if (conflictAction === 'merge') {
        // Merge nội dung source vào target, sau đó xoá source
        await this.nameConflictService.mergeFolderContents(
          id,
          conflict.id,
          userId,
        );
        // Xoá folder nguồn (sau khi đã merge hết nội dung)
        await this.prisma.folder.delete({ where: { id } });
        this.logger.log(
          `Folder merged during move: "${folder.name}" (id: ${id}) into "${conflict.name}" (id: ${conflict.id})`,
        );
        // Return target folder info
        const updated = await this.prisma.folder.findUnique({
          where: { id: conflict.id },
        });
        return updated;
      }
    }

    const updated = await this.prisma.folder.update({
      where: { id },
      data: { parentId: newParentId },
    });

    this.logger.log(
      `Folder moved: "${folder.name}" (id: ${id}) to parent: ${newParentId || 'root'}`,
    );
    return updated;
  }

  /**
   * Breadcrumbs — scope theo userId
   */
  async getBreadcrumbs(folderId: string, userId: string) {
    const breadcrumbs: Array<{ id: string; name: string }> = [];
    let currentId: string | null = folderId;

    while (currentId) {
      const folderData: {
        id: string;
        name: string;
        parentId: string | null;
      } | null = await this.prisma.folder.findFirst({
        where: { id: currentId, userId, deletedAt: null },
        select: { id: true, name: true, parentId: true },
      });
      if (!folderData) break;
      breadcrumbs.unshift({ id: folderData.id, name: folderData.name });
      currentId = folderData.parentId;
    }

    return breadcrumbs;
  }

  /**
   * Chia sẻ folder (tạo shareLink)
   */
  async share(id: string, userId: string) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
    });
    if (!folder) throw new NotFoundException('Folder not found');

    const shareToken =
      folder.shareToken || crypto.randomBytes(16).toString('hex');

    const updated = await this.prisma.folder.update({
      where: { id },
      data: {
        visibility: 'PUBLIC_LINK',
        shareToken,
      },
    });

    this.logger.log(`Folder shared: "${folder.name}" (folderId: ${id})`);
    return updated;
  }

  /**
   * Huỷ chia sẻ folder
   */
  async unshare(id: string, userId: string) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
    });
    if (!folder) throw new NotFoundException('Folder not found');

    const updated = await this.prisma.folder.update({
      where: { id },
      data: {
        visibility: 'PRIVATE',
        shareToken: null,
      },
    });

    this.logger.log(`Folder unshared: "${folder.name}" (folderId: ${id})`);
    return updated;
  }

  /**
   * Bật/tắt S3 public access cho bucket (root folder).
   * Chỉ áp dụng cho folder gốc (parentId = null).
   */
  async setS3PublicAccess(
    id: string,
    userId: string,
    enabled: boolean,
    listObjects?: boolean,
  ) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
    });
    if (!folder) throw new NotFoundException('Folder not found');
    if (folder.parentId !== null) {
      throw new BadRequestException(
        'Only root folders (buckets) can have S3 public access',
      );
    }

    const data: Record<string, unknown> = { s3PublicAccess: enabled };
    if (listObjects !== undefined) {
      data.s3PublicListObjects = listObjects;
    }

    const updated = await this.prisma.folder.update({
      where: { id },
      data,
    });

    this.logger.log(
      `S3 public access ${enabled ? 'enabled' : 'disabled'}${listObjects !== undefined ? ` (listObjects: ${listObjects})` : ''} for bucket: "${folder.name}" (folderId: ${id}, userId: ${userId})`,
    );
    return updated;
  }

  /**
   * Lấy nội dung folder được chia sẻ (public)
   * Xác minh targetFolderId có nằm trong nhánh của root shared folder không.
   */
  async getSharedContent(
    token: string,
    targetFolderId?: string,
    pagination?: PaginationQueryDto,
  ) {
    const rootSharedFolder = await this.prisma.folder.findFirst({
      where: { shareToken: token, visibility: 'PUBLIC_LINK' },
      select: {
        ...publicFolderSelect,
        deletedAt: true,
        user: { select: { username: true } },
      },
    });
    if (!rootSharedFolder || rootSharedFolder.deletedAt)
      throw new NotFoundException('Shared folder not found');

    const publicRootFolder = {
      id: rootSharedFolder.id,
      name: rootSharedFolder.name,
      createdAt: rootSharedFolder.createdAt,
      user: rootSharedFolder.user,
    };
    const currentFolderId = targetFolderId || rootSharedFolder.id;

    // Verify currentFolderId is a descendant of rootSharedFolder
    const isChild = await this.isDescendantOf(
      currentFolderId,
      rootSharedFolder.id,
    );

    if (!isChild)
      throw new BadRequestException('Folder is not part of this shared link');

    if (pagination) {
      const limit = pagination.limit ?? 50;
      const sortField = pagination.sortField || 'createdAt';
      const sortDirection = pagination.sortDirection || 'desc';

      const folderWhere: Record<string, unknown> = {
        parentId: currentFolderId,
        deletedAt: null,
      };
      const filesWhere: Record<string, unknown> = {
        folderId: currentFolderId,
        status: 'complete',
        deletedAt: null,
      };

      if (pagination.search) {
        folderWhere['name'] = {
          contains: pagination.search,
          mode: 'insensitive',
        };
        filesWhere['filename'] = {
          contains: pagination.search,
          mode: 'insensitive',
        };
      }

      let parsedCursor: { f?: string; fc?: string } = {};
      if (pagination.cursor) {
        try {
          const decoded = Buffer.from(pagination.cursor, 'base64').toString(
            'utf-8',
          );
          const parsed = JSON.parse(decoded) as Record<string, unknown>;
          parsedCursor = {
            f: typeof parsed.f === 'string' ? parsed.f : undefined,
            fc: typeof parsed.fc === 'string' ? parsed.fc : undefined,
          };
        } catch {
          // ignore
        }
      }

      const isQueryNextFolder = !!parsedCursor.f;
      const isQueryNextFile = !!parsedCursor.fc && !parsedCursor.f;

      let folderOrderBy: any[] = [
        { createdAt: sortDirection },
        { id: sortDirection },
      ];
      if (sortField === 'name')
        folderOrderBy = [{ name: sortDirection }, { id: sortDirection }];

      const folders = isQueryNextFile
        ? []
        : await this.prisma.folder.findMany({
            where: folderWhere,
            select: publicFolderSelect,
            orderBy: folderOrderBy,
            cursor: parsedCursor.f ? { id: parsedCursor.f } : undefined,
            skip: parsedCursor.f ? 1 : 0,
            take: limit + 1,
          });
      const foldersHasNext = folders.length > limit;
      const folderItems = foldersHasNext ? folders.slice(0, -1) : folders;
      const nextFolderCursor = foldersHasNext
        ? Buffer.from(
            JSON.stringify({ f: folderItems[folderItems.length - 1].id }),
          ).toString('base64')
        : null;

      let fileOrderBy: any[] = [
        { createdAt: sortDirection },
        { id: sortDirection },
      ];
      if (sortField === 'name')
        fileOrderBy = [{ filename: sortDirection }, { id: sortDirection }];

      const shouldFetchFiles = !isQueryNextFolder || !foldersHasNext;
      let fileCursorId = parsedCursor.fc;
      if (fileCursorId && fileCursorId.includes('_')) {
        fileCursorId = fileCursorId.split('_')[1];
      }

      const files = shouldFetchFiles
        ? await this.prisma.fileRecord.findMany({
            where: filesWhere,
            select: publicFileSelect,
            orderBy: fileOrderBy,
            cursor: fileCursorId ? { id: fileCursorId } : undefined,
            skip: fileCursorId ? 1 : 0,
            take: limit + 1,
          })
        : [];
      const filesHasNext = files.length > limit;
      const fileItems = filesHasNext ? files.slice(0, -1) : files;
      const nextFileCursor = filesHasNext
        ? Buffer.from(
            JSON.stringify({ fc: fileItems[fileItems.length - 1].id }),
          ).toString('base64')
        : null;

      const breadcrumbs = await this.buildSharedBreadcrumbs(
        currentFolderId,
        rootSharedFolder,
      );

      return {
        rootFolder: publicRootFolder,
        currentFolderId,
        folders: folderItems,
        files: fileItems,
        nextFolderCursor,
        nextFileCursor,
        breadcrumbs,
      };
    }

    // No pagination — fallback to old behavior
    const folders = await this.prisma.folder.findMany({
      where: { parentId: currentFolderId, deletedAt: null },
      select: publicFolderSelect,
      orderBy: { createdAt: 'desc' },
    });
    const files = await this.prisma.fileRecord.findMany({
      where: { folderId: currentFolderId, status: 'complete', deletedAt: null },
      select: publicFileSelect,
      orderBy: { createdAt: 'desc' },
    });

    const breadcrumbs = await this.buildSharedBreadcrumbs(
      currentFolderId,
      rootSharedFolder,
    );

    return {
      rootFolder: publicRootFolder,
      currentFolderId,
      folders,
      files,
      breadcrumbs,
    };
  }

  private async buildSharedBreadcrumbs(
    currentFolderId: string,
    rootSharedFolder: { id: string; name: string },
  ): Promise<{ id: string; name: string }[]> {
    const breadcrumbs = [];
    let bcId: string | null = currentFolderId;
    while (bcId && bcId !== rootSharedFolder.id) {
      const f: { id: string; name: string; parentId: string | null } | null =
        await this.prisma.folder.findUnique({
          where: { id: bcId },
          select: { id: true, name: true, parentId: true },
        });
      if (!f) break;
      breadcrumbs.unshift({ id: f.id, name: f.name });
      bcId = f.parentId;
    }
    breadcrumbs.unshift({
      id: rootSharedFolder.id,
      name: rootSharedFolder.name,
    });
    return breadcrumbs;
  }

  /**
   * Tải file public thuộc 1 thư mục được chia sẻ
   */
  async getSharedFileDownloadInfo(token: string, fileId: string) {
    const rootSharedFolder = await this.prisma.folder.findUnique({
      where: { shareToken: token },
    });
    if (!rootSharedFolder || rootSharedFolder.deletedAt)
      throw new NotFoundException('Shared folder not found');

    const fileRecord = await this.prisma.fileRecord.findFirst({
      where: { id: fileId, deletedAt: null },
      include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
    });
    if (!fileRecord) throw new NotFoundException('File not found');
    if (fileRecord.status !== 'complete')
      throw new BadRequestException('File upload not completed yet');

    // Verify file is a descendant of rootSharedFolder
    if (!fileRecord.folderId)
      throw new BadRequestException('File is not part of this shared link');
    const isChild = await this.isDescendantOf(
      fileRecord.folderId,
      rootSharedFolder.id,
    );

    if (!isChild)
      throw new BadRequestException('File is not part of this shared link');

    return this.transferReadService.getDownloadMetadata(fileRecord);
  }

  /**
   * Xoá thư mục — đệ quy xoá tất cả nội dung bên trong.
   */
  async delete(id: string, userId: string) {
    return this.hardDeleteFolder(
      id,
      userId,
      { deletedAt: null },
      'Thư mục không tồn tại',
      'Folder deleted',
    );
  }

  /**
   * Xoá vĩnh viễn folder từ thùng rác — đệ quy xoá tất cả nội dung bên trong.
   */
  async permanentDelete(id: string, userId: string) {
    return this.hardDeleteFolder(
      id,
      userId,
      { deletedAt: { not: null } },
      'Thư mục không tồn tại trong thùng rác',
      'Folder permanently deleted from trash',
    );
  }

  /**
   * Shared logic for delete + permanentDelete:
   * collect files → delete from Telegram → cascade delete from DB.
   */
  private async hardDeleteFolder(
    id: string,
    userId: string,
    whereExtra: { deletedAt: null } | { deletedAt: { not: null } },
    notFoundMsg: string,
    logPrefix: string,
  ) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, ...whereExtra },
    });
    if (!folder) throw new NotFoundException(notFoundMsg);

    const allFileIds = await collectFolderFileIds(this.prisma, id, userId);

    // Commit bounded file batches before deleting the folder tree.
    await this.fileLifecycleService.bulkPermanentDeleteFiles(
      allFileIds,
      userId,
    );

    await this.prisma.folder.delete({ where: { id } });

    this.logger.log(
      `${logPrefix}: "${folder.name}" (id: ${id}, files cleaned: ${allFileIds.length})`,
    );
    return folder;
  }

  /**
   * Soft delete thư mục — đệ quy soft-delete tất cả file/subfolder bên trong.
   * Giữ nguyên usedSpace.
   */
  async softDelete(id: string, userId: string) {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: null },
    });
    if (!folder) throw new NotFoundException('Thư mục không tồn tại');

    const now = new Date();
    const startedAt = Date.now();
    const counts = await softDeleteFolderTree(this.prisma, id, userId, now);
    if (!counts.folders) throw new NotFoundException('Folder not found');
    this.logger.log(
      `Folder tree moved to trash: id=${id}, userId=${userId}, folders=${counts.folders}, files=${counts.files}, durationMs=${Date.now() - startedAt}`,
    );

    this.logger.log(
      `Folder soft-deleted: "${folder.name}" (id: ${id}, userId: ${userId})`,
    );
    return { ...folder, deletedFolderIds: counts.deletedFolderIds };
  }

  /**
   * Khôi phục folder từ thùng rác — đệ quy khôi phục nội dung.
   * Nếu tên bị chiếm tại vị trí cũ → auto-rename + trả về suggested name.
   */
  async restore(
    id: string,
    userId: string,
  ): Promise<{ folder: { id: string; name: string }; autoRenamed: boolean }> {
    const folder = await this.prisma.folder.findFirst({
      where: { id, userId, deletedAt: { not: null } },
    });
    if (!folder) throw new NotFoundException('Folder not found in trash');

    // Check nếu tên folder bị chiếm tại vị trí cũ (parentId)
    const conflict = await this.nameConflictService.checkFolderConflict(
      folder.parentId,
      folder.name,
      userId,
      id,
    );

    let autoRenamed = false;
    let finalName = folder.name;

    if (conflict) {
      const existingNames = await this.nameConflictService.getExistingNames(
        folder.parentId,
        userId,
      );
      finalName = this.nameConflictService.generateUniqueName(
        folder.name,
        existingNames,
      );
      autoRenamed = true;
      this.logger.log(
        `Folder restore auto-renamed: "${folder.name}" to "${finalName}" (id: ${id})`,
      );
    }

    await this.restoreRecursive(id, folder.deletedAt!);

    // Update tên folder nếu có auto-rename
    if (autoRenamed) {
      await this.prisma.folder.update({
        where: { id },
        data: { name: finalName },
      });
    }

    this.logger.log(
      `Folder restored: "${finalName}" (id: ${id}, userId: ${userId})`,
    );
    return {
      folder: { id, name: finalName },
      autoRenamed,
    };
  }

  /**
   * Đệ quy khôi phục folder và nội dung bên trong.
   * Chỉ khôi phục items có cùng deletedAt timestamp (items bị xoá trước khi folder bị xoá sẽ không khôi phục).
   */
  private async restoreRecursive(
    folderId: string,
    deletedAt: Date,
  ): Promise<void> {
    // Khôi phục files có cùng deletedAt
    await this.prisma.fileRecord.updateMany({
      where: { folderId, deletedAt },
      data: { deletedAt: null },
    });

    // Tìm subfolders có cùng deletedAt
    const children = await this.prisma.folder.findMany({
      where: { parentId: folderId, deletedAt },
      select: { id: true },
    });

    for (const child of children) {
      await this.restoreRecursive(child.id, deletedAt);
    }

    // Khôi phục folder hiện tại
    await this.prisma.folder.update({
      where: { id: folderId },
      data: { deletedAt: null },
    });
  }

  /**
   * Danh sách folders trong thùng rác — chỉ hiện top-level (folders bị xoá trực tiếp,
   * không hiện subfolders đã bị xoá theo cascade).
   */
  async listTrash(
    userId: string,
    pagination: PaginationQueryDto,
  ): Promise<PaginatedResponse<unknown>> {
    const limit = pagination.limit ?? 20;
    const where: Record<string, unknown> = {
      userId,
      deletedAt: { not: null },
      OR: [{ parentId: null }, { parent: { deletedAt: null } }],
    };

    if (pagination.search) {
      where.name = { contains: pagination.search, mode: 'insensitive' };
    }

    if (pagination.cursor) {
      try {
        const decoded = Buffer.from(pagination.cursor, 'base64').toString(
          'utf-8',
        );
        const [timestamp, id] = decoded.split('_');
        where.deletedAt = {
          lt: new Date(timestamp),
        };
        // Secondary sort by id for same timestamp
        where.OR = [
          { deletedAt: { lt: new Date(timestamp) } },
          { deletedAt: new Date(timestamp), id: { lt: id } },
        ];
      } catch {
        // Invalid cursor, ignore
      }
    }

    const data = await this.prisma.folder.findMany({
      where,
      orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasNext = data.length > limit;
    const items = hasNext ? data.slice(0, -1) : data;
    const nextCursor = hasNext
      ? Buffer.from(
          `${(items[items.length - 1] as { deletedAt: Date }).deletedAt.toISOString()}_${(items[items.length - 1] as { id: string }).id}`,
        ).toString('base64')
      : null;

    const total = await this.prisma.folder.count({ where });

    return { data: items, nextCursor, total };
  }

  /**
   * Kiểm tra folderId có phải descendant (hoặc chính nó) của ancestorId.
   * Đi ngược parent chain, bỏ qua folder đã soft-delete.
   */
  /**
   * Tạo signed download URL cho file trong shared folder
   */
  async generateShareFolderDownloadToken(
    shareToken: string,
    fileId: string,
  ): Promise<{ url: string; expiresAt: string }> {
    const fileRecord = await validateSharedFolderFile({
      prisma: this.prisma,
      shareToken,
      fileId,
      isDescendantOf: (fId, ancId) => this.isDescendantOf(fId, ancId),
    });

    const selectedNode = await this.nodeScheduler?.resolveNodeForDownload({
      status: fileRecord.status,
      bufferNodeId: fileRecord.bufferNodeId,
    });

    const ttl = await this.transferReadService.getDownloadTtl();
    const exp = await this.transferReadService.getSignedTokenExpiry(ttl);
    const jwtSecret = process.env.JWT_SECRET || 'default_jwt_secret';
    const token = signTransferToken(
      {
        fid: fileId,
        st: shareToken,
        pur: 'download',
        nid: selectedNode?.nodeId ?? '',
        exp,
      },
      jwtSecret,
    );
    const expiresAt = new Date(exp * 1000).toISOString();

    this.logger.debug(
      `Share folder download token generated: fileId=${fileId}, nodeId=${selectedNode?.nodeId ?? 'default'}, ttl=${ttl}s`,
    );
    return {
      url: buildTransferUrl(`/files/d/${token}`, selectedNode?.publicUrl),
      expiresAt,
    };
  }

  async resolveSharedFolderTransferRedirect(
    shareToken: string,
    fileId: string,
    action: 'download' | 'stream',
  ): Promise<string | null> {
    return resolveSharedFolderNodeRedirect({
      prisma: this.prisma,
      nodeScheduler: this.nodeScheduler,
      logger: this.logger,
      shareToken,
      fileId,
      action,
      isDescendantOf: (fId, ancId) => this.isDescendantOf(fId, ancId),
    });
  }

  async isDescendantOf(folderId: string, ancestorId: string): Promise<boolean> {
    let currentId: string | null = folderId;
    while (currentId) {
      if (currentId === ancestorId) return true;
      const folder: { parentId: string | null; deletedAt: Date | null } | null =
        await this.prisma.folder.findUnique({
          where: { id: currentId },
          select: { parentId: true, deletedAt: true },
        });
      if (!folder || folder.deletedAt) return false;
      currentId = folder.parentId;
    }
    return false;
  }
}
