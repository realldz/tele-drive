import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { createGunzip } from 'zlib';
import type { Readable } from 'stream';
import { TransferNodeRegistryService } from '../transfer-node';
import {
  matchesAdminLogFilters,
  parseAdminLogFilters,
  parseAdminLogLine,
} from './admin-log-filter.util';
import { ReadLogQueryDto } from './dto/read-log-query.dto';

type LogKind = 'combined' | 'error' | 'unknown';

export interface AdminLogFile {
  name: string;
  kind: LogKind;
  compressed: boolean;
  sizeBytes: number;
  modifiedAt: string;
}

export interface AdminLogEntry {
  timestamp?: string;
  level?: string;
  context?: string;
  message: string;
  stack?: string;
  ms?: string;
  raw?: unknown;
}

@Injectable()
export class AdminLogService {
  private readonly logger = new Logger(AdminLogService.name);

  constructor(
    @Optional() private readonly nodeRegistry?: TransferNodeRegistryService,
  ) {}

  private isRemoteNodeTarget(nodeId?: string): nodeId is string {
    const cleaned = nodeId?.trim();
    return Boolean(cleaned && cleaned !== 'core');
  }

  private getLogDir(): string {
    return (
      process.env.LOG_DIR || path.join(__dirname, '..', '..', '..', '.logs')
    );
  }

  async listLogFiles(nodeId?: string): Promise<AdminLogFile[]> {
    if (this.isRemoteNodeTarget(nodeId)) {
      return this.listRemoteNodeLogFiles(nodeId);
    }

    const logDir = this.getLogDir();

    let names: string[];
    try {
      names = await fs.promises.readdir(logDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to read log directory ${logDir}: ${message}`);
      throw new InternalServerErrorException('Failed to read log directory');
    }

    const files = await Promise.all(
      names
        .filter((name) => name.endsWith('.log') || name.endsWith('.gz'))
        .map(async (name) => {
          const fullPath = path.join(logDir, name);
          const stat = await fs.promises.stat(fullPath);
          if (!stat.isFile()) {
            return null;
          }

          return {
            name,
            kind: this.getLogKind(name),
            compressed: name.endsWith('.gz'),
            sizeBytes: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          } satisfies AdminLogFile;
        }),
    );

    return files
      .filter((file): file is AdminLogFile => file !== null)
      .sort(
        (a, b) =>
          b.modifiedAt.localeCompare(a.modifiedAt) ||
          b.name.localeCompare(a.name),
      );
  }

  async readLogFile(query: ReadLogQueryDto): Promise<{
    file: string;
    compressed: boolean;
    entries: AdminLogEntry[];
  }> {
    if (this.isRemoteNodeTarget(query.nodeId)) {
      return this.readRemoteNodeLogFile(query.nodeId, query);
    }

    const file = await this.resolveAllowedFile(query.file);
    const entries = file.compressed
      ? await this.readCompressedLog(file.absolutePath, query)
      : await this.readPlainLog(file.absolutePath, query);

    return {
      file: file.name,
      compressed: file.compressed,
      entries,
    };
  }

  private async listRemoteNodeLogFiles(
    nodeId: string,
  ): Promise<AdminLogFile[]> {
    if (!this.nodeRegistry || !this.nodeRegistry.isNodeOnline(nodeId)) {
      throw new ServiceUnavailableException(
        'Selected transfer node is offline; live log files cannot be queried',
      );
    }
    try {
      const resp = await this.nodeRegistry.sendCommand(nodeId, {
        listLogFiles: {},
      });
      const parsed = resp.jsonPayload
        ? (JSON.parse(resp.jsonPayload) as { files?: AdminLogFile[] })
        : {};
      return Array.isArray(parsed.files) ? parsed.files : [];
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Remote ListLogFilesCmd failed on node ${nodeId}: ${msg}`,
      );
      throw new ServiceUnavailableException(
        `Failed querying log files from transfer node: ${msg}`,
      );
    }
  }

  private async readRemoteNodeLogFile(
    nodeId: string,
    query: ReadLogQueryDto,
  ): Promise<{
    file: string;
    compressed: boolean;
    entries: AdminLogEntry[];
  }> {
    if (!query.file || query.file.includes('/') || query.file.includes('\\')) {
      throw new BadRequestException('Invalid log filename');
    }
    const filters = parseAdminLogFilters(query.filters);
    if (!this.nodeRegistry || !this.nodeRegistry.isNodeOnline(nodeId)) {
      throw new ServiceUnavailableException(
        'Selected transfer node is offline; live logs cannot be queried',
      );
    }

    const filtersJson = JSON.stringify({
      level: query.level ?? '',
      search: query.search ?? '',
      newestFirst: Boolean(query.newestFirst),
      filters,
    });

    try {
      const resp = await this.nodeRegistry.sendCommand(nodeId, {
        readLogEntries: {
          file: query.file,
          limit: query.limit ?? 100,
          filtersJson,
        },
      });
      const parsed = resp.jsonPayload
        ? (JSON.parse(resp.jsonPayload) as {
            file?: string;
            compressed?: boolean;
            entries?: AdminLogEntry[];
          })
        : {};
      return {
        file: parsed.file ?? query.file,
        compressed: Boolean(parsed.compressed ?? query.file.endsWith('.gz')),
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('not found')) {
        throw new NotFoundException('Log file not found on transfer node');
      }
      if (msg.toLowerCase().includes('invalid')) {
        throw new BadRequestException(msg);
      }
      this.logger.warn(
        `Remote ReadLogEntriesCmd failed on node ${nodeId}: ${msg}`,
      );
      throw new ServiceUnavailableException(
        `Failed reading logs from transfer node: ${msg}`,
      );
    }
  }

  private getLogKind(name: string): LogKind {
    if (name.startsWith('combined-')) return 'combined';
    if (name.startsWith('error-')) return 'error';
    return 'unknown';
  }

  private async resolveAllowedFile(fileName: string): Promise<{
    name: string;
    absolutePath: string;
    compressed: boolean;
  }> {
    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      throw new BadRequestException('Invalid log filename');
    }

    const files = await this.listLogFiles();
    const match = files.find((file) => file.name === fileName);
    if (!match) {
      throw new NotFoundException('Log file not found');
    }

    return {
      name: match.name,
      absolutePath: path.join(this.getLogDir(), match.name),
      compressed: match.compressed,
    };
  }

  private async readPlainLog(
    filePath: string,
    query: ReadLogQueryDto,
  ): Promise<AdminLogEntry[]> {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    return this.collectEntriesFromStream(stream, query);
  }

  private async readCompressedLog(
    filePath: string,
    query: ReadLogQueryDto,
  ): Promise<AdminLogEntry[]> {
    const stream = fs.createReadStream(filePath).pipe(createGunzip());
    return this.collectEntriesFromStream(stream, query);
  }

  private async collectEntriesFromStream(
    stream: Readable,
    query: ReadLogQueryDto,
  ): Promise<AdminLogEntry[]> {
    const limit = query.limit ?? 100;
    const filters = parseAdminLogFilters(query.filters);
    const entries: AdminLogEntry[] = [];
    let remainder = '';

    try {
      for await (const chunk of stream) {
        remainder += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        const lines = remainder.split(/\r?\n/);
        remainder = lines.pop() ?? '';

        for (const line of lines) {
          const entry = parseAdminLogLine(line);
          if (!entry) continue;
          if (!matchesAdminLogFilters(entry, query, filters)) continue;
          this.pushRingBuffer(entries, entry, limit);
        }
      }

      if (remainder.trim()) {
        const entry = parseAdminLogLine(remainder);
        if (entry && matchesAdminLogFilters(entry, query, filters)) {
          this.pushRingBuffer(entries, entry, limit);
        }
      }

      if (query.newestFirst) {
        entries.reverse();
      }

      return entries;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to read log stream: ${message}`);
      throw new InternalServerErrorException('Failed to read log file');
    }
  }

  private pushRingBuffer<T>(buffer: T[], item: T, limit: number): void {
    buffer.push(item);
    if (buffer.length > limit) {
      buffer.shift();
    }
  }
}
