import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { TelegramBotVaultService } from './telegram-bot-vault.service';

describe('TelegramBotVaultService', () => {
  const masterSecret = '0123456789abcdef0123456789abcdef'; // 32 bytes

  function createSetup(envMap: Record<string, string> = {}) {
    const store: Array<{
      id: string;
      botId: bigint;
      username: string;
      encryptedToken: string;
      isMain: boolean;
      isUploadEnabled: boolean;
      rateLimitPerMin: number;
      status: string;
      createdAt: Date;
      updatedAt: Date;
    }> = [];

    const prismaMock = {
      telegramBot: {
        count: jest.fn(() => Promise.resolve(store.length)),
        findMany: jest.fn(({ where }: { where?: { status?: string } } = {}) => {
          const filtered = where?.status
            ? store.filter((r) => r.status === where.status)
            : [...store];
          return Promise.resolve(filtered);
        }),
        findUnique: jest.fn(
          ({ where }: { where: { id?: string; botId?: bigint } }) => {
            const found = store.find(
              (r) =>
                (where.id && r.id === where.id) ||
                (where.botId !== undefined && r.botId === where.botId),
            );
            return Promise.resolve(found ?? null);
          },
        ),
        findFirst: jest.fn(
          ({ where }: { where?: { status?: string } } = {}) => {
            const found = store.find(
              (r) => !where?.status || r.status === where.status,
            );
            return Promise.resolve(found ?? null);
          },
        ),
        upsert: jest.fn(
          ({
            where,
            create,
            update,
          }: {
            where: { botId: bigint };
            create: Omit<
              (typeof store)[number],
              'id' | 'createdAt' | 'updatedAt'
            >;
            update: Partial<(typeof store)[number]>;
          }) => {
            const existing = store.find((r) => r.botId === where.botId);
            if (existing) {
              Object.assign(existing, update, { updatedAt: new Date() });
              return Promise.resolve(existing);
            }
            const row = {
              id: `bot-${store.length + 1}`,
              ...create,
              createdAt: new Date('2026-12-04T00:00:00Z'),
              updatedAt: new Date('2026-12-04T00:00:00Z'),
            };
            store.push(row);
            return Promise.resolve(row);
          },
        ),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Partial<(typeof store)[number]>;
          }) => {
            const row = store.find((r) => r.id === where.id);
            if (!row) throw new Error('Not found');
            Object.assign(row, data, { updatedAt: new Date() });
            return Promise.resolve(row);
          },
        ),
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: {
              isMain?: boolean;
              botId?: bigint;
              status?: { not: string };
            };
            data: Partial<(typeof store)[number]>;
          }) => {
            let count = 0;
            for (const r of store) {
              if (where.isMain !== undefined && r.isMain !== where.isMain)
                continue;
              if (where.botId !== undefined && r.botId !== where.botId)
                continue;
              if (where.status?.not && r.status === where.status.not) continue;
              Object.assign(r, data);
              count++;
            }
            return Promise.resolve({ count });
          },
        ),
        delete: jest.fn(({ where }: { where: { id: string } }) => {
          const idx = store.findIndex((r) => r.id === where.id);
          if (idx >= 0) store.splice(idx, 1);
          return Promise.resolve({});
        }),
      },
      $transaction: jest.fn(
        <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(prismaMock),
      ),
    };

    const configMock = {
      get: jest.fn((key: string) =>
        key === 'MASTER_SECRET' ? masterSecret : envMap[key],
      ),
    };

    const service = new TelegramBotVaultService(
      prismaMock as unknown as PrismaService,
      configMock as unknown as ConfigService,
    );

    return { service, store };
  }

  it('encrypts and decrypts bot tokens with AES-256-GCM and rejects tampering', () => {
    const { service } = createSetup();
    const raw = '123456789:AAH_test_secret_token_value_12345';
    const enc = service.encryptToken(raw);
    expect(enc.startsWith('gcm:')).toBe(true);
    expect(enc).not.toContain(raw);
    expect(service.decryptToken(enc)).toBe(raw);

    // Tamper with ciphertext byte
    const tampered = `${enc.slice(0, -2)}ff`;
    expect(() => service.decryptToken(tampered)).toThrow();
  });

  it('validates bot token format and extracts numeric botId', () => {
    const { service } = createSetup();
    expect(
      service.parseBotIdFromToken('9876543210:AAExampleSecretToken12345'),
    ).toBe(9876543210n);
    expect(() => service.parseBotIdFromToken('invalid-token')).toThrow(
      BadRequestException,
    );
  });

  it('seeds idempotently from TELEGRAM_BOT_TOKEN and TELEGRAM_UPLOAD_BOT_TOKENS', async () => {
    const { service, store } = createSetup({
      TELEGRAM_BOT_TOKEN: '11111111:AAMainBotSecretToken12345',
      TELEGRAM_UPLOAD_BOT_TOKENS:
        '11111111:AAMainBotSecretToken12345, 22222222:AAUploadBotSecretToken67890',
      TELEGRAM_RATE_LIMIT: '20',
    });

    const firstSeed = await service.seedFromEnvIfEmpty();
    expect(firstSeed).toBe(2);
    expect(store).toHaveLength(2);
    expect(store[0].isMain).toBe(true);
    expect(store[1].isMain).toBe(false);
    expect(store[0].rateLimitPerMin).toBe(20);

    // Second call skips because table is already populated
    const secondSeed = await service.seedFromEnvIfEmpty();
    expect(secondSeed).toBe(0);
  });

  it('supports CRUD, main-bot promotion, markBotUnauthorized, and change notifications', async () => {
    const { service } = createSetup();
    let changeCalls = 0;
    service.onBotsChanged(() => {
      changeCalls++;
    });

    const bot1 = await service.addBot({
      token: '100001:AABotOneTokenSecret123456',
      rateLimitPerMin: 18,
    });
    expect(bot1.isMain).toBe(true);
    expect(bot1.botId).toBe('100001');

    const bot2 = await service.addBot({
      token: '100002:AABotTwoTokenSecret123456',
      isMain: true,
      rateLimitPerMin: 15,
    });
    expect(bot2.isMain).toBe(true);

    const active = await service.getDecryptedActiveBots();
    expect(active).toHaveLength(2);
    expect(active.find((b) => b.botId === 100001n)?.isMain).toBe(false);
    expect(active.find((b) => b.botId === 100002n)?.isMain).toBe(true);

    await service.updateBot(bot1.id, {
      isUploadEnabled: false,
      rateLimitPerMin: 12,
    });
    const marked = await service.markBotUnauthorized(100002n);
    expect(marked).toBe(true);

    const remainingActive = await service.getDecryptedActiveBots();
    expect(remainingActive).toHaveLength(1);
    expect(remainingActive[0].botId).toBe(100001n);

    await service.deleteBot(bot1.id);
    expect(changeCalls).toBe(5);
  });
});
