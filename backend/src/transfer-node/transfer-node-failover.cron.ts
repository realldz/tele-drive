import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { TransferNodeSchedulerService } from './transfer-node-scheduler.service';

const FAILOVER_LOCK_KEY = 'cron:transfer-node-failover';
const FAILOVER_LOCK_TTL_SECONDS = 50;

@Injectable()
export class TransferNodeFailoverCron {
  private readonly logger = new Logger(TransferNodeFailoverCron.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly scheduler: TransferNodeSchedulerService,
  ) {}

  @Cron('0 * * * * *')
  async handleOfflineNodeFailover(): Promise<void> {
    try {
      const acquired = await this.redis.set(
        FAILOVER_LOCK_KEY,
        '1',
        'EX',
        FAILOVER_LOCK_TTL_SECONDS,
        'NX',
      );
      if (!acquired) {
        return;
      }
    } catch (err) {
      this.logger.warn(
        `Failover cron Redis lock error, proceeding locally: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const res = await this.scheduler.processOfflineNodeFailover();
      if (
        res.expiredNodeIds.length > 0 ||
        res.evictedFilesCount > 0 ||
        res.reassignedZipJobsCount > 0
      ) {
        this.logger.log(
          `Offline node failover completed: expiredNodes=${res.expiredNodeIds.length}, evictedFiles=${res.evictedFilesCount}, reassignedZips=${res.reassignedZipJobsCount}`,
        );
      }
    } catch (err) {
      this.logger.error(
        `Offline node failover cron failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
