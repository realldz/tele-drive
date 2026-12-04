import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import {
  CreateTelegramBotDto,
  CreateTransferNodeDto,
  SetTransferNodeStateDto,
  UpdateTelegramBotDto,
  UpdateTransferNodeDto,
} from './dto/transfer-node.dto';
import { TelegramBotVaultService } from './telegram-bot-vault.service';
import { TransferNodeService } from './transfer-node.service';
import type {
  TelegramBotItem,
  TransferNodeItem,
  TransferNodeProvisionResult,
} from './transfer-node.types';

@UseGuards(AdminGuard)
@Controller('admin')
export class AdminTransferNodesController {
  constructor(
    private readonly transferNodeService: TransferNodeService,
    private readonly botVaultService: TelegramBotVaultService,
  ) {}

  // --- Transfer Nodes Management ---

  @Get('nodes')
  listNodes(): Promise<TransferNodeItem[]> {
    return this.transferNodeService.listNodes();
  }

  @Post('nodes')
  createNode(
    @Body() dto: CreateTransferNodeDto,
  ): Promise<TransferNodeProvisionResult> {
    return this.transferNodeService.createNode(dto);
  }

  @Patch('nodes/:id')
  updateNode(
    @Param('id') id: string,
    @Body() dto: UpdateTransferNodeDto,
  ): Promise<TransferNodeItem> {
    return this.transferNodeService.updateNode(id, dto);
  }

  @Post('nodes/:id/state')
  @HttpCode(HttpStatus.OK)
  setNodeState(
    @Param('id') id: string,
    @Body() dto: SetTransferNodeStateDto,
  ): Promise<TransferNodeItem> {
    return this.transferNodeService.setNodeState(id, dto.desiredState);
  }

  @Post('nodes/:id/rotate-token')
  @HttpCode(HttpStatus.OK)
  rotateToken(@Param('id') id: string): Promise<TransferNodeProvisionResult> {
    return this.transferNodeService.rotateToken(id);
  }

  @Post('nodes/:id/force-evict')
  @HttpCode(HttpStatus.OK)
  forceEvictNode(@Param('id') id: string) {
    return this.transferNodeService.forceEvictNode(id);
  }

  @Post('nodes/:id/retry-buffers')
  @HttpCode(HttpStatus.OK)
  retryNodeBuffers(@Param('id') id: string) {
    return this.transferNodeService.retryNodeBuffers(id);
  }

  @Delete('nodes/:id/alerts')
  clearNodeAlerts(@Param('id') id: string): Promise<TransferNodeItem> {
    return this.transferNodeService.clearNodeAlerts(id);
  }

  @Delete('nodes/:id')
  deleteNode(@Param('id') id: string) {
    return this.transferNodeService.deleteNode(id);
  }

  // --- Centralized Telegram Bot Pool Management ---

  @Get('telegram-bots')
  listTelegramBots(): Promise<TelegramBotItem[]> {
    return this.botVaultService.listBots();
  }

  @Post('telegram-bots')
  addTelegramBot(@Body() dto: CreateTelegramBotDto): Promise<TelegramBotItem> {
    return this.botVaultService.addBot(dto);
  }

  @Patch('telegram-bots/:id')
  updateTelegramBot(
    @Param('id') id: string,
    @Body() dto: UpdateTelegramBotDto,
  ): Promise<TelegramBotItem> {
    return this.botVaultService.updateBot(id, dto);
  }

  @Delete('telegram-bots/:id')
  deleteTelegramBot(@Param('id') id: string) {
    return this.botVaultService.deleteBot(id);
  }
}
