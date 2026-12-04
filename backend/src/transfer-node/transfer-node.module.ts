import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { SettingsModule } from '../settings/settings.module';
import { AdminTransferNodesController } from './admin-transfer-nodes.controller';
import { BotLeaseService } from './bot-lease.service';
import { NodeTunnelService } from './node-tunnel.service';
import { TelegramBotVaultService } from './telegram-bot-vault.service';
import { TransferNodeFailoverCron } from './transfer-node-failover.cron';
import { TransferNodeRegistryService } from './transfer-node-registry.service';
import { TransferNodeSchedulerService } from './transfer-node-scheduler.service';
import { TransferNodeService } from './transfer-node.service';

@Global()
@Module({
  imports: [PrismaModule, RedisModule, SettingsModule],
  controllers: [AdminTransferNodesController],
  providers: [
    TelegramBotVaultService,
    BotLeaseService,
    TransferNodeRegistryService,
    TransferNodeService,
    TransferNodeSchedulerService,
    TransferNodeFailoverCron,
    NodeTunnelService,
  ],
  exports: [
    TelegramBotVaultService,
    BotLeaseService,
    TransferNodeRegistryService,
    TransferNodeService,
    TransferNodeSchedulerService,
    NodeTunnelService,
  ],
})
export class TransferNodeModule {}
