import { BadRequestException, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

const BOT_TOKEN_REGEX = /^(\d{5,20}):([A-Za-z0-9_-]{10,})$/;
const GCM_PREFIX = 'gcm';
const GET_ME_TIMEOUT_MS = 2500;

interface TelegramGetMeResponse {
  ok?: boolean;
  error_code?: number;
  description?: string;
  result?: {
    id?: number;
    username?: string;
  };
}

export function deriveMasterVaultKey(
  rawSecret: string,
  logger?: Logger,
): Buffer {
  const secretBytes = Buffer.from(rawSecret, 'utf8');
  if (secretBytes.length === 32) {
    return secretBytes;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'MASTER_SECRET must be exactly 32 bytes long for AES-256-GCM bot vault',
    );
  }
  logger?.warn(
    'MASTER_SECRET is not 32 bytes; padding/truncating for non-production bot vault',
  );
  return Buffer.from(rawSecret.padEnd(32, '0').slice(0, 32), 'utf8');
}

export function encryptBotTokenGcm(plainToken: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plainToken.trim(), 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${GCM_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptBotTokenGcm(
  encryptedPayload: string,
  key: Buffer,
): string {
  const parts = encryptedPayload.split(':');
  if (parts.length !== 4 || parts[0] !== GCM_PREFIX) {
    throw new Error('Invalid encrypted Telegram bot token format');
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function isBotTokenFormatValid(rawToken: string): boolean {
  return BOT_TOKEN_REGEX.test(rawToken.trim());
}

export function parseBotIdFromTokenString(rawToken: string): bigint {
  const match = BOT_TOKEN_REGEX.exec(rawToken.trim());
  if (!match) {
    throw new BadRequestException(
      'Invalid Telegram bot token format; expected "<botId>:<secret>"',
    );
  }
  return BigInt(match[1]);
}

export async function resolveTelegramBotIdentity(
  rawToken: string,
  apiRootInput: string | undefined,
  allowUnauthorizedFallback: boolean,
  logger?: Logger,
): Promise<{ botId: bigint; username: string }> {
  const parsedBotId = parseBotIdFromTokenString(rawToken);
  const fallback = {
    botId: parsedBotId,
    username: `bot_${parsedBotId.toString()}`,
  };

  if (process.env.NODE_ENV === 'test') {
    return fallback;
  }

  const apiRoot = (apiRootInput || 'https://api.telegram.org').replace(
    /\/+$/,
    '',
  );

  try {
    const response = await fetch(`${apiRoot}/bot${rawToken.trim()}/getMe`, {
      method: 'GET',
      signal: AbortSignal.timeout(GET_ME_TIMEOUT_MS),
    });
    const body = (await response.json()) as TelegramGetMeResponse;
    if (response.status === 401 || body.error_code === 401) {
      if (!allowUnauthorizedFallback) {
        throw new BadRequestException(
          'Telegram rejected bot token (401 Unauthorized)',
        );
      }
      logger?.warn(
        `Telegram getMe returned 401 during seed for botId=${parsedBotId.toString()}; using prefix fallback`,
      );
      return fallback;
    }
    if (body.ok && body.result?.username) {
      return {
        botId: body.result.id ? BigInt(body.result.id) : parsedBotId,
        username: body.result.username,
      };
    }
  } catch (err) {
    if (err instanceof BadRequestException) {
      throw err;
    }
    logger?.debug(
      `Telegram getMe unreachable for botId=${parsedBotId.toString()}, falling back to token prefix`,
    );
  }

  return fallback;
}
