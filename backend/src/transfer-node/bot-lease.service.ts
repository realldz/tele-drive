import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { TelegramBotVaultService } from './telegram-bot-vault.service';
import type { DecryptedTelegramBot } from './transfer-node.types';

/**
 * Sliding-window + 1s spacing Lua script matching Go's `AcquireSlotLua`
 * (`backend-transfer-go/internal/telegram/rate_limiter.go`).
 *
 * Guarantees across ALL distributed Transfer Nodes:
 *   1. At least 1000ms gap between consecutive uploads on the same bot.
 *   2. At most `limit` (default 18) uploads per 60,000ms rolling window per bot.
 */
export const ACQUIRE_BOT_UPLOAD_SLOT_LUA = `
  local key = KEYS[1]
  local now = tonumber(ARGV[1])
  local windowMs = tonumber(ARGV[2])
  local limit = tonumber(ARGV[3])
  local uuid = ARGV[4]

  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)

  local latest = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
  if latest and #latest >= 2 then
    local latestScore = tonumber(latest[2])
    if now - latestScore < 1000 then
      return 0
    end
  end

  local count = redis.call('ZCARD', key)
  if count < limit then
    redis.call('ZADD', key, now, uuid)
    redis.call('PEXPIRE', key, windowMs + 10000)
    return 1
  end
  return 0
`;

const WINDOW_MS = 60_000;
const MIN_SPACING_MS = 1_000;
const BOT_CACHE_TTL_MS = 5_000;
const MAX_WAIT_TIMEOUT_MS = 5_000;

export interface AcquireUploadBotLeaseInput {
  nodeId?: string;
  timeoutMs?: number;
  excludeBotIds?: Array<bigint | number | string>;
}

export interface AcquireUploadBotLeaseResult {
  granted: boolean;
  botId: string;
  waitMs: number;
}

@Injectable()
export class BotLeaseService implements OnModuleInit {
  private readonly logger = new Logger(BotLeaseService.name);
  private rrCounter = 0;
  private cachedUploadBots: {
    bots: DecryptedTelegramBot[];
    expiresAt: number;
  } | null = null;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly botVault: TelegramBotVaultService,
  ) {}

  onModuleInit(): void {
    this.botVault.onBotsChanged(() => {
      this.invalidateBotCache();
    });
  }

  invalidateBotCache(): void {
    this.cachedUploadBots = null;
  }

  async acquireUploadLease(
    input: AcquireUploadBotLeaseInput = {},
  ): Promise<AcquireUploadBotLeaseResult> {
    const excludeSet = new Set<string>(
      (input.excludeBotIds ?? []).map((id) => BigInt(id).toString()),
    );
    const maxWaitMs = Math.min(
      Math.max(0, input.timeoutMs ?? 0),
      MAX_WAIT_TIMEOUT_MS,
    );
    const deadline = Date.now() + maxWaitMs;

    while (true) {
      const bots = (await this.getUploadPool()).filter(
        (b) => !excludeSet.has(b.botId.toString()),
      );

      if (bots.length === 0) {
        this.logger.warn(
          `AcquireUploadBotLease rejected: zero active upload-enabled bots available (nodeId=${input.nodeId ?? 'unknown'})`,
        );
        return { granted: false, botId: '0', waitMs: 5_000 };
      }

      const nowMs = Date.now();
      const startIdx = this.rrCounter++ % bots.length;
      const reqId = randomUUID();

      for (let i = 0; i < bots.length; i++) {
        const candidate = bots[(startIdx + i) % bots.length];
        const key = `ratelimit:upload:${candidate.botId.toString()}`;
        const limit =
          candidate.rateLimitPerMin > 0 ? candidate.rateLimitPerMin : 18;

        try {
          const evalRes = await this.redis.eval(
            ACQUIRE_BOT_UPLOAD_SLOT_LUA,
            1,
            key,
            nowMs,
            WINDOW_MS,
            limit,
            reqId,
          );
          if (Number(evalRes) === 1) {
            this.logger.debug(
              `Granted upload bot lease: botId=${candidate.botId.toString()} nodeId=${input.nodeId ?? 'unknown'}`,
            );
            return {
              granted: true,
              botId: candidate.botId.toString(),
              waitMs: 0,
            };
          }
        } catch (err) {
          this.logger.error(
            `Redis error acquiring bot lease for botId=${candidate.botId.toString()}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const waitMs = await this.computeMinWaitMs(bots, nowMs);
      const paddedWaitMs = Math.max(50, waitMs + 50);

      if (Date.now() + paddedWaitMs > deadline) {
        return {
          granted: false,
          botId: '0',
          waitMs: paddedWaitMs,
        };
      }

      await new Promise((resolve) => setTimeout(resolve, paddedWaitMs));
    }
  }

  private async getUploadPool(): Promise<DecryptedTelegramBot[]> {
    const now = Date.now();
    if (this.cachedUploadBots && this.cachedUploadBots.expiresAt > now) {
      return this.cachedUploadBots.bots;
    }

    const activeBots = await this.botVault.getDecryptedActiveBots();
    const uploadBots = activeBots.filter((b) => b.isUploadEnabled);
    this.cachedUploadBots = {
      bots: uploadBots,
      expiresAt: now + BOT_CACHE_TTL_MS,
    };
    return uploadBots;
  }

  private async computeMinWaitMs(
    bots: DecryptedTelegramBot[],
    nowMs: number,
  ): Promise<number> {
    if (bots.length === 0) {
      return 1_000;
    }

    try {
      const pipeline = this.redis.pipeline();
      for (const bot of bots) {
        const key = `ratelimit:upload:${bot.botId.toString()}`;
        pipeline.zremrangebyscore(key, '-inf', String(nowMs - WINDOW_MS));
        pipeline.zcard(key);
        pipeline.zrange(key, 0, 0, 'WITHSCORES');
        pipeline.zrange(key, -1, -1, 'WITHSCORES');
      }

      const replies = await pipeline.exec();
      if (!replies) {
        return MIN_SPACING_MS;
      }

      let minWait = WINDOW_MS;
      for (let i = 0; i < bots.length; i++) {
        const base = i * 4;
        const count = Number(replies[base + 1]?.[1] ?? 0);
        const oldestArr = replies[base + 2]?.[1] as string[] | undefined;
        const latestArr = replies[base + 3]?.[1] as string[] | undefined;
        const limit =
          bots[i].rateLimitPerMin > 0 ? bots[i].rateLimitPerMin : 18;

        if (count < limit) {
          let wait = 0;
          if (latestArr && latestArr.length >= 2) {
            const latestScore = Number(latestArr[1]);
            wait = latestScore + MIN_SPACING_MS - nowMs;
          }
          if (wait <= 0) {
            return 0;
          }
          if (wait < minWait) {
            minWait = wait;
          }
        } else {
          let wait = WINDOW_MS;
          if (oldestArr && oldestArr.length >= 2) {
            const oldestScore = Number(oldestArr[1]);
            wait = oldestScore + WINDOW_MS - nowMs;
          }
          if (wait < minWait) {
            minWait = wait;
          }
        }
      }

      return Math.max(0, minWait);
    } catch (err) {
      this.logger.warn(
        `Failed computing bot lease wait time: ${err instanceof Error ? err.message : String(err)}`,
      );
      return MIN_SPACING_MS;
    }
  }
}
