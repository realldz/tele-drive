export type NodeDesiredState = 'ACTIVE' | 'PAUSED' | 'DRAINING';

export type NodeRuntimeState =
  | 'ONLINE'
  | 'DRAINING'
  | 'DRAINED'
  | 'PAUSED'
  | 'OFFLINE';

export type TelegramBotStatus = 'ACTIVE' | 'UNAUTHORIZED';

export type TransferTokenPurpose = 'download' | 'preview' | 'stream';

export interface StatelessTransferTokenPayload {
  fid: string;
  uid: string;
  st: string;
  ip: string;
  pur: TransferTokenPurpose;
  nid: string;
  exp: number;
  jti: string;
}

export interface SignTransferTokenInput {
  fid: string;
  pur: TransferTokenPurpose;
  uid?: string | null;
  st?: string | null;
  ip?: string | null;
  nid?: string | null;
  exp?: number;
  ttlSeconds?: number;
  jti?: string;
}

export interface CriticalAlertItem {
  timestamp: string;
  level: string;
  message: string;
  context?: string;
  stack?: string;
}

export interface TransferNodeLiveStats {
  uptimeSeconds: number;
  activeUploads: number;
  activeDownloads: number;
  workerPool: {
    size: number;
    activeJobs: number;
    pendingQueue: number;
    delayedQueue: number;
  };
  telegram: {
    botCount: number;
    healthy: boolean;
  };
  storage: {
    bufferUsedBytes: number;
    bufferCapacityBytes: number;
  };
}

export interface TransferNodeItem {
  id: string;
  name: string;
  tokenPrefix: string;
  publicUrl: string | null;
  region: string | null;
  weight: number;
  isBootstrap: boolean;
  desiredState: NodeDesiredState;
  runtimeState: NodeRuntimeState;
  workerPoolSize: number | null;
  maxBufferDiskMb: number | null;
  logLevel: string | null;
  lastSeenAt: string | null;
  disconnectedAt: string | null;
  hostname: string | null;
  reportedVersion: string | null;
  bufferedFilesCount: number;
  assignedZipCount: number;
  recentAlerts: CriticalAlertItem[];
  liveStats: TransferNodeLiveStats | null;
  createdAt: string;
}

export interface TransferNodeClusterAggregate {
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

export interface TransferNodeProvisionResult {
  node: TransferNodeItem;
  rawToken: string;
  composeSnippet: string;
  dockerRunCommand: string;
}

export interface TelegramBotItem {
  id: string;
  botId: string;
  username: string;
  isMain: boolean;
  isUploadEnabled: boolean;
  rateLimitPerMin: number;
  status: TelegramBotStatus;
  createdAt: string;
}

export interface DecryptedTelegramBot {
  id: string;
  botId: bigint;
  username: string;
  token: string;
  isMain: boolean;
  isUploadEnabled: boolean;
  rateLimitPerMin: number;
  status: TelegramBotStatus;
}

// --- gRPC Bidirectional Control Stream Payloads (core.proto) ---

export interface ProtoTelegramBotConfig {
  botId: string | number;
  username: string;
  token: string;
  isMain: boolean;
  isUploadEnabled: boolean;
  rateLimitPerMin: number;
}

export interface ProtoConfigSnapshot {
  masterSecret: string;
  jwtSecret: string;
  telegramChatId: string;
  s3Domain: string;
  corsOrigins: string[];
  streamCookieSameSite: string;
  workerPoolSize: number;
  maxBufferDiskMb: number;
  logLevel: string;
  desiredState: string;
  bots: ProtoTelegramBotConfig[];
  maxBufferFileSize?: number | string;
}

export interface ProtoBufferedRetryItem {
  fileId: string;
  tempStorageKey: string;
  userId: string;
  isChunk: boolean;
  chunkIndex: number;
  size: number | string;
  chunkId?: string;
}

export interface ProtoTelegramMessageRef {
  messageId: number;
  botId: string | number;
}

export interface ProtoCoreCommand {
  correlationId?: string;
  configSnapshot?: ProtoConfigSnapshot;
  setDrainMode?: { desiredState: string };
  flushAndConfirm?: { fileId: string };
  enqueueBufferedRetry?: { items: ProtoBufferedRetryItem[] };
  deleteTempKeys?: { keys: string[] };
  purgeTelegramMessages?: { messages: ProtoTelegramMessageRef[] };
  dispatchZipJob?: { jobId: string };
  cancelZipJob?: { jobId: string };
  invalidateCache?: { fileIds?: string[]; s3AccessKeys?: string[] };
  listLogFiles?: Record<string, never>;
  readLogEntries?: { file: string; limit: number; filtersJson: string };
}

export interface ProtoNodeHello {
  hostname?: string;
  version?: string;
  publicUrl?: string;
  existingTempKeys?: string[];
}

export interface ProtoNodeHeartbeat {
  uptimeSeconds?: number | string;
  activeUploads?: number;
  activeDownloads?: number;
  workerPool?: {
    size?: number;
    activeJobs?: number;
    pendingQueue?: number;
    delayedQueue?: number;
  };
  telegram?: {
    botCount?: number;
    healthy?: boolean;
  };
  bufferUsedBytes?: number | string;
  bufferCapacityBytes?: number | string;
  drainState?: string;
}

export interface ProtoCommandResponse {
  correlationId: string;
  ok: boolean;
  error?: string;
  jsonPayload?: string;
}

export interface ProtoCriticalLogAlert {
  timestamp?: string;
  level?: string;
  context?: string;
  message?: string;
  stack?: string;
}

export interface ProtoNodeEvent {
  hello?: ProtoNodeHello;
  heartbeat?: ProtoNodeHeartbeat;
  commandResponse?: ProtoCommandResponse;
  criticalLogAlert?: ProtoCriticalLogAlert;
  drained?: { timestamp?: number | string };
}
