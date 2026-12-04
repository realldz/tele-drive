import type Redis from 'ioredis';
import { BotLeaseService } from './bot-lease.service';
import type { TelegramBotVaultService } from './telegram-bot-vault.service';
import type { DecryptedTelegramBot } from './transfer-node.types';

describe('BotLeaseService', () => {
  const sampleBots: DecryptedTelegramBot[] = [
    {
      id: 'b1',
      botId: 1001n,
      username: 'bot_1001',
      token: '1001:secret',
      isMain: true,
      isUploadEnabled: true,
      rateLimitPerMin: 18,
      status: 'ACTIVE',
    },
    {
      id: 'b2',
      botId: 1002n,
      username: 'bot_1002',
      token: '1002:secret',
      isMain: false,
      isUploadEnabled: true,
      rateLimitPerMin: 18,
      status: 'ACTIVE',
    },
  ];

  it('grants upload leases round-robin and honors excludeBotIds', async () => {
    const evalMock = jest.fn().mockResolvedValue(1);
    const redisMock = {
      eval: evalMock,
      pipeline: jest.fn(),
    } as unknown as Redis;

    const vaultMock = {
      getDecryptedActiveBots: jest.fn().mockResolvedValue(sampleBots),
      onBotsChanged: jest.fn(() => () => {}),
    } as unknown as TelegramBotVaultService;

    const service = new BotLeaseService(redisMock, vaultMock);

    const first = await service.acquireUploadLease({ nodeId: 'n1' });
    const second = await service.acquireUploadLease({ nodeId: 'n1' });
    expect(first).toEqual({ granted: true, botId: '1001', waitMs: 0 });
    expect(second).toEqual({ granted: true, botId: '1002', waitMs: 0 });

    const excluded = await service.acquireUploadLease({
      nodeId: 'n1',
      excludeBotIds: [1001],
    });
    expect(excluded).toEqual({ granted: true, botId: '1002', waitMs: 0 });
  });

  it('returns granted=false with computed waitMs when all bots are busy', async () => {
    const now = Date.now();
    const pipelineExec = jest.fn().mockResolvedValue([
      [null, 0],
      [null, 5], // count < 18
      [null, ['u0', String(now - 5000)]],
      [null, ['u4', String(now - 300)]], // 700ms remaining for 1s spacing
    ]);

    const redisMock = {
      eval: jest.fn().mockResolvedValue(0),
      pipeline: jest.fn(() => ({
        zremrangebyscore: jest.fn().mockReturnThis(),
        zcard: jest.fn().mockReturnThis(),
        zrange: jest.fn().mockReturnThis(),
        exec: pipelineExec,
      })),
    } as unknown as Redis;

    const vaultMock = {
      getDecryptedActiveBots: jest.fn().mockResolvedValue([sampleBots[0]]),
      onBotsChanged: jest.fn(() => () => {}),
    } as unknown as TelegramBotVaultService;

    const service = new BotLeaseService(redisMock, vaultMock);
    const res = await service.acquireUploadLease({
      nodeId: 'n1',
      timeoutMs: 0,
    });

    expect(res.granted).toBe(false);
    expect(res.botId).toBe('0');
    expect(res.waitMs).toBeGreaterThanOrEqual(50);
  });

  it('rejects gracefully when no upload-enabled bots exist', async () => {
    const redisMock = { eval: jest.fn() } as unknown as Redis;
    const vaultMock = {
      getDecryptedActiveBots: jest.fn().mockResolvedValue([]),
      onBotsChanged: jest.fn(() => () => {}),
    } as unknown as TelegramBotVaultService;

    const service = new BotLeaseService(redisMock, vaultMock);
    const res = await service.acquireUploadLease({ nodeId: 'n1' });
    expect(res).toEqual({ granted: false, botId: '0', waitMs: 5_000 });
  });
});
