import { AppModule } from './app.module';
import { bootstrapNestApp } from './bootstrap';

async function bootstrap() {
  await bootstrapNestApp(AppModule, {
    appName: 'Core Control Plane API',
    port: process.env.CORE_PORT ?? process.env.PORT ?? 3001,
    enableS3RawBodyRouting: true,
    enableCoreGrpc: true,
  });
}

void bootstrap();
