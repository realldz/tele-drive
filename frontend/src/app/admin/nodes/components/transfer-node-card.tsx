'use client';

import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Globe } from 'lucide-react';
import {
  formatBytes,
  type TransferNodeDesiredState,
  type TransferNodeItem,
  type TransferNodeRuntimeState,
} from '@/lib/api';
import TransferNodeCardActions from '@/app/admin/nodes/components/transfer-node-card-actions';

interface TransferNodeCardProps {
  node: TransferNodeItem;
  busy: boolean;
  onSetState: (node: TransferNodeItem, desiredState: TransferNodeDesiredState) => void;
  onEdit: (node: TransferNodeItem) => void;
  onRotateToken: (node: TransferNodeItem) => void;
  onRetryBuffers: (node: TransferNodeItem) => void;
  onClearAlerts: (node: TransferNodeItem) => void;
  onForceEvict: (node: TransferNodeItem) => void;
  onDelete: (node: TransferNodeItem) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const RUNTIME_BADGE_CLASSES: Record<TransferNodeRuntimeState, string> = {
  ONLINE: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  DRAINING: 'bg-amber-50 text-amber-700 border-amber-200',
  DRAINED: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  PAUSED: 'bg-slate-100 text-slate-700 border-slate-300',
  OFFLINE: 'bg-red-50 text-red-700 border-red-200',
};

const RUNTIME_DOT_CLASSES: Record<TransferNodeRuntimeState, string> = {
  ONLINE: 'bg-emerald-500',
  DRAINING: 'bg-amber-500 animate-pulse',
  DRAINED: 'bg-indigo-500',
  PAUSED: 'bg-slate-400',
  OFFLINE: 'bg-red-500',
};

function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatTokenPrefix(prefix: string): string {
  if (!prefix) return '';
  if (prefix.endsWith('...') || prefix.endsWith('…')) return prefix;
  return `${prefix}…`;
}

export default function TransferNodeCard(props: TransferNodeCardProps) {
  const { node, t } = props;
  const [alertsExpanded, setAlertsExpanded] = useState(false);

  const stats = node.liveStats;
  const diskUsed = stats?.storage.bufferUsedBytes ?? 0;
  const diskCap = stats?.storage.bufferCapacityBytes ?? (node.maxBufferDiskMb ? node.maxBufferDiskMb * 1024 * 1024 : 0);
  const diskPercent = diskCap > 0 ? Math.min(100, Math.round((diskUsed / diskCap) * 100)) : 0;

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 flex flex-col justify-between space-y-4">
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-bold text-gray-900">{node.name}</h3>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                  RUNTIME_BADGE_CLASSES[node.runtimeState]
                }`}
              >
                <span className={`h-2 w-2 rounded-full ${RUNTIME_DOT_CLASSES[node.runtimeState]}`} />
                {t(`admin.nodeRuntime.${node.runtimeState}`)}
              </span>
              {node.isBootstrap && (
                <span className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-xs font-medium text-blue-700">
                  {t('admin.nodeBootstrapBadge')}
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-gray-500">
              <span className="inline-flex items-center gap-1 font-medium text-gray-700">
                <Globe size={13} className="text-gray-400" />
                {node.publicUrl || t('admin.nodesSameOrigin')}
              </span>
              <span>•</span>
              <span className="font-mono text-gray-600">{formatTokenPrefix(node.tokenPrefix)}</span>
              {node.hostname && <span>• {node.hostname}</span>}
              {node.reportedVersion && <span>• v{node.reportedVersion}</span>}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-medium text-slate-700">
              {t('admin.nodeRegion')}: {node.region || t('admin.nodeRegionDefault')}
            </span>
            <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-medium text-slate-700">
              {t('admin.nodeWeight')}: {node.weight}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[11px] font-medium uppercase text-slate-500">{t('admin.nodesActiveTransfers')}</div>
            <div className="mt-1 text-base font-bold text-slate-900">
              {stats ? `↑${stats.activeUploads} / ↓${stats.activeDownloads}` : '-'}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[11px] font-medium uppercase text-slate-500">{t('admin.goWorkerPool')}</div>
            <div className="mt-1 text-base font-bold text-slate-900">
              {stats ? `${stats.workerPool.activeJobs} / ${stats.workerPool.size}` : '-'}
            </div>
            {stats && (
              <div className="text-[11px] text-slate-500">
                {t('admin.nodePendingShort')}: {stats.workerPool.pendingQueue} · {t('admin.nodeDelayedShort')}:{' '}
                {stats.workerPool.delayedQueue}
              </div>
            )}
          </div>

          <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[11px] font-medium uppercase text-slate-500">{t('admin.nodeStickyItems')}</div>
            <div className="mt-1 text-base font-bold text-slate-900">
              {node.bufferedFilesCount} {t('admin.nodeBufferedShort')} · {node.assignedZipCount}{' '}
              {t('admin.nodeZipShort')}
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[11px] font-medium uppercase text-slate-500">{t('admin.nodeTelegramHealth')}</div>
            <div className="mt-1 text-base font-bold text-slate-900 flex items-center gap-1.5">
              {stats ? (
                <>
                  <span className={`h-2 w-2 rounded-full ${stats.telegram.healthy ? 'bg-emerald-500' : 'bg-red-500'}`} />
                  <span>{t('admin.nodeBotsCount', { count: stats.telegram.botCount })}</span>
                </>
              ) : (
                <span>-</span>
              )}
            </div>
            {stats && (
              <div className="text-[11px] text-slate-500">
                {t('admin.nestjsUptime')}: {formatUptime(stats.uptimeSeconds)}
              </div>
            )}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-xs text-gray-600 mb-1">
            <span className="font-medium">{t('admin.goBufferUsed')}</span>
            <span>
              {diskCap > 0 ? `${formatBytes(diskUsed)} / ${formatBytes(diskCap)} (${diskPercent}%)` : formatBytes(diskUsed)}
            </span>
          </div>
          <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                diskPercent >= 85 ? 'bg-red-500' : diskPercent >= 65 ? 'bg-amber-500' : 'bg-blue-600'
              }`}
              style={{ width: `${diskPercent}%` }}
            />
          </div>
        </div>

        <div className="text-xs text-gray-500 flex flex-wrap gap-x-4 gap-y-1">
          {node.lastSeenAt && (
            <span>
              {t('admin.nodeLastSeen')}: {new Date(node.lastSeenAt).toLocaleString()}
            </span>
          )}
          {node.disconnectedAt && node.runtimeState === 'OFFLINE' && (
            <span className="text-red-600 font-medium">
              {t('admin.nodeDisconnectedAt')}: {new Date(node.disconnectedAt).toLocaleString()}
            </span>
          )}
        </div>

        {node.recentAlerts.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 overflow-hidden">
            <div className="px-3.5 py-2 flex items-center justify-between gap-2 text-xs font-semibold text-amber-800">
              <button
                type="button"
                onClick={() => setAlertsExpanded((v) => !v)}
                className="flex-1 inline-flex items-center gap-1.5 text-left cursor-pointer"
              >
                <AlertTriangle size={14} className="text-amber-600 flex-shrink-0" />
                <span>{t('admin.nodeRecentAlerts', { count: node.recentAlerts.length })}</span>
                {alertsExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>
              <button
                type="button"
                disabled={props.busy}
                onClick={() => props.onClearAlerts(node)}
                className="text-[11px] font-medium text-amber-700 hover:text-amber-900 underline cursor-pointer disabled:opacity-50"
              >
                {t('upload.clear')}
              </button>
            </div>
            {alertsExpanded && (
              <div className="border-t border-amber-200 divide-y divide-amber-100 max-h-48 overflow-y-auto bg-white">
                {node.recentAlerts.map((alert, idx) => (
                  <div key={`${alert.timestamp}-${idx}`} className="px-3.5 py-2 text-xs space-y-0.5">
                    <div className="flex items-center justify-between text-[11px] text-gray-500">
                      <span className="font-semibold uppercase text-red-600">
                        {alert.level} {alert.context ? `· ${alert.context}` : ''}
                      </span>
                      <span>{new Date(alert.timestamp).toLocaleString()}</span>
                    </div>
                    <div className="text-gray-800 font-mono break-words">{alert.message}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <TransferNodeCardActions {...props} />
    </div>
  );
}
