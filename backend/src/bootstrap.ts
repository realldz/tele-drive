import { createS3RoutingMiddleware } from './common/middleware/s3-routing.middleware';
import {
  Logger,
  ValidationPipe,
  VersioningType,
  type INestApplication,
  type Type,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import helmet from 'helmet';
import type { Express, NextFunction, Request, Response } from 'express';
import * as bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
import type * as http from 'http';
import { join } from 'path';
import { requestIdMiddleware } from './common/middleware/request-id.middleware';
import { rejectBrotliRequestEncoding } from './common/middleware/reject-brotli-request.middleware';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { buildServerCredentials } from './grpc/grpc-tls';
import { NodeTunnelService } from './transfer-node/node-tunnel.service';

type BootstrapOptions = {
  appName: string;
  port?: number | string;
  enableS3RawBodyRouting?: boolean;
  enableCoreGrpc?: boolean;
};

export async function attachCoreGrpcServer(
  app: INestApplication,
): Promise<void> {
  const logger = new Logger('Bootstrap');
  const grpcPort = process.env.GRPC_PORT || '50051';
  const grpcCredentials = buildServerCredentials();

  if (grpcCredentials) {
    logger.log('gRPC server mTLS enabled (client cert required)');
  } else {
    logger.log(
      'gRPC server bound in plaintext mode (external auth terminated via WSS node-tunnel)',
    );
  }

  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      package: ['core'],
      protoPath: [join(__dirname, 'grpc/proto/core.proto')],
      url: `0.0.0.0:${grpcPort}`,
      ...(grpcCredentials ? { credentials: grpcCredentials } : {}),
      keepalive: {
        keepaliveTimeMs: 30000,
        keepaliveTimeoutMs: 10000,
        keepalivePermitWithoutCalls: 1,
        http2MaxPingsWithoutData: 0,
      },
      loader: {
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
      },
      maxReceiveMessageLength: 10 * 1024 * 1024,
      maxSendMessageLength: 10 * 1024 * 1024,
    },
  });

  await app.startAllMicroservices();
  logger.log(`CoreService gRPC server listening on 0.0.0.0:${grpcPort}`);
}

export async function bootstrapNestApp(
  rootModule: Type<unknown>,
  options: BootstrapOptions,
) {
  const isProduction = process.env.NODE_ENV === 'production';

  (BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function (
    this: bigint,
  ) {
    return this.toString();
  };

  const app = await NestFactory.create(rootModule, {
    bodyParser: false,
    bufferLogs: true,
  });

  const winstonLogger = app.get<{ log: (msg: string, ctx?: string) => void }>(
    WINSTON_MODULE_NEST_PROVIDER,
  );
  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));

  app.use(requestIdMiddleware);
  app.useGlobalFilters(new GlobalExceptionFilter());

  const expressApp = app.getHttpAdapter().getInstance() as Express;
  expressApp.set('trust proxy', 1);

  if (options.enableS3RawBodyRouting) {
    expressApp.use(createS3RoutingMiddleware(process.env.S3_DOMAIN || ''));
    expressApp.use(rejectBrotliRequestEncoding);

    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path && (req.path.startsWith('/s3/') || req.path === '/s3')) {
        next();
        return;
      }
      bodyParser.json({ limit: '10mb' })(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        bodyParser.urlencoded({ extended: true, limit: '10mb' })(
          req,
          res,
          next,
        );
      });
    });
  } else {
    expressApp.use(rejectBrotliRequestEncoding);
    expressApp.use(bodyParser.json({ limit: '10mb' }));
    expressApp.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
  }

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(cookieParser());

  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const corsOrigin = process.env.CORS_ORIGIN;
  app.enableCors({
    origin: corsOrigin || true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
    exposedHeaders: ['X-Bandwidth-Reset', 'X-Request-ID'],
  });

  if (options.enableCoreGrpc !== false) {
    await attachCoreGrpcServer(app);
  }

  try {
    const tunnelService = app.get(NodeTunnelService, { strict: false });
    if (tunnelService) {
      tunnelService.attachToServer(app.getHttpServer() as http.Server);
    }
  } catch {
    // Module may omit TransferNodeModule in isolated test harnesses
  }

  const port = options.port ?? process.env.PORT ?? 3001;
  await app.listen(port);

  winstonLogger.log(
    `${options.appName} started on port ${port} [${isProduction ? 'PRODUCTION' : 'DEVELOPMENT'}]`,
    'Bootstrap',
  );

  return app;
}
