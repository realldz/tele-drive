import { Module } from '@nestjs/common';
import { CoreServerModule } from './core-server.module';

@Module({
  imports: [CoreServerModule],
})
export class AppModule {}
