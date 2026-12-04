import { Module } from '@nestjs/common';
import { CryptoModule } from '../crypto/crypto.module';
import { DownloadZipModule } from '../download-zip/download-zip.module';
import { FileModule } from '../file/file.module';
import { FolderModule } from '../folder/folder.module';
import { PrismaModule } from '../prisma/prisma.module';
import { S3Module } from '../s3/s3.module';
import { TransferNodeModule } from '../transfer-node/transfer-node.module';
import { GrpcCoreController } from './grpc-core.controller';
import { GrpcNodeStreamService } from './grpc-node-stream.service';

@Module({
  imports: [
    PrismaModule,
    FolderModule,
    FileModule,
    DownloadZipModule,
    CryptoModule,
    S3Module,
    TransferNodeModule,
  ],
  controllers: [GrpcCoreController],
  providers: [GrpcNodeStreamService],
  exports: [GrpcNodeStreamService],
})
export class GrpcCoreModule {}
