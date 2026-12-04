import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CdnPurgeService } from '../common/cdn-purge.service';
import { NameConflictModule } from '../common/name-conflict.module';
import { TempStorageModule } from '../common/temp-storage/temp-storage.module';
import { TrashCleanupService } from '../common/trash-cleanup.service';
import { CryptoModule } from '../crypto/crypto.module';
import { SettingsModule } from '../settings/settings.module';
import { TelegramModule } from '../telegram/telegram.module';
import { TransferNodeModule } from '../transfer-node/transfer-node.module';
import { FileLifecycleService } from './file-lifecycle.service';
import { FileMaintenanceService } from './file-maintenance.service';
import { FileMetadataService } from './file-metadata.service';
import { FileStorageUploadService } from './file-storage-upload.service';
import { FileController } from './file.controller';
import { TransferReadService } from './transfer-read.service';
import { UploadBufferService } from './upload-buffer.service';
import { UploadSessionService } from './upload-session.service';

@Module({
  imports: [
    TelegramModule,
    CryptoModule,
    SettingsModule,
    AuthModule,
    NameConflictModule,
    TempStorageModule,
    TransferNodeModule,
  ],
  controllers: [FileController],
  providers: [
    FileMetadataService,
    FileLifecycleService,
    FileStorageUploadService,
    FileMaintenanceService,
    TrashCleanupService,
    CdnPurgeService,
    TransferReadService,
    UploadSessionService,
    UploadBufferService,
  ],
  exports: [
    FileMetadataService,
    FileLifecycleService,
    FileStorageUploadService,
    FileMaintenanceService,
    TransferReadService,
    UploadSessionService,
    UploadBufferService,
  ],
})
export class FileModule {}
