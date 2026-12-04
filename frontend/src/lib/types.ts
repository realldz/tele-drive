export interface FolderRecord {
  id: string;
  name: string;
  parentId: string | null;
  userId: string;
  visibility: string;
  shareToken: string | null;
  s3PublicAccess: boolean;
  s3PublicListObjects: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FileRecord {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  status: string;
  totalChunks: number;
  folderId: string | null;
  userId: string;
  visibility: string;
  shareToken: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BreadcrumbItem {
  id: string;
  name: string;
}

/** Trashed items include deletedAt */
export interface TrashedFolder extends FolderRecord {
  deletedAt: string;
}

export interface TrashedFile extends FileRecord {
  deletedAt: string;
}

export type UserRole = 'ADMIN' | 'USER';

export interface AuthUser {
  id: string;
  username: string;
  email?: string | null;
  role: UserRole;
}

export interface AdminUser extends AuthUser {
  id: string;
  username: string;
  role: UserRole;
  quota: string;
  usedSpace: string;
  dailyBandwidthLimit: string | null;
  dailyBandwidthUsed: string;
  createdAt: string;
}

export interface AdminSetting {
  key: string;
  value: string;
}

export interface AdminUserFile {
  id: string;
  filename: string;
  size: string;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
  isEncrypted: boolean;
  downloads24h: number;
  downloadLimit24h: number | null;
  bandwidthUsed24h: string;
  bandwidthLimit24h: string | null;
  lastDownloadReset: string;
}

export interface AdminUserBasic {
  id: string;
  username: string;
  email?: string | null;
  role: UserRole;
  usedSpace: string;
  quota: string;
  dailyBandwidthUsed?: string;
  dailyBandwidthLimit?: string | null;
}

export interface AdminDashboardSummary {
  totalUsers: number;
  totalAdmins: number;
  totalFiles: number;
  totalFolders: number;
  totalTrashFiles: number;
  totalTrashFolders: number;
  totalUploadsInProgress: number;
  totalS3Credentials: number;
  totalUsedSpace: string;
  totalQuota: string;
  topUsersByUsage: AdminUserBasic[];
}

export interface AdminLogFile {
  name: string;
  kind: 'combined' | 'error' | 'unknown';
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

export interface ReadAdminLogsResponse {
  file: string;
  compressed: boolean;
  entries: AdminLogEntry[];
}

export type TransferNodeDesiredState = 'ACTIVE' | 'PAUSED' | 'DRAINING';
export type TransferNodeRuntimeState = 'ONLINE' | 'DRAINING' | 'DRAINED' | 'PAUSED' | 'OFFLINE';

export interface TransferNodeAlert {
  timestamp: string;
  level: string;
  message: string;
  context?: string;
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
  desiredState: TransferNodeDesiredState;
  runtimeState: TransferNodeRuntimeState;
  workerPoolSize: number | null;
  maxBufferDiskMb: number | null;
  logLevel: string | null;
  lastSeenAt: string | null;
  disconnectedAt: string | null;
  hostname: string | null;
  reportedVersion: string | null;
  bufferedFilesCount: number;
  assignedZipCount: number;
  recentAlerts: TransferNodeAlert[];
  liveStats: TransferNodeLiveStats | null;
  createdAt: string;
}

export interface TelegramBotItem {
  id: string;
  botId: string;
  username: string;
  isMain: boolean;
  isUploadEnabled: boolean;
  rateLimitPerMin: number;
  status: 'ACTIVE' | 'UNAUTHORIZED';
  createdAt: string;
}

/** Shared file info from /files/share/:token */
export interface SharedFileInfo {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  createdAt: string;
  user?: { username: string };
}

/** Shared folder root from /folders/share/:token */
export interface SharedFolderRoot {
  id: string;
  name: string;
  user?: { username: string };
}
