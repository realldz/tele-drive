'use client';

import { Activity, Cpu, HardDrive, Server } from 'lucide-react';
import { formatBytes, type TransferClusterAggregate } from '@/lib/api';

interface ClusterSummaryStripProps {
  aggregate: TransferClusterAggregate;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export default function ClusterSummaryStrip({ aggregate, t }: ClusterSummaryStripProps) {
  const diskRatio = aggregate.totalBufferCapacityBytes > 0
    ? Math.min(100, Math.round((aggregate.totalBufferUsedBytes / aggregate.totalBufferCapacityBytes) * 100))
    : 0;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5">
        <div className="flex items-center justify-between text-sm font-medium text-gray-500">
          <span>{t('admin.nodesClusterStatus')}</span>
          <Server size={18} className="text-blue-600" />
        </div>
        <div className="mt-2 text-3xl font-bold text-gray-900">
          {aggregate.onlineNodes} <span className="text-lg font-medium text-gray-400">/ {aggregate.totalNodes}</span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            {aggregate.onlineNodes} {t('admin.nodeStateOnline')}
          </span>
          {aggregate.drainingNodes > 0 && (
            <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-700">
              {aggregate.drainingNodes} {t('admin.nodeStateDraining')}
            </span>
          )}
          {aggregate.offlineNodes > 0 && (
            <span className="inline-flex items-center rounded-full bg-red-50 px-2 py-0.5 font-medium text-red-700">
              {aggregate.offlineNodes} {t('admin.nodeStateOffline')}
            </span>
          )}
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5">
        <div className="flex items-center justify-between text-sm font-medium text-gray-500">
          <span>{t('admin.nodesActiveTransfers')}</span>
          <Activity size={18} className="text-emerald-600" />
        </div>
        <div className="mt-2 text-3xl font-bold text-gray-900">
          {aggregate.totalActiveUploads + aggregate.totalActiveDownloads}
        </div>
        <div className="mt-2 text-xs text-gray-500">
          ↑ {aggregate.totalActiveUploads} {t('admin.nodesActiveUploads')} · ↓ {aggregate.totalActiveDownloads}{' '}
          {t('admin.nodesActiveDownloads')}
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5">
        <div className="flex items-center justify-between text-sm font-medium text-gray-500">
          <span>{t('admin.goWorkerPool')}</span>
          <Cpu size={18} className="text-indigo-600" />
        </div>
        <div className="mt-2 text-3xl font-bold text-gray-900">{aggregate.totalActiveJobs}</div>
        <div className="mt-2 text-xs text-gray-500">
          {t('admin.goPendingQueue')}: <span className="font-semibold text-gray-700">{aggregate.totalPendingQueue}</span>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5">
        <div className="flex items-center justify-between text-sm font-medium text-gray-500">
          <span>{t('admin.nodesClusterBuffer')}</span>
          <HardDrive size={18} className="text-amber-600" />
        </div>
        <div className="mt-2 text-2xl font-bold text-gray-900 truncate">
          {formatBytes(aggregate.totalBufferUsedBytes)}{' '}
          <span className="text-sm font-normal text-gray-400">
            / {formatBytes(aggregate.totalBufferCapacityBytes)}
          </span>
        </div>
        <div className="mt-3 w-full bg-gray-100 rounded-full h-2 overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              diskRatio >= 85 ? 'bg-red-500' : diskRatio >= 65 ? 'bg-amber-500' : 'bg-blue-600'
            }`}
            style={{ width: `${diskRatio}%` }}
          />
        </div>
      </div>
    </div>
  );
}
