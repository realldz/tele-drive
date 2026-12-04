import { Module } from '@nestjs/common';
import { BandwidthModule } from '../common/bandwidth.module';
import { FolderModule } from '../folder/folder.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TransferNodeModule } from '../transfer-node/transfer-node.module';
import { DownloadZipController } from './download-zip.controller';
import { DownloadZipService } from './download-zip.service';

@Module({
  imports: [PrismaModule, FolderModule, BandwidthModule, TransferNodeModule],
  controllers: [DownloadZipController],
  providers: [DownloadZipService],
  exports: [DownloadZipService],
})
export class DownloadZipModule {}
