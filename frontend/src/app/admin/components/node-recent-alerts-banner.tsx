'use client';

import { AlertTriangle, WifiOff } from 'lucide-react';
import type { TransferNodeItem } from '@/lib/api';

interface NodeRecentAlertsBannerProps {
  node: TransferNodeItem;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export default function NodeRecentAlertsBanner({ node, t }: NodeRecentAlertsBannerProps) {
  const isOffline = node.runtimeState === 'OFFLINE';
  if (!isOffline && node.recentAlerts.length === 0) return null;

  return (
    <div
      className={`rounded-2xl border p-4 space-y-3 ${
        isOffline ? 'border-red-200 bg-red-50/70' : 'border-amber-200 bg-amber-50/70'
      }`}
    >
      <div className="flex items-start gap-3">
        {isOffline ? (
          <WifiOff size={18} className="text-red-600 mt-0.5 flex-shrink-0" />
        ) : (
          <AlertTriangle size={18} className="text-amber-600 mt-0.5 flex-shrink-0" />
        )}
        <div className="space-y-1">
          <h3 className={`text-sm font-semibold ${isOffline ? 'text-red-800' : 'text-amber-800'}`}>
            {isOffline
              ? t('admin.logsOfflineNodeTitle', { name: node.name })
              : t('admin.nodeRecentAlerts', { count: node.recentAlerts.length })}
          </h3>
          {isOffline && (
            <p className="text-xs text-red-700">
              {t('admin.logsOfflineNodeDesc')}
              {node.disconnectedAt
                ? ` (${t('admin.nodeDisconnectedAt')}: ${new Date(node.disconnectedAt).toLocaleString()})`
                : ''}
            </p>
          )}
        </div>
      </div>

      {node.recentAlerts.length === 0 ? (
        <div className="text-xs text-red-700 pl-7">{t('admin.logsNoCachedAlerts')}</div>
      ) : (
        <div className="rounded-xl border border-gray-200 bg-white divide-y divide-gray-100 max-h-64 overflow-y-auto">
          {node.recentAlerts.map((alert, idx) => (
            <div key={`${alert.timestamp}-${idx}`} className="px-4 py-2.5 text-xs space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
                <span className="font-semibold uppercase text-red-600">
                  {alert.level}
                  {alert.context ? ` · ${alert.context}` : ''}
                </span>
                <span>{new Date(alert.timestamp).toLocaleString()}</span>
              </div>
              <div className="font-mono text-gray-900 break-words">{alert.message}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
