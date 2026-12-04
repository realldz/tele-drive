import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { validateAndNormalizeSetting } from './dto/update-setting.dto';

export type SettingChangeListener = (
  key: string,
  value: string,
) => void | Promise<void>;

/** Default settings seeded on initial startup when absent */
export const DEFAULT_SETTINGS: Record<string, string> = {
  REGISTRATION_ENABLED: 'true',
  DEFAULT_USER_QUOTA: '15000000000',
  DEFAULT_GUEST_BANDWIDTH: '1000000000',
  DEFAULT_FILE_DOWNLOAD_LIMIT: '0',
  DEFAULT_DAILY_BANDWIDTH_LIMIT: '0',
  ENABLE_MULTI_THREAD_DOWNLOAD: 'true',
  MAX_CONCURRENT_CHUNKS: '3',
  DOWNLOAD_URL_TTL_SECONDS: '300',
  PREVIEW_URL_TTL_SECONDS: '3600',
  STREAM_COOKIE_TTL_SECONDS: '3600',
  S3_PUBLIC_ACCESS_ENABLED: 'true',
  MAX_BUFFER_FILE_SIZE: '52428800',
  MAX_BUFFER_DISK_MB: '2048',
  DISPATCH_CONCURRENCY: '0',
  BUFFER_TTL_HOURS: '24',
  BUFFER_MAX_RETRIES: '3',
  TRANSFER_OFFLINE_GRACE_MINUTES: '30',
};

const ENV_SEEDED_SETTINGS = [
  'CDN_CACHE_MODE',
  'CDN_CACHE_TTL_SECONDS',
  'CDN_CACHE_WINDOW_SECONDS',
  'CDN_CACHE_MODE_PUBLIC_S3',
] as const;

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly logger = new Logger(SettingsService.name);

  private readonly settingsCache = new Map<
    string,
    { value: unknown; expiry: number }
  >();
  private readonly changeListeners: SettingChangeListener[] = [];
  private readonly DEFAULT_CACHE_TTL_MS = 30_000;

  constructor(private readonly prisma: PrismaService) {}

  registerChangeListener(listener: SettingChangeListener): void {
    this.changeListeners.push(listener);
  }

  async onModuleInit() {
    let seeded = 0;

    // Migrate legacy lowercase transfer_offline_grace_minutes if present
    const legacyGrace = await this.prisma.systemSetting.findUnique({
      where: { key: 'transfer_offline_grace_minutes' },
    });
    if (legacyGrace) {
      const canonicalGrace = await this.prisma.systemSetting.findUnique({
        where: { key: 'TRANSFER_OFFLINE_GRACE_MINUTES' },
      });
      if (!canonicalGrace) {
        await this.prisma.systemSetting.create({
          data: {
            key: 'TRANSFER_OFFLINE_GRACE_MINUTES',
            value: legacyGrace.value,
          },
        });
        seeded++;
      }
    }

    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      const existing = await this.prisma.systemSetting.findUnique({
        where: { key },
      });
      if (!existing) {
        await this.prisma.systemSetting.create({ data: { key, value } });
        seeded++;
      }
    }

    for (const key of ENV_SEEDED_SETTINGS) {
      const envValue = process.env[key];
      if (!envValue) continue;
      const existing = await this.prisma.systemSetting.findUnique({
        where: { key },
      });
      if (!existing) {
        await this.prisma.systemSetting.create({
          data: { key, value: envValue },
        });
        this.logger.log(`Seeded system settings from env '${key}'`);
        seeded++;
      }
    }
    if (seeded > 0) {
      this.logger.log(`Seeded ${seeded} default system settings`);
    }

    const obsoleteKeys = [
      'MAX_BATCH_SIZE',
      'MAX_BATCH_TOTAL_SIZE',
      'transfer_offline_grace_minutes',
    ];
    const deleteRes = await this.prisma.systemSetting.deleteMany({
      where: { key: { in: obsoleteKeys } },
    });
    if (deleteRes.count > 0) {
      this.logger.log(`Cleaned up ${deleteRes.count} obsolete system settings`);
    }
  }

  private normalizeSettingKey(key: string): string {
    const trimmed = key.trim();
    if (trimmed.toLowerCase() === 'transfer_offline_grace_minutes') {
      return 'TRANSFER_OFFLINE_GRACE_MINUTES';
    }
    return trimmed;
  }

  async findAll() {
    return this.prisma.systemSetting.findMany({
      orderBy: { key: 'asc' },
    });
  }

  async findByKey(key: string) {
    return this.prisma.systemSetting.findUnique({
      where: { key: this.normalizeSettingKey(key) },
    });
  }

  async upsert(key: string, value: string) {
    const canonicalKey = this.normalizeSettingKey(key);
    const normalizedValue = validateAndNormalizeSetting(canonicalKey, value);

    const result = await this.prisma.systemSetting.upsert({
      where: { key: canonicalKey },
      update: { value: normalizedValue },
      create: { key: canonicalKey, value: normalizedValue },
    });

    this.logger.log(
      `Setting updated: "${canonicalKey}" = "${normalizedValue}"`,
    );
    this.settingsCache.delete(canonicalKey);
    this.settingsCache.delete(canonicalKey.toLowerCase());

    for (const listener of this.changeListeners) {
      try {
        await listener(canonicalKey, normalizedValue);
      } catch (err) {
        this.logger.warn(
          `Setting change listener failed for "${canonicalKey}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return result;
  }

  async getCachedSetting<T>(
    key: string,
    defaultValue: T,
    parser?: (value: string) => T,
    cacheTtlMs?: number,
  ): Promise<T> {
    const cached = this.settingsCache.get(key);
    if (cached && cached.expiry > Date.now()) {
      return cached.value as T;
    }

    const setting = await this.prisma.systemSetting.findUnique({
      where: { key },
    });
    let value: T;
    if (setting) {
      value = parser ? parser(setting.value) : (setting.value as unknown as T);
      if (
        value === null ||
        value === undefined ||
        (typeof value === 'number' && isNaN(value))
      ) {
        value = defaultValue;
      }
    } else {
      value = defaultValue;
    }

    this.settingsCache.set(key, {
      value,
      expiry: Date.now() + (cacheTtlMs ?? this.DEFAULT_CACHE_TTL_MS),
    });

    return value;
  }

  invalidateCache(key: string): void {
    this.settingsCache.delete(key);
  }
}
