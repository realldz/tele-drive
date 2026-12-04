'use client';

import { ArrowRight, Server } from 'lucide-react';
import AppLink from '@/components/atoms/app-link';
import { formatBytes, type TransferClusterStats } from '@/lib/api';

interface TransferClusterOverviewCardProps {
  transfer: TransferClusterStats;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export default function TransferClusterOverviewCard({
  transfer,
  t,
}: TransferClusterOverviewCardProps) {
  const { aggregate, nodes } = transfer;

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-100 pb-4">
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
            <Server size={20} />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{t('admin.transferClusterTitle')}</h2>
            <p className="text-sm text-gray-500">{t('admin.transferClusterDescription')}</p>
          </div>
        </div>

        <AppLink
          href="/admin/nodes"
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm px-4 py-2 transition-colors"
        >
          {t('admin.manageNodes')}
          <ArrowRight size={15} />
        </AppLink>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
          <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.nodesClusterStatus')}</div>
          <div className="mt-2 text-2xl font-bold text-slate-900">
            {aggregate.onlineNodes} / {aggregate.totalNodes}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {aggregate.drainingNodes > 0 && `${aggregate.drainingNodes} ${t('admin.nodeStateDraining')} · `}
            {aggregate.offlineNodes} {t('admin.nodeStateOffline')}
          </div>
        </div>

        <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
          <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.nodesActiveTransfers')}</div>
          <div className="mt-2 text-2xl font-bold text-slate-900">
            ↑{aggregate.totalActiveUploads} / ↓{aggregate.totalActiveDownloads}
          </div>
        </div>

        <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
          <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.goWorkerPool')}</div>
          <div className="mt-2 text-2xl font-bold text-slate-900">{aggregate.totalActiveJobs}</div>
          <div className="mt-1 text-xs text-slate-500">
            {t('admin.goPendingQueue')}: {aggregate.totalPendingQueue}
          </div>
        </div>

        <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
          <div className="text-xs font-medium text-slate-500 uppercase">{t('admin.nodesClusterBuffer')}</div>
          <div className="mt-2 text-2xl font-bold text-slate-900 truncate">
            {formatBytes(aggregate.totalBufferUsedBytes)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            / {formatBytes(aggregate.totalBufferCapacityBytes)}
          </div>
        </div>
      </div>

      {nodes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {nodes.map((node) => (
            <AppLink
              key={node.id}
              href="/admin/nodes"
              className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 hover:bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-800 transition-colors"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  node.runtimeState === 'ONLINE'
                    ? 'bg-emerald-500'
                    : node.runtimeState === 'OFFLINE'
                      ? 'bg-red-500'
                      : 'bg-amber-500'
                }`}
              />
              <span>{node.name}</span>
              {node.region && <span className="text-gray-400">({node.region})</span>}
            </AppLink>
          ))}
        </div>
      )}
    </div>
  );
}
