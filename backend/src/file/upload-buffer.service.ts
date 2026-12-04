import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { SettingsService } from '../settings/settings.service';

/**
 * Control-plane upload buffer settings facade.
 *
 * All local buffer I/O and background Telegram draining now execute directly on
 * distributed Go Transfer Nodes (`backend-transfer-go`).
 */
@Injectable()
export class UploadBufferService {
  constructor(private readonly settingsService: SettingsService) {}

  async shouldBuffer(size: number): Promise<boolean> {
    const maxBufferFileSize = await this.settingsService.getCachedSetting(
      'MAX_BUFFER_FILE_SIZE',
      52_428_800,
      (v) => parseInt(v, 10),
    );
    return size > 0 && size <= maxBufferFileSize;
  }

  acceptFile(): Promise<never> {
    return Promise.reject(
      new HttpException(
        {
          error: 'use_chunked_upload',
          message:
            'Direct buffer ingestion on control plane is retired; upload chunks directly to assigned Transfer Node.',
        },
        HttpStatus.GONE,
      ),
    );
  }
}
