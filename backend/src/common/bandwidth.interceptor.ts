import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

/**
 * Pass-through interceptor on the NestJS Control Plane.
 *
 * All binary downloads, previews, media streams, and S3 object reads execute
 * on distributed Go Transfer Nodes (`backend-transfer-go`), which enforce
 * daily user/guest and 24-hour per-file bandwidth quotas in memory seeded via
 * `GetBandwidthQuota` and reconciled back to Core via `ReportBandwidthUsage`.
 */
@Injectable()
export class BandwidthInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle();
  }
}
