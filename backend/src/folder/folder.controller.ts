import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpStatus,
  UseInterceptors,
  UseGuards,
  Logger,
  SetMetadata,
} from '@nestjs/common';
import { FolderService } from './folder.service';
import { TransferReadService } from '../file/transfer-read.service';
import { Public } from '../auth/public.decorator';
import { OptionalJwtGuard } from '../auth/optional-jwt.guard';
import { BandwidthInterceptor } from '../common/bandwidth.interceptor';
import { CreateFolderDto } from './dto/create-folder.dto';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import type { AuthenticatedRequest } from '../common/types/request';
import type { Response, Request } from 'express';
import type { ConflictAction } from '../common/name-conflict.service';

@Controller('folders')
export class FolderController {
  private readonly logger = new Logger(FolderController.name);

  constructor(
    private readonly folderService: FolderService,
    private readonly transferReadService: TransferReadService,
  ) {}

  @Post()
  async create(
    @Body() body: CreateFolderDto,
    @Query('onConflict') onConflict: 'merge' | 'error' | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.create(
      body.name,
      req.user.userId,
      body.parentId || undefined,
      onConflict as ConflictAction | undefined,
    );
    this.logger.log(
      `Folder created: name="${body.name}", userId=${req.user.userId}, parentId=${body.parentId || 'root'}, conflict=${onConflict || 'error'}`,
    );
    return result;
  }

  @Post('batch')
  async createBatch(
    @Body() body: { paths: string[]; parentId?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.createBatch(
      body.paths,
      req.user.userId,
      body.parentId || undefined,
    );
    this.logger.log(
      `Batch folders created: count=${body.paths.length}, userId=${req.user.userId}, parentId=${body.parentId || 'root'}`,
    );
    return result;
  }

  @Get('content')
  getContent(
    @Query() pagination: PaginationQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.folderService.getContent(
      req.user.userId,
      pagination.folderId,
      pagination,
    );
  }

  @Get('search')
  search(@Query() dto: SearchQueryDto, @Req() req: AuthenticatedRequest) {
    return this.folderService.searchAll(req.user.userId, dto);
  }

  @Get('trash/list')
  listTrash(
    @Query() pagination: PaginationQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.folderService.listTrash(req.user.userId, pagination);
  }

  @Get('shared')
  listShared(
    @Query() pagination: PaginationQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.folderService.listShared(req.user.userId, pagination);
  }

  @Get()
  findAll(
    @Query('parentId') parentId: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.folderService.findAll(req.user.userId, parentId);
  }

  @Get(':id/breadcrumbs')
  getBreadcrumbs(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.folderService.getBreadcrumbs(id, req.user.userId);
  }

  @Patch(':id/rename')
  async rename(
    @Param('id') id: string,
    @Body('name') name: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.rename(id, name, req.user.userId);
    this.logger.log(
      `Folder renamed: id=${id}, userId=${req.user.userId}, name="${name}"`,
    );
    return result;
  }

  @Patch(':id/move')
  async move(
    @Param('id') id: string,
    @Body('parentId') parentId: string | null,
    @Body('conflictAction') conflictAction: ConflictAction | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.move(
      id,
      parentId,
      req.user.userId,
      conflictAction,
    );
    this.logger.log(
      `Folder moved: id=${id}, userId=${req.user.userId}, parentId=${parentId || 'root'}, conflictAction=${conflictAction || 'error'}`,
    );
    return result;
  }

  @Delete(':id')
  async softDelete(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.folderService.softDelete(id, req.user.userId);
    this.logger.log(`Folder soft-deleted: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Patch(':id/restore')
  async restore(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.folderService.restore(id, req.user.userId);
    this.logger.log(`Folder restored: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Delete(':id/permanent')
  async permanentDelete(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.permanentDelete(
      id,
      req.user.userId,
    );
    this.logger.log(
      `Folder permanently deleted: id=${id}, userId=${req.user.userId}`,
    );
    return result;
  }

  @Post(':id/share')
  async share(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.folderService.share(id, req.user.userId);
    this.logger.log(`Folder shared: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Post(':id/unshare')
  async unshare(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.folderService.unshare(id, req.user.userId);
    this.logger.log(`Folder unshared: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Put(':id/s3-public-access')
  async setS3PublicAccess(
    @Param('id') id: string,
    @Body('enabled') enabled: boolean,
    @Body('listObjects') listObjects: boolean | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.folderService.setS3PublicAccess(
      id,
      req.user.userId,
      enabled,
      listObjects,
    );
    this.logger.log(
      `S3 public access ${enabled ? 'enabled' : 'disabled'}: id=${id}, userId=${req.user.userId}`,
    );
    return result;
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Get('share/:token')
  getSharedContent(
    @Param('token') token: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.folderService.getSharedContent(
      token,
      pagination.folderId,
      pagination,
    );
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Post('share/:token/download-token/:fileId')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  generateShareFolderDownloadToken(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
  ) {
    return this.folderService.generateShareFolderDownloadToken(token, fileId);
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @UseInterceptors(BandwidthInterceptor)
  @Get('share/:token/download/:fileId')
  async downloadSharedFile(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const redirectUrl =
      await this.folderService.resolveSharedFolderTransferRedirect(
        token,
        fileId,
        'download',
      );
    if (redirectUrl) {
      return res.redirect(HttpStatus.TEMPORARY_REDIRECT, redirectUrl);
    }
    const downloadInfo = await this.folderService.getSharedFileDownloadInfo(
      token,
      fileId,
    );
    return this.transferReadService.processDownload(
      downloadInfo,
      res,
      req.headers.range,
    );
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @UseInterceptors(BandwidthInterceptor)
  @Get('share/:token/stream/:fileId')
  async streamSharedFolderFile(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const redirectUrl =
      await this.folderService.resolveSharedFolderTransferRedirect(
        token,
        fileId,
        'stream',
      );
    if (redirectUrl) {
      return res.redirect(HttpStatus.TEMPORARY_REDIRECT, redirectUrl);
    }
    const downloadInfo = await this.folderService.getSharedFileDownloadInfo(
      token,
      fileId,
    );
    return this.transferReadService.processStream(
      downloadInfo,
      req.headers.range,
      res,
    );
  }
}
