import { api } from '@/lib/api/client';
import type {
  AdminDashboardSummary,
  AdminLogFile,
  ReadAdminLogsResponse,
  TelegramBotItem,
  TransferNodeAlert,
  TransferNodeDesiredState,
  TransferNodeItem,
  TransferNodeLiveStats,
  TransferNodeRuntimeState,
} from '@/lib/types';

export type {
  TelegramBotItem,
  TransferNodeAlert,
  TransferNodeDesiredState,
  TransferNodeItem,
  TransferNodeLiveStats,
  TransferNodeRuntimeState,
};

export interface BufferStats {
  bufferedCount: number;
  failedCount: number;
  retriableFailedCount?: number;
  tempStorageUsedBytes: string;
  oldestBufferedAgeMs: number;
}

export interface ZipStats {
  activeCount: number;
  readyCount: number;
  failedCount: number;
  tempStorageUsedBytes: string;
}

export interface GoWorkerPoolStats {
  size: number;
  activeJobs: number;
  pendingQueue: number;
  delayedQueue: number;
}

export interface GoTelegramStats {
  botCount: number;
  semaphoreUsed: number;
  semaphoreCapacity: number;
}

export interface GoStorageStats {
  bufferUsedBytes: number;
  bufferCapacityBytes: number;
}

export interface GoGrpcStats {
  coreConnected: boolean;
}

export interface GoStats {
  workerPool: GoWorkerPoolStats;
  telegram: GoTelegramStats;
  storage: GoStorageStats;
  grpc: GoGrpcStats;
}

export interface NestJSStats {
  uptime: number;
  memoryRss: string;
  memoryHeapUsed: string;
  memoryHeapTotal: string;
}

export interface TransferClusterAggregate {
  totalNodes: number;
  onlineNodes: number;
  drainingNodes: number;
  offlineNodes: number;
  totalActiveUploads: number;
  totalActiveDownloads: number;
  totalActiveJobs: number;
  totalPendingQueue: number;
  totalBufferUsedBytes: number;
  totalBufferCapacityBytes: number;
}

export interface TransferClusterStats {
  aggregate: TransferClusterAggregate;
  nodes: TransferNodeItem[];
}

export interface SystemStats {
  buffer: BufferStats;
  zip: ZipStats;
  go?: GoStats | null;
  transfer?: TransferClusterStats;
  nestjs: NestJSStats;
}

export interface CreateTransferNodePayload {
  name: string;
  publicUrl?: string | null;
  region?: string | null;
  weight?: number;
  workerPoolSize?: number | null;
  maxBufferDiskMb?: number | null;
  logLevel?: string | null;
}

export interface UpdateTransferNodePayload {
  name?: string;
  publicUrl?: string | null;
  region?: string | null;
  weight?: number;
  workerPoolSize?: number | null;
  maxBufferDiskMb?: number | null;
  logLevel?: string | null;
}

export interface TransferNodeProvisionResponse {
  node: TransferNodeItem;
  rawToken: string;
  composeSnippet: string;
  dockerRunCommand: string;
}

export interface AddTelegramBotPayload {
  token: string;
  isMain?: boolean;
  rateLimitPerMin?: number;
}

export interface UpdateTelegramBotPayload {
  isUploadEnabled?: boolean;
  rateLimitPerMin?: number;
}

export interface ReadAdminLogsParams {
  file: string;
  nodeId?: string;
  limit?: number;
  level?: string;
  search?: string;
  newestFirst?: boolean;
  filters?: Array<{
    field: 'timestamp' | 'level' | 'context' | 'message' | 'stack' | 'raw';
    value: string;
    negated?: boolean;
  }>;
}

export async function fetchAdminDashboardSummary(
  options?: { skipRequestOverlay?: boolean },
): Promise<AdminDashboardSummary> {
  const res = await api.get('/admin/dashboard', options);
  return res.data;
}

export async function fetchSystemStats(
  options?: { skipRequestOverlay?: boolean },
): Promise<SystemStats> {
  const res = await api.get('/admin/system-stats', options);
  return res.data;
}

export async function retryAllFailedBuffers(): Promise<{
  retriedCount: number;
  skippedOfflineNodesCount?: number;
  unrecoverableCount?: number;
}> {
  const res = await api.post('/admin/buffer-retry');
  return res.data;
}

export async function clearFailedZipJobs(): Promise<{ deletedCount: number }> {
  const res = await api.delete('/admin/zip-failed-jobs');
  return res.data;
}

export async function fetchAdminLogFiles(nodeId?: string): Promise<AdminLogFile[]> {
  const res = await api.get('/admin/logs/files', nodeId ? { params: { nodeId } } : undefined);
  return res.data;
}

export async function readAdminLogs(params: ReadAdminLogsParams): Promise<ReadAdminLogsResponse> {
  const query = new URLSearchParams();
  query.set('file', params.file);
  if (params.nodeId) query.set('nodeId', params.nodeId);
  if (params.limit) query.set('limit', String(params.limit));
  if (params.level) query.set('level', params.level);
  if (params.search) query.set('search', params.search);
  if (params.newestFirst) query.set('newestFirst', 'true');
  if (params.filters && params.filters.length > 0) {
    query.set('filters', JSON.stringify(params.filters));
  }
  const res = await api.get(`/admin/logs/read?${query}`);
  return res.data;
}

export const fetchAdminLogs = readAdminLogs;

export async function fetchTransferNodes(options?: { skipRequestOverlay?: boolean }): Promise<TransferNodeItem[]> {
  const res = await api.get('/admin/nodes', options);
  return res.data;
}

export async function createTransferNode(payload: CreateTransferNodePayload): Promise<TransferNodeProvisionResponse> {
  const res = await api.post('/admin/nodes', payload);
  return res.data;
}

export async function updateTransferNode(id: string, payload: UpdateTransferNodePayload): Promise<TransferNodeItem> {
  const res = await api.patch(`/admin/nodes/${id}`, payload);
  return res.data;
}

export async function setTransferNodeState(
  id: string,
  desiredState: TransferNodeDesiredState,
): Promise<TransferNodeItem> {
  const res = await api.post(`/admin/nodes/${id}/state`, { desiredState });
  return res.data;
}

export async function rotateTransferNodeToken(id: string): Promise<TransferNodeProvisionResponse> {
  const res = await api.post(`/admin/nodes/${id}/rotate-token`);
  return res.data;
}

export async function forceEvictTransferNode(
  id: string,
): Promise<{ evictedFilesCount?: number; resetZipJobsCount?: number }> {
  const res = await api.post(`/admin/nodes/${id}/force-evict`);
  return res.data;
}

export async function retryTransferNodeBuffers(id: string): Promise<{ retriedCount?: number }> {
  const res = await api.post(`/admin/nodes/${id}/retry-buffers`);
  return res.data;
}

export async function deleteTransferNode(id: string): Promise<void> {
  await api.delete(`/admin/nodes/${id}`);
}

export async function clearTransferNodeAlerts(id: string): Promise<void> {
  await api.delete(`/admin/nodes/${id}/alerts`);
}

export async function fetchTelegramBots(options?: { skipRequestOverlay?: boolean }): Promise<TelegramBotItem[]> {
  const res = await api.get('/admin/telegram-bots', options);
  return res.data;
}

export async function addTelegramBot(payload: AddTelegramBotPayload): Promise<TelegramBotItem> {
  const res = await api.post('/admin/telegram-bots', payload);
  return res.data;
}

export async function updateTelegramBot(id: string, payload: UpdateTelegramBotPayload): Promise<TelegramBotItem> {
  const res = await api.patch(`/admin/telegram-bots/${id}`, payload);
  return res.data;
}

export async function deleteTelegramBot(id: string): Promise<void> {
  await api.delete(`/admin/telegram-bots/${id}`);
}
