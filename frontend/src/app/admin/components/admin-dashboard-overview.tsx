'use client';

import type { AdminDashboardSummary } from '@/lib/types';
import { formatBytes, type SystemStats } from '@/lib/api';
import { Loader2, RefreshCw } from 'lucide-react';
import Button from '@/components/atoms/button';
import TransferClusterOverviewCard from '@/app/admin/components/transfer-cluster-overview-card';
import {
  MetricTile,
  StatCard,
  formatAge,
  formatUptime,
} from '@/app/admin/components/dashboard-stat-tiles';

interface AdminDashboardOverviewProps {
  summary: AdminDashboardSummary;
  systemStats: SystemStats | null;
  refreshing: boolean;
  lastUpdatedAt: Date | null;
  onRefresh: () => void;
  onRetryAll: () => Promise<void>;
  retrying: boolean;
  onClearZips: () => Promise<void>;
  clearingZips: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export default function AdminDashboardOverview({
  summary,
  systemStats,
  refreshing,
  lastUpdatedAt,
  onRefresh,
  onRetryAll,
  retrying,
  onClearZips,
  clearingZips,
  t,
}: AdminDashboardOverviewProps) {
  const totalQuotaNum = Number(summary.totalQuota);
  const storagePercent = totalQuotaNum > 0
    ? Math.round((Number(summary.totalUsedSpace) / totalQuotaNum) * 100)
    : 0;

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">{t('admin.dashboard')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('admin.dashboardDescription')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-2 text-xs text-gray-500">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>
              {lastUpdatedAt
                ? t('admin.lastUpdatedAt', { time: lastUpdatedAt.toLocaleTimeString() })
                : t('admin.liveAutoRefresh')}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={refreshing}
            leftIcon={<RefreshCw size={15} />}
            onClick={onRefresh}
          >
            {t('admin.logsRefresh')}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          title={t('admin.totalUsers')}
          value={String(summary.totalUsers)}
          subtitle={t('admin.adminsCount', { count: summary.totalAdmins })}
        />
        <StatCard
          title={t('admin.totalFiles')}
          value={String(summary.totalFiles)}
          subtitle={t('admin.foldersCount', { count: summary.totalFolders })}
        />
        <StatCard
          title={t('admin.totalUsedSpace')}
          value={formatBytes(summary.totalUsedSpace)}
          subtitle={t('admin.quotaSubtitle', { quota: formatBytes(summary.totalQuota) })}
          progressPercent={storagePercent}
        />
        <StatCard
          title={t('admin.uploadsInProgress')}
          value={String(summary.totalUploadsInProgress)}
          subtitle={t('admin.activeS3KeysCount', { count: summary.totalS3Credentials })}
        />
      </div>

      {systemStats?.transfer && (
        <TransferClusterOverviewCard transfer={systemStats.transfer} t={t} />
      )}

      {systemStats?.buffer && (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-100 pb-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-900">{t('admin.bufferDashboard')}</h2>
              <p className="text-sm text-gray-500">{t('admin.bufferStatsDescription')}</p>
            </div>
            {systemStats.buffer.failedCount > 0 && (
              <button
                onClick={onRetryAll}
                disabled={retrying}
                className="inline-flex items-center justify-center bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm px-4 py-2 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
              >
                {retrying ? (
                  <>
                    <Loader2 size={16} className="animate-spin mr-2" />
                    {t('dashboard.processing')}
                  </>
                ) : (
                  t('admin.retryAllFailed')
                )}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricTile label={t('admin.bufferedCount')} value={String(systemStats.buffer.bufferedCount)} />
            <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
              <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.bufferFailedCount')}</div>
              <div className="mt-2 text-2xl font-bold text-slate-900 flex items-center gap-2">
                <span>{systemStats.buffer.failedCount}</span>
                {systemStats.buffer.failedCount > 0 && (
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                )}
              </div>
            </div>
            <MetricTile
              label={t('admin.tempStorageUsed')}
              value={formatBytes(Number(systemStats.buffer.tempStorageUsedBytes))}
            />
            <MetricTile
              label={t('admin.oldestBufferedAge')}
              value={systemStats.buffer.oldestBufferedAgeMs > 0 ? formatAge(systemStats.buffer.oldestBufferedAgeMs) : '-'}
            />
          </div>
        </div>
      )}

      {systemStats?.zip && (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-100 pb-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-900">{t('admin.zipDashboard')}</h2>
              <p className="text-sm text-gray-500">{t('admin.zipStatsDescription')}</p>
            </div>
            {systemStats.zip.failedCount > 0 && (
              <button
                onClick={onClearZips}
                disabled={clearingZips}
                className="inline-flex items-center justify-center bg-red-600 hover:bg-red-700 text-white font-medium text-sm px-4 py-2 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
              >
                {clearingZips ? (
                  <>
                    <Loader2 size={16} className="animate-spin mr-2" />
                    {t('dashboard.processing')}
                  </>
                ) : (
                  t('admin.clearFailedZips')
                )}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricTile label={t('admin.activeZipJobs')} value={String(systemStats.zip.activeCount)} />
            <MetricTile label={t('admin.readyZipJobs')} value={String(systemStats.zip.readyCount)} />
            <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
              <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.failedZipJobs')}</div>
              <div className="mt-2 text-2xl font-bold text-slate-900 flex items-center gap-2">
                <span>{systemStats.zip.failedCount}</span>
                {systemStats.zip.failedCount > 0 && (
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                )}
              </div>
            </div>
            <MetricTile
              label={t('admin.zipTempStorageUsed')}
              value={formatBytes(Number(systemStats.zip.tempStorageUsedBytes))}
            />
          </div>
        </div>
      )}

      {systemStats?.nestjs && (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-6">
          <div className="border-b border-gray-100 pb-4">
            <h2 className="text-lg font-semibold text-gray-900">{t('admin.nestjsDashboard')}</h2>
            <p className="text-sm text-gray-500">{t('admin.nestjsDescription')}</p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <MetricTile label={t('admin.nestjsUptime')} value={formatUptime(systemStats.nestjs.uptime)} />
            <MetricTile label={t('admin.nestjsMemoryRss')} value={formatBytes(Number(systemStats.nestjs.memoryRss))} />
            <MetricTile label={t('admin.nestjsHeapUsed')} value={formatBytes(Number(systemStats.nestjs.memoryHeapUsed))} />
            <MetricTile label={t('admin.nestjsHeapTotal')} value={formatBytes(Number(systemStats.nestjs.memoryHeapTotal))} />
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 xl:col-span-2">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">{t('admin.topUsersByUsage')}</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm min-w-[500px]">
              <thead>
                <tr className="text-gray-500 border-b border-gray-200">
                  <th className="py-3 pr-4">{t('admin.account')}</th>
                  <th className="py-3 pr-4">{t('admin.usedQuota')}</th>
                  <th className="py-3">{t('admin.role')}</th>
                </tr>
              </thead>
              <tbody>
                {summary.topUsersByUsage.map((u) => {
                  const pct = Number(u.quota) > 0
                    ? Math.min(100, Math.round((Number(u.usedSpace) / Number(u.quota)) * 100))
                    : 0;
                  return (
                    <tr key={u.id} className="border-b border-gray-100 last:border-b-0">
                      <td className="py-3 pr-4 font-medium text-gray-800">{u.username}</td>
                      <td className="py-3 pr-4 text-gray-600">
                        <div className="w-36 bg-gray-100 rounded-full h-1.5 mb-1 overflow-hidden">
                          <div className="bg-blue-600 h-full rounded-full" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="text-xs">{formatBytes(u.usedSpace)} / {formatBytes(u.quota)}</span>
                      </td>
                      <td className="py-3">
                        <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${u.role === 'ADMIN' ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-700'}`}>
                          {u.role}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-4">
          <h2 className="text-lg font-semibold text-gray-900">{t('admin.quickStats')}</h2>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-500">{t('admin.trashFiles')}</span>
            <span className="font-semibold text-gray-900">{summary.totalTrashFiles}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-500">{t('admin.trashFolders')}</span>
            <span className="font-semibold text-gray-900">{summary.totalTrashFolders}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-500">{t('admin.totalFolders')}</span>
            <span className="font-semibold text-gray-900">{summary.totalFolders}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-500">{t('admin.activeS3Keys')}</span>
            <span className="font-semibold text-gray-900">{summary.totalS3Credentials}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
