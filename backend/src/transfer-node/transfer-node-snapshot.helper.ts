import type { ConfigService } from '@nestjs/config';
import type { TransferNode } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { SettingsService } from '../settings/settings.service';
import type {
  CriticalAlertItem,
  DecryptedTelegramBot,
  ProtoConfigSnapshot,
  ProtoNodeHeartbeat,
  TransferNodeLiveStats,
} from './transfer-node.types';

export function normalizeHeartbeatToLiveStats(
  hb: ProtoNodeHeartbeat,
): TransferNodeLiveStats {
  return {
    uptimeSeconds: Number(hb.uptimeSeconds ?? 0),
    activeUploads: hb.activeUploads ?? 0,
    activeDownloads: hb.activeDownloads ?? 0,
    workerPool: {
      size: hb.workerPool?.size ?? 0,
      activeJobs: hb.workerPool?.activeJobs ?? 0,
      pendingQueue: hb.workerPool?.pendingQueue ?? 0,
      delayedQueue: hb.workerPool?.delayedQueue ?? 0,
    },
    telegram: {
      botCount: hb.telegram?.botCount ?? 0,
      healthy: hb.telegram?.healthy ?? false,
    },
    storage: {
      bufferUsedBytes: Number(hb.bufferUsedBytes ?? 0),
      bufferCapacityBytes: Number(hb.bufferCapacityBytes ?? 0),
    },
  };
}

export async function readNumericSystemSetting(
  prisma: PrismaService,
  settingsService: SettingsService | undefined,
  key: string,
  fallback: number,
): Promise<number> {
  if (settingsService) {
    return settingsService.getCachedSetting(key, fallback, (v) =>
      parseInt(v, 10),
    );
  }
  const row = await prisma.systemSetting.findUnique({ where: { key } });
  if (!row) return fallback;
  const parsed = parseInt(row.value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveSnapshotCorsOrigins(params: {
  corsOrigin?: string | null;
  appDomain?: string | null;
  corePublicUrl?: string | null;
}): string[] {
  const raw =
    (params.corsOrigin ?? '').trim() ||
    (params.appDomain ?? '').trim() ||
    (params.corePublicUrl ?? '').trim() ||
    '';

  if (!raw) return [];

  const expanded = new Set<string>();
  for (const part of raw.split(',')) {
    const cleaned = part.trim().replace(/\/+$/, '');
    if (!cleaned) continue;

    if (cleaned === '*') {
      expanded.add('*');
      continue;
    }

    if (/^https?:\/\//i.test(cleaned)) {
      expanded.add(cleaned);
      continue;
    }

    const host = cleaned.replace(/^\/+/, '');
    if (!host) continue;

    expanded.add(`https://${host}`);
    const lowerHost = host.toLowerCase();
    if (
      lowerHost === 'localhost' ||
      lowerHost.startsWith('localhost:') ||
      lowerHost === '127.0.0.1' ||
      lowerHost.startsWith('127.0.0.1:') ||
      lowerHost.includes(':')
    ) {
      expanded.add(`http://${host}`);
    }
  }

  return Array.from(expanded);
}

export async function assembleNodeConfigSnapshot(params: {
  node: TransferNode;
  bots: DecryptedTelegramBot[];
  prisma: PrismaService;
  settingsService?: SettingsService;
  configService?: ConfigService;
}): Promise<ProtoConfigSnapshot> {
  const { node, bots, prisma, settingsService, configService } = params;
  const [defaultDiskMb, defaultPoolSize, maxBufferFileSize] = await Promise.all(
    [
      readNumericSystemSetting(
        prisma,
        settingsService,
        'MAX_BUFFER_DISK_MB',
        2048,
      ),
      readNumericSystemSetting(
        prisma,
        settingsService,
        'DISPATCH_CONCURRENCY',
        0,
      ),
      readNumericSystemSetting(
        prisma,
        settingsService,
        'MAX_BUFFER_FILE_SIZE',
        52_428_800,
      ),
    ],
  );

  const corsOrigins = resolveSnapshotCorsOrigins({
    corsOrigin:
      configService?.get<string>('CORS_ORIGIN') || process.env.CORS_ORIGIN,
    appDomain:
      configService?.get<string>('APP_DOMAIN') || process.env.APP_DOMAIN,
    corePublicUrl:
      configService?.get<string>('CORE_PUBLIC_URL') ||
      process.env.CORE_PUBLIC_URL,
  });

  return {
    masterSecret:
      configService?.get<string>('MASTER_SECRET') ??
      process.env.MASTER_SECRET ??
      '',
    jwtSecret:
      configService?.get<string>('JWT_SECRET') ?? process.env.JWT_SECRET ?? '',
    telegramChatId:
      configService?.get<string>('TELEGRAM_CHAT_ID') ??
      process.env.TELEGRAM_CHAT_ID ??
      '',
    s3Domain:
      configService?.get<string>('S3_DOMAIN') ?? process.env.S3_DOMAIN ?? '',
    corsOrigins,
    streamCookieSameSite: node.publicUrl ? 'none' : 'lax',
    workerPoolSize: node.workerPoolSize ?? defaultPoolSize,
    maxBufferDiskMb: node.maxBufferDiskMb ?? defaultDiskMb,
    logLevel: node.logLevel ?? process.env.LOG_LEVEL ?? 'info',
    desiredState: node.desiredState,
    maxBufferFileSize,
    bots: bots.map((b) => ({
      botId: b.botId.toString(),
      username: b.username,
      token: b.token,
      isMain: b.isMain,
      isUploadEnabled: b.isUploadEnabled,
      rateLimitPerMin: b.rateLimitPerMin,
    })),
  };
}

export function prependAlertRingBuffer(
  existingRaw: unknown,
  entry: CriticalAlertItem,
  maxItems: number = 50,
): CriticalAlertItem[] {
  const existing = Array.isArray(existingRaw)
    ? (existingRaw as CriticalAlertItem[])
    : [];
  return [entry, ...existing].slice(0, maxItems);
}
