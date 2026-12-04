import {
  Body,
  Controller,
  Delete,
  Get,
  Head,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Optional,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AdminGuard } from '../auth/admin.guard';
import { OptionalJwtGuard } from '../auth/optional-jwt.guard';
import { Public } from '../auth/public.decorator';
import { BandwidthInterceptor } from '../common/bandwidth.interceptor';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { StreamCookieGuard } from '../common/guards/stream-cookie.guard';
import type { ConflictAction } from '../common/name-conflict.service';
import { TrashCleanupService } from '../common/trash-cleanup.service';
import type { AuthenticatedRequest } from '../common/types/request';
import { getClientIp } from '../common/utils/get-client-ip';
import { MAX_CHUNK_SIZE } from '../config/upload.config';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { TransferNodeService } from '../transfer-node';
import { InitUploadDto } from './dto/init-upload.dto';
import { FileLifecycleService } from './file-lifecycle.service';
import { FileMaintenanceService } from './file-maintenance.service';
import { FileMetadataService } from './file-metadata.service';
import { TransferReadService } from './transfer-read.service';
import { UploadSessionService } from './upload-session.service';

@SkipThrottle()
@Controller(['files', 'transfer'])
export class FileController {
  private readonly logger = new Logger(FileController.name);

  constructor(
    private readonly fileMetadataService: FileMetadataService,
    private readonly fileLifecycleService: FileLifecycleService,
    private readonly fileMaintenanceService: FileMaintenanceService,
    private readonly transferReadService: TransferReadService,
    private readonly uploadSessionService: UploadSessionService,
    private readonly cryptoService: CryptoService,
    private readonly trashCleanupService: TrashCleanupService,
    private readonly prisma: PrismaService,
    @Optional() private readonly transferNodeService?: TransferNodeService,
  ) {}

  @Public()
  @Get('config')
  async getConfig() {
    return {
      maxChunkSize: MAX_CHUNK_SIZE,
      maxConcurrentChunks:
        await this.uploadSessionService.getMaxConcurrentChunks(),
    };
  }

  @Get('buffer-status')
  async getBufferStatus(
    @Query('ids') ids: string,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!ids) return [];
    const fileIds = ids.split(',').filter(Boolean).slice(0, 50);
    return this.prisma.fileRecord.findMany({
      where: { id: { in: fileIds }, userId: req.user.userId },
      select: { id: true, status: true },
    });
  }

  @Post('upload')
  upload(): never {
    throw new HttpException(
      {
        error: 'use_chunked_upload',
        message:
          'Simple upload is disabled; use the chunked upload flow (upload/init).',
      },
      HttpStatus.GONE,
    );
  }

  @Post('upload/init')
  async initChunkedUpload(
    @Body() body: InitUploadDto,
    @Query('onConflict')
    onConflict: 'overwrite' | 'rename' | 'error' | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const cfRegionHeader = req.headers['cf-ipcountry'];
    const preferredRegion =
      typeof cfRegionHeader === 'string' ? cfRegionHeader : null;

    return this.uploadSessionService.initChunkedUpload(
      body.filename,
      body.size,
      body.mimeType,
      body.totalChunks,
      req.user.userId,
      body.folderId,
      onConflict as ConflictAction | undefined,
      preferredRegion,
    );
  }

  @Post('upload/:fileId/chunk/:index')
  uploadChunk(
    @Param('fileId') fileId: string,
    @Param('index', ParseIntPipe) index: number,
  ): never {
    this.logger.warn(
      `Chunk upload hit NestJS control plane directly (fileId=${fileId}, chunk=${index}); chunks must route to Transfer Node`,
    );
    throw new HttpException(
      {
        error: 'route_to_transfer_node',
        message:
          'Chunk binary ingestion is served directly by Transfer Nodes (use transferBaseUrl from upload/init).',
        retryAfter: 2,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  @Post('upload/:fileId/complete')
  async completeUpload(
    @Param('fileId') fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.uploadSessionService.completeChunkedUpload(
      fileId,
      req.user.userId,
    );
    this.logger.log(
      `Chunked upload completed: fileId=${fileId}, userId=${req.user.userId}`,
    );
    return result;
  }

  @Post('upload/:fileId/abort')
  async abortUpload(
    @Param('fileId') fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.uploadSessionService.abortUpload(
      fileId,
      req.user.userId,
    );
    this.logger.log(
      `Upload aborted: fileId=${fileId}, userId=${req.user.userId}`,
    );
    return result;
  }

  @Get('upload/:fileId/status')
  getUploadStatus(
    @Param('fileId') fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.uploadSessionService.getUploadedChunks(fileId, req.user.userId);
  }

  @Get(':id/info')
  getFileInfo(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.fileMetadataService.getFileInfo(id, req.user.userId);
  }

  // ── Stateless Signed Download / Preview Tokens ─────────────────────────

  @Post(':id/preview-token')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  generatePreviewToken(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transferReadService.generatePreviewToken(
      id,
      req.user.userId,
      getClientIp(req),
    );
  }

  @Post(':id/download-token')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  generateDownloadToken(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.transferReadService.generateDownloadToken(
      id,
      req.user.userId,
      getClientIp(req),
    );
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Post('share/:token/download-token')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  generateShareDownloadToken(
    @Param('token') token: string,
    @Req() req: Request,
  ) {
    return this.transferReadService.generateShareDownloadToken(
      token,
      getClientIp(req),
    );
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Post('share/:token/preview-token')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  generateSharePreviewToken(
    @Param('token') token: string,
    @Req() req: Request & { user?: { userId: string } },
  ) {
    return this.transferReadService.generateSharePreviewToken(
      token,
      req.user?.userId,
      getClientIp(req),
    );
  }

  @Public()
  @Head('p/:token')
  @HttpCode(HttpStatus.OK)
  async checkPreviewToken(@Param('token') token: string, @Res() res: Response) {
    await this.transferReadService.previewBySignedToken(token);
    res.status(200).end();
  }

  @Public()
  @Head('d/:token')
  @HttpCode(HttpStatus.OK)
  async checkSignedToken(@Param('token') token: string, @Res() res: Response) {
    await this.transferReadService.downloadBySignedToken(token);
    res.status(200).end();
  }

  // ── Stream Cookie ──────────────────────────────────────────────────────

  @Post('stream-cookie')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  async issueStreamCookie(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ttl = await this.transferReadService.getStreamTtl();
    const token = this.cryptoService.createStreamCookieToken(
      req.user.userId,
      ttl,
    );
    const crossOrigin = Boolean(process.env.PUBLIC_TRANSFER_URL);
    res.cookie('stream_token', token, {
      httpOnly: true,
      sameSite: crossOrigin ? 'none' : 'lax',
      secure: crossOrigin || process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: ttl * 1000,
    });
    return { expiresAt: new Date(Date.now() + ttl * 1000).toISOString(), ttl };
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Post('stream-cookie/guest')
  @UseInterceptors(BandwidthInterceptor)
  @SetMetadata('BANDWIDTH_CHECK_ONLY', true)
  async issueGuestStreamCookie(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const typedReq = req as unknown as AuthenticatedRequest;
    const ttl = await this.transferReadService.getStreamTtl();
    const subject = typedReq.user?.userId ?? `guest:${getClientIp(req)}`;
    const token = this.cryptoService.createStreamCookieToken(subject, ttl);
    const crossOrigin = Boolean(process.env.PUBLIC_TRANSFER_URL);
    res.cookie('stream_token', token, {
      httpOnly: true,
      sameSite: crossOrigin ? 'none' : 'lax',
      secure: crossOrigin || process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: ttl * 1000,
    });
    return { expiresAt: new Date(Date.now() + ttl * 1000).toISOString(), ttl };
  }

  @Public()
  @Delete('stream-cookie')
  clearStreamCookie(@Res({ passthrough: true }) res: Response) {
    res.clearCookie('stream_token', { path: '/' });
    return { success: true };
  }

  @Public()
  @UseGuards(StreamCookieGuard)
  @Get('stream/:id')
  async redirectStreamByCookie(
    @Param('id') id: string,
    @Req() req: Request & { streamUser?: { sub: string; exp: number } },
    @Res() res: Response,
  ) {
    const sub = req.streamUser?.sub;
    if (!sub) throw new UnauthorizedException('Missing stream cookie');
    const url = await this.transferReadService.resolveDirectStreamUrl(
      id,
      sub.startsWith('guest:') ? undefined : sub,
      getClientIp(req),
    );
    return res.redirect(HttpStatus.TEMPORARY_REDIRECT, url);
  }

  @Head(':id/download')
  @HttpCode(HttpStatus.OK)
  async checkDownload(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    await this.fileMetadataService.getFileInfo(id, req.user.userId);
    res.status(200).end();
  }

  // ── File CRUD ──────────────────────────────────────────────────────────

  @Patch(':id/rename')
  async rename(
    @Param('id') id: string,
    @Body('name') name: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.fileMetadataService.rename(
      id,
      name,
      req.user.userId,
    );
    this.logger.log(
      `File renamed: id=${id}, userId=${req.user.userId}, name="${name}"`,
    );
    return result;
  }

  @Patch(':id/move')
  async move(
    @Param('id') id: string,
    @Body('folderId') folderId: string | null,
    @Body('conflictAction') conflictAction: ConflictAction | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.fileMetadataService.move(
      id,
      folderId,
      req.user.userId,
      conflictAction,
    );
    this.logger.log(
      `File moved: id=${id}, userId=${req.user.userId}, folderId=${folderId || 'root'}`,
    );
    return result;
  }

  @Post(':id/share')
  async share(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.fileMetadataService.share(id, req.user.userId);
    this.logger.log(`File shared: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Post(':id/unshare')
  async unshare(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.fileMetadataService.unshare(id, req.user.userId);
    this.logger.log(`File unshared: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Public()
  @UseGuards(OptionalJwtGuard)
  @Get('share/:token')
  getSharedFile(@Param('token') token: string) {
    return this.fileMetadataService.getSharedFileInfo(token);
  }

  @Delete('trash/empty')
  async emptyTrash(@Req() req: AuthenticatedRequest) {
    const result = await this.fileLifecycleService.emptyTrash(req.user.userId);
    this.logger.log(`Trash emptied: userId=${req.user.userId}`);
    return result;
  }

  @Post('trash/cleanup')
  @HttpCode(HttpStatus.ACCEPTED)
  startTrashCleanup(@Req() req: AuthenticatedRequest) {
    return this.trashCleanupService.startCleanup(req.user.userId);
  }

  @Get('trash/cleanup-status')
  getTrashCleanupStatus(@Req() req: AuthenticatedRequest) {
    return this.trashCleanupService.getCleanupStatus(req.user.userId);
  }

  @Delete(':id')
  async softDelete(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.fileMetadataService.softDelete(
      id,
      req.user.userId,
    );
    this.logger.log(`File soft-deleted: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Get('trash/list')
  listTrash(
    @Query() pagination: PaginationQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.fileMetadataService.listTrash(req.user.userId, pagination);
  }

  @Patch(':id/restore')
  async restore(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.fileMetadataService.restore(id, req.user.userId);
    this.logger.log(`File restored: id=${id}, userId=${req.user.userId}`);
    return result;
  }

  @Delete(':id/permanent')
  async permanentDelete(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.fileLifecycleService.permanentDelete(
      id,
      req.user.userId,
    );
    this.logger.log(
      `File permanently deleted: id=${id}, userId=${req.user.userId}`,
    );
    return result;
  }

  @Post(':id/buffer-retry')
  async retryBuffer(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const file = await this.prisma.fileRecord.findFirst({
      where: {
        id,
        userId: req.user.userId,
        status: 'buffer_failed',
      },
    });
    if (!file) {
      throw new NotFoundException('File not found or not in failed status');
    }

    const updated = await this.prisma.fileRecord.update({
      where: { id },
      data: { status: 'buffered', bufferRetries: 0 },
    });

    if (file.bufferNodeId && this.transferNodeService) {
      await this.transferNodeService
        .retryNodeBuffers(file.bufferNodeId)
        .catch(() => {});
    }
    return updated;
  }

  @UseGuards(AdminGuard)
  @Post('admin/reindex-bots')
  reindexBots() {
    return this.fileMaintenanceService.reindexUnavailableBots();
  }
}
