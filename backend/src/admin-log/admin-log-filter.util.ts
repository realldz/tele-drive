import { BadRequestException } from '@nestjs/common';
import {
  ADMIN_LOG_FILTER_FIELDS,
  type AdminLogFilterField,
  type ReadLogQueryDto,
} from './dto/read-log-query.dto';
import type { AdminLogEntry } from './admin-log.service';

export type AdminLogFilter = {
  field: AdminLogFilterField;
  value: string;
  negated: boolean;
};

export function parseAdminLogLine(line: string): AdminLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return {
      timestamp:
        typeof parsed.timestamp === 'string' ? parsed.timestamp : undefined,
      level: typeof parsed.level === 'string' ? parsed.level : undefined,
      context: typeof parsed.context === 'string' ? parsed.context : undefined,
      message:
        typeof parsed.message === 'string'
          ? parsed.message
          : JSON.stringify(parsed),
      stack: typeof parsed.stack === 'string' ? parsed.stack : undefined,
      ms: typeof parsed.ms === 'string' ? parsed.ms : undefined,
      raw: parsed,
    };
  } catch {
    return {
      level: 'unknown',
      message: trimmed,
      raw: trimmed,
    };
  }
}

export function matchesAdminLogFilters(
  entry: AdminLogEntry,
  query: ReadLogQueryDto,
  filters: AdminLogFilter[],
): boolean {
  const { level, search } = query;

  if (level && (entry.level || '').toLowerCase() !== level.toLowerCase()) {
    return false;
  }

  const haystackParts = [
    entry.timestamp,
    entry.level,
    entry.context,
    entry.message,
    entry.stack,
    typeof entry.raw === 'string' ? entry.raw : JSON.stringify(entry.raw ?? ''),
  ].filter(Boolean) as string[];

  if (filters.length > 0) {
    for (const filter of filters) {
      if (!matchesFieldFilter(entry, filter)) {
        return false;
      }
    }
  }

  if (!search) {
    return true;
  }

  return haystackParts.join(' ').toLowerCase().includes(search.toLowerCase());
}

function matchesFieldFilter(
  entry: AdminLogEntry,
  filter: AdminLogFilter,
): boolean {
  const fieldValue = getFieldValue(entry, filter.field).toLowerCase();
  const needle = filter.value.toLowerCase();
  const matched = fieldValue.includes(needle);
  return filter.negated ? !matched : matched;
}

function getFieldValue(
  entry: AdminLogEntry,
  field: AdminLogFilter['field'],
): string {
  switch (field) {
    case 'timestamp':
      return entry.timestamp || '';
    case 'level':
      return entry.level || '';
    case 'context':
      return entry.context || '';
    case 'message':
      return entry.message || '';
    case 'stack':
      return entry.stack || '';
    case 'raw':
      return typeof entry.raw === 'string'
        ? entry.raw
        : JSON.stringify(entry.raw ?? '');
    default:
      return '';
  }
}

export function parseAdminLogFilters(rawFilters?: string): AdminLogFilter[] {
  if (!rawFilters) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawFilters);
  } catch {
    throw new BadRequestException('Invalid filters payload');
  }

  if (!Array.isArray(parsed)) {
    throw new BadRequestException('Invalid filters payload');
  }

  return parsed.map((item) => parseSingleFilter(item));
}

function parseSingleFilter(item: unknown): AdminLogFilter {
  if (!item || typeof item !== 'object') {
    throw new BadRequestException('Invalid log filter');
  }

  const field = (item as { field?: unknown }).field;
  const value = (item as { value?: unknown }).value;
  const negated = (item as { negated?: unknown }).negated;

  if (
    typeof field !== 'string' ||
    !ADMIN_LOG_FILTER_FIELDS.includes(field as AdminLogFilterField)
  ) {
    throw new BadRequestException('Invalid log filter field');
  }

  if (typeof value !== 'string') {
    throw new BadRequestException('Invalid log filter value');
  }

  return {
    field: field as AdminLogFilterField,
    value,
    negated: negated === true,
  };
}
