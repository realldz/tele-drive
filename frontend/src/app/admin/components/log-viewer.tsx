'use client';

import { AlertCircle } from 'lucide-react';
import { useAdminLogs } from '@/app/admin/components/use-admin-logs';
import LogFilterBar from '@/app/admin/components/log-filter-bar';
import LogEntryList from '@/app/admin/components/log-entry-list';
import NodeRecentAlertsBanner from '@/app/admin/components/node-recent-alerts-banner';

interface LogViewerProps {
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export default function LogViewer({ t }: LogViewerProps) {
  const logs = useAdminLogs(t);

  return (
    <section className="max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">{t('admin.logs')}</h1>
        <p className="text-sm text-gray-500 mt-1">{t('admin.logsDescription')}</p>
      </div>

      <LogFilterBar
        t={t}
        nodes={logs.nodes}
        selectedNodeId={logs.selectedNodeId}
        onSelectNode={logs.selectNode}
        files={logs.files}
        selectedFile={logs.selectedFile}
        setSelectedFile={logs.setSelectedFile}
        selectedMeta={logs.selectedMeta}
        loadingFiles={logs.loadingFiles}
        loadingEntries={logs.loadingEntries}
        level={logs.level}
        setLevel={logs.setLevel}
        search={logs.search}
        setSearch={logs.setSearch}
        limit={logs.limit}
        clampLimit={logs.clampLimit}
        newestFirst={logs.newestFirst}
        setNewestFirst={logs.setNewestFirst}
        preset={logs.preset}
        applyPreset={logs.applyPreset}
        filters={logs.filters}
        setFilters={logs.setFilters}
        onRefresh={() => {
          void logs.loadNodes();
          void logs.loadFiles();
          void logs.loadEntries();
        }}
      />

      {logs.selectedNode && (
        <NodeRecentAlertsBanner node={logs.selectedNode} t={t} />
      )}

      {logs.error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 flex items-start gap-3">
          <AlertCircle size={18} className="mt-0.5 flex-shrink-0" />
          <span>{logs.error}</span>
        </div>
      )}

      <LogEntryList t={t} entries={logs.entries} loading={logs.loadingEntries} />
    </section>
  );
}
