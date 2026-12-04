import { Module } from '@nestjs/common';
import { TransferNodeModule } from '../transfer-node/transfer-node.module';
import { AdminDashboardController } from './admin-dashboard.controller';
import { AdminDashboardService } from './admin-dashboard.service';
import { AdminSystemController } from './admin-system.controller';

@Module({
  imports: [TransferNodeModule],
  controllers: [AdminDashboardController, AdminSystemController],
  providers: [AdminDashboardService],
})
export class AdminDashboardModule {}
