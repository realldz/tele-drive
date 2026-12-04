import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TelegramBot } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type {
  CreateTelegramBotDto,
  UpdateTelegramBotDto,
} from './dto/transfer-node.dto';
import {
  decryptBotTokenGcm,
  deriveMasterVaultKey,
  encryptBotTokenGcm,
  isBotTokenFormatValid,
  parseBotIdFromTokenString,
  resolveTelegramBotIdentity,
} from './telegram-bot-crypto.util';
import type {
  DecryptedTelegramBot,
  TelegramBotItem,
  TelegramBotStatus,
} from './transfer-node.types';

const DEFAULT_RATE_LIMIT_PER_MIN = 18;

@Injectable()
export class TelegramBotVaultService implements OnModuleInit {
  private readonly logger = new Logger(TelegramBotVaultService.name);
  private readonly masterKey: Buffer;
  private readonly changeListeners = new Set<() => void | Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
  ) {
    const rawSecret =
      this.configService?.get<string>('MASTER_SECRET') ??
      process.env.MASTER_SECRET ??
      'default_secret_key_32_bytes_long.';
    this.masterKey = deriveMasterVaultKey(rawSecret, this.logger);
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.seedFromEnvIfEmpty();
    } catch (err) {
      this.logger.error(
        `Failed to seed Telegram bots from env on startup: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  onBotsChanged(listener: () => void | Promise<void>): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  encryptToken(plainToken: string): string {
    return encryptBotTokenGcm(plainToken, this.masterKey);
  }

  decryptToken(encryptedPayload: string): string {
    return decryptBotTokenGcm(encryptedPayload, this.masterKey);
  }

  parseBotIdFromToken(rawToken: string): bigint {
    return parseBotIdFromTokenString(rawToken);
  }

  async seedFromEnvIfEmpty(): Promise<number> {
    const existingCount = await this.prisma.telegramBot.count();
    if (existingCount > 0) return 0;

    const mainToken = (
      this.configService?.get<string>('TELEGRAM_BOT_TOKEN') ??
      process.env.TELEGRAM_BOT_TOKEN ??
      ''
    ).trim();
    const uploadTokensRaw =
      this.configService?.get<string>('TELEGRAM_UPLOAD_BOT_TOKENS') ??
      process.env.TELEGRAM_UPLOAD_BOT_TOKENS ??
      '';
    const rateLimitRaw = Number(
      this.configService?.get<string>('TELEGRAM_RATE_LIMIT') ??
        process.env.TELEGRAM_RATE_LIMIT ??
        DEFAULT_RATE_LIMIT_PER_MIN,
    );
    const rateLimit =
      Number.isFinite(rateLimitRaw) && rateLimitRaw > 0
        ? Math.floor(rateLimitRaw)
        : DEFAULT_RATE_LIMIT_PER_MIN;

    const entries: Array<{ token: string; isMain: boolean }> = [];
    const seenTokens = new Set<string>();

    if (mainToken && isBotTokenFormatValid(mainToken)) {
      seenTokens.add(mainToken);
      entries.push({ token: mainToken, isMain: true });
    }
    for (const part of uploadTokensRaw.split(',')) {
      const token = part.trim();
      if (!token || seenTokens.has(token) || !isBotTokenFormatValid(token)) {
        continue;
      }
      seenTokens.add(token);
      entries.push({ token, isMain: entries.length === 0 });
    }
    if (entries.length === 0) return 0;

    const apiRoot =
      this.configService?.get<string>('TELEGRAM_API_ROOT') ??
      process.env.TELEGRAM_API_ROOT;

    let seeded = 0;
    for (const entry of entries) {
      const identity = await resolveTelegramBotIdentity(
        entry.token,
        apiRoot,
        true,
        this.logger,
      );
      await this.prisma.telegramBot.upsert({
        where: { botId: identity.botId },
        update: {},
        create: {
          botId: identity.botId,
          username: identity.username,
          encryptedToken: this.encryptToken(entry.token),
          isMain: entry.isMain,
          isUploadEnabled: true,
          rateLimitPerMin: rateLimit,
          status: 'ACTIVE',
        },
      });
      seeded++;
    }

    this.logger.log(
      `Seeded ${seeded} Telegram bot(s) into vault from environment`,
    );
    return seeded;
  }

  async listBots(): Promise<TelegramBotItem[]> {
    const rows = await this.prisma.telegramBot.findMany({
      orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
    });
    return rows.map((row) => this.toBotItem(row));
  }

  async getDecryptedActiveBots(): Promise<DecryptedTelegramBot[]> {
    const rows = await this.prisma.telegramBot.findMany({
      where: { status: 'ACTIVE' },
      orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
    });
    const result: DecryptedTelegramBot[] = [];
    for (const row of rows) {
      try {
        result.push({
          id: row.id,
          botId: row.botId,
          username: row.username,
          token: this.decryptToken(row.encryptedToken),
          isMain: row.isMain,
          isUploadEnabled: row.isUploadEnabled,
          rateLimitPerMin: row.rateLimitPerMin,
          status: row.status as TelegramBotStatus,
        });
      } catch (err) {
        this.logger.error(
          `Failed to decrypt token for botId=${row.botId.toString()}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result;
  }

  async addBot(dto: CreateTelegramBotDto): Promise<TelegramBotItem> {
    const trimmedToken = dto.token.trim();
    const apiRoot =
      this.configService?.get<string>('TELEGRAM_API_ROOT') ??
      process.env.TELEGRAM_API_ROOT;
    const identity = await resolveTelegramBotIdentity(
      trimmedToken,
      apiRoot,
      false,
      this.logger,
    );
    const encryptedToken = this.encryptToken(trimmedToken);
    const existingCount = await this.prisma.telegramBot.count();
    const shouldBeMain = dto.isMain === true || existingCount === 0;

    const saved = await this.prisma.$transaction(async (tx) => {
      if (shouldBeMain) {
        await tx.telegramBot.updateMany({
          where: { isMain: true },
          data: { isMain: false },
        });
      }
      return tx.telegramBot.upsert({
        where: { botId: identity.botId },
        update: {
          username: identity.username,
          encryptedToken,
          isMain: shouldBeMain,
          isUploadEnabled: dto.isUploadEnabled ?? true,
          rateLimitPerMin: dto.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN,
          status: 'ACTIVE',
        },
        create: {
          botId: identity.botId,
          username: identity.username,
          encryptedToken,
          isMain: shouldBeMain,
          isUploadEnabled: dto.isUploadEnabled ?? true,
          rateLimitPerMin: dto.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN,
          status: 'ACTIVE',
        },
      });
    });

    this.logger.log(
      `Telegram bot saved in vault: @${saved.username} (botId=${saved.botId.toString()}, isMain=${saved.isMain})`,
    );
    this.notifyBotsChanged();
    return this.toBotItem(saved);
  }

  async updateBot(
    id: string,
    dto: UpdateTelegramBotDto,
  ): Promise<TelegramBotItem> {
    const existing = await this.prisma.telegramBot.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Telegram bot not found: ${id}`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isMain === true && !existing.isMain) {
        await tx.telegramBot.updateMany({
          where: { isMain: true },
          data: { isMain: false },
        });
      }
      return tx.telegramBot.update({
        where: { id },
        data: {
          ...(dto.isMain !== undefined ? { isMain: dto.isMain } : {}),
          ...(dto.isUploadEnabled !== undefined
            ? { isUploadEnabled: dto.isUploadEnabled }
            : {}),
          ...(dto.rateLimitPerMin !== undefined
            ? { rateLimitPerMin: dto.rateLimitPerMin }
            : {}),
        },
      });
    });

    this.logger.log(
      `Telegram bot updated: @${updated.username} (botId=${updated.botId.toString()}, upload=${updated.isUploadEnabled}, limit=${updated.rateLimitPerMin}/min)`,
    );
    this.notifyBotsChanged();
    return this.toBotItem(updated);
  }

  async deleteBot(id: string): Promise<{ deleted: true }> {
    const existing = await this.prisma.telegramBot.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException(`Telegram bot not found: ${id}`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.telegramBot.delete({ where: { id } });
      if (existing.isMain) {
        const nextCandidate = await tx.telegramBot.findFirst({
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'asc' },
        });
        if (nextCandidate) {
          await tx.telegramBot.update({
            where: { id: nextCandidate.id },
            data: { isMain: true },
          });
        }
      }
    });

    this.logger.log(
      `Telegram bot removed from vault: @${existing.username} (botId=${existing.botId.toString()})`,
    );
    this.notifyBotsChanged();
    return { deleted: true };
  }

  async markBotUnauthorized(botId: bigint | number | string): Promise<boolean> {
    const numericId = BigInt(botId);
    const res = await this.prisma.telegramBot.updateMany({
      where: { botId: numericId, status: { not: 'UNAUTHORIZED' } },
      data: { status: 'UNAUTHORIZED' },
    });
    if (res.count > 0) {
      this.logger.warn(
        `Telegram bot marked UNAUTHORIZED after 401 report: botId=${numericId.toString()}`,
      );
      this.notifyBotsChanged();
      return true;
    }
    return false;
  }

  private notifyBotsChanged(): void {
    for (const listener of this.changeListeners) {
      Promise.resolve(listener()).catch((err: unknown) => {
        this.logger.warn(
          `Bot change listener failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  private toBotItem(row: TelegramBot): TelegramBotItem {
    return {
      id: row.id,
      botId: row.botId.toString(),
      username: row.username,
      isMain: row.isMain,
      isUploadEnabled: row.isUploadEnabled,
      rateLimitPerMin: row.rateLimitPerMin,
      status: row.status === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'ACTIVE',
      createdAt: row.createdAt.toISOString(),
    };
  }
}
