import { IsString, MaxLength } from 'class-validator';
import { BadRequestException } from '@nestjs/common';

export class UpdateSettingDto {
  @IsString()
  @MaxLength(256)
  value!: string;
}

const BOOLEAN_KEYS = new Set([
  'REGISTRATION_ENABLED',
  'ENABLE_MULTI_THREAD_DOWNLOAD',
  'S3_PUBLIC_ACCESS_ENABLED',
]);

interface IntRangeRule {
  min: bigint;
  max?: bigint;
}

const INTEGER_SETTING_RULES: Record<string, IntRangeRule> = {
  DEFAULT_USER_QUOTA: { min: 0n },
  DEFAULT_GUEST_BANDWIDTH: { min: 0n },
  DEFAULT_FILE_DOWNLOAD_LIMIT: { min: 0n },
  DEFAULT_DAILY_BANDWIDTH_LIMIT: { min: 0n },
  MAX_CONCURRENT_CHUNKS: { min: 1n, max: 32n },
  DOWNLOAD_URL_TTL_SECONDS: { min: 10n, max: 604_800n },
  PREVIEW_URL_TTL_SECONDS: { min: 10n, max: 604_800n },
  STREAM_COOKIE_TTL_SECONDS: { min: 30n, max: 604_800n },
  MAX_BUFFER_FILE_SIZE: { min: 1_048_576n, max: 2_147_483_648n },
  MAX_BUFFER_DISK_MB: { min: 64n, max: 10_485_760n },
  DISPATCH_CONCURRENCY: { min: 0n, max: 256n },
  BUFFER_TTL_HOURS: { min: 1n, max: 720n },
  BUFFER_MAX_RETRIES: { min: 0n, max: 50n },
  TRANSFER_OFFLINE_GRACE_MINUTES: { min: 0n, max: 10_080n },
  transfer_offline_grace_minutes: { min: 0n, max: 10_080n },
  CDN_CACHE_TTL_SECONDS: { min: 0n, max: 31_536_000n },
  CDN_CACHE_WINDOW_SECONDS: { min: 0n, max: 31_536_000n },
};

const CDN_CACHE_MODES = new Set(['off', 'revalidate', 'immutable']);
const CDN_PUBLIC_S3_MODES = new Set([
  'inherit',
  'off',
  'revalidate',
  'immutable',
]);

export function validateAndNormalizeSetting(
  key: string,
  rawValue: string,
): string {
  const trimmedKey = (key || '').trim();
  if (!trimmedKey || !/^[A-Za-z0-9_]+$/.test(trimmedKey)) {
    throw new BadRequestException(`Invalid setting key: "${key}"`);
  }
  if (typeof rawValue !== 'string') {
    throw new BadRequestException(
      `Setting value for "${trimmedKey}" must be a string`,
    );
  }

  const trimmed = rawValue.trim();

  if (BOOLEAN_KEYS.has(trimmedKey)) {
    if (trimmed !== 'true' && trimmed !== 'false') {
      throw new BadRequestException(
        `Setting "${trimmedKey}" must be "true" or "false"`,
      );
    }
    return trimmed;
  }

  const intRule = INTEGER_SETTING_RULES[trimmedKey];
  if (intRule) {
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException(
        `Setting "${trimmedKey}" must be a non-negative integer`,
      );
    }
    const parsed = BigInt(trimmed);
    if (parsed < intRule.min) {
      throw new BadRequestException(
        `Setting "${trimmedKey}" must be >= ${intRule.min.toString()}`,
      );
    }
    if (intRule.max !== undefined && parsed > intRule.max) {
      throw new BadRequestException(
        `Setting "${trimmedKey}" must be <= ${intRule.max.toString()}`,
      );
    }
    return parsed.toString();
  }

  if (trimmedKey === 'CDN_CACHE_MODE') {
    const lower = trimmed.toLowerCase();
    if (!CDN_CACHE_MODES.has(lower)) {
      throw new BadRequestException(
        `Setting "CDN_CACHE_MODE" must be one of: off, revalidate, immutable`,
      );
    }
    return lower;
  }

  if (trimmedKey === 'CDN_CACHE_MODE_PUBLIC_S3') {
    const lower = trimmed.toLowerCase();
    if (!CDN_PUBLIC_S3_MODES.has(lower)) {
      throw new BadRequestException(
        `Setting "CDN_CACHE_MODE_PUBLIC_S3" must be one of: inherit, off, revalidate, immutable`,
      );
    }
    return lower;
  }

  return trimmed;
}
