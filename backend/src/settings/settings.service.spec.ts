import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_SETTINGS, SettingsService } from './settings.service';

describe('SettingsService', () => {
  function createHarness(initial: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(initial));
    const prismaMock = {
      systemSetting: {
        findUnique: jest.fn(({ where }: { where: { key: string } }) =>
          Promise.resolve(
            store.has(where.key)
              ? { key: where.key, value: store.get(where.key)! }
              : null,
          ),
        ),
        findMany: jest.fn(() =>
          Promise.resolve(
            Array.from(store.entries()).map(([key, value]) => ({ key, value })),
          ),
        ),
        create: jest.fn(
          ({ data }: { data: { key: string; value: string } }) => {
            store.set(data.key, data.value);
            return Promise.resolve(data);
          },
        ),
        upsert: jest.fn(
          ({
            where,
            update,
          }: {
            where: { key: string };
            update: { value: string };
          }) => {
            store.set(where.key, update.value);
            return Promise.resolve({ key: where.key, value: update.value });
          },
        ),
        deleteMany: jest.fn(
          ({ where }: { where: { key: { in: string[] } } }) => {
            let count = 0;
            for (const k of where.key.in) {
              if (store.delete(k)) count++;
            }
            return Promise.resolve({ count });
          },
        ),
      },
    };

    const service = new SettingsService(prismaMock as unknown as PrismaService);
    return { service, store };
  }

  it('seeds TRANSFER_OFFLINE_GRACE_MINUTES (default 30) and migrates legacy lowercase key', async () => {
    expect(DEFAULT_SETTINGS.TRANSFER_OFFLINE_GRACE_MINUTES).toBe('30');

    const { service, store } = createHarness({
      transfer_offline_grace_minutes: '45',
    });
    await service.onModuleInit();

    expect(store.get('TRANSFER_OFFLINE_GRACE_MINUTES')).toBe('45');
    expect(store.has('transfer_offline_grace_minutes')).toBe(false);
  });

  it('validates setting values, accepts lowercase alias, and triggers change listeners on upsert', async () => {
    const { service } = createHarness();
    const changes: Array<[string, string]> = [];
    service.registerChangeListener((k, v) => {
      changes.push([k, v]);
    });

    await expect(
      service.upsert('transfer_offline_grace_minutes', ' 60 '),
    ).resolves.toEqual({
      key: 'TRANSFER_OFFLINE_GRACE_MINUTES',
      value: '60',
    });
    expect(changes).toEqual([['TRANSFER_OFFLINE_GRACE_MINUTES', '60']]);

    await expect(
      service.upsert('TRANSFER_OFFLINE_GRACE_MINUTES', '-5'),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.upsert('REGISTRATION_ENABLED', 'maybe'),
    ).rejects.toThrow(BadRequestException);
  });
});
